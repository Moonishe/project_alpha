# Что проверено и как принимать изменения

[План развития](roadmap-telegram.md) · [39 задач](roadmap-backlog.md) · 14 декабря 2026 года

## Снимок сравнения

| Источник | Основание | Применимость |
|---|---|---|
| project_alpha | Ветка feature/voice-accounts-ayumode, HEAD `f46391bc28c023a08e14ae1c37fe5cff9a816e86`. Проверена рабочая копия поверх него. [Версия и команды](../package.json#L1-L16), [договорённости](../AGENTS.md#L5-L20), [MIT](../LICENSE). | Цель — Windows, Tauri 2, Svelte 5 и Rust. Во время анализа файлы редактировались параллельно. Для перехода по локальным ссылкам нужна рабочая копия с этими правками. |
| Telegram Desktop | dev, [dfb6fee](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/build/version#L1-L7), версия в исходниках 7.5.3. [GPLv3 или позднее и исключение для OpenSSL](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/LEGAL#L6-L21). | Ориентир для поведения настольного клиента. Переносить сценарии своей реализацией. Лицензию медиабиблиотек проверять отдельно. |
| Oxigram | main, [b8e1833](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/README.ru.md#L6-L25), Rust и Slint, [MIT](https://github.com/Timon2306/oxigram/blob/b8e18339cf1e2124726fc5fdd008466741385973/LICENSE). | Общая база `bb25af48239f2e26745dc035f1456d525eb40b81`. В сравнении двух HEAD только у Oxigram 138 коммитов, только у project_alpha 286. При точечном переносе кода сохранять уведомления об авторстве и лицензии, сверять исключения в отдельных файлах. |
| Exteraless | main, [13ffa83](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/README.ru.md#L7-L19), Android, NagramX на Telegram 13.4.6, [GPLv3](https://github.com/exteraless/exteraless/blob/13ffa838d1cc8ac34a297913e44b6fd6c8cb8516/LICENSE#L1-L16). | Заимствовать поведение и критерии проверки. Собственное исполнение на Windows с уже имеющимся механизмом плагинов. |

Для каждого проекта отдельный агент сопоставил исходники и локальные пути. После составления списка все три агента провели перекрёстное ревью. Сравнение выборочное. Отсутствие функции в таблице не означает её отсутствия в приложении. Исследование не включало вход в реальные аккаунты, контакт с пользователями, оплату, установку или выпуск.

## Четыре воспроизведённых случая

### 1. Позиция при открытии чата

На изолированной копии исходников повторно запущены [штатные проверки открытия чата](../src/views/__tests__/chatOpen.dom.test.ts) и две дополнительные диагностические серии. Vitest, happy-dom, имитатор IPC и искусственная геометрия списка. Первые 12 знаков SHA-256 исходного снимка Chat.svelte — `b2e5d8ca00f9`. Все 35 штатных проверок прошли. Из 10 дополнительных прошли 5, ещё 5 показали один дефект.

Задать ID от 1 до 1000, первую видимую страницу 951–1000 и счётчик из таблицы. В смешанном случае 999 и 1000 исходящие. При пропуске удалить 944–950. Ожидаемую позицию брать по полной последовательности входящих, фактическую — по ближайшей строке с `data-row-key` у разделителя.

| Состав истории | Непрочитано | Ожидался ID | Получен ID | Итог |
|---|---:|---:|---:|---|
| Все входящие | 1 | 1000 | 1000 | Верно |
| Все входящие | 49 | 952 | 952 | Верно |
| Все входящие | 50 | 951 | 951 | Верно |
| Все входящие | 51 | 950 | 951 | Пропущено начало |
| Все входящие | 500 | 501 | 951 | Пропущено начало |
| Два исходящих | 48 | 951 | 951 | Верно |
| Два исходящих | 49 | 950 | 951 | Пропущено начало |
| Пропуск ID | 50 | 951 | 951 | Верно |
| Пропуск ID | 51 | 943 | 951 | Пропущено начало |
| Оба условия | 49 | 943 | 951 | Пропущено начало |

Во всех десяти случаях был один вызов истории без запроса окна вокруг границы. В первой серии в кэше и ответе были только 50 последних строк, во второй имитатор позволял запросить и старые страницы. В пяти неверных случаях вызова `mark_read` не было. Пробы подтверждают неверную позицию, но не доказывают ошибку отправки статуса серверу.

<details>
<summary>Воспроизводимый тест для всех десяти строк таблицы</summary>

В отдельной копии проекта с установленными зависимостями добавить этот блок в конец файла [chatOpen.dom.test.ts](../src/views/__tests__/chatOpen.dom.test.ts). В нём уже импортированы помощники для теста. Обе команды имитатора могут возвращать более ранние сообщения. В рабочей ветке тест не добавлен.

```ts
describe("A02", () => {
  // Число непрочитанных, число исходящих в конце, число пропусков перед №951.
  it.each([
    [1, 0, 0], [49, 0, 0], [50, 0, 0], [51, 0, 0], [500, 0, 0],
    [48, 2, 0], [49, 2, 0], [50, 0, 7], [51, 0, 7], [49, 2, 7],
  ])("unread=%i own=%i gap=%i", async (unread, own, gap) => {
    const all = Array.from({ length: 1000 }, (_, i) =>
      makeMessage(i + 1, { outgoing: i >= 1000 - own }),
    ).filter(m => m.id > 950 || m.id <= 950 - gap);
    const expected = all.filter(m => !m.outgoing).at(-unread)!.id;
    stubCommand("history", ([opts]: unknown[]) => {
      const { beforeId, limit } = opts as { beforeId: number | null; limit: number };
      const messages = all.filter(m => !beforeId || m.id < beforeId).slice(-limit).reverse();
      return { messages, serverHeadId: all.at(-1)!.id,
        nextBeforeId: messages.length < limit ? null : messages.at(-1)!.id };
    });
    stubCommand("messages_around", ([opts]: unknown[]) => {
      const { messageId, limit } = opts as { messageId: number; limit: number };
      const first = all.findIndex(m => m.id >= messageId);
      const start = Math.max(0, first - Math.floor(limit / 2));
      return first < 0 ? [] : all.slice(start, start + limit).reverse();
    });
    const view = mountChat({ cached: all.slice(-50), dialog: { unread, lastId: 1000 } });
    installHistoryLayout(view.target.querySelector<HTMLElement>(".messages")!, 0);
    await settle();
    const row = view.target.querySelector(".unread-divider")?.closest("[data-row-key]");
    expect(row?.getAttribute("data-row-key")).toBe(String(expected));
  });
});
```

Запуск в PowerShell из корня копии проекта

```powershell
npm.cmd test -- src/views/__tests__/chatOpen.dom.test.ts src/views/__tests__/chatJumpDate.dom.test.ts src/lib/chatDayWindow.test.ts --reporter=verbose
```

На снимке Chat.svelte с SHA-256, начинающимся с `54d0d7500ef6`, пройдены 35 тестов открытия чата, 11 тестов [перехода по дате](../src/views/__tests__/chatJumpDate.dom.test.ts), 2 теста [выбора сообщений за день](../src/lib/chatDayWindow.test.ts) и 5 из 10 диагностических сценариев. Итого 53 из 58. Все пять расхождений повторяют таблицу. Этот пример фиксирует поведение до исправления. Когда IPC начнёт возвращать границу, в тестовые данные нужно добавить и её.

</details>

**Как проверять исправление [A02](roadmap-backlog.md#a02)**

- Передать подтверждённую границу, в случае с 500 непрочитанными это ID 500. Имитировать ответ окна, содержащий ID 501. До ответа допустим индикатор загрузки или пометка неполного кэша. Не выдавать 951 за первое непрочитанное. Не требовать появления отсутствующей строки из исходной заглушки.
- Дополнить нулём непрочитанных, удалённым ID границы, исходящими и скрытыми строками рядом, двумя темами, двумя окнами, пропавшим доступом и переключением аккаунта до ответа. Сохранить положение пользователя, если он успел прокрутить список.
- Разделить серверную границу, последнее фактически увиденное сообщение и явное «Прочитать всё». В [обычном чате](../src/views/Chat.svelte#L6468-L6490) Rust вызывает [mark_as_read](../src-tauri/src/chats.rs#L1022-L1049). В установленном grammers-client 0.12.0, src/client/dialogs.rs, строки 226–243, обе ветви передают `max_id = 0`. Проверить, что при новом входящем до ответа не сбрасываются чужие или ещё невидимые сообщения. Не использовать для этого один лишь локальный счётчик или границу очистки уведомлений.

### 2. Параметр запуска бота

У [проверенного регулярного выражения и вызова навигации](../src/views/Chat.svelte#L2601-L2614) вход `https://t.me/ExampleBot?start=read_demo` даёт только имя ExampleBot. Это проверка на искусственной строке без открытия ссылки. Для [B02](roadmap-backlog.md#b02) проверять весь путь до подтверждения, смену слота и повторный клик. Параметр не записывать в логи.

### 3. Лента каналов

В SQLite в памяти исполнены обе ветви [load_channel_feed](../src-tauri/src/store/chats.rs#L4165-L4251). Для A задать 42 записи с датами 101–142. ID 1–3 составляют один альбом. Для B задать одну запись с датой 50. При [размере страницы 40](../src/lib/ChannelFeedModal.svelte#L30) на первой остаётся только ID 3 из альбома, на второй ID 2, ID 1 и канал B. После фильтрации первой страницы по B видимых записей нет. Данные доступны дальше. Проверка относится к SQL и порядку отбора, без полной отрисовки окна. [Критерии D01](roadmap-backlog.md#d01).

### 4. Журнал плагинов

В отдельном процессе Node проверены [запись активности](../src/lib/plugins/engine.svelte.ts#L248-L269), [обработчик согласия](../src/lib/plugins/engine.svelte.ts#L1031-L1064) и [фильтр](../src/lib/PluginsModal.svelte#L722-L745) с подставленным решением «Разрешить один раз». Действие выполнилось, решение записалось как `deny`, в отказах появилась одна строка. [D03](roadmap-backlog.md#d03) касается точности журнала. Нарушение самого контроля разрешений этим тестом не установлено.

## Совместимость со схемой Telegram

Сравнены полные строки объявлений в [закреплённом grammers-tl-types 0.12.0](../src-tauri/Cargo.lock#L1802-L1805), файл tl/api.tl, слой 233, и в [api.tl Telegram Desktop](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/mtproto/scheme/api.tl#L3430), слой 237. Из 72 проверенных запросов совпали 70. Сравнение выполнялось по полному имени метода, затем по тексту определения вместе с ID конструктора и флагами. Выборка отражает функции из плана. Это статическая проверка, она не охватывает все вложенные типы и поведение сервера.

| Что изменилось в схеме 237 | Значение для project_alpha |
|---|---|
| [channels.joinChannel](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/mtproto/scheme/api.tl#L3040) получил `for_news` и новый ID. | В [локальном вступлении в канал](../src-tauri/src/local_channels.rs#L710-L725) использовать контракт согласованного слоя. При обновлении проверить старый и новый сценарии. |
| [messages.getForumTopics](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/mtproto/scheme/api.tl#L2936) получил `icon_emoji_id`, `closed` и новый ID. | [Получение тем](../src-tauri/src/forum.rs#L348-L374) уже есть. Для фильтра по этим полям оценить смену слоя. Базовые создание и изменение темы совпали. |
| [updates.difference](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/mtproto/scheme/api.tl#L515) и [messages.peerDialogs](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/mtproto/scheme/api.tl#L878) получили темы. [messages.sponsoredMessages](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/mtproto/scheme/api.tl#L1528) получил `first_after_posts`. | При обновлении повторить восстановление, списки диалогов и размещение объявлений. Одинаковая сигнатура запроса не гарантирует одинаковый ответ. |
| В новой схеме есть [feed.getForYou](https://github.com/telegramdesktop/tdesktop/blob/dfb6feeb3d4fcfd7f956c89ab9b2519ae01eeea3/Telegram/SourceFiles/mtproto/scheme/api.tl#L3416). | Лента D01 собирается из каналов пользователя и кэша. Исправление её пагинации можно сделать независимо от рекомендательной ленты Telegram. |

**Начинать с доступных методов текущего слоя** и проверять их на тестовых аккаунтах. Обновление grammers провести отдельно, если нужны новые поля или найдена несовместимость. Перед заменой сверить [локальные изменения транспорта](../src-tauri/Cargo.toml) и повторить тесты входа, пропущенных обновлений и очереди. Не копировать ID и поля более новой схемы в запросы старого слоя по одному.

<details>
<summary>Все 70 совпавших методов по разделам схемы</summary>

- **messages** (42) · `checkChatInvite`, `clickSponsoredMessage`, `createChat`, `createForumTopic`, `deleteScheduledMessages`, `editForumTopic`, `editMessage`, `getDiscussionMessage`, `getHistory`, `getInlineBotResults`, `getMessages`, `getPeerDialogs`, `getReplies`, `getSavedDialogs`, `getSavedGifs`, `getSavedHistory`, `getSavedReactionTags`, `getScheduledHistory`, `getSponsoredMessages`, `getStickerSet`, `getUnreadMentions`, `getUnreadReactions`, `importChatInvite`, `installStickerSet`, `prolongWebView`, `readHistory`, `readMentions`, `readMessageContents`, `readReactions`, `report`, `reportSponsoredMessage`, `requestWebView`, `search`, `searchGlobal`, `searchStickers`, `sendInlineBotResult`, `sendMedia`, `sendMessage`, `sendMultiMedia`, `sendScheduledMessages`, `startBot`, `viewSponsoredMessage`
- **phone** (3) · `joinGroupCall`, `receivedCall`, `requestCall`
- **account** (8) · `getAuthorizations`, `getNotifySettings`, `getPrivacy`, `resetAuthorization`, `setPrivacy`, `updateNotifySettings`, `updateProfile`, `updateUsername`
- **channels** (7) · `createChannel`, `editAdmin`, `editTitle`, `getMessages`, `getParticipants`, `readHistory`, `readMessageContents`
- **photos** (1) · `uploadProfilePhoto`
- **contacts** (3) · `addContact`, `deleteContacts`, `getSponsoredPeers`
- **stories** (3) · `canSendStory`, `deleteStories`, `sendStory`
- **payments** (1) · `getPaymentForm`
- **updates** (2) · `getChannelDifference`, `getDifference`

</details>

## Условия выпуска и проверка изменений

Перед публикацией сверить [условия Telegram API](https://core.telegram.org/api/terms), [регистрацию приложения](https://core.telegram.org/api/obtaining_api_id), [условия обработки контента](https://telegram.org/tos/content-licensing) и [правила официальных объявлений](https://core.telegram.org/api/sponsored-messages). Для разработки полезны [обновления](https://core.telegram.org/api/updates), [ссылки](https://core.telegram.org/api/links), [расписание](https://core.telegram.org/api/scheduled-messages) и [«Избранное»](https://core.telegram.org/api/saved-messages). Технический план не подтверждает соответствие сборки всем условиям.

**Рекомендуемые проверки для каждого изменения**

| Уровень | Что сделать | Когда остановить выпуск |
|---|---|---|
| Код и данные | При изменении IPC обновить Rust-типы и зеркала, выполнить `npm run types` в корне. Проверить регистрацию команд, миграцию старой БД, изоляцию слотов и обратную совместимость. | Расходятся типы, не открывается копия профиля или ответ от прежнего аккаунта применяется к новому. |
| Автоматические тесты | В PowerShell из корня выполнить `npm run check`, `npm test`, `npm run build`. Из src-tauri выполнить `cargo test --lib`. Добавить тесты конкретной функции и применимые тесты транспорта. | Падает штатный тест, ошибка скрыта подавлением проверки либо не воспроизводится заявленный результат на контрольных данных. |
| Интерфейс | Пройти вход, чат, поиск, профиль, ленту и две панели с клавиатуры. Проверить масштаб 100, 150, 200%, узкое окно, тёмную и светлую темы, уменьшение движения, порядок закрытия по Escape. | Нельзя попасть к действию с клавиатуры, обрезана критичная кнопка или закрывается нижнее окно. |
| Скорость | На одной машине в одинаковом профиле выполнить по 50 открытий холодного и тёплого чата отдельно. Замерить p50, p95, число сетевых запросов, память Rust и дочерних WebView2 суммарно. Повторить три прохода по 200 изображениям и возврат в трей. | Как начальный порог расследования взять повторяемое ухудшение p95 более чем на 10% либо рост памяти после каждого цикла без стабилизации. Порог предварительный. Уточнить его после замеров A01. |
| Установленная версия | По [открытым сценариям последнего аудита](../AUDIT_HANDOFF.md#L209-L218) пройти две тестовые учётные записи, QR, ввод кода, восстановление, сон, обрыв до подтверждения, перезапуск, DPI, уведомления WinRT, обновление и откат на копии профиля. Для длительной проверки начать с 8 часов. | Дубли, потеря данных, неправильный получатель, чужое превью, необъяснимое исчезновение очереди, зависание при возвращении или неподтверждённый путь восстановления. |
| Подарки за Stars | Через имитатор [существующего подтверждения](../src-tauri/src/signed_gifts.rs#L225-L258) проверить отмену, изменение цены, переключение получателя, неизвестный исход, потерю ответа и перезапуск. | Повтор выполняется без сверки либо без нового согласия. Текущая [блокировка до перезапуска](../src-tauri/src/signed_gifts.rs#L53-L81) требует проверки на этой границе. Реального двойного списания исследование не установило. |

**Схема выкладки.** По одной функции на проверяемое изменение, затем демонстрационный профиль, закрытая тестовая сборка и кандидат на выпуск. Новые тяжёлые модули включать отдельно. Сначала подтвердить сохранение очереди, настроек и сессий на копии профиля. Если схема данных стала несовместимой, возврат требует заранее проверенного пути восстановления. Нельзя просто запускать старый клиент поверх новой базы. Для каждого кандидата фиксировать версию, хеш исходников, конфигурацию теста, результаты, оставшиеся ограничения и ответственного за повторную проверку.
