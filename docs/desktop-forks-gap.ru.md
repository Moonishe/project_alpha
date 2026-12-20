# Что взять из MawGram, Materialgram и Telegram Desktop

Практическое сравнение с рабочим деревом project_alpha. Цель — убрать реальные ограничения, улучшить управление мышью и дать профилю больше полезного места. Проверены деревья трёх репозиториев и выбранные реализации. Сборки не запускались. «Не найдено» означает отсутствие законченного сценария в проверенных UI, IPC и Rust, а не доказательство отсутствия любой заготовки или плагина.

[mawwki/MawGram · 9e585f0ca](https://github.com/mawwki/MawGram/tree/9e585f0cad4d3adcc1aae906ac521d7791658f0f) · [kukuruzka165/materialgram · 3ef122528](https://github.com/kukuruzka165/materialgram/tree/3ef122528812833765a3edd35d1d5f590fafa902) · [telegramdesktop/tdesktop · 00e0d90e6](https://github.com/telegramdesktop/tdesktop/tree/00e0d90e6e80591aa371cc667f3fe1f580e6374e)

Форки содержат унаследованный код. Ссылки показывают, где изучать поведение, без утверждения об авторстве идеи. Переносить сценарии на Svelte и Rust с сохранением ограничений аккаунтов. Код Qt напрямую не переносить.

## Первая очередь

| Задача | Почему сейчас | Куда передать |
|---|---|---|
| 01. Перенос в папки | Уже запланирован. Есть реализация проверки цели для двух раскладок | G1, G3, G4 из [плана жестов](desktop-gestures-plan.ru.md) |
| 02. Профиль без второй узкой колонки | Решает жалобу на правую карточку и резкую смену вкладок | G6 совместно с W06 из [плана UI](ui-worker-plan.ru.md) |
| 03. Поиск без обрыва выдачи | Старые сообщения теряются за первой страницей | Отдельный владелец поиска, B01 |
| 04. Обычное упоминание нескольких участников | Частое действие можно закончить в поле ввода | G5 после передачи Chat |
| 05. Список загрузок и 06. Избранное | Используют существующие данные, требуют сквозной работы UI и Rust | C5, C6 и D2 из [плана очереди работ](worker-master-plan.ru.md) |
| 07. Карточка сообщения | Небольшая самостоятельная функция с видимым результатом | Отдельный компонент, подключить через владельца Chat |

### 01 · Перенос в папки с проверкой до отпускания

**Образец.** В tdesktop [распознавание движения](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/dialogs/dialogs_inner_widget.cpp#L2309) учитывает закрепление. [Вертикальная панель](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/window/window_filters_menu.cpp#L216) и [горизонтальные вкладки](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/ui/widgets/chat_filters_tabs_strip.cpp#L301) передают координаты и обработчик подсветки в [общую проверку цели](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/boxes/choose_filter_box.cpp#L585). Для одиночного чата она проверяет возможность добавления и лимит, а при сбросе на «Все чаты» может убрать из текущей папки.

**У нас.** [DialogList](../src/views/DialogList.svelte) сохраняет порядок после удержания, [Main](../src/views/Main.svelte) ставит записи в очередь, [Rust](../src-tauri/src/actions.rs) поддерживает точечное закрепление через save_folder. Подходящий фундамент для изменения членства.

**Решение.** Один расчёт результата для подсветки и отпускания. Состояния «Добавить 2 из 3», «Уже здесь», «Папка заполнена», «Недоступно». Не делать сброс на «Все чаты» скрытым удалением. Оставить явное «Убрать из папки». Наше расширение — несколько выделенных строк и отмена только собственных добавлений. Свайп вправо в архив остаётся отдельным действием.

**Приёмка.** Два расположения папок, закреплённый чат, один уже входит, один исключён, один добавляется. Входящее сообщение при переносе не меняет адресата. Папка удалена с другого устройства — нет ложного успеха.

### 02 · Профиль, который не прыгает при смене вкладки

**Образец.** tdesktop разделяет [индикатор вкладки](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/info/profile/tabs/info_profile_tabs_strip.cpp#L134), [переключение содержимого и возврат прокрутки](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/info/profile/tabs/info_profile_tabs_host.cpp#L625) и [заглушки для сетки и списка](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/info/profile/tabs/info_profile_tab_skeleton.cpp#L21). Отдельно есть [раздел опросов](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/info/profile/tabs/adapters/info_profile_tab_polls.cpp#L31). Materialgram ставит [администраторов и журнал рядом с участниками](https://github.com/kukuruzka165/materialgram/blob/3ef122528812833765a3edd35d1d5f590fafa902/Telegram/SourceFiles/info/profile/info_profile_members.cpp#L240).

**У нас.** [InfoPanel](../src/views/InfoPanel.svelte) уже запоминает scrollPositions для медиа. При стандартной ширине 340 px [навигация](../src/lib/ProfileNavigation.svelte) может занимать около 92 px. Переключение профиля и содержимого использует hidden. Анимация модального профиля отключена у закреплённой версии.

**Решение.** При ширине панели до 480 px — аватар и имя по центру, под действиями горизонтальные вкладки с подвижной чертой. Редкие категории в «Ещё». При смене вкладки оставить шапку на месте, показать за 120–150 мс только текущую область. Не держать две живые видеосетки. Сохранить позицию по аккаунту, собеседнику и вкладке, сбросить при смене личности. Добавить «Опросы» после проверки источника данных. В группе вывести быстрые действия админа только при наличии прав.

**Приёмка.** На ширинах 300, 340, 380 и 560 px перейти «Медиа → Файлы → Медиа» с глубины 50 строк. Та же позиция, нет чужих кадров при быстрой смене чата. При reduced motion без пространственного перемещения. Журнал открывается только с соответствующими разрешениями.

### 03 · Поиск, который действительно находит старые сообщения

**Подтверждённое ограничение.** [commands.rs](../src-tauri/src/commands.rs) передаёт 50 для search_chat и 30 для search_global. В [ipc.ts](../src/lib/ipc.ts) нет курсора этих двух команд. Фильтры глобального поиска уже существуют. У tdesktop есть [загрузка следующей страницы](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/dialogs/dialogs_widget.cpp#L3431), [смещение и идентификация запроса](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/api/api_messages_search.cpp#L105) и [выбор отправителя](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/history/view/controls/history_view_compose_search.cpp#L321).

**Решение.** Сначала вернуть страницу с курсором и признаком продолжения. Для глобального поиска учитывать контекст диалога и параметры серверной пагинации. Продвигать курсор по реально просмотренным данным, даже когда локальный фильтр отбросил всю страницу. Дедупликация по slot, peerId и messageId. Далее добавить в строку поиска «От кого», «Дата», «Тип» и понятное снятие фильтра. Возвращать к тому же результату после перехода в чат.

**Приёмка.** Найти 51-е совпадение в чате и 31-е глобально. Нет дублей при поступлении нового сообщения. Поздний ответ старого запроса не заменяет новый.

### 04 · Упоминания через @ с выбором нескольких человек

**Образец.** Materialgram реализует [ПКМ в подсказках упоминаний](https://github.com/kukuruzka165/materialgram/blob/3ef122528812833765a3edd35d1d5f590fafa902/Telegram/SourceFiles/chat_helpers/field_autocomplete.cpp#L1633). В [Chat](../src/views/Chat.svelte) уже есть @all, [групповые псевдонимы](../src/lib/groupMentions.ts) и модерация. Они решают другие задачи.

**Решение.** После @ и первых букв показывать участников. ЛКМ или Enter вставляет одно упоминание. ПКМ или Ctrl+Enter добавляет и сохраняет список для следующего выбора. Показать подпись об этом внизу. Поддержать участников без username через корректные сущности Telegram. Менять только черновик. Не конфликтовать с двойным ПКМ по пузырю и inline-ботами.

**Приёмка.** Три разных участника, один без username, эмодзи перед курсором. Не теряется окончание текста и форматирование, нет самостоятельной отправки.

### 05 · Центр загрузок

В tdesktop изучить [поисковый индекс загрузок](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/info/downloads/info_downloads_provider.cpp#L97) и [пустую выдачу](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/info/downloads/info_downloads_inner_widget.cpp#L128). В [ipc.ts](../src/lib/ipc.ts) есть общий доступ к загрузке, прогресс и отмена, у [MediaViewer](../src/lib/MediaViewer.svelte) — работа с файлом.

**Решение.** Индикатор возле поиска открывает «Сейчас / Готово / Ошибки». Имя, размер, источник, прогресс, «Перейти к сообщению», «Показать в папке», «Повторить». В первой версии только явные загрузки файлов. Не выводить поток скрытых запросов аватаров. Отмена одного потребителя не обрывает просмотр у другого. Удаление строки из истории не удаляет файл.

### 06 · «Избранное» по источникам и тегам

В tdesktop есть [подборки сохранённых сообщений](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/data/data_saved_messages.cpp#L53) и [поиск по тегам](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/dialogs/dialogs_search_tags.cpp#L33). В проекте есть быстрый переход в «Избранное», полноценную выдачу источников через IPC не нашёл.

**Решение.** «Все / По чатам / Теги». Сначала загрузить список источников и историю выбранного источника с пагинацией. Для записей без доступного источника оставить общую ленту. Позже добавить серверные теги там, где разрешены. Не угадывать автора анонимной пересылки. Проверить на двух аккаунтах с одинаковым peerId.

### 07 · «Сохранить сообщение как карточку»

MawGram даёт [настройки даты, фона, реакций и значков](https://github.com/mawwki/MawGram/blob/9e585f0cad4d3adcc1aae906ac521d7791658f0f/Telegram/SourceFiles/extera/exd_message_shot.cpp#L365). В проекте есть «Копировать фото» и экспорт отдельных данных. Конструктор изображения переписки не найден.

**Решение.** Одно сообщение или небольшой фрагмент → локальное превью → «Скопировать PNG» или «Сохранить». Две темы, скрытие имён, аватаров, ссылок, даты и реакций. Перерисовывать из разрешённой модели данных. Не фотографировать окно целиком. Не предлагать экспорт при запрете копирования, для исчезающих сообщений, скрытых данных и при активной защите экрана. Проверить запреты в Rust. Приёмка — длинное Unicode-имя, ответ с цитатой, скрытие имени также внутри цитаты, отмена без файла.

## Вторая очередь · закончить начатые функции

| № | Сценарий и образец | Разница и первая проверяемая поставка |
|---|---|---|
| 08 | [Интерактивные чек-листы](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/api/api_todo_lists.cpp#L26) | В [media.rs](../src-tauri/src/media.rs) ToDo превращается в текст file_name с первыми шестью пунктами. Вернуть структуру со всеми ID и состояниями. Сначала показать седьмой пункт, затем добавить разрешённые отметки, синхронизацию, откат при отказе. Создание отдельно |
| 09 | [Очередь отложенных](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/history/view/history_view_scheduled_section.cpp#L222) и [отправка при появлении в сети](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/history/view/history_view_schedule_box.cpp#L136) | [ScheduleSendModal](../src/lib/ScheduleSendModal.svelte) задаёт дату. Добавить список уже запланированного с сервера, изменить время, отменить и отправить сейчас. Затем повторы и «Когда появится в сети» только при поддержке. Проверить перезапуск, отправку с другого устройства и отмену |
| 10 | [Отправитель сообщения](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/ui/chat/choose_send_as.cpp#L54) | В проверенных путях отправки send_as пуст. Показывать аватар разрешённого отправителя возле поля ввода и подпись при отправке от канала. Не смешивать с переключением аккаунтов. При утрате права не отправлять от другого имени |
| 11 | [Редактор сочетаний клавиш](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/settings/sections/settings_shortcuts.cpp#L157) | Статических сочетаний много. Объединить с G7 в каталог действий с контекстом, конфликтами, поиском и сбросом. Проверить русскую раскладку, ввод текста и захват клавиши диалогом |
| 12 | [Карточка набора стикеров](https://github.com/kukuruzka165/materialgram/blob/3ef122528812833765a3edd35d1d5f590fafa902/Telegram/SourceFiles/boxes/sticker_set_box.cpp#L1039) | [EmojiPicker](../src/lib/EmojiPicker.svelte) уже загружает установленные наборы. По нажатию на стикер открывать набор, показать количество, установить или удалить с восстановлением состояния при ошибке |
| 13 | [Синхронный текст](https://github.com/mawwki/MawGram/blob/9e585f0cad4d3adcc1aae906ac521d7791658f0f/Telegram/SourceFiles/extera/maw_music_island.cpp#L175) и [компактный плеер](https://github.com/mawwki/MawGram/blob/9e585f0cad4d3adcc1aae906ac521d7791658f0f/Telegram/SourceFiles/extera/maw_music_island.cpp#L3488) | [FullAudioPlayerModal](../src/lib/FullAudioPlayerModal.svelte) читает plainLyrics или syncedLyrics как строку. Разобрать временные метки, подсветить текущую строку, клик для перемотки. Сохранить поиск только по запросу пользователя. Мини-плеер использует тот же источник и позицию |
| 14 | [Предпросмотр пресета](https://github.com/mawwki/MawGram/blob/9e585f0cad4d3adcc1aae906ac521d7791658f0f/Telegram/SourceFiles/extera/maw_presets_store.cpp#L463) | Есть [локальные пресеты](../src/lib/settingsPresets.ts) и передача через «Избранное». Перед применением показать разницу по категориям и возможность восстановить прежнее оформление. Не импортировать приватность, ключи и локальные пути из чужой темы |
| 15 | [Скрытие лишнего](https://github.com/mawwki/MawGram/blob/9e585f0cad4d3adcc1aae906ac521d7791658f0f/Telegram/SourceFiles/extera/maw_litegram.cpp#L15) и [набор команд панели](https://github.com/mawwki/MawGram/blob/9e585f0cad4d3adcc1aae906ac521d7791658f0f/Telegram/SourceFiles/extera/maw_side_rail.cpp#L85) | Предложить режим «Только чаты» и редактирование быстрых команд. Прятать редко используемые кнопки в «Ещё», сохранить доступ к настройкам. Не добавлять ещё одну постоянную вертикальную колонку |
| 16 | [Встроенный PDF](https://github.com/mawwki/MawGram/blob/9e585f0cad4d3adcc1aae906ac521d7791658f0f/Telegram/SourceFiles/extera/extera_pdf_viewer.cpp#L89) | Начать с локального просмотра разрешённых документов, страниц, масштаба и перехода к источнику. Без удалённой загрузки в онлайн-сервис. Нужна отдельная проверка изоляции просмотрщика и расходов памяти |
| 17 | [Предпросмотр диалога](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/window/window_chat_preview.cpp#L27) | Прогрев чата и скрытие строки спойлером уже существуют. G5 может добавить удержание аватара с последними разрешёнными сообщениями. Проверить отсутствие побочного прочтения, блокировку и режим стримера |
| 18 | [Настройки альбома](https://github.com/telegramdesktop/tdesktop/blob/00e0d90e6e80591aa371cc667f3fe1f580e6374e/Telegram/SourceFiles/boxes/send_files_box.cpp#L600) | [SendFiles](../src/lib/SendFiles.svelte) уже поддерживает порядок и общий спойлер. Следующий шаг — спойлер отдельных вложений, точное превью и сохранение настроек после перестановки. Проверить соответствие отправленному альбому |

## Что не дублировать и что отложить

- [Быстрые чаты MawGram](https://github.com/mawwki/MawGram/blob/9e585f0cad4d3adcc1aae906ac521d7791658f0f/Telegram/SourceFiles/extera/maw_quick_chats_bar.cpp#L131) уже имеют аналог [QuickChatsDock](../src/lib/QuickChatsDock.svelte) с Alt+1…9, сортировкой и вторым чатом через среднюю кнопку. Расширить действие на основную строку в G4.
- [Предзагрузка Materialgram](https://github.com/kukuruzka165/materialgram/blob/3ef122528812833765a3edd35d1d5f590fafa902/Telegram/SourceFiles/data/data_media_preload.cpp#L24) пересекается с [DialogMediaPreloader](../src/lib/dialogMediaPreloader.ts). Сначала измерить долю реально открытых файлов и объём лишнего трафика. Не копировать размеры буфера.
- [Описание Materialgram](https://github.com/kukuruzka165/materialgram/blob/3ef122528812833765a3edd35d1d5f590fafa902/README.md#features) упоминает отдельный шрифт для арабского текста. У нас [textSanitize](../src/lib/textSanitize.ts) сам заменяет некоторые символы на квадраты до рендера. Сначала исправить контекстные правила обработки имён и проверить шрифтовой запас, сохранив защиту от опасных последовательностей.
- [Дата-центр в профиле](https://github.com/kukuruzka165/materialgram/blob/3ef122528812833765a3edd35d1d5f590fafa902/Telegram/SourceFiles/info/profile/info_profile_values.cpp#L261) опирается на расположение файла аватара. Не обозначать это как местоположение человека или достоверный дата-центр его аккаунта.
- [Видеообои](https://github.com/mawwki/MawGram/blob/9e585f0cad4d3adcc1aae906ac521d7791658f0f/Telegram/SourceFiles/extera/maw_live_wallpapers.cpp#L28), [эффекты при печати](https://github.com/mawwki/MawGram/blob/9e585f0cad4d3adcc1aae906ac521d7791658f0f/Telegram/SourceFiles/extera/maw_typing_anim.cpp#L215) и [отправка через другой аккаунт](https://github.com/mawwki/MawGram/blob/9e585f0cad4d3adcc1aae906ac521d7791658f0f/Telegram/SourceFiles/extera/extera_cross_send.cpp#L265) отложить. Для первых двух нужны замеры на слабом устройстве. Для последнего — отдельная модель подтверждения источника и назначения. Не смешивать кэши разных аккаунтов.

## Передача в работу

Первые независимые пакеты — 01, 02, 03 и прототип 07 на искусственных данных. Для 01 и 02 дополнить существующие задания, не заводить второй параллельный патч в те же файлы. Согласовать единственного владельца для Main, Chat, DialogList и IPC. Изменения Rust-типов проводить по AGENTS.md. Сравнить тесты до и после. Приложить проверку отказа, смены slot и повторного запуска там, где хранится состояние. Для визуальных задач использовать нативный клиент на тестовом профиле. До этого статус — «проверено по коду».
