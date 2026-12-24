/* GENERATED FILE. Edit scripts/telegram_errors.json and run the generator. */

export type ErrorLocale = "ru" | "en";
export type ErrorCategory = "retryable" | "auth" | "permission" | "limit" | "input" | "general";
export type CatalogUiError = { code: string; message: string; waitSeconds: number | null };
export type TelegramErrorEntry = { readonly ru: string; readonly en: string; readonly category: ErrorCategory };

export const TELEGRAM_ERRORS = {
  "REACTION_INVALID": {
    "ru": "В этом чате такая реакция недоступна.",
    "en": "This reaction is not available in this chat.",
    "category": "input"
  },
  "REACTIONS_TOO_MANY": {
    "ru": "Слишком много разных реакций на это сообщение.",
    "en": "Too many different reactions on this message.",
    "category": "limit"
  },
  "PREMIUM_ACCOUNT_REQUIRED": {
    "ru": "Для этой реакции нужен Telegram Premium.",
    "en": "Telegram Premium is required for this reaction.",
    "category": "auth"
  },
  "KEYS_INVALID": {
    "ru": "Проверьте ключи: api_id — число, api_hash — 32 символа (0–9, a–f).",
    "en": "Check your credentials: api_id must be a number and api_hash must be 32 hexadecimal characters.",
    "category": "auth"
  },
  "API_ID_INVALID": {
    "ru": "Telegram не принял эти api_id / api_hash. Проверьте их и введите заново.",
    "en": "Telegram rejected this api_id / api_hash. Check them and enter them again.",
    "category": "auth"
  },
  "API_ID_PUBLISHED_FLOOD": {
    "ru": "Этот api_id ограничен Telegram. Нужен другой ключ.",
    "en": "Telegram has limited this api_id. Use a different API key.",
    "category": "limit"
  },
  "PHONE_NUMBER_INVALID": {
    "ru": "Неверный номер телефона. Введите его в международном формате.",
    "en": "Enter the phone number in international format.",
    "category": "input"
  },
  "PHONE_NUMBER_BANNED": {
    "ru": "Этот номер заблокирован в Telegram.",
    "en": "This phone number is banned by Telegram.",
    "category": "permission"
  },
  "PHONE_NUMBER_FLOOD": {
    "ru": "Слишком много попыток входа с этого номера. Попробуйте позже.",
    "en": "Too many login attempts for this number. Try again later.",
    "category": "limit"
  },
  "PHONE_CODE_INVALID": {
    "ru": "Неверный код.",
    "en": "The code is invalid.",
    "category": "auth"
  },
  "PHONE_CODE_EXPIRED": {
    "ru": "Код устарел. Запросите новый.",
    "en": "The code expired. Request a new one.",
    "category": "auth"
  },
  "PHONE_CODE_EMPTY": {
    "ru": "Введите код.",
    "en": "Enter the code.",
    "category": "input"
  },
  "PASSWORD_INVALID": {
    "ru": "Неверный пароль.",
    "en": "The password is invalid.",
    "category": "auth"
  },
  "SIGN_UP_REQUIRED": {
    "ru": "Аккаунта с этим номером нет. Зарегистрироваться можно только в официальном приложении Telegram.",
    "en": "This number has no account. Sign up in the official Telegram app.",
    "category": "auth"
  },
  "SESSION_PASSWORD_NEEDED": {
    "ru": "Нужен облачный пароль.",
    "en": "A cloud password is required.",
    "category": "auth"
  },
  "NETWORK": {
    "ru": "Нет связи с Telegram. Проверьте интернет и попробуйте ещё раз.",
    "en": "Telegram is unreachable. Check your connection and try again.",
    "category": "retryable"
  },
  "PROXY_INVALID": {
    "ru": "Неверный прокси: ожидается socks5://host:port или host:port",
    "en": "Invalid proxy. Expected socks5://host:port or host:port.",
    "category": "input"
  },
  "NOT_AUTHORIZED": {
    "ru": "Вход в аккаунт не выполнен.",
    "en": "You are not signed in.",
    "category": "auth"
  },
  "AUTH_KEY_UNREGISTERED": {
    "ru": "Сессия завершена на сервере. Войдите заново.",
    "en": "The session ended on the server. Sign in again.",
    "category": "auth"
  },
  "DELETE_REVOKE_UNAVAILABLE": {
    "ru": "Удаление у собеседника недоступно для этого чата.",
    "en": "Deleting for the other participant is unavailable in this chat.",
    "category": "permission"
  },
  "PEER_UNKNOWN": {
    "ru": "Этот чат пока недоступен. Обновите список диалогов.",
    "en": "This chat is not available yet. Refresh the dialog list.",
    "category": "input"
  },
  "PEER_ID_INVALID": {
    "ru": "Чат недоступен или удалён.",
    "en": "The chat is unavailable or has been deleted.",
    "category": "input"
  },
  "PEER_PURGE_INTERRUPTED": {
    "ru": "Удаление чата прервалось перед перезапуском — автоотправка остановлена.",
    "en": "Chat deletion was interrupted before restart. Automatic sending has been stopped.",
    "category": "retryable"
  },
  "USER_NOT_PARTICIPANT": {
    "ru": "Вы не состоите в этом канале или группе.",
    "en": "You are not a member of this channel or group.",
    "category": "permission"
  },
  "USER_ALREADY_PARTICIPANT": {
    "ru": "Вы уже состоите в этом чате.",
    "en": "You are already a member of this chat.",
    "category": "input"
  },
  "CHANNEL_PRIVATE": {
    "ru": "Этот канал или группа приватные — нет доступа.",
    "en": "This channel or group is private. You do not have access.",
    "category": "permission"
  },
  "CHAT_ADMIN_REQUIRED": {
    "ru": "Недостаточно прав администратора для этого действия.",
    "en": "You do not have enough admin rights for this action.",
    "category": "permission"
  },
  "USER_ADMIN_INVALID": {
    "ru": "Нельзя изменить права этого администратора.",
    "en": "You cannot change this administrator’s permissions.",
    "category": "permission"
  },
  "CHAT_FORBIDDEN": {
    "ru": "Нет доступа к этому чату.",
    "en": "You do not have access to this chat.",
    "category": "permission"
  },
  "MESSAGE_DELETE_FORBIDDEN": {
    "ru": "Нет прав на удаление этого сообщения.",
    "en": "You cannot delete this message.",
    "category": "permission"
  },
  "MESSAGE_ID_INVALID": {
    "ru": "Сообщение не найдено или уже удалено.",
    "en": "The message was not found or was deleted.",
    "category": "input"
  },
  "MESSAGE_NOT_MODIFIED": {
    "ru": "Текст сообщения не изменился.",
    "en": "The message did not change.",
    "category": "input"
  },
  "MESSAGE_EDIT_TIME_EXPIRED": {
    "ru": "Время редактирования сообщения истекло.",
    "en": "The message edit window expired.",
    "category": "limit"
  },
  "POLL_OPTION_INVALID": {
    "ru": "Некорректный вариант ответа в опросе.",
    "en": "The selected poll option is invalid.",
    "category": "input"
  },
  "MESSAGE_POLL_CLOSED": {
    "ru": "Опрос уже закрыт.",
    "en": "This poll is already closed.",
    "category": "limit"
  },
  "TOPIC_CLOSED": {
    "ru": "Эта тема закрыта для новых сообщений.",
    "en": "This topic is closed to new messages.",
    "category": "permission"
  },
  "USER_PRIVACY_RESTRICTED": {
    "ru": "Настройки приватности пользователя запрещают это действие.",
    "en": "The user’s privacy settings prevent this action.",
    "category": "permission"
  },
  "CHANNELS_TOO_MUCH": {
    "ru": "Достигнут лимит Telegram по числу каналов и групп.",
    "en": "Telegram channel and group limit reached.",
    "category": "limit"
  },
  "INVITE_HASH_EXPIRED": {
    "ru": "Пригласительная ссылка устарела.",
    "en": "The invite link expired.",
    "category": "limit"
  },
  "INVITE_HASH_INVALID": {
    "ru": "Некорректная пригласительная ссылка.",
    "en": "The invite link is invalid.",
    "category": "input"
  },
  "DATA_INVALID": {
    "ru": "Кнопка бота устарела или недоступна.",
    "en": "The bot button expired or is unavailable.",
    "category": "input"
  },
  "BOT_METHOD_INVALID": {
    "ru": "Бот не поддерживает это действие.",
    "en": "The bot does not support this action.",
    "category": "permission"
  },
  "PROXY_UNSUPPORTED": {
    "ru": "Выбранный прокси не подходит для этого запроса. Выберите SOCKS5 или отключите прокси.",
    "en": "This proxy cannot handle the request. Choose SOCKS5 or turn off the proxy.",
    "category": "input"
  },
  "SUB_INVALID": {
    "ru": "Некорректный адрес или параметры подписки.",
    "en": "The subscription address or its parameters are invalid.",
    "category": "input"
  },
  "TRANSLATE_KEY_INVALID": {
    "ru": "Некорректный API-ключ переводчика.",
    "en": "The translation service API key is invalid.",
    "category": "auth"
  },
  "MEDIA_EMPTY": {
    "ru": "Файл недоступен.",
    "en": "The file is unavailable.",
    "category": "input"
  },
  "MEDIA_PROTECTED": {
    "ru": "Файл защищён от сохранения.",
    "en": "This file is protected from saving.",
    "category": "permission"
  },
  "MEDIA_PROTECTION_UNKNOWN": {
    "ru": "Не удалось проверить защиту файла. Подключитесь к Telegram и повторите.",
    "en": "Could not verify whether this file is protected. Connect to Telegram and try again.",
    "category": "retryable"
  },
  "MEDIA_EXPORT_DIRECTORY": {
    "ru": "Не удалось записать файл ни в «Загрузки», ни в «Документы/project_alpha».",
    "en": "Could not save the file to either Downloads or Documents/project_alpha.",
    "category": "retryable"
  },
  "MEDIA_CACHE_BUSY": {
    "ru": "Файл загружается или очищается. Повторите после завершения.",
    "en": "The file is being downloaded or cleared. Try again when that finishes.",
    "category": "retryable"
  },
  "MEDIA_CDN_REDIRECT": {
    "ru": "Telegram перенаправил этот файл на CDN-сервер (пока не поддерживается).",
    "en": "Telegram redirected this file to a CDN server, which is not supported yet.",
    "category": "retryable"
  },
  "CHANNEL_USERNAME_CHANGED": {
    "ru": "Это имя теперь принадлежит другому каналу. Откройте нужный канал заново и повторите попытку.",
    "en": "This username now belongs to a different channel. Reopen the intended channel and try again.",
    "category": "input"
  },
  "USERNAME_NOT_OCCUPIED": {
    "ru": "Такого имени пользователя нет.",
    "en": "That username does not exist.",
    "category": "input"
  },
  "USERNAME_INVALID": {
    "ru": "Неверное имя пользователя.",
    "en": "The username is invalid.",
    "category": "input"
  },
  "FILE_TOO_BIG": {
    "ru": "Файл больше 2 ГБ — такой пока не отправить.",
    "en": "Files larger than 2 GB cannot be sent yet.",
    "category": "limit"
  },
  "RAW_BODY_TOO_BIG": {
    "ru": "Файл больше 8 МБ нужно отправлять по частям.",
    "en": "Files larger than 8 MB must be uploaded in parts.",
    "category": "limit"
  },
  "FILE_EMPTY": {
    "ru": "Файл пустой.",
    "en": "The file is empty.",
    "category": "input"
  },
  "FORWARD_UNSUPPORTED": {
    "ru": "Из этого канала нельзя скопировать такие сообщения.",
    "en": "Messages from this channel cannot be copied.",
    "category": "permission"
  },
  "CAPTION_TOO_LONG": {
    "ru": "Подпись длиннее 1024 символов.",
    "en": "The caption is longer than 1024 characters.",
    "category": "limit"
  },
  "UPLOAD_FAILED": {
    "ru": "Не удалось загрузить файл.",
    "en": "The file could not be uploaded.",
    "category": "retryable"
  },
  "MEDIA_EPHEMERAL": {
    "ru": "Исчезающие фото и видео сохранить нельзя.",
    "en": "Disappearing photos and videos cannot be saved.",
    "category": "permission"
  },
  "MEDIA_NOT_BURNABLE": {
    "ru": "Посты канала нельзя сжечь вручную — они исчезают по таймеру канала.",
    "en": "Channel posts cannot be burned manually; they disappear according to the channel timer.",
    "category": "permission"
  },
  "MEDIA_PRESERVATION_FAILED": {
    "ru": "Не удалось сохранить копию медиа — сжигание отменено.",
    "en": "Could not save a copy of the media, so burning was canceled.",
    "category": "retryable"
  },
  "NO_DOWNLOADS_DIR": {
    "ru": "Не найдена папка «Загрузки».",
    "en": "The Downloads folder could not be found.",
    "category": "input"
  },
  "MESSAGE_EMPTY": {
    "ru": "Сообщение пустое.",
    "en": "The message is empty.",
    "category": "input"
  },
  "MESSAGE_TOO_LONG": {
    "ru": "Сообщение длиннее 4096 символов.",
    "en": "The message is longer than 4096 characters.",
    "category": "limit"
  },
  "CHAT_WRITE_FORBIDDEN": {
    "ru": "В этот чат нельзя писать.",
    "en": "You cannot write in this chat.",
    "category": "permission"
  },
  "USER_IS_BLOCKED": {
    "ru": "Пользователь вас заблокировал.",
    "en": "This user has blocked you.",
    "category": "permission"
  },
  "WRONG_STAGE": {
    "ru": "Этот шаг входа уже неактуален. Начните вход заново.",
    "en": "This sign-in step is no longer valid. Start signing in again.",
    "category": "auth"
  },
  "NO_MIC": {
    "ru": "Микрофон недоступен.",
    "en": "The microphone is unavailable.",
    "category": "permission"
  },
  "MIC_DENIED": {
    "ru": "Доступ к микрофону запрещён.",
    "en": "Microphone access was denied.",
    "category": "permission"
  },
  "VOICE_CONVERT_FAILED": {
    "ru": "Не удалось обработать запись.",
    "en": "Could not process the recording.",
    "category": "retryable"
  },
  "VOICE_EMPTY": {
    "ru": "Запись пустая.",
    "en": "The recording is empty.",
    "category": "input"
  },
  "CLEANER_LOCAL_DELETE_UNSUPPORTED": {
    "ru": "В каналах и супергруппах сообщения нельзя удалить только у себя — включите «Удалить также у собеседника».",
    "en": "Messages in channels and supergroups cannot be deleted only for you. Enable “Also delete for the other person”.",
    "category": "permission"
  },
  "CLEANER_BUSY": {
    "ru": "Очистка сообщений уже выполняется.",
    "en": "Message cleanup is already in progress.",
    "category": "retryable"
  },
  "FLOOD_WAIT": {
    "ru": "Telegram просит подождать {duration} перед следующей попыткой.",
    "en": "Telegram asks you to wait {duration} before trying again.",
    "category": "retryable"
  },
  "SLOWMODE_WAIT": {
    "ru": "В этом чате можно отправить сообщение через {duration}.",
    "en": "You can send another message in {duration} in this chat.",
    "category": "retryable"
  },
  "MEDIA_CAPTION_TOO_LONG": {
    "ru": "Подпись длиннее допустимого лимита Telegram.",
    "en": "The caption exceeds Telegram’s limit.",
    "category": "limit"
  },
  "BOT_RESPONSE_TIMEOUT": {
    "ru": "Бот не ответил вовремя. Повторите запрос.",
    "en": "The bot did not respond in time. Try again.",
    "category": "retryable"
  },
  "INLINE_RESULT_EXPIRED": {
    "ru": "Результат инлайн-бота устарел. Запросите его заново.",
    "en": "The inline bot result expired. Request it again.",
    "category": "retryable"
  },
  "FILE_PARTS_INVALID": {
    "ru": "Telegram отклонил части файла. Повторите загрузку.",
    "en": "Telegram rejected the file parts. Upload it again.",
    "category": "input"
  },
  "STORAGE": {
    "ru": "Не удалось обратиться к локальным данным. Повторите попытку.",
    "en": "Could not access local data. Please try again.",
    "category": "retryable"
  },
  "OFFLINE": {
    "ru": "Нет связи. Проверьте подключение и повторите попытку.",
    "en": "You are offline. Check your connection and try again.",
    "category": "retryable"
  },
  "ERASE_FAILED": {
    "ru": "Не удалось завершить очистку аккаунта. Попробуйте ещё раз.",
    "en": "Could not finish clearing the account. Please try again.",
    "category": "retryable"
  },
  "QR_FAILED": {
    "ru": "Не удалось построить QR-код. Попробуйте ещё раз.",
    "en": "Could not generate the QR code. Please try again.",
    "category": "retryable"
  },
  "PARTIAL_DELETE": {
    "ru": "Удалена только часть сообщений.",
    "en": "Only some messages were deleted.",
    "category": "retryable"
  },
  "PARTIAL_DELETE_CACHE_FAILED": {
    "ru": "Часть сообщений удалена, но локальный список не обновился. Обновите его.",
    "en": "Some messages were deleted, but the local list did not update. Refresh it.",
    "category": "retryable"
  },
  "STAGING_QUOTA": {
    "ru": "Слишком много незавершённых загрузок. Завершите или отмените часть загрузок и повторите попытку.",
    "en": "There are too many unfinished uploads. Finish or cancel some uploads, then try again.",
    "category": "limit"
  }
} as const satisfies Record<string, TelegramErrorEntry>;

function formatWait(seconds: number, locale: ErrorLocale): string {
  if (locale === "en") {
    if (seconds < 60) return `${seconds} s`;
    const minutes = Math.ceil(seconds / 60);
    if (minutes < 60) return `${minutes} min`;
    return `${Math.ceil(minutes / 60)} h`;
  }
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} мин`;
  return `${Math.ceil(minutes / 60)} ч`;
}

/** Formats backend UiError values without adding an i18n runtime to the app. */
export function formatUiError(err: CatalogUiError, locale: ErrorLocale = "ru"): string {
  const entry = (TELEGRAM_ERRORS as Record<string, TelegramErrorEntry>)[err.code];
  if (err.waitSeconds != null) {
    if (entry) return entry[locale].replaceAll("{duration}", formatWait(err.waitSeconds, locale));
    return locale === "en"
      ? `Telegram asks you to wait ${formatWait(err.waitSeconds, locale)} before trying again.`
      : `Telegram просит подождать ${formatWait(err.waitSeconds, locale)} перед следующей попыткой.`;
  }
  if (entry?.[locale].includes("{duration}")) {
    return entry[locale].replaceAll("{duration}", locale === "en" ? "a little while" : "некоторое время");
  }
  if (err.code === "PARTIAL_DELETE" || err.code === "PARTIAL_DELETE_CACHE_FAILED") {
    const deleted = /^Удалено (\d+) из (\d+) сообщений(?:[:,.]|$)/.exec(err.message);
    if (deleted) {
      if (err.code === "PARTIAL_DELETE_CACHE_FAILED") return locale === "en"
        ? `Deleted ${deleted[1]} of ${deleted[2]} messages, but the local list did not update. Refresh it.`
        : `Удалено ${deleted[1]} из ${deleted[2]} сообщений, но локальный список не обновился. Обновите его.`;
      return locale === "en"
        ? `Deleted ${deleted[1]} of ${deleted[2]} messages. Some messages could not be deleted.`
        : `Удалено ${deleted[1]} из ${deleted[2]} сообщений. Некоторые сообщения не удалось удалить.`;
    }
  }
  if (entry) return entry[locale];
  // RPC and backend messages are not a stable user interface. They may be
  // English, expose implementation detail, or change without a release. Keep
  // the stable code visible so support can diagnose the failure without
  // surfacing the raw internal message to everyone.
  const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(err.code) ? err.code : "UNKNOWN_ERROR";
  return locale === "en"
    ? `The action failed. Try again. Error code: ${code}`
    : `Не удалось выполнить действие. Повторите. Код ошибки: ${code}`;
}

export function errorCategory(code: string): ErrorCategory | null {
  return (TELEGRAM_ERRORS as Record<string, TelegramErrorEntry>)[code]?.category ?? null;
}
