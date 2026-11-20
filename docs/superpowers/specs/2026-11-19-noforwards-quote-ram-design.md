# Дизайн: noforwards-обход + цитата на удалённое + RAM-оптимизация приватных функций

Дата: 2026-11-19 · Ветка: `feature/voice-accounts-ayumode` · База: `c411817`
Статус: на approve пользователю (подход A выбран: «без рисков + RAM в копилку»).

## Intent / why

Пользователь хочет: (1) пересылать сообщения из каналов с запретом сохранения
(`noforwards`), как AyuGram AyuForward; (2) чтобы ответ-цитата на удалённое
собеседником сообщение, сохранённое нашим анти-удалением, показывала его текст,
а не заглушку «Сообщение»; (3) оптимизировать приватные функции под **меньший
RAM**, без риска регрессий. Prime-цель проекта — минимум RAM.

Риск-разведка (3 агента, read-only) показала: сами приватные функции уже стройные
(spy кап 500/peer, история правок кап 100/сообщение по клику, ghost-исключения
крошечные, TTL/burn стриминг). Реальный RAM-балласт — вокруг анти-удаления:
postер удалённого видео тянет полный mp4 в blob; массив `messages` растёт без
предела (T10 ограничивает DOM, но не массив). Наивные фиксы этих мест опасны —
дизайн выбирает безопасные версии.

## Goals

- G1. Обход `noforwards`: пересылка из restricted-каналов работает (copy-resend).
- G2. Цитата-ответ на удалённое (и на выгруженное из окна) сообщение показывает
  сохранённый текст/имя, а не «Сообщение».
- G3. RAM: убрать blob-fetch полного видео-файла ради постера (баг + память).
- G4. RAM: ограничить рост JS-heap массива `messages` в deep-history, **сохраняя
  структуру массива** (без head-trim).
- G5. Починить P0-баг анти-удаления: сохранённые удалённые ТЕКСТОВЫЕ строки не
  должны безвозвратно удаляться при выключенном `save_deleted`.

## Non-goals / anti-goals

- N1. НЕ трогаем live (неудалённые) медиа-рендер и фото-постеры (#3 отложен:
  требует бэкенд-флаг «миниатюра vs оригинал» + click-to-load; регрессит частый
  случай без него).
- N2. НЕ делаем наивный head-trim массива (ломает инвариант «массив = вся
  загруженная история без разрывов»: ложное «Начало переписки», дрейф скролла,
  цитаты/выделение/альбомы/divider; scroll-риски не ловятся текущим harness).
- N3. НЕ меняем гарантию анти-удаления: удалённые строки остаются в SQLite
  навсегда (освобождены от `LIVE_MESSAGE_CAP`); RAM-оптимизация — только память.
- N4. НЕ направляем никакие фиды/обновления на апстрим `Timon2306/oxigram`
  (нативный Slint без AyuMode, автологин в реальный аккаунт без ghost).
- Anti-goal: «оптимизация», которая молча ломает ghost-режим, анти-удаление,
  порядок сообщений или границы аккаунтов. Любая такая регрессия = провал.

## Constraints

- Windows + offline-first; cargo test через w64devkit PATH + `--lib` + `-j2`.
- Tauri 2 IPC (serde camelCase), grammers 0.12 raw TL (`client.invoke`), rusqlite
  bundled (один connection `Arc<Mutex<Connection>>`, WAL, page cache 1 МБ).
- Two ID spaces (`CHANNEL_ID_CEILING`), multi-account `handles_for(slot)` /
  generation / `connection_is_current`; epoch-гард фронта (`startAccountJob`/
  `jobLive`).
- AyuMode-инварианты: ghost_read/typing/online, save_deleted, save_ttl,
  per-chat ghost-исключения, tracking-strip. Ghost-гейты не сломать.
- Paging — before-id курсор (не offset): `load_messages WHERE id < before ORDER
  BY id DESC LIMIT`, `MAX_HISTORY_PAGE=100`. `cached_history` — чистый DB-read,
  офлайн, без фильтра `deleted=0`.
- ToS-gray: обход noforwards нарушает условия API; пользователь принял риск
  AyuMode. Фича по умолчанию активна как fallback (без отдельного тумблера).

## Approaches

### RAM-массив (выбран A)
- **A (ВЫБРАН): payload-lightening.** Сохраняем длину/порядок/идентичность
  массива; зануляем `stripped` (жирное base64-поле) у строк ВНЕ render-окна +
  overscan; при re-entry MessageImage и так догружает реальное изображение
  (IntersectionObserver), stripped-плейсхолдер опционален. Убирает ВЕСЬ класс
  рисков head-trim (reachedStart валиден, byId находит строку, receiveBatch
  применяет updates, выделение/альбом/divider целы). Тестируемо текущим harness.
  Выигрыш ~25–40% RAM массива в deep-history (stripped — основная доля payload).
- B: head-trim — максимум выигрыша, но 13 рисков + нужен browser-test harness.
  Отклонён (высокий риск, слабая верификация).
- C: row-stubs + lazy hydration — ~70–80% выигрыша, структура сохранена, но слой
  гидрации = заметная работа + риски высот. Отклонён как избыточный для «без рисков».

### noforwards-обход
- **Реактивный fallback (ВЫБРАН):** `forward` пробует `ForwardMessages`; при
  ошибке ограничения (`CHAT_FORWARDS_RESTRICTED`) — copy-resend. Нормальные
  форварды не платят лишний RPC.
- Проактивный (детект `ChannelFull.noforwards` через `GetFullChannel` до форварда)
  — детерминирован, но лишний RPC на каждый форвард. Оставлен как опция детекта,
  если реактивный не поймает ошибку надёжно.
- Copy-resend: скачать исходные сообщения (`get_messages_by_id`), текст →
  `send_message`, медиа → download + `send_file` (альбомы по `grouped_id`),
  без шапки «переслано от». Переиспользует существующие send-пути.

### Цитата на удалённое
- **Cache-lookup (ВЫБРАН):** при промахе `byId.get(replyId)` фронт резолвит цель
  через новый тонкий command `cached_message(peerId, messageId)` →
  `get_message_checked` (уже отдаёт deleted-строки, офлайн). Кэш сниппета
  (id→{senderName,text}) переживает trim/выгрузку.

## The decided how (5 частей)

### Часть 1 — P0-гард анти-удаления (целостность, первой)
`store/chats.rs`: в hard-delete ветках добавить `AND deleted = 0`, чтобы уже
помеченная удалённой строка трактовалась как локальная capability (как `media_path`):
- reconcile save=false: `DELETE ... AND media_path IS NULL{absent}` (~1219) →
  добавить `AND deleted = 0`.
- `delete_messages_inner`: `DELETE ... AND media_path IS NULL` (~1389) → добавить
  `AND deleted = 0`.
Медиа-строки уже защищены (ветка `media_path IS NOT NULL` marks deleted). Тесты:
`sync_with_save_off_spares_previously_flagged_rows`,
`hard_delete_spares_previously_flagged_row`.

### Часть 2 — #1 видео-постер по расширению (RAM + баг)
`MessageImage.svelte` photo-effect (~149): для `message.deleted && message.mediaPath`
и kind video|gif|round — если `mediaPath` оканчивается на видео-расширение
(`.mp4/.webm/.mov/.mkv`) → НЕ звать `deletedMediaUrl`/`sizedImageUrl` ради постера
(полный файл не тянем в blob). Если image-расширение (`.jpg/.webp/.png`) → оставить
текущий fetch (дешёвая миниатюра, чёткий постер). Гейт строго по kind, НЕ по флагу
`playable`. Loop-effect и viewer не трогаем (viewer сам грузит файл). Тесты:
удалённый video mp4 → `deleted_media_path` НЕ вызван photo-effect'ом, кнопка
enabled, клик открывает viewer; удалённый video jpg → постер present; LIVE video
не затронут.

### Часть 3 — цитата на удалённое/выгруженное
- Backend: command `cached_message(peer_id, message_id) -> Option<MessageRow>`
  через `get_message_checked` (offline, включая deleted). Регистрация в lib.rs.
- Frontend `ipc.ts`: `cachedMessage(peerId, messageId)`. `Chat.svelte` quote
  (~2036): при `ref=undefined` — асинхронно резолвить через `cachedMessage`,
  кэшировать сниппет; показать имя+текст вместо «Сообщение». Клик по цитате →
  `revealMessage` (существующий). Тесты: видимая строка отвечает на удалённую/
  выгруженную цель → `.q-text` содержит реальный сниппет; вызван `cached_message`.

### Часть 4 — noforwards-обход (copy-resend, fidelity «сохранять kind»)
`actions.rs::forward`: обернуть `ForwardMessages` — при
`CHAT_FORWARDS_RESTRICTED` (классифицировать в error.rs) → copy-resend путь:
- скачать исходные сообщения по id (source peer) + медиа во временные файлы,
- **raw-TL путь** (НЕ существующие `send_message`/`send_file` — они lossy для
  entities и не маппят voice/round/sticker): текст → `messages.SendMessage` с
  точными entities; медиа → `messages.SendMedia`/`SendMultiMedia` с правильными
  атрибутами (voice/round/sticker/audio-tags/filename/image-size), caption+entities,
- альбомы (`grouped_id`) → `SendMultiMedia` одной группой,
- неподдерживаемые типы (poll/location/contact/dice/game/service) → пропуск с
  явной per-message ошибкой (toast),
- без forward-шапки; `drop_author` не применим (это новое сообщение),
- лимит `MAX_SEND_BYTES=512 МБ` → `FILE_TOO_BIG` для больших медиа (мой call),
- ghost_online: offline-пакет после send; multi-account: явный slot через
  `handles_for` + epoch-гард фронта.
Тесты (юнит на чистых хелперах): классификация `CHAT_FORWARDS_RESTRICTED` →
dispatch; kind→TL-атрибут маппинг (voice/round/sticker/audio); unsupported → skip;
обычный forward не регрессит. Интеграция (download+send, альбом, ghost_online) —
live-тест. Реализация механики (детект ошибки vs проактивный флаг, temp-файлы,
upload) — на builder/plan.

### Часть 5 — RAM payload-lightening массива (подход A)
`Chat.svelte`: занулять `stripped` у строк вне render-окна + overscan (используем
существующие `winTop`/`winHeight`/`windowed`). Структура массива НЕ меняется
(длина/порядок/id/текст/entities/deleted-флаги сохранены). При re-entry строки
MessageImage догружает реальное изображение как сейчас; stripped-плейсхолдер
опционален (не обязателен для UX). Реактивность `$state.raw` обработать корректно
(замена row-объекта или эквивалент, чтобы не сломать `$derived`). Не прунить
`byId`-значимость, `rowHeights`, выделение, `unreadFrom`. Тесты: deep-history →
stripped занулён вне окна, структура/порядок/byId/цитата/выделение целы;
re-entry рендерит изображение; RAM-прокси (число непустых stripped вне окна = 0).

## Builder-check: решения

- **Test-seam (мой call):** RPC mock-seam нет (`Handles.client` — конкретный
  `grammers_client::Client`, без trait). НЕ строим новую mock-архитектуру.
  Выделяем чистые хелперы (классификация `CHAT_FORWARDS_RESTRICTED` → dispatch
  forward/copy-resend; маппинг kind→TL-атрибуты) и юнит-тестируем их; реальный
  download+send проверяется live-тестом (уже вынесен за скобки). Гейт Часть 4 =
  юнит-тесты dispatch/kind-mapping + live.
- **Лимит 512 МБ (мой call):** copy-resend идёт через download+upload и упирается
  в `MAX_SEND_BYTES=512 МБ` (обычный серверный форвард — до 2 ГБ). Оставляем cap;
  медиа >512 МБ → честная ошибка `FILE_TOO_BIG` (документируем ограничение).
  Поднятие cap/отдельный streaming-путь — вне scope.
- **Fidelity по kind (РЕШЕНО пользователем: «сохранять kind»):** copy-resend
  сохраняет тип для фото/видео/round/голосового/аудио/документа/стикера через
  raw-TL `SendMedia`/`sendMessage` с точными entities (без lossy markup re-parse)
  и маппингом атрибутов (`DocumentAttributeAudio{voice:true}` для голосового,
  `DocumentAttributeVideo{round_message:true}` для round, `DocumentAttributeSticker`,
  `DocumentAttributeAudio{title,performer}` для аудио, `DocumentAttributeImageSize`,
  `DocumentAttributeFilename`). Альбомы (`grouped_id`) — `sendMultiMedia`.
  Неподдерживаемые типы (poll/location/contact/dice/game/service) — пропуск с
  явной per-message ошибкой (toast), не молча. Это отдельный raw-TL путь
  (существующие `send_message`/`send_file` не подходят: парсят markup заново и
  не маппят voice/round/sticker атрибуты).

## What's left to the builder

- Точная классификация `CHAT_FORWARDS_RESTRICTED` в error.rs (код ошибки grammers).
- Механика copy-resend: temp-файлы, album-send через существующий `send_file_staged`,
  сохранение entities/caption; нужно ли проактивное `ChannelFull.noforwards`-детектирование.
- Реактивность payload-lightening в `$state.raw` (как занулять stripped без
  поломки `$derived`/MessageImage).
- Кэш сниппетов цитаты (структура, инвалидация).
- Порядок частей и декомпозиция на задачи (writing-plans).

## Risks & mitigations (из риск-разведки, baked in)

- Анти-удаление purge (P0) → Часть 1 гард `AND deleted=0`.
- Cross-account при re-fetch/forward → явный slot + epoch-гард (Части 3/4).
- Цитата деградирует при выгрузке → cache-lookup (Часть 3) + payload-lightening
  сохраняет текст в массиве (Часть 5).
- Видео-постер регрессия миниатюры → дискриминация по расширению (Часть 2).
- head-trim класс рисков → НЕ делаем head-trim (N2), подход A сохраняет структуру.
- Live-edit rollback сетевым снапшотом (pre-existing R7) — вне scope, не
  усугубляем (Часть 5 не добавляет history-синков).

## Test plan / gates

- cargo test --lib (w64devkit PATH, -j2): новые тесты Часть 1 (2), Часть 4 (forward
  fallback), существующие анти-удаление/ghost/account не регрессят.
- vitest: Часть 2 (видео-постер), Часть 3 (цитата), Часть 5 (payload-lightening
  структура/DOM). DOM-harness ловит IPC/DOM-текст/порядок (не layout — но подход A
  layout не меняет).
- svelte-check 0/0; ts-rs bindings regen + merge-bindings (новый command
  `cached_message`, MessageRow уже экспортирован).
- Финал: агент-ревью (general-purpose) + gates зелёные + pathspec-коммит.

## Verification honesty

Код-подтверждено: stripped только у фото (chats.rs:1774), purge-баг
(store/chats.rs:1219/1389 без deleted=0), disabled-кнопка (MessageImage:225),
get_message_checked отдаёт deleted (store/chats.rs:1523). Live-поведение на
реальном аккаунте — отдельный live-тест (не в этом дизайн-доке).

## Адаптация к параллельной audit-волне (изучено 2026-11-19, read-only)

В дереве незакоммиченная audit-волна (base c411817, +2928/−426, 36 файлов;
cargo 261 / vitest 190). Она делает ДОПОЛНЯЮЩУЮ закалку, НЕ мои 5 частей.
Строить поверх неё ПОСЛЕ её коммита (не править то же дерево параллельно).

Что она меняет и как я адаптируюсь:
- **N-02/N-11 slot-binding:** команды и api-методы теперь требуют `slot`
  (`send_message`, `message_image`, `deleted_media_path`, `save_file`, `react`,
  `delete_messages`, `mark_read`, `set_typing`, `forward_messages`…;
  `forwardMessages(from,ids,to,dropAuthor,slot)`). `handles_for_action` стал
  `pub(crate)`. → Мои новые command `cached_message` и copy-resend тоже биндят
  slot; фронт-вызовы передают `accountSlot`.
- **N-01 bounded reconcile:** `sync_history_page` → `sync_history_page_inner` +
  `sync_history_page_bounded(snapshot_upper)`. → Часть 1 гард `AND deleted=0`
  целится в НОВУЮ inner-структуру (строки сдвинуты); аудит гард НЕ добавил.
- **N-10 preserved-media open:** `view()` и file-кнопка открывают сохранённое
  медиа локально даже при `playable=false`/без dims (`preserved`/`opensPreserved`).
  → Часть 2 трогает ТОЛЬКО poster-effect в MessageImage (skip fetch полного
  видео по расширению); viewer уже закалён, не дублирую.
- **MessageImage blob-revoke:** photo-effect получил revoke осиротевшего blob.
  → Часть 2 строит поверх этого эффекта.
- **N-07 edit-loss / M-1 markup:** `markupLoss()` + `confirmEdit` предупреждают
  о lossy entities (underline/quote/textUrl/mentionName). → Часть 4 raw-TL
  copy-resend сохраняет entities ТОЧНО (без markup re-parse) — согласовано.
- **C-4 dedup preservation, N-14 video-duration cap, overlay/Escape layering** —
  orthogonal, не пересекаются с моими частями.
- **Quote-код (byId.get) и T10-окно НЕ тронуты** → Части 3/5 строятся на текущей
  структуре (строки сдвинуты из-за overlay/edit вставок).

Порядок: дождаться коммита audit-волны → re-verify сигнатуры/строки против
закоммиченного HEAD → writing-plans → реализация → агент-ревью → gates.