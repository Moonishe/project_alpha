# Аудит безопасности, производительности и ручного регресса (2026-12-21)

Документ фиксирует результаты проверки по пунктам **P2 #9**, **P3 #10**, **P3 #11** и **P3 #12** (волна P0–P3 Wave 2).

## P2 #9 · Матрица защиты `noforwards` / `export_protected`

| Путь / операция | UI guard | Rust guard | Статус / пробелы |
| --- | --- | --- | --- |
| Пересылка сообщений (`forward_messages`) | `Chat.svelte:1832, 3566, 5139, 5804` (проверка `exportProtected`, `noforwards` сообщения и диалога) | `actions.rs:2447` (`chats::check_cached_export_denials_async`) + серверная проверка Telegram | Защищено на обоих слоях |
| Свайп для пересылки (`messageSwipe.ts` / `Chat.svelte`) | `Chat.svelte:3566` + `Chat Block E` E3 DOM-тест | `actions.rs:2447` | Защищено на обоих слоях |
| Сохранение / экспорт вложений (`save_file`, `save_file_cancellable`) | `Chat.svelte:3492, 3637, 3703, 3759, 3762, 5955, 10793` | `chats.rs:3448, 3596, 3740` (`check_cached_export_denial`), `chats.rs:3763, 3778` (`raw.noforwards` / `full.noforwards`) | Защищено на обоих слоях |
| Копирование текста / медиа / rich-документа | `Chat.svelte:3778, 5198, 5922, 6087, 6197, 9410, 9443, 9545` | Клиентская операция (для сохранения документов дополнительно срабатывает `save_file`) | Ожидаемое поведение UI; копирование текста защищено только на стороне UI (стандартно для Desktop-клиента) |
| Транскрибация голосовых / кружков | `Chat.svelte:6018, 9515` (`!p.exportProtected`) | Проверяется через `check_cached_export_denial` при чтении медиа | Защищено |
| AI-инструменты (`ai_tools.rs`) | Скрытие действий для `exportProtected` | `ai_tools.rs:126, 146` (`row.export_protected != Some(true)` + `check_cached_export_denial_async`), тесты `ai_tools.rs:456, 476` | Защищено на обоих слоях |
| Встроенный PDF-просмотрщик (`LocalPdfViewerModal.svelte` / `read_local_pdf_bytes`) | `Chat.svelte:10900, 11978` (скрытие открытия PDF и `onsavecopy` при `exportProtected`) | `commands.rs:1730` → `chats::download_pdf_bounded` (`check_cached_export_denial_async` + `raw_message_export_protection` → `MEDIA_PROTECTED`, плюс лимиты размера) | Защищено на обоих слоях |
| `ForwardPicker.svelte` | Получает уже отфильтрованный список ID из `Chat.svelte` / `Main.svelte` | `actions.rs:2447` при фактической отправке | Защищено (defense-in-depth в Rust) |
| `Main.svelte` (центр загрузок / `open_downloaded_file`) | Не открывает защищённые сообщения на экспорт | `open_downloaded_file` работает только по канонизированным путям внутри `downloads`/`documents` (без UNC/`..`/symlink escape/exe) | Защищено |

### Закрытый пробел по P2 #9
- В `download_pdf_bounded` (`src-tauri/src/chats.rs`) добавлены `check_cached_export_denial_async(&handles.db, peer_id, message_id).await?;` до чтения кэша/сети и проверка `raw_message_export_protection(&message.raw) == Some(true)` после загрузки сообщения (возвращает `MEDIA_PROTECTED`).

## P3 #10 · CI `git diff --check`

- В `.github/workflows/ci.yml` добавлен шаг `Whitespace check`:
  ```yaml
  - name: Whitespace check
    run: git -c core.whitespace=cr-at-eol diff --check
  ```
- Используется `core.whitespace=cr-at-eol`, чтобы ловить реальные ошибки пробелов/конфликт-маркеров без ложных срабатываний на Windows CRLF.

## P3 #11 · Аудит производительности `DialogList.svelte` и `Chat.svelte` (WebView2)

Проверено по текущему исходному коду:

1. **`DialogList.svelte`**:
   - Уже использует `src/lib/VirtualList.svelte` (`DialogList.svelte:38`), с `OVERSCAN = 4` (`VirtualList.svelte:25`), срезом `rows.slice(start, end)` (`VirtualList.svelte:52`) и `scrollRaf`-троттлингом (`VirtualList.svelte:84`).
   - Вывод: виртуализация уже внедрена; дополнительная перестройка не требуется без профилирования реальных лагов.
2. **`Chat.svelte`**:
   - Уже использует оконный рендеринг с примитивными границами окна (`Chat.svelte:2119`) и ограничение живой истории `MAX_LIVE_MESSAGES = 800` (`Chat.svelte:2323`, вытеснение на `Chat.svelte:8482-8483`).
   - Вывод: количество DOM-узлов и объём памяти под длинную историю уже ограничены; преждевременная повторная виртуализация не требуется.

Рекомендация перед любыми оптимизациями: снять профиль WebView2 (DevTools Performance + Memory Heap Snapshot) на реальном аккаунте с 1000+ диалогов и длинной лентой медиа.

## P3 #12 · Ручной чек-лист регрессии (6 сценариев)

| # | Сценарий | Что проверить | Ожидаемый результат |
| --- | --- | --- | --- |
| 1 | 2 аккаунта (слоты `1` и `2`) | Быстрое переключение слотов при активной загрузке и открытых источниках «Избранного» | Нет смешения данных, старые ответы игнорируются, меню/модалки не залипают |
| 2 | Реальный PDF > 25 MB | Открытие PDF больше лимита `MAX_LOCAL_PDF_BYTES` | Немедленный отказ `PDF_TOO_LARGE` до скачивания тела; при обмане метаданных — остановка стрима и удаление `.part` |
| 3 | Отмена большой загрузки | Нажать отмену в центре загрузок во время скачивания большого файла | Загрузка прекращается сразу, `cancel_save_file` вызван с тем же `cancelToken`, `.part`/резерв удалены, завершённые файлы не затрагиваются |
| 4 | Плагин с поддельными `granted_permissions` / `builtin: true` | Попытка установить плагин с самовыданными правами и повысить права в `safe_mode` | `granted_permissions` пусты при установке; подделка `builtin` отклонена; в `safe_mode` опасные права возвращают `FORBIDDEN` |
| 5 | Канал с `noforwards` | Попытка пересылки (в т.ч. свайпом), сохранения, открытия PDF, AI-действий | UI блокирует действия; прямой IPC-вызов `forward_messages` / `save_file` / AI возвращает отказ |
| 6 | Updater до/после создания главного окна | Вызов команд updater до инициализации или после закрытия окна `main` | Команды отклоняются проверкой `ensure_updater_main_window` без паники и без действий от чужого окна |
