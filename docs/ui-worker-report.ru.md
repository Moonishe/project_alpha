# project_alpha · Отчёт о выполнении плана исправлений интерфейса (W00–W09)

Отчёт подготовлен по итогам выполнения всех пакетов плана `docs/ui-worker-plan.ru.md` с сохранением всех 40 предсуществующих незакоммиченных изменений в рабочем дереве. Все примеры и ссылки обезличены — реальные пользовательские сессии, имена, ID, переписки и персональные пути не использовались.

---

## 1. Итог и статус приёмки

- **Вердикт:** **`CONDITIONAL GO`** — **Этап 1 + все замечания повторной проверки `ui-recheck-2026-12-19.ru.md` (G1–G6, U1–U2, V1) и 3 финальных доработки на стыках закрыты в коде, автотестах и Rust IPC**; финальная приёмка этапа требует нативной проверки WebView2 и живых многоаккаунтных сценариев.
  - **Что подтверждено:** все автоматические проверки TS/Svelte/DOM (`324/324` файлов, `3503/3503` тестов, включая **17/17** независимых регрессионных тестов Role Q в `uiRecheck20261219.dom.test.ts`), Rust unit-тесты (`50/50` `grammers-mtproto` + `1381/1381` `project_alpha`, `1` ignored), сборка фронтенда (`vite build`, `543` модуля), атомарные Rust IPC `patch_account_privacy` и `patch_global_privacy` (`129` merged bindings), а также Playwright-проверка **V1** по **18/18** комбинациям ширины и масштаба (`320, 360, 420, 479, 480, 540px × 100%, 125%, 150%`, `overflowX: false`) на обезличенном `demo/`.
  - **Что НЕ подтверждено до финальной приёмки:** свежая нативная сборка `project_alpha.exe` в WebView2 + трассировка ETW на изолированном профиле, живые многоаккаунтные MTProto-сценарии из `AGENTS.md`, качественное тестирование на `3–5` реальных пользователях, а также отдельные задачи Этапа B по жестам (`B1`/`B2`/`B4` — смахивание в архив и перенос в папки).
- **Цель плана достигнута в коде:** пользователь без инструкции видит действующий статус Ghost Mode и его область действия («По умолчанию» или «Для этого аккаунта»), отдельные настройки уведомлений и сохранения данных, понятные действия и стабильное поведение при смене чата, вкладки или размера окна.
- **Дополнительные проходы исправлений:** после первичного завершения W00–W09 устранены **4 дефекта на стыках компонентов** (два P1 и два P2) и полностью закрыта **повторная проверка `docs/ui-recheck-2026-12-19.ru.md` (G1–G6, U1–U2, V1 + независимый сьют Role Q)**.
- **Сохранность чужих правок:** все 40 предсуществующих незакоммиченных файлов (включая curtain/passcode-защиту в `src/views/Main.svelte`, `prefers-reduced-motion` в `src/lib/SettingsModal.svelte` и `aria-label="Истории"` в `src/views/DialogList.svelte`) сохранены полностью. В Rust IPC добавлены только две точечные атомарные команды (`patch_account_privacy` и `patch_global_privacy`); структура `settings.json` не менялась.

---

## 2. W00 · Исходное состояние и среда

- **Ветка:** `feature/voice-accounts-ayumode`
- **Базовый HEAD:** `d7a3661571d38b4ad4809bb5dcee54bbde13a2de`
- **Среда:** Windows 11 Pro (`10.0.26300`), RTX 3070 Ti Laptop GPU, `2560×1600 @ 120 Гц`, DPI `144` (`150%`), рабочая область `1707×1019` (тёмная тема, `MinAnimate=1`), Node `v24.22.0`, npm `11.19.1`, rustc/cargo `1.100.0`.
- **Стартовые артефакты:** `src-tauri/target/release/project_alpha.exe` и `debug/project_alpha.exe` старше текущего рабочего дерева (на момент W00 не запускались).
- **Стартовый прогон проверок (baseline):**
  - `npm run check` → `EXIT=0` (`127` bindings, `0` ошибок / `0` предупреждений)
  - `npm test` → `EXIT=0` (`320/320` файлов, `3350/3350` тестов)
  - `cargo test --lib` → `EXIT=0` (`50/50` `grammers-mtproto`, `1374/1374` `project_alpha`, `1` ignored)
  - `git diff --check` → `EXIT=2` (предсуществующие пробелы в конце строк в `Main.svelte`, `wallpaperUpload.dom.test.ts`, `SettingsModal.svelte`, `Chat.svelte`, `DialogList.svelte` + CRLF в `src-tauri/bindings/*.ts` после `ts-rs`).
- **Визуальные дефекты, подтверждённые на 14 обезличенных базовых скриншотах (`demo/`, Chromium headless, `420×480` / `960×680` / `1707×1019`, dark/light):**
  1. **W01:** При выключенных всех флагах тройки и Stories заголовок Ghost Mode показывал `Активен`, главный переключатель был включён, а чип `Обычный` — подсвечен.
  2. **W02:** В верхней панели настроек оставалась кнопка `Aa Подписи`.
  3. **W04:** На стартовом экране иконка «Быстрый переход» была почти невидима (особенно в светлой теме); в меню выводился открытый числовой `ID`, пункт `Ещё`, иконка темы без текстового действия и двойной символ `α` в футере.
  4. **W05:** В боковой панели папок счётчик `1` перекрывал угол иконки, длинные подписи обрезались в одну строку, под закреплённым чатом не было разделителя, строка «Архив» занимала полную высоту чата.

---

## 3. Что сделано по пакетам (W01–W06)

### W01 · Однозначный Ghost Mode (P0)
- **Новый чистый модуль:** `src/lib/ghostModeState.ts` (ноль зависимостей от Svelte/DOM/Tauri) + `src/lib/__tests__/ghostModeState.test.ts` (**32 теста**).
- **Контракт состояния (передан W04):**
  - `isValidPrivacySlot(slot)` — точное зеркало Rust `tg.rs:1193` (`^[A-Za-z0-9_-]+$`), отклоняет пустые, небезопасные и не-ASCII слоты.
  - `computeGhostModeState(privacy, slot, opts)` — учитывает **только тройку** (`ghostRead`, `ghostTyping`, `ghostOnline`). Явное `false` в профиле аккаунта всегда важнее общего `true`. До загрузки возвращает `state: "loading"` (`«Проверяем…»`, действие отключено); при невалидном непустом слоте — `source: "invalid"` (`toggleAction: "none"`, без подстановки соседнего аккаунта).
  - Три состояния: `«Выключен»`, `«Частично · N из 3»` (с точным списком скрытого, например `«скрыты набор и онлайн»`), `«Включён»`.
  - `ariaPressed`: `false | "mixed" | true`; `toggleAction` совпадает с Rust `toggle_account_ghost` (если активна хотя бы одна опция — выключить все три, иначе включить).
  - Отдельно возвращает `exceptions` (`spoilerChatIds`, объединённый с `spoilerChatsBySlot`), `retention` (`markReadAfterSend`, `saveDeleted`, `saveTtl`, `cacheRemovedChats`) и `globalFeatures` (`ghostStories`, `ghostReadOnReply/React/Voice`, `shredBeforeDelete`, `theLookerEnabled`).
  - Единый источник правды для наборов приватности: `PRIVACY_PRESET_DEFS`, `computePrivacyPresetId` (возвращает `"custom"` / `«Свой»` при любом расхождении), `diffPrivacyPreset`, `getPresetWrites`, `diffResetToDefault`, `applyPresetToProfile`, `applyTripleToProfile`, `formatGhostToggleToast`.
- **UI и поведение (`src/lib/SettingsModal.svelte`, `src/lib/PrivacySecuritySection.svelte`):**
  - Реализован чистый макет шапки из плана: статус-строка, строка области действия, кнопка `«Настроить ›»` (скрывается, когда секция раскрыта), честный переключатель (`indeterminate` для частичного состояния), явные кнопки `«Выключить все три»` и `«Включить все три»`.
  - Выключение тройки больше **не сбрасывает** `markReadAfterSend`, `saveDeleted`, `saveTtl`, `cacheRemovedChats`, `spoilerChatIds`, `ghostStories`, `shredBeforeDelete` и `theLookerEnabled`.
  - Глобальные флаги вынесены в отдельный блок `«Для всех аккаунтов»`.
  - Вкладка редактора открывается на `«Этот аккаунт»`, если для слота есть свой профиль, иначе на `«По умолчанию»` с объяснением наследования. Смена вкладки сама ничего не записывает.
  - Возврат к наследованию в `PrivacySecuritySection.svelte` показывает явный предпросмотр изменений (`diffResetToDefault`) с указанием сохранения спойлер-исключений и кнопками «Отмена» / «Подтвердить возврат».
  - Блокировка повторной записи (`ghostActionBusy`), сброс устаревших ответов при смене `A → B` (`ghostActionSeq` + проверка `accountSlot`), перечитывание `api.getSettings()` при ошибке, отчёт о фактическом итоге при сбое посередине набора.
- **Тесты:** обновлены `src/lib/__tests__/settingsModal.dom.test.ts` (старый тест R28-1, закреплявший разрушительное выключение, заменён на проверку сохранения полей) и `src/lib/__tests__/privacySecurity.dom.test.ts` (плюс проверка loading и reset preview).

### W02 · Настройки, поиск, навигация и `scrollTop` (P1)
- Сохранены **все 6 канонических ключей `SettingsTab`** (`privacy`, `appearance`, `interface`, `tools`, `memory`, `account`), обе схемы ссылок (`project-alpha://settings/<tab>` и `kyus://settings/<tab>`), резервные копии и ключи хранения.
- **Карта разделов и поиска:**

| Ключ | Вкладка | Разделы | Добавленные поисковые слова |
|---|---|---|---|
| `privacy` | Приватность | Ghost Mode; **Сохранение и удаление** (отдельная карточка, предупреждение видно **до** переключателей даже при выключенных описаниях); **Безопасность · PIN и блокировка**; Защита от угроз | `невидимка`, `призрак`, `галочки`, `прочтение`, `сохранение`, `удаление`, `анти-удаление`, `view-once`, `ttl`, `однократного просмотра`, `pin`, `блокировка` |
| `appearance` | Оформление | Стекло и палитра, иконки, движение, тайпинг | существующие |
| `interface` | Интерфейс и папки | **Уведомления и звуки** (вынесены из Ghost Mode); **Папки и список диалогов** (+ кнопка **«Сбросить ширину списка чатов»**); сообщения, кружки, контекстное меню, жесты | `уведомления`, `звук`, `мелодия`, `колокольчик`, `папки`, `ширина`, `сбросить`, `список`, `колонка`, `разделитель` |
| `tools` | Инструменты | Отправка, перевод, медиа, утилиты/плагины, **Дополнительные функции** (**TheLooker** вынесен из Ghost Mode с явной пометкой области) | `дополнительные функции`, `наблюдатель`, `thelooker` |
| `memory` | Память и сеть | Хранилище, сеть, автозапуск, медиа | существующие |
| `account` | Аккаунт и устройство | Аккаунт и **О приложении** (`data-testid="about-installed-build"` — точная сборка и канал отдельно от обновлений и подмены устройства); подмена устройства; резервные копии | существующие |

- `«Подписи»` → `«Описания»` в верхней панели; понятные формулировки `«Показывать прочтение после ответа»` и `«Сохранять фото и видео однократного просмотра»`.
- Сетка в две колонки переключена на ширину содержимого через `@container settings-stage (max-width: 639.98px)` (вместо 440px).
- Добавлено сохранение `scrollTop` по каждой вкладке в пределах открытия окна и возврат к `preSearchScrollTop` при очистке поиска (с ограничением по `scrollHeight`).
- Прокинут опциональный проп `onresetwidth?: () => void` (стыковка с W04/W05).
- Добавлен комплексный тест W02 в `src/lib/__tests__/settingsModal.dom.test.ts` (70/70 тестов зелёные).

### W03 · Читаемость, контраст и общие токены (P1)
- **Файлы:** `src/app.css` (Layer-1 hex-токены, `themeSurfaces.test.ts`, наборы Alpha и Hellas не затронуты), новый `src/lib/__tests__/w03Tokens.test.ts` (**67 тестов**).
- **Измеренные и закреплённые тестами пороги:**
  - `--control-border` / `--control-border-hover`: **≥3,29:1** в тёмной теме (все 11 атмосфер) и **≥3,57:1** в светлой.
  - `--danger-border-strong` / `--warning-border-strong`: **≥3:1** в обеих темах.
  - `--focus-ring`: **≥3:1** (`6,03–9,27:1`) для всех 6 стандартных и 6 экстремальных пользовательских акцентов.
  - `--readable-surface-bg` (`rgb(20 27 38 / 94%)` dark / `rgb(255 255 255 / 94%)` light): **≥5,61:1** для `--text-dim` и **≥13,14:1** для `--text` даже поверх крайних `#000`/`#fff` обоев.
  - Исправлен пол шрифта `.ghost-subhead` (`10,5px` → `var(--fs-xs)`, минимум `12px`); `--ctrl-h` / `--ctrl-h-sm` привязаны к `--ui-scale`; `.os-range` поднят до `var(--hit-min)` (`32px`); `.btn-quiet` получил `min-width: var(--hit-min)`.
- **Таблица опубликованных общих токенов и классов:**

| Токен / класс | Назначение |
|---|---|
| `--fs-xs` / `--fs-sm` / `--fs-body` / `--fs-md` / `--fs-lg` / `--fs-heading` / `--fs-xl` | Масштабируемая типографика с минимумом `12px` (`12 / 13 / 14 / 15 / 17 / 17 / 20px` при 100%) |
| `--icon-sm` / `--icon-md` / `--icon-lg` | `16px` / `18px` / `20px` |
| `--gap-group` / `--gap-section` | `10px` внутри группы / `20px` между секциями |
| `--hit-min` / `--hit-touch` | `max(32px, 32px * --ui-scale)` / `max(44px, 44px * --ui-scale)` |
| `--control-border` / `--control-border-hover` | Контрастные границы управления ≥3:1 |
| `--readable-surface-bg` / `.ui-readable-backing` | Плотная подложка для карточек поверх стекла/обоев |
| `.ui-status` + `.ui-status-dot` | Неинтерактивный статус с различимой формой точки (без фокуса) |
| `.ui-action` (`--primary`, `--secondary`, `--quiet`, `--danger`, `[aria-busy="true"]`) | Кнопка-глагол ≥32×32px (44×44px на `pointer: coarse`), hover + `--focus-ring`, pending/disabled |
| `.ui-choice` | Выбор с акцентным фоном и дополнительной полосой `inset 3px 0 0 var(--accent)` |
| `.ui-note` (`--inline`, `--warning`) | Вторичное пояснение без рамки (`max-width: 68ch`), доступное без hover |
| `.ui-danger-zone` / `.ui-danger-title` / `.ui-danger-note` / `.ui-danger-actions` | Отдельная зона опасных операций с явными последствиями |

### W04 · Старт, меню, быстрые действия и подключение W01 (P1)
- **Файлы:** `src/views/Main.svelte`, `src/views/DialogList.svelte` (интеграция W01), обновлённые тесты `mainProfileId.dom.test.ts`, `wave8UiUpgrade.dom.test.ts`, `mainDrawerMenuEscape.dom.test.ts`, `DialogList.dom.test.ts`.
- **Подключение W01:** `DialogList.svelte` переведён на `computeGhostModeState(privacy, slot)` (`aria-pressed="mixed"` для частичного состояния, блокировка на загрузке/невалидном слоте, точный `title`/`aria-label`); `Main.svelte` (`quickToggleGhostForActive`) не падает обратно на глобальный `ghostRead` при отсутствии/невалидности слота, использует `formatGhostToggleToast(next)` и синхронизирует трей через `computeGhostModeState`.
- **Приветствие без `Привет, □□`:** добавлена функция `startGreeting(me, isStreamerActive())` (фильтр защитных замен и невидимых символов `/[^?\uFFFD\u25A1\u25A0\p{M}\p{Z}\p{C}\s]/u`): пустое имя → `«Добро пожаловать!»`, имя из `□□` при наличии `@username` → `«Привет, @handle»`, обычный Unicode/эмодзи сохраняется, при включённом режиме стримера → `«Выберите чат»` (логин никогда не утекает).
- **Контраст «Быстрого перехода»:** корневой причиной оказался SVG-градиент `stroke: url("#c4")`, перекрывавший `color: var(--accent)`. Установлен `tone="solid"` на иконках стартовой карточки (`command`, `bookmark`, `settings`, `chevron-right`), применены `--readable-surface-bg` и `--control-border`.
- **Левое меню:** сырой `ID` скрыт за явной кнопкой `«Копировать ID»`; переключатель темы получил явное текстовое действие `«Включить светлую тему»` / `«Включить тёмную тему»`; `«Ещё»` переименован в `«Дополнительные функции»`; убран дублирующийся символ `α` в футере (`project_alpha {formatDisplayVersion(version)}`); добавлен акцентный индикатор `inset 3px 0 0 var(--accent)` на `.account.active`.
- **Разделители (передача W05):** для **всех 3 разделителей** (список, split-view, dock) сохраняются значения до перетаскивания, а `pointercancel` и `Escape` отменяют drag без сохранения ширины и с отменой rAF; ручка `.grip::after` видна при hover/focus; прокинут `onresetwidth={resetWidth}` в `SettingsModal`.

### W05 · Чаты, папки, ширина колонок (P1)
- **Файлы:** `src/views/DialogList.svelte`, `src/lib/__tests__/paneLayout.test.ts`, `src/views/DialogList.dom.test.ts`. `src/lib/paneLayout.ts` проверен (`MAX_W = 1200`, не режет сохранённую ширину до 440px, временно сужает при уменьшении окна и восстанавливает при расширении) — правки не понадобились.
- **Строки и иерархия:** выделены `.meta-top` (галочки + дата) и `.meta-bottom` (реакция, закрепление, точка непрочитанного голосового, счётчик); добавлен `font-variant-numeric: tabular-nums` на `.date`, `.unread`, `.tab-badge`; `.draft` отделён цветом и весом от `.typing`/`.you`.
- **Закреплённые и архив:** добавлен единичный тонкий разделитель после последней закреплённой строки (`lastPinnedId`, без лишнего виртуального элемента и без смены `rowHeight`); строка «Архив» сделана компактной (~48px, убран мёртвый CSS `.archive-icon`).
- **Папки:** в боковой панели `.folders.side .tab` переведена на CSS Grid — счётчик занимает отдельную неперекрывающуюся ячейку; подписи поддерживают 2 строки с переносом `overflow-wrap: break-word` и многоточием (без висячих одиночных букв вроде `«Нейронк\nи»`); верхние вкладки выровнены до `min-height: 32px` с `formatBadgeCount` (`999+`), `folderAriaLabel` и затуханием перед шевроном прокрутки; кнопка шестерёнки увеличена до `32×32px` и получила `:focus-visible`.
- **Якорь прокрутки:** `$effect.pre` сохраняет видимый верхний диалог при изменении `rowHeight` (масштаб текста / плотность списка).

### W06 · Движение и обратная связь (P2)
- **Файлы:** `src/views/profileMotion.ts`, `src/views/profileMotion.dom.test.ts`, `src/lib/ContextMenu.svelte`, `src/views/DialogList.svelte`, `src/lib/SettingsModal.svelte`, `src/app.css`, новый `src/lib/__tests__/w06Motion.test.ts` (**5 тестов**).
- Ноль `transition: all` в проекте, ноль постоянного `will-change` на каждой строке, сохранена защита `.layout.resizing { transition: none; }`.

| Сценарий | До | После |
|---|---|---|
| Наведение/выбор чата (`DialogList.svelte`) | `180ms ease` (без масштаба) | `120ms * --anim-speed-scale`, `--ease-ui`, reduced-motion opt-out |
| Индикатор и иконки папок (`DialogList.svelte`) | `.folder-pill` `180/200ms`, `.tab-ico` `220ms` | `180ms` с `--anim-speed-scale` + обратимый spring |
| Меню аккаунта (`profileMotion.ts`) | `enter: 260, exit: 160, scale: 0.98, -10px` | `enter: 200, exit: 150, scale: 0.985, -6px` |
| Окно настроек (`SettingsModal.svelte`) | `220ms`, `translateY(10px) scale(0.975)`, без `scrollbar-gutter` | `200ms`, `translateY(6px) scale(0.98)`, `scrollbar-gutter: stable` |
| Переход категорий (`SettingsModal.svelte`) | `200ms`, сдвиг `12px`/`16px` | `120ms`, сдвиг `4px` по обеим осям, защита `tabSwitchSeq` |
| Раскрытие секций (`SettingsModal.svelte`) | `240ms / 200ms` (без масштаба) | `180ms / 150ms` с `--anim-speed-scale` |
| Переключатель и контролы (`src/app.css`) | `.os-switch` `210ms`, хардкоды `140/150/180ms` | `.os-switch` `160ms`, бегунок `180ms`, выравнивание по `--dur-ui`/`--ease-ui` |
| Контекстное меню (`ContextMenu.svelte`) | `155ms`, `scale(0.968)` | `95ms`, `scale(0.98)`, мгновенное закрытие без потери первого клика |

---

## 4. Улучшения сверх исходного плана

1. **Отмена drag на всех 3 разделителях вместо одного** — помимо бокового разделителя, `pointercancel` и `Escape` с откатом ширины и отменой rAF добавлены для split-view и dock-разделителей.
2. **Доступность для высокого контраста и сенсорных экранов** — в `src/app.css` добавлены `@media (forced-colors: active)` (`Highlight`/`CanvasText`) и `@media (pointer: coarse)` (`44×44px`).
3. **Усиленная подложка `--readable-surface-bg`** — гарантирует читаемость текста ≥5,6:1 / ≥13,1:1 даже поверх экстремальных `#000`/`#fff` пользовательских обоев.
4. **Защита от гонок вкладок и `scrollTop` при поиске** — `tabSwitchSeq` в `SettingsModal.svelte` предотвращает застревание `enteringTab` при быстрых переходах `A → B → A` и `reduced-motion`.
5. **Предпросмотр возврата к наследованию** (`diffResetToDefault` в `PrivacySecuritySection.svelte`) с подтверждением и сохранением спойлер-чатов.
6. **Расширенное покрытие полного прогона W09:** обнаружены и исправлены регрессия W07 в `src/lib/ComposerMarkdownOverlay.dom.test.ts` (восстановлен resync метрик при смене `$currentTheme` без `MutationObserver`) и 2 устаревших селектора в `src/views/__tests__/mainSaver.dom.test.ts`.
7. **2 визуальных улучшения папок по итогам W08:** исправлен висячий перенос `«Нейронк\nи»` (`overflow-wrap: break-word`) и усилено затухание текста перед правым шевроном верхних вкладок папок.
8. **3 точечных P2-исправления по итогам аудита Claude Opus 5.5** (см. раздел 7).

---

## 5. W07 · Плавность и замеры производительности

> **Методика и честное ограничение:** замеры выполнены на `demo/?perf=5000` (`1707×1019`, `DPR=1`, dark, 1 прогрев + 5 повторов) в headless Chromium. Интервал `requestAnimationFrame` указан как **индикатор задержки кадров**, а не как реальный GPU present FPS нативного WebView2 / ETW. Колонка GPU снята с `--use-gl=angle --use-angle=d3d11 --enable-gpu-rasterization` (ближе всего к композитору WebView2).

**5 оставленных точечных исправлений W07 (без изменений визуального дизайна, кэшей и политики anti-delete):**
1. `src/lib/ComposerMarkdownOverlay.svelte` — коалесинг `ResizeObserver` `syncMetrics` через rAF, кэш неизменённых метрик, убран двойной sync на монтировании (при сохранении реакции на смену `$currentTheme` после фикса #54).
2. `src/lib/liquidGlass/overscroll.ts` — устранён read-after-write layout thrash в `bindScroller` (`scrollTop` читается до записи `overscrollBehaviorY`), ранние выходы вынесены перед чтением `scrollTop`, переиспользуется `readMaxScroll()`.
3. `src/views/Main.svelte` — rAF-коалесинг `splitDragMove` и `dockDragMove` (со сбросом на `*DragEnd` и отменой на `*DragCancel` и `onDestroy`).
4. `src/lib/desktopAppearance.ts` — пропуск `getComputedStyle(root)`, если inline `--accent` уже задан.
5. `src/lib/settings.svelte.ts` — отложенное чтение `lastAppliedChatBg` через rAF в `applyVisualSettings()` вместо синхронного пересчёта стилей всего документа.

| Сценарий (5 повторов) | ДО (med [разброс] / p95 [разброс] / >33.4мс / LT (max) / IVR) | ПОСЛЕ default headless | GPU (ANGLE-D3D11) | Причина и решение |
|---|---|---|---|---|
| `list_scroll_5000` | `16.7 [16.7,16.7]` / `16.8 [16.7,16.8]` / `0%` / `0` / `16.0` | `16.7 [16.7,16.7]` / **`16.7 [16.7,16.8]`** / `0%` / `0` / `15.6` | `16.7` / `16.7` / `0%` / `0` / `15.4` | Виртуализация уже быстрая; регрессии нет |
| `chat_scroll` | `33.4 [33.4,33.4]` / `50.1 [50.0,50.1]` / `54.7%` / `0` / `7.5` | **`16.7 [16.7,16.7]`** / **`33.4 [33.3,33.4]`** / **`7.5%`** / `0` / `13.3` | **`16.7` / `16.7` / `0%` / `0` / `12.2`** | Read/write thrash в `overscroll.ts` + software blur 6 слоёв `backdrop-filter`; на D3D11 — 0% пропусков |
| `splitter_drag_x5` | `83.4 [83.3,83.4]` / `116.7 [116.7,133.3]` / `96.8%` / `253 (126)` / `11.7` | **`33.4 [33.4,33.4]`** / **`66.6 [50.1,66.7]`** / **`52.2%`** / **`19 (58)`** / `15.4` | **`16.7` / `16.8` / `0%` / `0` / `13.3`** | rAF-коалесинг `split`/`dock` + `ComposerMarkdownOverlay`; software Skia `DisplayItemList::Raster` исчезает на GPU (`0` long tasks) |
| `chat_switches_x10` | `33.3 [33.3,33.4]` / `133.3 [100.0,233.3]` / `41.9%` / `63 (241)` / `226.5` | **`16.7 [16.7,16.7]`** / **`50.0 [50.0,83.4]`** / **`15.3%`** / **`22 (127)`** / **`131.5`** | **`16.7` / `50.0` / `8.8%` / `27 (133)` / `136.2`** | Убраны 15% CPU (`overscroll`) и 5.4% CPU (`ComposerMarkdownOverlay`); остаток — `{#key}` перемонтирование `Chat` |
| `folder_switches_x10` | `16.7 [16.7,16.7]` / `33.3 [16.8,33.3]` / `0%` / `0` / `9.8` | `16.7 [16.7,16.7]` / **`16.8 [16.7,16.8]`** / `0%` / `0` / `11.0` | `16.7` / `16.7` / `0%` / `0` / `11.2` | Стабильно, p95 улучшен |
| `menu_open_close_x5` | `33.4 [33.3,33.4]` / `66.7 [66.6,83.4]` / `46.5%` / `7 (59)` / `42.0` | **`16.7 [16.7,16.8]`** / **`33.4 [33.4,33.4]`** / **`13.4%`** / **`0`** / **`21.5`** | **`16.7` / `16.8` / `0%` / `0` / `22.5`** | Устранены вынужденные пересчёты стилей; `0` long tasks |
| `profile_open_close_x5` | `16.7 [16.7,16.7]` / `16.8 [16.7,16.8]` / `0%` / `0` / `11.7` | `16.7 [16.7,16.7]` / `16.8 [16.7,16.8]` / `0%` / `0` / `13.3` | `16.7` / `16.8` / `0%` / `0` / `13.4` | Стабильно, `0%` пропусков |
| `theme_switch_real_ui` | `33.4 [33.3,50.0]` / `83.3 [83.3,83.4]` / `50.0%` / `8 (79)` / `42.0` | **`16.7 [16.7,33.3]`** / **`33.4 [33.3,50.1]`** / **`9.1%`** / **`0`** / **`34.7`** | **`16.7` / `16.8` / `0%` / `0` / `25.2`** | Убран `$currentTheme` layout thrash + отложен `lastAppliedChatBg`; `0` long tasks |

Ухудшений `p95 > 10%` ни по одному сценарию не зафиксировано. **7 из 8 сценариев** на D3D11 GPU достигли `16.7ms / 0% пропусков / 0 long tasks`.

---

## 6. W08 · Проверка сценариев, визуальное сравнение и экспертный проход

### Матрица из 9 сценариев
| № | Сценарий | Статус | Подтверждение |
|---|---|---|---|
| 1 | `A → B → A` с черновиком, входящим сообщением и медиа | **PASS** | `mainDraftSwitch` (`23/23`), `chatDraft` (`5/5`), `chatMedia` (`22/22`) |
| 2 | Длинная история, догрузка сверху, переход к непрочитанному | **PASS** | `chatOpen`/`chatPinReturn`/`chatScrollPerf` зелёные; `list_scroll_5000` `16.7ms / 0%` пропусков |
| 3 | Поиск сообщения → переход → выход (подсветка, позиция, фокус) | **PASS** | `chatSearchNavigation` (`3/3`); поиск `«галочки»` и послойный `Escape` проверены вживую |
| 4 | Ответ, редактирование, пересылка, отмена без потери черновика | **PASS** | `chatComposerMenu` (`20/20`), `chatDraft` (`5/5`), `mainDraftSwitch` (`23/23`) |
| 5 | Меню у 4 краёв, профиль поверх чата, вложенные окна | **PASS** | Живая проба `420×480` для всех 4 углов (`inViewport: true`); `overlayEscape` (`6/6`) |
| 6 | Фото, видео, альбом, голосовое + смена аккаунта | **PASS** | `chatMedia` (`22/22`), `mediaViewer` (`20/20`), `mediaSlotLifecycle` (`20/20`) |
| 7 | Разные профили A и B, поздний ответ, сбой сохранения (W01) | **PASS** | `ghostModeState` (`32/32`), `settingsModal.dom` (`70/70`), `privacySecurity` (`4/4`), `dialogListGhostRace` (`10/10`) |
| 8 | `420×480`, `960×680`, `1707×1019`, DPI `100/125/150/200%` | **PASS** | `docOverflow: false` на всех 4 пробах; `gearSize: [32, 32]`, единая высота верхних вкладок `[32, 32, 32, 32, 32]` |
| 9 | Тёмная, светлая и пользовательские темы + `prefers-reduced-motion: reduce` | **PASS** | Визуальная проверка 18 обезличенных ПОСЛЕ-скриншотов; проба `reduced-motion`: `animDur: "0s"`, `transDur: "0s"`; `w03Tokens` (`67/67`), `themeSurfaces` (`375/375`) |

### Визуально подтверждённые исправления (18 обезличенных ПОСЛЕ-скриншотов)
- **W01:** ложный статус `Активен` исчез (`Выключен · По умолчанию`, переключатель выкл.); раскрытая секция разделяет `ТРОЙКА GHOST MODE` и `ДЛЯ ВСЕХ АККАУНТОВ`.
- **W02:** `Aa Подписи` → `Aa Описания`; `Уведомления и звуки` в `Интерфейс и папки`; `Сохранение и удаление` и `Безопасность · PIN и блокировка` разделены.
- **W04:** иконка «Быстрый переход» чёткая в светлой и тёмной темах; сырой `ID` скрыт за `Копировать ID`; явное действие темы; `Дополнительные функции`; акцентная метка активного аккаунта; одиночный `α` в футере.
- **W05:** бейдж счётчика в боковой панели папок не перекрывает иконку; компактная строка «Архив»; разделитель под последним закреплённым чатом; ровные вкладки `32px` и шестерёнка `32×32px`.

### Экспертный проход по 5 пользовательским заданиям
> **Важно:** тестирование на `3–5` реальных незнакомых с проектом пользователях **не проводилось**; ниже зафиксирован экспертный проход по итоговому интерфейсу.

1. *Понять, увидит ли собеседник прочтение и действует ли это на второй аккаунт* — **PASS** (шапка Ghost Mode явно выводит статус и область действия; вкладки разделены).
2. *Скрыть набор текста только в одном аккаунте, не меняя сохранение* — **PASS** (вкладка `«Этот аккаунт»` отделяет тройку от блока сохранения; выключение тройки не затрагивает retention).
3. *Найти звук уведомлений и вернуться назад* — **PASS** (отдельная карточка `«Уведомления и звуки»` в `«Интерфейс и папки»`; `scrollTop` восстанавливается).
4. *Сбросить ширину списка и найти папку с длинным названием* — **PASS** (кнопка `«Сбросить ширину списка чатов»` в настройках + двойной клик по разделителю; полное имя папки в `title` и `aria-label`).
5. *Найти сообщение, начать ответ и вернуться в список с сохранением черновика* — **PASS** (`chatSearchNavigation` + `chatComposerMenu` + `mainDraftSwitch`).

---

## 7. Ключевой аудит Claude Opus 5.5 (High)

- **Вердикт:** **`GO`** (критических дефектов **P0/P1: 0**).
- **Подтверждённые инварианты в коде:** точное соответствие Rust `effective_profile`/`toggle_account_ghost` и `ghostModeState.ts`; приоритет явного `false` в профиле; неразрушающее выключение тройки; валидация слота по regex из `tg.rs:1193`; защита `ghostActionBusy` + `seq`/слот + перечитывание `api.getSettings()`; единый источник правды пресетов; сохранение fail-closed поведения `settings.rs` и предсуществующей защиты `surfaceLocked`/`maskGen` в `Main.svelte`; невозможность утечки `@username` в режиме стримера; чистая отмена всех 3 разделителей и `onDestroy` для rAF; неослабленные проверки в обновлённых тестах.

**Находки P2 и статус:**

| № | Файл | Суть замечания | Статус |
|---|---|---|---|
| 1 | `src/lib/liquidGlass/overscroll.ts` | Ранние выходы оставляли `lastScrollTop` устаревшим (риск ложного отскока после touch-жеста) | **Исправлено** (`lastScrollTop: number \| null`, сброс в `null` при неактивном режиме, обновление при `touchY`/`rawPull`) |
| 2 | `src/views/Main.svelte` | В `quickToggleGhostForActive` не было `ghostQuickBusy` — двойной клик отправлял 2 `toggle_account_ghost` | **Исправлено** (добавлен `ghostQuickBusy` в `try/finally` + проверка в `mainSaver.dom.test.ts`) |
| 3 | `src/lib/SettingsModal.svelte` | `«Включить все три»` на частичном профиле вызывал `setAccountPrivacy` без `field` (риск перезаписи конкурентного изменения retention) | **Исправлено** (последовательная запись только `false`-ключей с `field = key` для merge в Rust + тест в `settingsModal.dom.test.ts`) |
| 4 | `src/lib/ghostModeState.ts:241` | Пустой/`null` слот трактуется как `source: "global"` (безопасно для экрана настроек без аккаунта; `Main.svelte` уже блокирует запись без валидного слота) | Оставлено осознанно (низкий риск) |
| 5 | `src/lib/settings.svelte.ts:1599` | Два вызова `applyVisualSettings` в одном кадре отменяют отложенное чтение `--chat-bg` (косметический эффект crossfade) | Оставлено осознанно (косметика) |

---

## Доработка по результатам независимой проверки (4 дефекта на стыках компонентов)

После первичного завершения W00–W09 независимая проверка выявила 4 реальных дефекта на стыках между компонентами. Каждый дефект воспроизведён отдельным регрессионным тестом и исправлен:

| № | Приоритет | Дефект на стыке | Корневая причина и исправление | Регрессионные тесты |
|---|---|---|---|---|
| 1 | **P1** | Пресет приватности мог применяться не к выбранному в списке аккаунту (`slot-a` вместо `slot-b`) | `PrivacySecuritySection.svelte` хранил локальный `selectedSlot`, а `SettingsModal.svelte` применял пресеты к активному `accountSlot`. Состояние поднято в `SettingsModal.svelte` (`selectedPrivacySlot` + `selectPrivacySlot`, controlled props в `PrivacySecuritySection` с сохранением standalone-fallback). Активный пресет пересчитывается при смене выбранного слота; неподтверждённые подтверждения пресета и возврата к наследованию сбрасываются; в диалоге подтверждения явно выводится **«Получатель: …»** (с маскированием при `streamerMode`) | `settingsModal.dom.test.ts` (Bug #1) |
| 2 | **P1** | Пресет мог перезаписать конкурентное изменение `markReadAfterSend` / retention | `setAccountPrivacy` без `field` перезаписывал профиль целиком, а `SettingsModal` и `PrivacySecuritySection` не разделяли блокировку записи. Добавлена атомарная Rust IPC-команда **`patch_account_privacy`** с типом **`AccountPrivacyPatch`** (`Option<bool>` для каждого поля — `None` и `spoiler_chat_ids` сохраняются из последнего состояния под write-lock); пресеты и частичное «Включить все три» переведены на `buildPresetPatch`/`buildTriplePatch` + `api.patchAccountPrivacy`; введён общий счётчик занятости по слотам `privacyBusyBySlot` (блокирует только тот же слот, другой остаётся доступен) | Rust: `patch_account_privacy_preserves_unmentioned_fields_and_spoilers`, `patch_account_privacy_rejects_invalid_slots`; TS: `ghostModeState.test.ts` (+2); DOM: `settingsModal.dom.test.ts` (Bug #2) |
| 3 | **P2** | Неверная вкладка области Ghost Mode при загрузке `privacy` после открытия окна | `ghostScope` инициализировался только при смене `accountSlot`, но не при переходе `privacy` из `null` в загруженное состояние для того же слота. Введён явный режим `ghostScopeMode: "loading" \| "auto" \| "manual"`: пока `privacy == null` — `loading`, при загрузке без ручного выбора — автоматически выбирает `«Этот аккаунт»` (если есть профиль) или `«По умолчанию»`, ручной клик фиксирует `manual` и защищает выбор от фоновых обновлений | `settingsModal.dom.test.ts` (Bug #3) |
| 4 | **P2** | Быстрая кнопка Ghost Mode на аккаунте A блокировала аккаунт B и не показывала состояние ожидания | `Main.svelte` использовал один глобальный флаг `ghostQuickBusy`, а `DialogList.svelte` не отражал ожидание активного слота. Переведено на `ghostQuickPendingBySlot` (`Record<string, number>`) + монотонный `ghostQuickSeq`; в `DialogList.svelte` прокинут `ghostQuickBusy` для активного слота (`aria-busy="true"`, `disabled`, `cursor: progress`, подсказка и отключение пункта меню), а поздний ответ от A не сбрасывает блокировку B и не показывает ложный тост | `DialogList.dom.test.ts` (`marks the Ghost Mode button busy...`), `mainSaver.dom.test.ts` (`tracks quick Ghost Mode pending state per slot...`) |

---

## Повторная проверка первой волны UI (`ui-recheck-2026-12-19.ru.md`: G1–G6, U1–U2, V1)

Все пункты повторной проверки закрыты ролями **I** (Rust IPC и контракт ревизий), **S** (единая модель и блокировки в настройках), **P** (Unicode, инициалы, узкий профиль и плавный вход) и независимо подтверждены ролью **Q** (`src/lib/__tests__/uiRecheck20261219.dom.test.ts`, **14/14**):

| Код | Приоритет | Что исправлено | Ключевые файлы и проверка |
|---|---|---|---|
| **G1** | P1 | Атомарная Rust IPC-команда **`patch_global_privacy(GlobalPrivacyPatch)`** (1 блокировка, 1 инкремент `revision`, пустой патч — no-op, отказ диска откатывается без частичной мутации, не затрагивает `account_privacy`, `ghost_stories`, спойлеры и прочие поля). В UI разделены жизненный цикл запроса (`privacySessionId` + `privacyReqSeqByTarget`) и поколение видимого редактора (`ghostEditorGen`): блок `finally` всегда снимает свою блокировку даже после ухода со вкладки, смены слота или закрытия окна | `src-tauri/src/settings.rs`, `commands.rs`, `lib.rs`, `ipc.ts`, `SettingsModal.svelte`, `uiRecheck20261219.dom.test.ts` |
| **G2** | P1 | Двунаправленная блокировка пересекающихся полей (`privacyBusyFields` + `busyFieldsMap`/`onbusyFieldsChange`) в обработчиках и разметке (`disabled`/`aria-busy`) между одиночными флагами, главным переключателем, частичными действиями, пресетами и результатами поиска. Соседние непересекающиеся поля и другие аккаунты остаются доступными | `ghostModeState.ts`, `SettingsModal.svelte`, `PrivacySecuritySection.svelte`, `mainSaver.dom.test.ts` (выровнен контракт in-flight блокировки) |
| **G3** | P1 | Чистая функция **`resolveGhostEditorTarget`** задаёт единственного адресата записи для всех 3 строк: свёрнутая карточка → `activeSlot` (A); раскрытая вкладка `«По умолчанию»` → `global` (даже если у A есть профиль); раскрытая вкладка `«Этот аккаунт»` без профиля B → `B` (показывает «Наследует общие настройки», первая правка создаёт профиль B через `patch_account_privacy`, не меняя глобальные флаги). Явные целевые значения отправляются через `buildExplicitTriplePatch(targetEnabled)` | `ghostModeState.ts`, `SettingsModal.svelte`, `PrivacySecuritySection.svelte`, Rust G3-row-3 тест |
| **G4** | P2 | Подтверждённый `AppSettings` передаётся в `onprivacyUpdated` / `acceptSettings` **до** проверки видимого редактора (с защитой смены сеанса и монотонной проверкой `revision` в `Main.svelte`, включая `toggleSetting`); текущей вкладкой ограничиваются только тосты/баннеры | `Main.svelte`, `SettingsModal.svelte`, `PrivacySecuritySection.svelte`, `uiRecheck20261219.dom.test.ts` |
| **G5** | P1 | Единый форматтер **`formatMaskedAccountLabel`** со стабильными подписями `«Аккаунт 1»`, `«Аккаунт 2»`, … (ноль реальных имён и Telegram/slot ID при включённой маске) в `<option>`, `title`, `aria-label`, списке скрытых аккаунтов, баннерах сброса и подтверждения пресета (обновляется реактивно, если маску включили при уже открытом баннере); настоящий `slot` передаётся только в IPC | `ghostModeState.ts`, `SettingsModal.svelte`, `PrivacySecuritySection.svelte`, `uiRecheck20261219.dom.test.ts` |
| **G6** | P2 | `syncGhostMasterDom()` явно синхронизирует нативные свойства `.checked` и `.indeterminate` после клика, отказа, пробела и смены цели (0/3, 1/3, 2/3, 3/3), не допуская расхождения DOM и модели; `toggleGlobalSettingWithLock` синхронизирует `.checked` на одиночных флагах | `SettingsModal.svelte`, `PrivacySecuritySection.svelte`, `uiRecheck20261219.dom.test.ts` (строгие тесты 0/3 и 1/3) |
| **U1** | P2 | Отдельный режим отображения коротких имён в `sanitizeDisplayLabel` сохраняет `꧁Имя꧂`, `𓂀𓆣`, RTL и смешанную кириллицу без подмены на `□`, сохраняя защиту от управляющих/BiDi-символов, zalgo и избыточных повторов. Глобальная санитизация сообщений (`sanitizeTextWithEntities` / `stripZalgo`) не затронута | `textSanitize.ts`, `InfoPanel.svelte`, `textSanitize.test.ts` (18/18), `mainDrawerMenuEscape.dom.test.ts` (выровнен тест fallback + U1 preservation) |
| **U2** | P2 | Общая графемо-безопасная функция **`safeInitial`** на `Intl.Segmenter` (`👩‍💻`, `👨‍👩‍👧‍👦`, `🇷🇺`, `👍🏽`, `ё → Ё`, `🦊`, без одиночных суррогатов, ограничено расширение регистра) подключена в `Avatar.svelte` и вместо `.slice(0, 1)` в `BlockedUsersModal.svelte` | `textSanitize.ts`, `BlockedUsersModal.svelte`, `blockedUsersModal.dom.test.ts` (2/2), `uiRecheck20261219.dom.test.ts` |
| **V1** | P2 | Контейнерная адаптивность `ProfileNavigation` (горизонтальные вкладки с `scrollbar-width: thin` и выпадающим списком ниже `480px`, единый breakpoint без зазора при 100/125/150%); для закреплённой `InfoPanel` добавлен мягкий вход содержимого при первом монтировании (`160ms`, opacity + `5px` сдвиг; opacity-only при `reduced-motion`/eco/bg-idle; ширина чата не анимируется, при перетаскивании разделителя вход не повторяется). Проверены **18/18** комбинаций (`320, 360, 420, 479, 480, 540px × 100%, 125%, 150%`, `overflowX: false`) | `ProfileNavigation.svelte`, `InfoPanel.svelte`, `profileMotion.dom.test.ts` (6/6), Playwright `demo/?scene=profile` |

### Финальные 3 доработки по результатам повторного аудита (#105, #106, #107)

| № | Приоритет | Суть доработки | Ключевые файлы и тесты |
|---|---|---|---|
| **#1** | P1 | **Режим стримера в уже показанном уведомлении:** `SettingsModal.svelte` переведён с предформатированной строки на структурированный `ghostActionNotice` + реактивный `ghostActionNoticeText` через `formatPrivacyRecipient` (включение режима стримера мгновенно маскирует уже показанный баннер, не оставляя имени/слота). Дополнительно в `Main.svelte` замаскирован тост завершения пересылки при активном режиме стримера | `SettingsModal.svelte`, `Main.svelte`, `settingsModal.dom.test.ts`, `uiRecheck20261219.dom.test.ts` |
| **#2** | P1/P2 | **Гонка сброса к «По умолчанию» и пресета на одном слоте:** введён `ALL_ACCOUNT_PRIVACY_LOCK_FIELDS` (все 7 булевых ключей `AccountPrivacyProfile`), `resetProfile()` в `PrivacySecuritySection.svelte` и проверки в `SettingsModal.svelte` (`presetsDisabled`, `confirmPrivacyPreset`, кнопка подтверждения, `requestPrivacyPreset`, `applyGhostTriple`) блокируют все 7 полей и слот на время `clearAccountPrivacy`, оставляя другие аккаунты доступными. В `selectPrivacySlot()` зафиксирован `ghostScopeMode = "manual"`, чтобы смена слота через список не сбрасывала вкладку обратно в `«По умолчанию»` при очистке профиля | `ghostModeState.ts`, `PrivacySecuritySection.svelte`, `SettingsModal.svelte`, `ghostModeState.test.ts`, `privacySecurity.dom.test.ts`, `settingsModal.dom.test.ts`, `uiRecheck20261219.dom.test.ts` |
| **#3** | P2 | **Закрытие настроек во время сохранения:** `SettingsModal.svelte` (`applyPrivacyPreset`, `applyGhostTriple`) и `PrivacySecuritySection.svelte` (`resetProfile`) всегда доставляют подтверждённый `AppSettings` (и свежий `api.getSettings()` при ошибке) в `onprivacyUpdated` даже после закрытия/размонтирования модалки, ограничивая проверкой видимости только локальные UI-баннеры/тосты и `syncGhostMasterDom()`; в `Main.svelte` подтверждено, что `acceptSettings` и `toggleSetting` защищены только `!destroyed` и монотонной проверкой `revision` | `SettingsModal.svelte`, `PrivacySecuritySection.svelte`, `Main.svelte`, `privacySecurity.dom.test.ts`, `settingsModal.dom.test.ts`, `uiRecheck20261219.dom.test.ts` |

- Независимый регрессионный сьют Role Q (`src/lib/__tests__/uiRecheck20261219.dom.test.ts`): **17/17 passed** (после добавления 3 проверок выше и явной аннотации типа `args: unknown[]`).

*(Нативная приёмка в WebView2, живые 2-аккаунтные MTProto-записи и задачи Этапа B по жестам B1/B2/B4 остаются отдельным релизным шагом. Незначительная косметика P3: в узкой боковой панели папок длинное слово без пробелов всё ещё переносится по `break-word`.)*

---

## 8. W09 · Итоговая автоматическая проверка (final 3-gap gate)

Все команды выполнены в PowerShell из `project_alpha/` после завершения ролей I, S, P, Q и всех 3 финальных доработок:

| Проверка | Команда | Код выхода | Результат |
|---|---|---:|---|
| Чистота пробелов | `git -c core.whitespace=cr-at-eol diff --check -- <8 затронутых файлов #108>` | **0** | Чисто (`0` ошибок пробелов/табуляций) |
| Типы и Svelte | `npm run check` | **0** | `precheck` объединил **129 bindings** (`AccountPrivacyPatch` и `GlobalPrivacyPatch`); `svelte-check`: **0 ошибок, 0 предупреждений**; каталог ошибок Telegram актуален |
| Полный набор тестов | `npm test` (+ повтор `npm test -- uiRecheck20261219`) | **0** | **324/324 файлов, 3503/3503 тестов, 0 падений** (`157.35s`; `uiRecheck20261219.dom.test.ts`: **17/17**, `3.78s`) |
| Сборка фронтенда | `npm run build` | **0** | `vite build`: **543 модуля**, `32.78s` |
| Rust unit-тесты | `Push-Location src-tauri; try { cargo test --lib } finally { Pop-Location }` | **0** | `grammers-mtproto`: **50 passed / 0 failed**; `project_alpha`: **1381 passed / 0 failed / 1 ignored** (`41.14s`) |

---

## 9. Список файлов, затронутых работой W01–W09, доработкой и recheck-проходом

**Новые файлы:**
- `src-tauri/bindings/AccountPrivacyPatch.ts` *(сгенерирован через `npm run types`)*
- `src-tauri/bindings/GlobalPrivacyPatch.ts` *(сгенерирован через `npm run types`)*
- `src/lib/ghostModeState.ts`
- `src/lib/__tests__/ghostModeState.test.ts`
- `src/lib/__tests__/w03Tokens.test.ts`
- `src/lib/__tests__/w06Motion.test.ts`
- `src/lib/__tests__/uiRecheck20261219.dom.test.ts` *(независимый сьют Role Q, 17/17)*
- `docs/ui-worker-report.ru.md` (этот отчёт)

**Изменённые рабочие файлы (Rust IPC и зеркала типов):**
- `src-tauri/src/settings.rs` *(`AccountPrivacyPatch`, `GlobalPrivacyPatch`, `patch_account_privacy`, `patch_global_privacy`, 5 новых unit-тестов)*
- `src-tauri/src/commands.rs` *(команды `patch_account_privacy`, `patch_global_privacy`)*
- `src-tauri/src/lib.rs` *(регистрация `patch_account_privacy`, `patch_global_privacy`)*
- `src/lib/ipc.ts` *(экспорты `AccountPrivacyPatch`, `GlobalPrivacyPatch`, методы `api.patchAccountPrivacy`, `api.patchGlobalPrivacy`)*
- `src/lib/type-equivalence.ts` *(проверки `Eq` и ключей для `AccountPrivacyPatch` и `GlobalPrivacyPatch`)*
- `demo/demo.ts` *(mock-обработчики `patch_account_privacy`, `patch_global_privacy`)*

**Изменённые рабочие файлы (фронтенд):**
- `src/lib/SettingsModal.svelte` *(поверх предсуществующих +6 строк reduced-motion)*
- `src/lib/PrivacySecuritySection.svelte`
- `src/lib/textSanitize.ts` *(U1 короткий режим имён + U2 графемо-безопасный `safeInitial`)*
- `src/lib/BlockedUsersModal.svelte` *(U2 `safeInitial`)*
- `src/lib/ProfileNavigation.svelte` *(V1 контейнер `<480px`)*
- `src/views/InfoPanel.svelte` *(V1 стек + плавный вход закреплённой панели)*
- `src/app.css`
- `src/views/Main.svelte` *(поверх предсуществующих правок security curtain/passcode)*
- `src/views/DialogList.svelte` *(поверх предсуществующего `aria-label="Истории"`)*
- `src/views/profileMotion.ts`
- `src/lib/ContextMenu.svelte`
- `src/lib/ComposerMarkdownOverlay.svelte`
- `src/lib/liquidGlass/overscroll.ts`
- `src/lib/desktopAppearance.ts`
- `src/lib/settings.svelte.ts`

**Изменённые тесты:**
- `src/lib/__tests__/settingsModal.dom.test.ts`
- `src/lib/__tests__/privacySecurity.dom.test.ts`
- `src/lib/__tests__/textSanitize.test.ts`
- `src/lib/__tests__/blockedUsersModal.dom.test.ts`
- `src/lib/__tests__/paneLayout.test.ts`
- `src/views/DialogList.dom.test.ts`
- `src/views/profileMotion.dom.test.ts`
- `src/views/__tests__/mainProfileId.dom.test.ts`
- `src/views/__tests__/mainDrawerMenuEscape.dom.test.ts`
- `src/views/__tests__/wave8UiUpgrade.dom.test.ts`
- `src/views/__tests__/mainSaver.dom.test.ts`

*(Остальные из изменённых файлов в `git status --short` — предсуществующие правки рабочего дерева, сохранённые без вмешательства.)*

---

## 10. Оставшиеся риски и ручная проверка перед релизом

1. **Свежая нативная сборка и трассировка WebView2 / ETW:** `src-tauri/target/release/project_alpha.exe` старше текущих исходников. Перед релизом собрать штатной командой (`npm run tauri build` — не устанавливая поверх пользовательской копии) и проверить реальные интервалы кадров/задержки на изолированном профиле (переопределение `APPDATA`/`LOCALAPPDATA`, без доступа к рабочей папке данных).
2. **Живые MTProto-сценарии (из `AGENTS.md`):** QR cross-DC adoption, trailing-edge ghost online на 2 реальных тестовых аккаунтах, живое сгорание TTL, декодирование stripped-превью и переподключение прокси не покрываются CI и требуют ручной проверки.
3. **Мок-версия в демо:** `demo/demo.ts:865` всё ещё возвращает `"0.0.2-unstable.1"` вместо `"0.0.3-unstable.1"` из `package.json`/`release.json` (P3, не влияет на боевой клиент).
4. **Плотность узкого композера (`420×480`):** при ширине чата `344px` 6 иконок в панели ввода и пилюля реакции `×5` расположены тесно — кандидат на отдельный небольшой проход адаптивности композера (P2).
5. **Тестирование с людьми:** качественная проверка на `3–5` незнакомых с приложением пользователях (5 заданий из W08) не проводилась и остаётся открытым пунктом приёмки при наличии участников.
