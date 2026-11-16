# QR-логин, прокси, кэш удалённых чатов — дизайн

Дата: 2026-11-16
Статус: на утверждении
Скоуп: три новые фичи поверх готовой ветки feature/voice-accounts-ayumode.

## 1. QR-логин без ввода ключей

**Цель**: первый запуск показывает QR-код, пользователь сканирует его официальным Telegram — вход выполнен, без ввода api_id/api_hash.

**Реализация**:
- Зашиваем дефолтные api_id/api_hash в бинарь (публичные ключи Telegram Desktop: api_id=2040, api_hash=b18441a...). Пользовательские ключи остаются опциональными (если уже есть config.json — используем его).
- Экран Keys убираем из flow: при отсутствии config.json показываем сразу QR.
- QR-flow через raw TL (grammers-tl-types содержит auth.exportLoginToken/importLoginToken/acceptLoginToken):
  1. `auth.exportLoginToken(api_id, api_hash, except_ids=[])` → `auth.LoginToken { token, expires }`
  2. QR PNG через crate `qrcode` (чистый Rust, маленький)
  3. Poll `auth.importLoginToken(token)` каждые 2-3 секунды
  4. При `auth.loginTokenSuccess` — сессия авторизована; при `auth.loginTokenMigrate` — редирект на другой DC (обработать через `auth.acceptLoginToken`)
- grammers SenderPool сохраняет сессию автоматически (auth key уже в сессии после acceptLoginToken).

**Память**: QR PNG генерируется один раз, не держим в памяти. Poll — обычный async loop.

## 2. Прокси (tg-ws-proxy)

**Цель**: опциональный прокси для обхода блокировок Telegram.

**Реалия**: grammers-mtsender поддерживает `proxy_url` с `socks5` схемой. tg-ws-proxy — MTProto proxy (не Socks5). Поэтому:
- **Вариант A (рекомендую)**: используем grammers' `proxy_url` (Socks5) напрямую — пользователь указывает свой Socks5-прокси в настройках. tg-ws-proxy не нужен (он MTProto proxy, не Socks5).
- **Вариант B**: запускаем tg-ws-proxy как sidecar (дочерний процесс Python), но grammers-mtsender не поддерживает MTProto proxy напрямую — нужно реализовать MTProto-прокси внутри grammers-mtsender (большая работа).

**Выбор**: вариант A — Socks5 через grammers' `proxy_url`. Настройка в настройках: поле `proxy_url` (опционально), по умолчанию пусто (прямое соединение).

**Память**: sidecar не нужен, память не растёт.

## 3. Кэш удалённых чатов

**Цель**: когда чат удаляют или кикают из группы — сохранять историю, чтобы можно было открыть и прочитать.

**Реализация**:
- При `delete_chat`/`clear_history` (своих или чужих действиях) — не удалять из кэша, а помечать диалог как `archived` (уже есть поле `archived` в DialogRow) и сохранять сообщения.
- Апдейт `Update::Chat` (kicked from group) — grammers покажет диалог исчезнувшим; сохраняем его в кэше как `archived=true`.
- Отдельный раздел «Архив» в DialogList: показывает архивные чаты (уже есть фильтр по archived).
- Сообщения остаются в кэше (anti-delete уже сохраняет их при save_deleted).

**Память**: архивные чаты не загружаются по умолчанию (ленивая загрузка при открытии).

## Порядок работ

1. QR-логин (зашитые ключи + QR-flow через raw TL)
2. Прокси (Socks5 через proxy_url)
3. Кэш удалённых чатов (архивирование диалогов)

Каждая задача — отдельный коммит, гейты cargo test --lib + npm run check.
