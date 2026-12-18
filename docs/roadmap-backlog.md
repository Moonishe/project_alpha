# Задачи для project_alpha

[План и порядок внедрения](roadmap-telegram.md) · [Проверки, схемы и риски](roadmap-evidence.md) · 14 декабря 2026 года

Каждая карточка описывает предлагаемую работу. P0 блокирует публичный выпуск или проверку сохранности данных. P1 нужен для ежедневной работы, P2 расширяет возможности, P3 можно отложить. Приоритет исследования означает, насколько рано нужна проверка осуществимости.

Размер указан для планирования ревью. **S** — одно небольшое изменение, **M** — несколько связанных изменений, **L** — отдельная серия со своим тестовым сценарием, **X** — исследование с решением о продолжении. Зависимости указывают рекомендуемый порядок. Подготовку тестов и макетов можно начать раньше.

Локальные ссылки относятся к рабочему дереву на дату сравнения, включая незакоммиченные изменения. Если строки сдвинулись, искать названную функцию или действие. Ссылки на внешние проекты закреплены за коммитами.

**R · Условия выпуска**  [R01](#r01) · [R02](#r02) · [R03](#r03) · [R04](#r04) · [R05](#r05)

**A · Чтение и доставка**  [A01](#a01) · [A02](#a02) · [A03](#a03) · [A04](#a04) · [A05](#a05) · [A06](#a06)

**B · Повседневная переписка**  [B01](#b01) · [B02](#b02) · [B03](#b03) · [B04](#b04) · [B05](#b05) · [B06](#b06) · [B07](#b07)

**C · Аккаунт и сообщества**  [C01](#c01) · [C02](#c02) · [C03](#c03) · [C04](#c04) · [C05](#c05) · [C06](#c06) · [C07](#c07) · [C08](#c08) · [C09](#c09)

**D · Преимущества клиента**  [D01](#d01) · [D02](#d02) · [D03](#d03) · [D04](#d04) · [D05](#d05) · [D06](#d06) · [D07](#d07) · [D08](#d08) · [D09](#d09)

**X · Отдельные исследования**  [X01](#x01) · [X02](#x02) · [X03](#x03)

## R · Условия выпуска

<a id="r01"></a>

### R01 · Собственный API ID и первый запуск

**P0 · M** · Можно начать отдельно

При отсутствии пользовательской конфигурации `LoadedKeys::Missing` выбирает реквизиты Telegram Desktop. Поддержка своих параметров и вход по QR уже есть.

**Что сделать**

Зарегистрировать приложение проекта. Для выпуска убрать подстановку чужих реквизитов. Явно указать использование Telegram API на первом экране и в описании, проверить название и значок. Отдельно описать обновление существующего профиля без автоматического выхода.

**Приёмка**

В чистом профиле сборка с настройками проекта открывает вход. Сборка без них выдаёт понятную ошибку. Повреждённая конфигурация не инициирует сетевой вход. В журнале нет секретов. Сверить с §§2.1–2.3 условий Telegram.

В проекте · [README.ru.md L118–121](../README.ru.md#L118-L121) · [tg.rs L1911–1914](../src-tauri/src/tg.rs#L1911-L1914) · [config.rs L154–158](../src-tauri/src/config.rs#L154-L158)

Ориентиры · [Telegram Desktop · telegram_options.cmake L17–30](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/cmake/telegram_options.cmake#L17-L30)

<a id="r02"></a>

### R02 · Штатное прочтение и исчезающие сообщения

**P0 · L** · Можно начать отдельно

README описывает режим призрака, сохранение удалённых и исчезающих сообщений. Выключенные по умолчанию настройки оставляют эти ветви доступными.

**Что сделать**

Привести Rust, меню, импорт настроек и плагины к §1.4. Убрать вмешательство в статусы, набор, прочтение и исчезновение контента. Проверить ограничения пересылки, удаление и совместимость собственных форматов с официальным клиентом (§1.3). Сохранить локальную блокировку, защиту уведомлений и управление видимостью средствами Telegram.

**Приёмка**

На тестовых данных старый профиль не включает конфликтующие функции. Второе устройство получает штатные статусы. Просроченные материалы заново не записываются. Для существующего архива есть отдельное решение о миграции без самовольной очистки. Отдельно согласовать изменения контракта AGENTS.md и судьбу старых архивов до реализации миграции.

В проекте · [README.ru.md L159–165](../README.ru.md#L159-L165) · [AGENTS.md L5–8](../AGENTS.md#L5-L8) · [chats.rs L1027–1044](../src-tauri/src/chats.rs#L1027-L1044) · [commands.rs L1490–1500](../src-tauri/src/commands.rs#L1490-L1500) · [p2pCrypto.ts L77–82](../src/lib/p2pCrypto.ts#L77-L82) · [Chat.svelte L8084–8101](../src/views/Chat.svelte#L8084-L8101)

Ориентиры · [Telegram Desktop · data_histories.cpp L753–796](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/data_histories.cpp#L753-L796) · [Telegram Desktop · history_item.cpp L8497–8518](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/history/history_item.cpp#L8497-L8518) · [Telegram Desktop · api_send_progress.cpp L111–145](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_send_progress.cpp#L111-L145)

<a id="r03"></a>

### R03 · Официальные объявления Telegram

**P0 · L** · Можно начать отдельно

В README прямо указано отсутствие запросов спонсорских сообщений. Фильтр обычных публикаций работает отдельно.

**Что сделать**

Реализовать получение и отображение официальных объявлений в предусмотренных Telegram местах. Обрабатывать пустой ответ, маркировку, показ, переход и жалобу. Проверить применимые правила для каналов, ботов и поиска. Исключить объявления из пользовательских фильтров постов и локального архива.

**Приёмка**

Кэш на пять минут. Повторный показ одного `random_id` учитывается не раньше чем через пять минут. Частичная видимость исключает учёт. Для видео проверять `min_display_duration` и `max_display_duration` при полной видимости и активном воспроизведении. Пустой ответ не оставляет зазора. Сверить интервалы по документации перед выпуском. §3.3 прямо касается каналов. Для других мест отдельно проверить применимые правила.

В проекте · [README.ru.md L164–165](../README.ru.md#L164-L165) · [adBlock.ts L36–41](../src/lib/adBlock.ts#L36-L41) · [Chat.svelte L6568–6581](../src/views/Chat.svelte#L6568-L6581)

Ориентиры · [Telegram Desktop · sponsored_messages.cpp L325–357](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/components/sponsored_messages.cpp#L325-L357) · [Telegram Desktop · sponsored_messages.cpp L760–887](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/components/sponsored_messages.cpp#L760-L887) · [Telegram Desktop · api_peer_search.cpp L100–117](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_peer_search.cpp#L100-L117)

<a id="r04"></a>

### R04 · Передача текста и аудио сторонним сервисам

**P0 · M** · Можно начать отдельно

Есть внешние провайдеры перевода и отправка звука в Groq. Переключатель и ключ пользователя сами по себе не разрешают обработку чужих данных.

**Что сделать**

Составить реестр данных и получателей по функциям, включая плагины. Сверить §1.5, условия на контент и права участников. Для обработки с ИИ документировать допустимое основание по каждому сценарию. При опоре на исключение для согласия проверять явное, информированное и продолжающее действовать согласие всех затронутых пользователей именно для этого чата или контента. Исключить неразрешённые пути. Где обработка допустима, показывать адресата данных до передачи и обеспечить явный выбор.

**Приёмка**

Отказ, отмена и локальный режим дают ноль внешних запросов в тесте с перехватом на уровне провайдера. Ошибка не меняет провайдера без выбора пользователя. Логи не содержат вложений, текста и ключей. Локальное распознавание из D05 — один из вариантов. Допустимость каждого сценария оценивается отдельно.

В проекте · [translate.rs L626–639](../src-tauri/src/translate.rs#L626-L639) · [transcribe.rs L1–18](../src-tauri/src/transcribe.rs#L1-L18) · [engine.svelte.ts L1031–1064](../src/lib/plugins/engine.svelte.ts#L1031-L1064)

Ориентиры · [Exteraless · VoskTranscriber.java L174–231](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/speech/VoskTranscriber.java#L174-L231)

<a id="r05"></a>

### R05 · Проверка установленной сборки и обновления

**P0 · L** · После [A01](#a01), [A02](#a02), [A03](#a03), [A04](#a04), [R01](#r01), [R02](#r02), [R03](#r03), [R04](#r04)

В предыдущем аудите остались ручные проверки установленного WebView2, уведомлений, восстановления и нескольких аккаунтов. Локальный инсталлятор и механизм обновления уже есть.

**Что сделать**

Начать подготовку стенда сразу. На копиях тестовых профилей проверить QR, код, пароль, переподключение, обновление со старой схемы БД, отмену и восстановление. Различать подпись пакета обновления и подпись Windows. Описать безопасный возврат на совместимый клиент. На имитаторе провести существующую покупку подарка за Stars с потерей ответа и перезапуском.

**Приёмка**

Два разрешённых тестовых аккаунта, перезапуск до ответа сервера, сон, потеря сети, трей и уведомления проходят без потери очереди и чужого превью. Изменение цены и смена получателя требуют нового подтверждения. Неопределённый исход оплаты не запускает повтор до сверки, включая перезапуск. Требуется протокол каждого кандидата с версией, средой и остаточными дефектами. Двойное списание не наблюдалось, тестировать без реальных покупок.

В проекте · [AUDIT_HANDOFF.md L209–218](../AUDIT_HANDOFF.md#L209-L218) · [updater.rs L538–558](../src-tauri/src/updater.rs#L538-L558) · [updater.rs L651–670](../src-tauri/src/updater.rs#L651-L670) · [AGENTS.md L16–17](../AGENTS.md#L16-L17) · [signed_gifts.rs L53–81](../src-tauri/src/signed_gifts.rs#L53-L81) · [signed_gifts.rs L225–258](../src-tauri/src/signed_gifts.rs#L225-L258)

Ориентиры · [Oxigram · layout_shot.rs L38–61](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/layout_shot.rs#L38-L61) · [Telegram Desktop · api_updates.cpp L777–807](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_updates.cpp#L777-L807) · [Telegram Desktop · star_gift_box.cpp L1223–1254](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/star_gift_box.cpp#L1223-L1254)

## A · Чтение и доставка

<a id="a01"></a>

### A01 · Повторяемые проверки и скорость открытия

**P0 · M** · Можно начать отдельно

Есть демонстрационные данные, тесты DOM, локальные прогоны WebView2. В Oxigram есть таймеры этапов и ручной тест снимков.

**Что сделать**

Зафиксировать сценарии с тестовыми чатами, временем, шрифтом и сетью. Замерять от выбора чата до первого видимого содержимого из кэша и отдельно до актуальной истории. Добавить автоматическую проверку геометрии и контрольные снимки.

**Приёмка**

Для каждого сценария сохранить p50 и p95, число запросов, пиковую память дерева процессов и геометрию. Результат воспроизводим на той же машине. В измерениях нет содержимого чатов, идентификаторов и секретов. Сравнивать холодный и тёплый старт раздельно. Не брать абсолютные числа другого движка за норматив.

В проекте · [demo.ts L1–14](../demo/demo.ts#L1-L14) · [Chat.svelte L6613–6663](../src/views/Chat.svelte#L6613-L6663) · [Chat.svelte L6702–6721](../src/views/Chat.svelte#L6702-L6721) · [ci.yml L46–72](../.github/workflows/ci.yml#L46-L72)

Ориентиры · [Oxigram · timing.rs L7–17](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/core/src/timing.rs#L7-L17) · [Oxigram · layout_shot.rs L38–61](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/layout_shot.rs#L38-L61) · [Oxigram · layout_shot.rs L168–202](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/layout_shot.rs#L168-L202)

<a id="a02"></a>

### A02 · Первое непрочитанное за пределами страницы

**P0 · M** · После [A01](#a01)

`unreadAnchorId` отсчитывает входящие только на загруженной странице. База хранит `read_inbox_max_id`, но поле пропущено в IPC. На 500 непрочитанных получено 951 вместо 501.

**Что сделать**

Передать через типы Rust серверную границу чтения. Загружать окно в обе стороны, выбирать первое видимое входящее выше этой границы, учитывать отдельную границу темы. При нехватке данных показать загрузку или неполный кэш. Для автоматического чтения сохранить проверку видимости конца и передавать максимальный увиденный ID в соответствующий запрос чтения. Отдельно оставить явное «Прочитать всё».

**Приёмка**

Повторить 10 сценариев с доступной границей и ответом на запрос нужного окна, добавить случай с нулём. До ответа не ставить ложный разделитель. Удалённая строка, исходящие, скрытый элемент и альбом не сдвигают цель. Если новый пост приходит между показом конца и ответом, он остаётся непрочитанным на обоих устройствах. Связать с R02. У Oxigram брать загрузку вокруг границы. Условие `unread_count >= HISTORY_PAGE` пропустит случай с 49 непрочитанными, когда на последней странице из 50 строк только 48 входящих. Вычитание ID также ненадёжно при пропусках. Сохранить переход по цитате и к выбранной дате. Повторить тесты [перехода по дате](../src/views/__tests__/chatJumpDate.dom.test.ts).

В проекте · [store/chats.rs L63–66](../src-tauri/src/store/chats.rs#L63-L66) · [store/chats.rs L4324–4330](../src-tauri/src/store/chats.rs#L4324-L4330) · [Chat.svelte L6115–6123](../src/views/Chat.svelte#L6115-L6123) · [Chat.svelte L6468–6490](../src/views/Chat.svelte#L6468-L6490) · [chats.rs L762–808](../src-tauri/src/chats.rs#L762-L808) · [chats.rs L1022–1049](../src-tauri/src/chats.rs#L1022-L1049) · [commands.rs L1337–1355](../src-tauri/src/commands.rs#L1337-L1355)

Ориентиры · [Oxigram · main.rs L1226–1238](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/main.rs#L1226-L1238) · [Oxigram · search.rs L327–369](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/search.rs#L327-L369)

<a id="a03"></a>

### A03 · Возврат после сна и разрыва связи

**P0 · M** · После [A01](#a01), [A02](#a02)

`catch_up` включён, есть `commit_batch` и `ResyncRequired`. Обновление списка диалогов при возврате сети само по себе не доказывает актуальность обоих открытых чатов.

**Что сделать**

Сначала воспроизвести расхождение. При необходимости объединить события пробуждения, фокуса и восстановления сети в одну сверку на открытый диалог или тему. Сохранить позицию, поиск и черновик. Отбрасывать устаревший ответ после переключения аккаунта.

**Приёмка**

Имитировать сон, пропуск пакета, правку и удаление из второго клиента. Обе панели сходятся с сервером без дублей и прыжка прокрутки. Быстрые переключения между окнами не запускают несколько полных загрузок одновременно. Это проверка надёжности. Потеря реальных обновлений в данном исследовании не установлена.

В проекте · [updates.rs L699–708](../src-tauri/src/updates.rs#L699-L708) · [updates.rs L1129–1155](../src-tauri/src/updates.rs#L1129-L1155) · [Main.svelte L4358–4373](../src/views/Main.svelte#L4358-L4373) · [Chat.svelte L7548–7556](../src/views/Chat.svelte#L7548-L7556)

Ориентиры · [Oxigram · main.rs L813–852](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/main.rs#L813-L852) · [Telegram Desktop · api_updates.cpp L777–807](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_updates.cpp#L777-L807)

<a id="a04"></a>

### A04 · Отправка без дубля после обрыва

**P0 · M** · После [A01](#a01)

Очередь на диске, повтор с сохранёнными `random_id`, раздельные темы и обработка черновиков уже есть. Проверка после реального разрыва до подтверждения остаётся открытой.

**Что сделать**

Проверить границы между записью, отправкой, подтверждением и событием Telegram. Сопоставлять ответ и обновление с тем же заданием. Повторять только допустимые ошибки, сохранять порядок внутри темы. Отделить неполное подтверждение от отказа и не затирать новый текст в редакторе.

**Приёмка**

Текст, файл, альбом и голосовое выдерживают перезапуск до и после подтверждения. На втором устройстве один экземпляр каждой части. Старое подтверждение после смены слота не меняет чужую очередь или новый черновик. Сначала добавить тесты с искусственной остановкой в каждой точке. Менять очередь только по результатам.

В проекте · [outbox.rs L24–38](../src-tauri/src/outbox.rs#L24-L38) · [outbox.rs L1597–1626](../src-tauri/src/outbox.rs#L1597-L1626) · [outbox.rs L1731–1779](../src-tauri/src/outbox.rs#L1731-L1779) · [outbox.ts L8–56](../src/lib/outbox.ts#L8-L56) · [Chat.svelte L7904–7927](../src/views/Chat.svelte#L7904-L7927)

Ориентиры · [Telegram Desktop · api_sending.cpp L110–142](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_sending.cpp#L110-L142) · [Telegram Desktop · api_updates.cpp L777–807](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_updates.cpp#L777-L807)

<a id="a05"></a>

### A05 · Переход к непрочитанным реакциям и упоминаниям

**P1 · M** · После [A02](#a02)

Кнопка реакции ищет последнее сообщение с любыми реакциями в открытом окне. Старое непрочитанное событие может находиться за его пределами.

**Что сделать**

Передать счётчики реакций и упоминаний для диалога и каждой темы через кэш и IPC. Запрашивать `getUnreadReactions` и `getUnreadMentions` в правильной области. Открывать ID через общую навигацию. Разделить подтверждение видимого сообщения и команду «Прочитать все».

**Приёмка**

Свежая прочитанная реакция не перехватывает переход к старой непрочитанной. Удалённая цель пропускается, другие темы и аккаунты сохраняют счётчики. Проверить нулевой результат при ненулевом локальном счётчике и исключить бесконечный запрос.

В проекте · [Chat.svelte L3561–3574](../src/views/Chat.svelte#L3561-L3574) · [Chat.svelte L10556–10569](../src/views/Chat.svelte#L10556-L10569) · [chats.rs L3329–3339](../src-tauri/src/chats.rs#L3329-L3339) · [forum.rs L303–317](../src-tauri/src/forum.rs#L303-L317) · [Chat.svelte L3880–3903](../src/views/Chat.svelte#L3880-L3903)

Ориентиры · [Telegram Desktop · api_unread_things.cpp L118–187](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_unread_things.cpp#L118-L187) · [Telegram Desktop · apiwrap.cpp L1528–1577](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/apiwrap.cpp#L1528-L1577) · [Telegram Desktop · menu_send.cpp L1047–1086](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/menu/menu_send.cpp#L1047-L1086)

<a id="a06"></a>

### A06 · Уведомления по чатам и переход из Windows

**P1 · M** · После [A03](#a03)

Есть mute для чата, собственные звуки и обработка уведомлений Windows. Часть настроек действует глобально. Серверные исключения и системный показ требуют совместной проверки.

**Что сделать**

Согласовать значения по умолчанию, исключения и сроки отключения уведомлений с Telegram. Проверять слот, тему и сообщение перед открытием. В режиме блокировки и стримера исключить раскрытие текста в системной истории.

**Приёмка**

Истёкший mute снимается. Один входящий даёт не более одного звука и одного уведомления даже при отказе WinRT. Клик открывает нужный аккаунт и тему, после выхода из аккаунта чужой чат не открывается. Проверять обычный и экономный режим фоновых аккаунтов по их заявленному поведению.

В проекте · [chats.rs L810–831](../src-tauri/src/chats.rs#L810-L831) · [updates.rs L469–489](../src-tauri/src/updates.rs#L469-L489) · [updates.rs L599–623](../src-tauri/src/updates.rs#L599-L623) · [windows_notify.rs L529–545](../src-tauri/src/windows_notify.rs#L529-L545)

Ориентиры · [Telegram Desktop · apiwrap.cpp L2193–2225](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/apiwrap.cpp#L2193-L2225) · [Telegram Desktop · api_reactions_notify_settings.cpp L20–52](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_reactions_notify_settings.cpp#L20-L52)

## B · Повседневная переписка

<a id="b01"></a>

### B01 · Поиск дальше первых 50 и 30 совпадений

**P1 · M** · После [A01](#a01)

Обычный чат возвращает до 50 результатов, глобальный поиск до 30. Продолжение в чате подключено для форумов. У части глобальных фильтров тип диалога отбирается локально.

**Что сделать**

Возвращать страницу с продолжением и общим числом при наличии. Для чата использовать `offset_id`. Для общего поиска сохранить итератор или извлекать `next_rate`, диалог и ID из сырого ответа. Сохранять остаток при локальной фильтрации. Добавить фильтры поиска по дате, автору и типу, отмену и возврат из результата. Сохранить уже работающий переход к выбранному дню через `loadDayWindow`.

**Приёмка**

Найти 120 совпадений без повторов и пропусков. Из 100 строк подходят 45 при выдаче по 30, оставшиеся 15 появляются следующими. Пустая страница с продвинувшимся курсором не завершает поиск. Повтор курсора останавливает цикл. Старый ответ после смены запроса или слота игнорируется. Начать с курсоров и теста на 120 строк. Фильтры и сочетания клавиш добавить следующим изменением.

В проекте · [commands.rs L857–877](../src-tauri/src/commands.rs#L857-L877) · [actions.rs L4778–4845](../src-tauri/src/actions.rs#L4778-L4845) · [Chat.svelte L4320–4348](../src/views/Chat.svelte#L4320-L4348) · [forum.rs L178–221](../src-tauri/src/forum.rs#L178-L221) · [DialogList.svelte L676–691](../src/views/DialogList.svelte#L676-L691)

Ориентиры · [Telegram Desktop · dialogs_widget.cpp L3428–3476](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/dialogs/dialogs_widget.cpp#L3428-L3476) · [Telegram Desktop · dialogs_widget.cpp L3589–3636](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/dialogs/dialogs_widget.cpp#L3589-L3636) · [Telegram Desktop · dialogs_widget.cpp L3694–3740](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/dialogs/dialogs_widget.cpp#L3694-L3740)

<a id="b02"></a>

### B02 · Ссылки на посты, темы, приглашения и ботов

**P1 · L** · После [A02](#a02)

После проверки ссылки простой username передаётся в `onopenchat`. Параметр `?start=` теряется. Сложная ссылка на пост может уйти во внешнее приложение.

**Что сделать**

Ввести общий разбор проверенной цели. Поддержать публичный и доступный приватный пост, тему, комментарий, приглашение с предпросмотром и параметр запуска бота. Учитывать аккаунт, разрешение на просмотр и отмену. Позднее подключить тот же маршрут входящих ссылок Windows.

**Приёмка**

Тестовая ссылка с `start=read_demo` сохраняет параметр. Ничего не отправляется и вступление не происходит без действия. Двойной клик не даёт второй запуск. Отзыв доступа, истёкшее приглашение и смена аккаунта дают понятный результат. Проверять адрес до маршрутизации. Имя с окончанием bot само по себе не подтверждает тип получателя.

В проекте · [Chat.svelte L2577–2617](../src/views/Chat.svelte#L2577-L2617) · [Main.svelte L1628–1653](../src/views/Main.svelte#L1628-L1653) · [actions.rs L4627–4634](../src-tauri/src/actions.rs#L4627-L4634) · [local_channels.rs L710–725](../src-tauri/src/local_channels.rs#L710-L725)

Ориентиры · [Telegram Desktop · local_url_handlers.cpp L2218–2256](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/core/local_url_handlers.cpp#L2218-L2256) · [Telegram Desktop · api_chat_invite.cpp L115–152](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_chat_invite.cpp#L115-L152) · [Exteraless · BotAccountRouter.java L148–203](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/privacy/BotAccountRouter.java#L148-L203) · [Exteraless · BotStartDeduplicator.java L5–20](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/privacy/BotStartDeduplicator.java#L5-L20)

<a id="b03"></a>

### B03 · Разрешения по типу сообщения

**P1 · L** · После [A04](#a04)

`ChannelStatus.can_post` учитывает прежде всего текст. Есть проверки закрытой темы и модерация. Общего решения для каждого вида вложения и повторной отправки недостаточно.

**Что сделать**

Рассчитать в Rust доступные действия и причины отказа по типу чата, роли, теме, сроку запрета и медленному режиму. Согласовать редактор, меню вложений, отправку из очереди, стикеры, голосовые, опросы и пересылку. При отказе сервера обновлять права.

**Приёмка**

В группе можно писать, но нельзя отправлять стикеры. Права меняются без перезапуска. Запрет во время ожидания не удаляет подготовленный материал и не вызывает цикл повторов. Учтён и обратный случай, когда разрешены медиа без текста. Сервер принимает окончательное решение. Недоступность причины отказа не должна выглядеть как успешная отправка.

В проекте · [local_channels.rs L675–698](../src-tauri/src/local_channels.rs#L675-L698) · [Chat.svelte L4213–4227](../src/views/Chat.svelte#L4213-L4227) · [stickers.rs L485–520](../src-tauri/src/stickers.rs#L485-L520) · [outbox.rs L1597–1626](../src-tauri/src/outbox.rs#L1597-L1626)

Ориентиры · [Telegram Desktop · data_chat_participant_status.cpp L220–291](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/data_chat_participant_status.cpp#L220-L291) · [Telegram Desktop · history_widget.cpp L10534–10551](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/history/history_widget.cpp#L10534-L10551)

<a id="b04"></a>

### B04 · Облачные отложенные сообщения

**P1 · L** · После [B03](#b03)

Планирование текста уже есть. Код распознаёт `NewScheduledMessage` как ожидание и обходит локальную очередь. Просмотр и управление серверным списком не найдены.

**Что сделать**

Добавить список, изменение текста и времени, отмену и «Отправить сейчас». Разделить идентификаторы планировщика и опубликованных сообщений, синхронизировать создание и удаление со второго устройства. После текста добавить медиа и альбомы.

**Приёмка**

Смена времени, перезапуск, отмена и немедленная публикация дают один результат. Обработать реальный ответ о мгновенной отправке даже при выбранном расписании. При отсутствии сети не обещать постановку на сервер. Сохранить действующий местный запас 15 секунд, протестировать задержку запроса и смену часового пояса.

В проекте · [chats.rs L897–910](../src-tauri/src/chats.rs#L897-L910) · [chats.rs L980–1008](../src-tauri/src/chats.rs#L980-L1008) · [actions.rs L145–157](../src-tauri/src/actions.rs#L145-L157) · [Chat.svelte L7904–7935](../src/views/Chat.svelte#L7904-L7935)

Ориентиры · [Telegram Desktop · scheduled_messages.cpp L307–379](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/components/scheduled_messages.cpp#L307-L379) · [Telegram Desktop · scheduled_messages.cpp L489–526](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/components/scheduled_messages.cpp#L489-L526) · [Telegram Desktop · api_editing.cpp L323–349](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_editing.cpp#L323-L349) · [Telegram Desktop · data_histories.cpp L1030–1045](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/data_histories.cpp#L1030-L1045) · [Telegram Desktop · window_peer_menu.cpp L3972–4014](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/window/window_peer_menu.cpp#L3972-L4014)

<a id="b05"></a>

### B05 · Длинный текст без потери черновика

**P1 · M** · После [A04](#a04)

Есть расширенный редактор. Обычное поле имеет ограниченную высоту, а `quoteSelection` работает с текстом собственного черновика.

**Что сделать**

Добавить разворачивание поля на месте и управление высотой с клавиатуры. Сохранять выделение, ввод через IME, ответ, ссылки, историю изменений и облачный черновик при смене панели и масштаба.

**Приёмка**

На 200% и в узкой правой панели доступны «Отправить» и «Свернуть». Переключение чата во время сохранения не стирает более новый текст. Возвращаются курсор и прокрутка. Привести в порядок обычное поле без дублирования готового RichEditorModal.

В проекте · [Chat.svelte L8338–8353](../src/views/Chat.svelte#L8338-L8353) · [Chat.svelte L11035–11063](../src/views/Chat.svelte#L11035-L11063) · [Chat.svelte L15834–15851](../src/views/Chat.svelte#L15834-L15851) · [commands.rs L3667–3698](../src-tauri/src/commands.rs#L3667-L3698)

Ориентиры · [Oxigram · app.slint L5385–5472](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/ui/app.slint#L5385-L5472)

<a id="b06"></a>

### B06 · Ответ на выделенную часть сообщения

**P1 · M** · После [B05](#b05), [B03](#b03)

Есть переходы к ответам и форматирование цитаты внутри редактора. В создаваемом объекте ответа `quote_text` и `quote_entities` пусты.

**Что сделать**

Дать выделить фрагмент исходного сообщения, сохранить смещение и форматирование, показать превью, проверить актуальность перед отправкой. Провести поля через черновик, очередь и повтор.

**Приёмка**

Цитата с эмодзи и переносом строки корректно видна во втором клиенте. После правки или удаления источника редактор объясняет проблему и сохраняет текст. Ограниченный контент не копируется автоматически. Проверить смещения в единицах UTF-16, включая составные эмодзи.

В проекте · [actions.rs L285–301](../src-tauri/src/actions.rs#L285-L301) · [Chat.svelte L8338–8353](../src/views/Chat.svelte#L8338-L8353) · [outbox.rs L46–66](../src-tauri/src/outbox.rs#L46-L66)

Ориентиры · [Telegram Desktop · data_histories.cpp L87–123](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/data_histories.cpp#L87-L123) · [Telegram Desktop · history_view_compose_controls.cpp L579–605](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/history/view/controls/history_view_compose_controls.cpp#L579-L605)

<a id="b07"></a>

### B07 · Центр загрузок и отправок

**P1 · L** · После [A04](#a04)

Есть прогресс, сохранение, отмена и общая загрузка файла на нескольких потребителей. `cancel_one` снимает последнего подписчика. Для независимого центра этого недостаточно.

**Что сделать**

Собрать операции по аккаунту с состоянием, повтором, переходом к сообщению и папке. Различать автокэш, скачивание и отправку. Выдавать ID потребителя центру, просмотру и плееру. Один сетевой поток останавливать при уходе последнего потребителя. Возобновление с байта включать после проверки транспорта.

**Приёмка**

Закрыть просмотр, плеер и центр в любом порядке, сохранив прогресс остальных. Отменить один из двух одноимённых файлов. Нехватка диска и обрыв дают восстановимый статус. Перезапуск не оставляет ложных активных строк и не смешивает аккаунты. Не удалять исходный пользовательский файл либо сохранённые данные при очистке временной части.

В проекте · [commands.rs L1394–1435](../src-tauri/src/commands.rs#L1394-L1435) · [tg.rs L406–429](../src-tauri/src/tg.rs#L406-L429) · [tg.rs L465–478](../src-tauri/src/tg.rs#L465-L478) · [updates.rs L636–647](../src-tauri/src/updates.rs#L636-L647) · [outbox.rs L1731–1779](../src-tauri/src/outbox.rs#L1731-L1779)

Ориентиры · [Telegram Desktop · info_downloads_provider.cpp L86–135](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/info/downloads/info_downloads_provider.cpp#L86-L135) · [Telegram Desktop · file_download.cpp L385–419](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/storage/file_download.cpp#L385-L419) · [Telegram Desktop · auto_download_box.cpp L182–204](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/auto_download_box.cpp#L182-L204)

## C · Аккаунт и сообщества

<a id="c01"></a>

### C01 · Редактирование профиля и контактов

**P1 · M** · После [A03](#a03)

Уже можно открыть профиль, найти контакт и выгрузить VCF. В зарегистрированных действиях нет полного пути изменения своего профиля и управления контактами.

**Что сделать**

Добавить изменение имени, описания, username и фото с подтверждением результата. Второй частью добавить контакт, редактирование и удаление с явным выбором предоставления номера. Обновлять список, профиль и заголовок после ответа.

**Приёмка**

Занятый username и ошибка загрузки фото сохраняют форму. Контакт меняется на втором устройстве. Локальный псевдоним из D09 и адресная книга другого аккаунта остаются без изменений. Не загружать всю адресную книгу при добавлении одного контакта.

В проекте · [Contacts.svelte L187–236](../src/views/Contacts.svelte#L187-L236) · [InfoPanel.svelte L1546–1574](../src/views/InfoPanel.svelte#L1546-L1574) · [commands.rs L836–846](../src-tauri/src/commands.rs#L836-L846) · [commands.rs L1558–1570](../src-tauri/src/commands.rs#L1558-L1570)

Ориентиры · [Telegram Desktop · apiwrap.cpp L6060–6085](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/apiwrap.cpp#L6060-L6085) · [Telegram Desktop · api_peer_photo.cpp L699–729](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_peer_photo.cpp#L699-L729) · [Telegram Desktop · edit_contact_box.cpp L85–115](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/peers/edit_contact_box.cpp#L85-L115) · [Telegram Desktop · edit_contact_box.cpp L752–777](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/peers/edit_contact_box.cpp#L752-L777)

<a id="c02"></a>

### C02 · Устройства и серверная приватность

**P1 · L** · После [R01](#r01), [A03](#a03)

`current_session_device` запрашивает список, затем оставляет текущее устройство. Вход с паролем, локальный код и блокировка уже есть.

**Что сделать**

Показать устройства своего аккаунта. Развести локальный код приложения, облачные параметры и настройки видимости номера, статуса и приглашений с исключениями. Для завершения другого сеанса показывать устройство и требовать явное подтверждение.

**Приёмка**

Текущий сеанс защищён от случайного завершения. После отмены или отказа сервера список соответствует повторному чтению. Изменение правила сохраняет исключения и видно на втором клиенте. Выделить управление облачным паролем и восстановление в отдельную проверку перед включением.

В проекте · [chats.rs L5252–5279](../src-tauri/src/chats.rs#L5252-L5279) · [SettingsModal.svelte L1191–1200](../src/lib/SettingsModal.svelte#L1191-L1200) · [SettingsModal.svelte L2630–2669](../src/lib/SettingsModal.svelte#L2630-L2669) · [commands.rs L2106–2115](../src-tauri/src/commands.rs#L2106-L2115)

Ориентиры · [Telegram Desktop · api_authorizations.cpp L143–209](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_authorizations.cpp#L143-L209) · [Telegram Desktop · api_user_privacy.cpp L218–244](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_user_privacy.cpp#L218-L244) · [Telegram Desktop · api_cloud_password.cpp L56–89](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_cloud_password.cpp#L56-L89)

<a id="c03"></a>

### C03 · Создание групп и каналов, роли и приглашения

**P1 · L** · После [B02](#b02), [B03](#b03)

Есть вступление, выход из диалога, просмотр участников и часть модерации. Отдельные пути создания сообщества и назначения ролей не найдены.

**Что сделать**

Последовательно реализовать создание группы, создание канала, редактирование названия и фото, ссылки-приглашения и заявки. Затем добавить управление ролями в пределах прав администратора.

**Приёмка**

Созданный чат появляется один раз без перезапуска. При частичном успехе видно, кто не добавлен и почему. После потери роли запрещённое действие исчезает и не повторяется автоматически. Разбить на отдельные изменения по типу чата и действию. Не переотправлять создание вслепую после обрыва.

В проекте · [local_channels.rs L710–725](../src-tauri/src/local_channels.rs#L710-L725) · [commands.rs L2117–2129](../src-tauri/src/commands.rs#L2117-L2129) · [commands.rs L3344–3391](../src-tauri/src/commands.rs#L3344-L3391) · [Main.svelte L4045–4055](../src/views/Main.svelte#L4045-L4055)

Ориентиры · [Telegram Desktop · add_contact_box.cpp L725–753](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/add_contact_box.cpp#L725-L753) · [Telegram Desktop · add_contact_box.cpp L847–875](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/add_contact_box.cpp#L847-L875) · [Telegram Desktop · edit_participants_box.cpp L156–195](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/peers/edit_participants_box.cpp#L156-L195) · [Telegram Desktop · edit_peer_info_box.cpp L2667–2698](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/peers/edit_peer_info_box.cpp#L2667-L2698)

<a id="c04"></a>

### C04 · Управление темами форума

**P1 · M** · После [B03](#b03), [A02](#a02)

Чтение тем, история, поиск, закрепления и отметка о прочтении уже есть. Не хватило команд создания и изменения темы.

**Что сделать**

Добавить создание, смену названия и значка, закрытие и открытие темы. Согласовать текущую тему, ссылку, доступ к вводу, черновик и счётчик. Учитывать особое поведение общей темы.

**Приёмка**

При закрытии темы с другого устройства участник без права писать сохраняет черновик. Для администратора с правом управлять закрытием проверяются его реальные разрешения. После переподключения тема не дублируется. Соседние черновики разделены. Работает и для роли администратора существующего форума, без обязательного создания нового сообщества.

В проекте · [forum.rs L185–204](../src-tauri/src/forum.rs#L185-L204) · [forum.rs L330–351](../src-tauri/src/forum.rs#L330-L351) · [forum.rs L460–482](../src-tauri/src/forum.rs#L460-L482) · [forum.rs L645–662](../src-tauri/src/forum.rs#L645-L662)

Ориентиры · [Telegram Desktop · data_histories.cpp L1118–1150](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/data_histories.cpp#L1118-L1150) · [Telegram Desktop · edit_forum_topic_box.cpp L560–588](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/peers/edit_forum_topic_box.cpp#L560-L588) · [Telegram Desktop · data_chat_participant_status.cpp L220–228](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/data_chat_participant_status.cpp#L220-L228)

<a id="c05"></a>

### C05 · «Избранное» по источникам

**P1 · L** · После [B01](#b01), [A03](#a03)

Общий чат открывается. В обработке части событий с `saved_peer_id` есть ранний выход. Обычные закрепления нельзя смешивать с источниками сохранённых сообщений.

**Что сделать**

Сохранить общую ленту и добавить список источников, историю каждого, поиск и переход к оригиналу при наличии доступа. Отдельно синхронизировать закрепления источников. Облачные теги показывать с учётом возможностей аккаунта.

**Приёмка**

Два источника с одинаковыми ID не сливаются. После удаления оригинала сохранённая копия остаётся доступной по правилам Telegram. Изменения на другом устройстве обновляют оба представления. Использовать отдельную область данных для источника, не переиспользовать ID темы.

В проекте · [Main.svelte L4706–4711](../src/views/Main.svelte#L4706-L4711) · [updates.rs L1959–1965](../src-tauri/src/updates.rs#L1959-L1965) · [updates.rs L2043–2051](../src-tauri/src/updates.rs#L2043-L2051) · [actions.rs L2247–2259](../src-tauri/src/actions.rs#L2247-L2259)

Ориентиры · [Telegram Desktop · data_saved_messages.cpp L298–331](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/data_saved_messages.cpp#L298-L331) · [Telegram Desktop · data_saved_sublist.cpp L1095–1129](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/data_saved_sublist.cpp#L1095-L1129) · [Telegram Desktop · data_message_reactions.cpp L1052–1071](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/data/data_message_reactions.cpp#L1052-L1071)

<a id="c06"></a>

### C06 · Встроенный поиск через ботов

**P1 · L** · После [B02](#b02), [B03](#b03)

Кнопки callback работают, а `switchInline` выводит сообщение об отсутствии поддержки. Веб-кнопка открывается как ссылка.

**Что сделать**

Сначала передать через кэш и IPC идентификатор бота, `same_peer` и ограничения `peer_types`. Поддержать `@бот запрос`, продолжение результатов и `switchInline`. Отличать текущий чат от выбора разрешённого адресата. Отменять устаревший поиск. Отправлять результат только по выбору пользователя.

**Приёмка**

Старые кнопки из кэша безопасно обрабатываются. Неподходящие адресаты скрыты. Ошибка не стирает черновик. Старый ответ не попадает в другой чат. Выбранный результат отправлен однократно. Геоданные не передаются автоматически. До первого запроса обеспечить понятное указание, какому боту передаётся текст.

В проекте · [Chat.svelte L4125–4156](../src/views/Chat.svelte#L4125-L4156) · [chats.rs L3823–3846](../src-tauri/src/chats.rs#L3823-L3846) · [store/chats.rs L199–208](../src-tauri/src/store/chats.rs#L199-L208) · [actions.rs L2913–2931](../src-tauri/src/actions.rs#L2913-L2931)

Ориентиры · [Telegram Desktop · inline_results_widget.cpp L455–494](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/inline_bots/inline_results_widget.cpp#L455-L494) · [Telegram Desktop · apiwrap.cpp L5359–5411](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/apiwrap.cpp#L5359-L5411) · [Exteraless · BotAccountPolicy.java L16–34](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/privacy/BotAccountPolicy.java#L16-L34) · [Telegram Desktop · api.tl L2286–2286](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/mtproto/scheme/api.tl#L2286-L2286)

<a id="c07"></a>

### C07 · Поиск и управление наборами стикеров

**P2 · L** · После [B02](#b02), [B03](#b03)

Есть загруженные наборы, сохранённые GIF и отправка готового документа. Обработчик простых ссылок исключает `addstickers`. Для подарков реализован проигрыватель TGS с остановкой и освобождением ресурсов.

**Что сделать**

Добавить предпросмотр набора по ссылке и из сообщения, поиск, установку, удаление и порядок. Отдельно расширить поиск GIF. Учитывать права из B03. Отдельно проверить общий проигрыватель TGS для чата и подарков. Показывать неподвижное превью до загрузки и при выключенных анимациях. Ограничить число активных проигрывателей и освобождать ресурсы при уходе строки за пределы окна.

**Приёмка**

Установка и удаление отражаются на втором устройстве, устаревшая миниатюра не переносится в другой слот. Отключение анимаций и запрет стикеров учитываются. Пролистать 200 стикеров трижды. Скрытые строки не проигрываются, число активных декодеров и память возвращаются к диапазону D06. Испорченный TGS сохраняет статичное превью.

В проекте · [stickers.rs L244–308](../src-tauri/src/stickers.rs#L244-L308) · [stickers.rs L485–520](../src-tauri/src/stickers.rs#L485-L520) · [Chat.svelte L2601–2613](../src/views/Chat.svelte#L2601-L2613) · [giftAnimation.ts L97–125](../src/lib/giftAnimation.ts#L97-L125)

Ориентиры · [Telegram Desktop · sticker_set_box.cpp L2541–2574](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/sticker_set_box.cpp#L2541-L2574) · [Telegram Desktop · stickers_list_widget.cpp L753–789](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/chat_helpers/stickers_list_widget.cpp#L753-L789) · [Telegram Desktop · history_view_sticker.cpp L628–686](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/history/view/media/history_view_sticker.cpp#L628-L686)

<a id="c08"></a>

### C08 · Публикация и управление историями

**P2 · L** · После [B03](#b03), [B07](#b07)

Уже поддерживаются список, просмотр контента и прочтение историй. В локальных командах нет публикации.

**Что сделать**

Сначала проверить серверное право публикации. Добавить выбор аудитории, превью, отправку фото, затем видео, изменение и удаление собственных историй. Переиспользовать загрузки и модель приватности.

**Приёмка**

Лимит или запрет объясняется до тяжёлой обработки. История показана только выбранной аудитории. Повтор после сбоя не создаёт дубликата. Истёкшую историю клиент не сохраняет заново. Перед включением подтвердить правила аудитории и ограничения для конкретного аккаунта.

В проекте · [commands.rs L3789–3843](../src-tauri/src/commands.rs#L3789-L3843) · [stories.rs L794–819](../src-tauri/src/stories.rs#L794-L819) · [stories.rs L1199–1219](../src-tauri/src/stories.rs#L1199-L1219)

Ориентиры · [Telegram Desktop · api_stories.cpp L381–408](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_stories.cpp#L381-L408) · [Telegram Desktop · api_stories.cpp L1244–1281](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_stories.cpp#L1244-L1281) · [Telegram Desktop · story_privacy_box.cpp L38–73](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/story_privacy_box.cpp#L38-L73)

<a id="c09"></a>

### C09 · Жалобы на сообщения и спам

**P1 · M** · После [A03](#a03)

Уже есть блокировка и разблокировка, ограничения и действия модератора. Отправка жалобы в Telegram требует отдельного потока.

**Что сделать**

Показывать причины и дополнительные шаги из ответа сервера. Явно указывать выбранные сообщения. Развести жалобу, локальный фильтр и блокировку пользователя.

**Приёмка**

Отмена не выполняет действие. Проверены дополнительные причины, комментарий, ошибка и подтверждение результата. Обработка сообщения в группе не меняет состояние другого чата. В автоматических тестах использовать заглушку, чтобы исключить реальные жалобы.

В проекте · [moderation.rs L524–567](../src-tauri/src/moderation.rs#L524-L567) · [commands.rs L3344–3391](../src-tauri/src/commands.rs#L3344-L3391) · [InfoPanel.svelte L2006–2017](../src/views/InfoPanel.svelte#L2006-L2017)

Ориентиры · [Telegram Desktop · api_report.cpp L125–161](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/api/api_report.cpp#L125-L161) · [Telegram Desktop · report_messages_box.cpp L42–89](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/report_messages_box.cpp#L42-L89)

## D · Преимущества клиента

<a id="d01"></a>

### D01 · Целые альбомы и категории в ленте

**P1 · M** · После [A01](#a01)

Курсор по дате, ID и каналу уже есть. Ограничение SQL применяется к строкам, затем интерфейс отбирает категорию. На 43 искусственных строках альбом разделился, а выбранный канал попал только на вторую страницу.

**Что сделать**

Передавать категорию и скрытые каналы в запрос до ограничения. Группировать по аккаунту, каналу и `grouped_id`, отдельные сообщения по собственному ключу. Продолжать с границы последнего целого поста. Возвращать `nextCursor` и `hasMore`. Догрузку из сети ограничивать и отменять.

**Приёмка**

На контрольных 43 строках канал B виден в первой выдаче своей категории. Все три элемента альбома попадают в одну страницу. Нет дублей при равных датах. Смена категории и аккаунта сбрасывает курсор и отменяет старый ответ. Обрабатывать неполный альбом в кэше, лимит частоты и офлайн. Догрузка не отмечает пост прочитанным.

В проекте · [store/chats.rs L4165–4251](../src-tauri/src/store/chats.rs#L4165-L4251) · [ChannelFeedModal.svelte L178–192](../src/lib/ChannelFeedModal.svelte#L178-L192) · [ChannelFeedModal.svelte L388–406](../src/lib/ChannelFeedModal.svelte#L388-L406) · [ChannelFeedModal.svelte L842–860](../src/lib/ChannelFeedModal.svelte#L842-L860)

Ориентиры · [Exteraless · FeedTimelineLoader.java L395–464](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/feed/FeedTimelineLoader.java#L395-L464) · [Exteraless · FeedBackfillCoordinator.java L44–69](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/feed/FeedBackfillCoordinator.java#L44-L69) · [Exteraless · FeedBackfillCoordinator.java L121–140](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/feed/FeedBackfillCoordinator.java#L121-L140)

<a id="d02"></a>

### D02 · Восстановление после сбоя плагинов

**P1 · M** · После [A01](#a01)

Есть ручной безопасный режим и отключение отдельного расширения после ошибок. Падение процесса во время запуска может произойти до записи ошибки плагина.

**Что сделать**

До загрузки расширений записывать начало стадии в Rust. После устойчивого запуска или штатного выхода снимать отметку. После серии незавершённых стартов предлагать запуск без расширений и поочерёдное включение.

**Приёмка**

Два прерванных тестовых запуска на стадии плагинов дают доступ к настройкам без исполнения стороннего кода. Обычное закрытие счётчик не повышает. Конфигурация, разрешения и данные остаются на месте. Два старта — предлагаемый порог для пробы. Исключить штатное обновление, второе окно и отказ входа.

В проекте · [plugins.rs L627–647](../src-tauri/src/plugins.rs#L627-L647) · [plugins.rs L871–891](../src-tauri/src/plugins.rs#L871-L891) · [engine.svelte.ts L439–465](../src/lib/plugins/engine.svelte.ts#L439-L465)

Ориентиры · [Exteraless · PluginsController.java L139–165](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/plugins/PluginsController.java#L139-L165) · [Exteraless · PluginsWatchdog.java L577–620](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/plugins/PluginsWatchdog.java#L577-L620) · [Exteraless · PluginsWatchdog.java L838–853](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/plugins/PluginsWatchdog.java#L838-L853)

<a id="d03"></a>

### D03 · Правильный журнал решений плагинов

**P1 · S** · Можно начать отдельно

В изолированном тесте «Разрешено один раз» выполняет действие, но получает `deny` и попадает в «Отказы/сбои». Ошибка относится к отображению решения.

**Что сделать**

Развести тип события и решение. Явно записывать разрешение, отказ и ошибку. Строить фильтр по результату, объединять повторы в ограниченном журнале в памяти. Не записывать содержимое чатов.

**Приёмка**

Разовое разрешение отсутствует в отказах. Запрет не выполняет действие. Сотня одинаковых событий даёт одну запись со счётчиком 100, разные плагины и аккаунты не смешиваются. Исправление классификации можно выполнить отдельно до изменения представления журнала.

В проекте · [engine.svelte.ts L248–269](../src/lib/plugins/engine.svelte.ts#L248-L269) · [engine.svelte.ts L1031–1064](../src/lib/plugins/engine.svelte.ts#L1031-L1064) · [PluginsModal.svelte L722–745](../src/lib/PluginsModal.svelte#L722-L745)

Ориентиры · [Exteraless · PluginAuditJournal.java L75–106](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/plugins/PluginAuditJournal.java#L75-L106) · [Exteraless · PluginAuditJournal.java L123–142](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/plugins/PluginAuditJournal.java#L123-L142)

<a id="d04"></a>

### D04 · Поиск и ссылки на конкретную настройку

**P2 · M** · Можно начать отдельно

Поиск уже умеет искать элементы интерфейса. Копируемая ссылка указывает на раздел. В Exteraless ключ параметра задаёт конкретную строку.

**Что сделать**

Описать каталог стабильных ключей, названий и синонимов. Подключить поиск и разрешённые ссылки к общей навигации. Раскрывать секцию и фокусировать строку с клавиатуры.

**Приёмка**

Старая ссылка открывает вкладку. Новая выделяет нужную настройку и не меняет её значения. Неизвестный ключ безопасно возвращает к разделу. Работают синонимы и клавиша Escape. Заложить отдельный ключ перевода для D08, не делать адресом строки её видимый текст.

В проекте · [settingsSearch.ts L66–100](../src/lib/settingsSearch.ts#L66-L100) · [settingsDeeplink.ts L3–20](../src/lib/settingsDeeplink.ts#L3-L20) · [SettingsModal.svelte L2021–2027](../src/lib/SettingsModal.svelte#L2021-L2027)

Ориентиры · [Exteraless · SettingsHelper.java L712–727](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/tw/nekomimi/nekogram/helpers/SettingsHelper.java#L712-L727) · [Exteraless · SettingsHelper.java L748–764](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/tw/nekomimi/nekogram/helpers/SettingsHelper.java#L748-L764)

<a id="d05"></a>

### D05 · Распознавание голосовых без сети

**P2 · L** · После [R04](#r04), [A01](#a01)

Для транскрибации и диктовки нужен Groq. В Exteraless есть локальный движок, декодер и отдельный менеджер моделей.

**Что сделать**

Выделить интерфейс провайдера в Rust. Испытать локальную модель для Windows, отдельно проверить размер, лицензию, точность русской речи и потребление памяти. Загружать модель только по выбору пользователя, поддержать отмену и удаление.

**Приёмка**

Уже скачанное разрешённое аудио распознаётся без сети и внешнего ключа. При ошибке внешняя передача не начинается. После простоя освобождается память. Диктовка не стирает новый текст при смене чата. Выбрать движок по одинаковому набору собственных тестовых записей. Проверить ограничения обработки до включения.

В проекте · [Chat.svelte L1722–1756](../src/views/Chat.svelte#L1722-L1756) · [Chat.svelte L3311–3344](../src/views/Chat.svelte#L3311-L3344) · [transcribe.rs L383–398](../src-tauri/src/transcribe.rs#L383-L398)

Ориентиры · [Exteraless · VoskTranscriber.java L174–231](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/speech/VoskTranscriber.java#L174-L231) · [Exteraless · VoskManager.java L83–129](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/speech/VoskManager.java#L83-L129) · [Exteraless · AudioPcmDecoder.java L18–35](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/speech/AudioPcmDecoder.java#L18-L35)

<a id="d06"></a>

### D06 · Память аватаров и превью

**P1 · M** · После [A01](#a01)

Кэш аватаров ограничен 128 записями, действует лимит четырёх одновременных декодирований. Число объектов не отражает их объём после декодирования.

**Что сделать**

Сравнить исходный вариант с ограничением декодированных байтов при неизменных четырёх декодированиях. Освобождать только объекты с нулём ссылок. Затем отдельно изучить параллелизм и при доказанном выигрыше распространить подход на превью.

**Приёмка**

Три одинаковых прохода по 200 изображениям при масштабе 100 и 200%. Видимые картинки не пропадают. Память всего дерева процессов стабилизируется, повторное открытие не замедляется сверх согласованного допуска. Оценка ширина × высота × 4 приближённая. Проверять фактическую память процессов. Не переносить лимит Slint на WebView2, не затрагивать диск и архив.

В проекте · [ipc.ts L2681–2708](../src/lib/ipc.ts#L2681-L2708) · [ipc.ts L2728–2744](../src/lib/ipc.ts#L2728-L2744) · [ipc.ts L2958–2980](../src/lib/ipc.ts#L2958-L2980) · [MessageImage.svelte L371–402](../src/lib/MessageImage.svelte#L371-L402)

Ориентиры · [Oxigram · pictures.rs L23–25](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/pictures.rs#L23-L25) · [Oxigram · pictures.rs L49–83](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/pictures.rs#L49-L83) · [Oxigram · pictures.rs L469–506](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/pictures.rs#L469-L506)

<a id="d07"></a>

### D07 · Очередь музыки и синхронные тексты

**P2 · M** · После [A03](#a03)

Есть общий владелец звука, автопереход у музыки профиля и запрос текста по клику. Плеер чата привязан к экрану, а обычный текст имеет приоритет над синхронным.

**Что сделать**

Перенести очередь выше видимой строки. Добавить предыдущий и следующий трек, повтор и возврат к сообщению. Вторым шагом разобрать LRC с временными метками и включить переход по строке, оставить обычный текст при отсутствии меток.

**Приёмка**

Прокрутка и смена чата не останавливают выбранный трек внутри аккаунта. Две панели не воспроизводят две песни. Смена слота останавливает старую очередь. Перемотка и смена трека не показывают чужую строку. Применить R04 к передаче названия трека и исполнителя. Запрашивать текст только по действию пользователя. Обработать удаление текущего трека.

В проекте · [chatPlayback.ts L1–21](../src/lib/chatPlayback.ts#L1-L21) · [profilePlayer.svelte.ts L114–119](../src/lib/profilePlayer.svelte.ts#L114-L119) · [Chat.svelte L3238–3259](../src/views/Chat.svelte#L3238-L3259) · [FullAudioPlayerModal.svelte L176–221](../src/lib/FullAudioPlayerModal.svelte#L176-L221)

Ориентиры · [Oxigram · audio.rs L995–1016](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/audio.rs#L995-L1016) · [Oxigram · audio.rs L1210–1232](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/audio.rs#L1210-L1232) · [Exteraless · Lyrics.java L257–345](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/player/Lyrics.java#L257-L345) · [Exteraless · LyricsView.java L251–275](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/app/exteraless/player/LyricsView.java#L251-L275)

<a id="d08"></a>

### D08 · Полный интерфейс на русском и английском

**P2 · L** · После [D04](#d04)

Определение локали уже есть, часть строк встроена в Svelte и Rust. Oxigram проверяет непустые переводы и формы числительных. Проверка совпадения параметров — предлагаемое дополнение.

**Что сделать**

Вынести строки входа, чата, меню, ошибок, трея и уведомлений в каталоги. Проверять полноту ключей и параметров при сборке. Добавить правила форм числительных и даты, учесть доступные имена элементов.

**Приёмка**

Проверить 1, 2, 5, 11 и 21. Нет сырых ключей или обрезанных кнопок при 200%. Ключи поиска настроек одинаковы для обеих локалей. Два языка — предлагаемый старт. Важнее цельность одного сценария, чем большое число частичных переводов.

В проекте · [welcomeGreeting.ts L295–296](../src/lib/welcomeGreeting.ts#L295-L296) · [commands.rs L741–754](../src-tauri/src/commands.rs#L741-L754) · [Chat.svelte L4134–4143](../src/views/Chat.svelte#L4134-L4143)

Ориентиры · [Oxigram · i18n.rs L122–169](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/i18n.rs#L122-L169) · [Oxigram · i18n.rs L302–334](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/native/src/i18n.rs#L302-L334) · [Oxigram · i18n.rs L19–54](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/core/src/i18n.rs#L19-L54)

<a id="d09"></a>

### D09 · Локальные имена чатов

**P3 · S** · После [C01](#c01)

Заголовок диалога формируется из полученного имени. В Exteraless локальное переименование отделено от данных Telegram.

**Что сделать**

Разрешить «Назвать для себя» по паре аккаунт и диалог. Учитывать оба имени в поиске, показывать реальное имя и username в профиле и при выборе получателя. Добавить сброс.

**Приёмка**

Название не уходит на сервер и не видно из другого аккаунта. После сброса вернулось актуальное имя. У двух получателей с одним псевдонимом остаются различимые подписи. Согласовать с режимом стримера и исключить утечку локального имени через системные уведомления.

В проекте · [ipc.ts L885–891](../src/lib/ipc.ts#L885-L891) · [DialogList.svelte L676–691](../src/views/DialogList.svelte#L676-L691)

Ориентиры · [Exteraless · LocalNameHelper.java L17–43](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/tw/nekomimi/nekogram/helpers/LocalNameHelper.java#L17-L43) · [Exteraless · ChatEditActivity.java L2864–2905](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/TMessagesProj/src/main/java/org/telegram/ui/ChatEditActivity.java#L2864-L2905)

## X · Отдельные исследования

<a id="x01"></a>

### X01 · Голосовые и видеозвонки

**P1 · X** · После [R01](#r01), [A01](#a01)

Голосовые сообщения и служебные строки о звонках уже есть. Для двустороннего разговора нужны управление звонком и медиадвижок. Совпадение методов TL не решает задачу передачи звука.

**Что сделать**

Сравнить совместимые варианты движка и их лицензии, поддержку Windows, размер и изоляцию от основного окна. Первый прототип ограничить входящим и исходящим аудиозвонком один на один. Видео, демонстрацию экрана и группы оценить отдельно.

**Приёмка**

На тестовых аккаунтах со штатным клиентом звук идёт в обе стороны. Проверены отказ микрофона, занятость, отмена, смена гарнитуры, потеря сети и завершение. После звонка микрофон освобождён, в простое нагрузка возвращается к измеренной базе. Если нет поддерживаемого движка с приемлемой лицензией или надёжного завершения, функцию оставить вне выпуска и явно указать ограничение.

В проекте · [service.rs L76–105](../src-tauri/src/service.rs#L76-L105) · [chats.rs L4131–4140](../src-tauri/src/chats.rs#L4131-L4140) · [VoiceRecorder.svelte L163–182](../src/lib/VoiceRecorder.svelte#L163-L182)

Ориентиры · [Telegram Desktop · calls_call.cpp L383–421](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/calls/calls_call.cpp#L383-L421) · [Telegram Desktop · calls_call.cpp L1306–1361](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/calls/calls_call.cpp#L1306-L1361) · [Telegram Desktop · calls_group_call.cpp L1564–1596](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/calls/group/calls_group_call.cpp#L1564-L1596)

<a id="x02"></a>

### X02 · Mini Apps в изолированном окне

**P2 · X** · После [B02](#b02)

Сейчас `webApp` обрабатывается как URL. Встроенному приложению нужны отдельный жизненный цикл и чёткая граница полномочий.

**Что сделать**

Проверить на тестовом боте запуск через серверный запрос, продление и закрытие. Для внешнего содержимого выделить окно без привилегированных команд клиента, ограничить разрешения и разделить данные аккаунтов. Предусмотреть понятный выход при неподдерживаемом сценарии.

**Приёмка**

Закрытие, выход или смена аккаунта прекращают работу. Страница не имеет доступа к локальной переписке и файловым командам. Запросы камеры, контакта или геопозиции требуют отдельного действия. Для запуска из веб-кнопки достаточно B02. Для возврата в inline-режим понадобится C06. Проверить закрытие по истечении срока запуска.

В проекте · [Chat.svelte L4125–4130](../src/views/Chat.svelte#L4125-L4130) · [InlineKeyboard.svelte L34–44](../src/lib/InlineKeyboard.svelte#L34-L44) · [commands.rs L37–50](../src-tauri/src/commands.rs#L37-L50)

Ориентиры · [Telegram Desktop · bot_attach_web_view.cpp L1223–1264](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/inline_bots/bot_attach_web_view.cpp#L1223-L1264)

<a id="x03"></a>

### X03 · Дополнительные платежи и платный контент

**P3 · X** · После [R01](#r01), [B03](#b03)

Для подписанных подарков уже запрашивается форма и выполняется `SendStarsForm`. Проверка существующего пути входит в R05. Поддержка других счетов и платных сообщений требует отдельной оценки.

**Что сделать**

Начать с инвентаризации входящих счетов и платных сообщений. Реализовать понятное отображение ограничений. Оценить изолированный тестовый поток с ценой, получателем, подтверждением и сверкой результата. Публичное включение рассматривать отдельно.

**Приёмка**

На имитаторе отмена не проводит операцию. Повтор одного ответа и разрыв связи не дают повторного списания. Неопределённый статус проверяется на сервере без автоматического повтора оплаты. Не обещать поддержку платежей по наличию кнопки или модели данных. Для тестов использовать только имитатор либо предусмотренную тестовую среду.

В проекте · [SignedGiftModal.svelte L116–142](../src/lib/SignedGiftModal.svelte#L116-L142) · [lib.rs L488–489](../src-tauri/src/lib.rs#L488-L489) · [signed_gifts.rs L225–258](../src-tauri/src/signed_gifts.rs#L225-L258) · [chats.rs L966–980](../src-tauri/src/chats.rs#L966-L980)

Ориентиры · [Telegram Desktop · payments_form.cpp L464–501](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/payments/payments_form.cpp#L464-L501) · [Telegram Desktop · star_gift_box.cpp L1223–1254](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/boxes/star_gift_box.cpp#L1223-L1254)
