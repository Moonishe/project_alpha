// Demo mode: answers every backend command with made-up data, so the real
// interface can be shown without an account. Nothing here talks to Telegram.
import { mockIPC } from "@tauri-apps/api/mocks";

const now = Math.floor(Date.now() / 1000);
const min = 60;
const hour = 3600;
const day = 86400;

/** A soft picture as an SVG data URL: two-colour gradient with shapes. */
function picture(a: string, b: string, w = 640, h = 420, extra = ""): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>
    <rect width="${w}" height="${h}" fill="url(#g)"/>
    <circle cx="${w * 0.78}" cy="${h * 0.28}" r="${h * 0.12}" fill="#fff" fill-opacity=".55"/>
    <path d="M0 ${h * 0.78} L${w * 0.28} ${h * 0.5} L${w * 0.5} ${h * 0.7} L${w * 0.7} ${h * 0.45} L${w} ${h * 0.75} V${h} H0Z" fill="#000" fill-opacity=".22"/>
    <path d="M0 ${h * 0.9} L${w * 0.35} ${h * 0.68} L${w * 0.62} ${h * 0.86} L${w} ${h * 0.7} V${h} H0Z" fill="#000" fill-opacity=".25"/>
    ${extra}
  </svg>`;
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

/** A face-less avatar: gradient with a simple silhouette. */
function avatar(a: string, b: string): string {
  return picture(
    a,
    b,
    160,
    160,
    `<circle cx="80" cy="64" r="28" fill="#fff" fill-opacity=".85"/><path d="M28 160c4-34 26-52 52-52s48 18 52 52z" fill="#fff" fill-opacity=".85"/>`,
  );
}

const ME = { id: 1000, name: "Демо", username: "project_alpha_demo", phone: null, photoId: "p1000" };
const SAVED = 1000;
const ANNA = 1001;

type Row = Record<string, unknown>;

const dialogs: Row[] = [
  dialog(ANNA, "user", "Анна Морозова", "Скинь потом билд, хочу потыкать 🙌", now - 4 * min, false, 3, { pinned: true, photo: "p1001", unread: 0, readOutbox: 9999, presence: { kind: "online", at: now + 300 } }),
  dialog(1002, "group", "Команда project_alpha", "Максим: память в трее 5,7 МБ, проверил", now - 18 * min, false, 0, { unread: 4, photo: "p1002" }),
  dialog(1003, "user", "Максим Котов", "Ок, завтра созвонимся", now - 52 * min, true, 0, { photo: "p1003", readOutbox: 99, presence: { kind: "offline", at: now - 20 * min } }),
  dialog(-1001004, "channel", "Rust по-русски", "Вышел Rust 1.95: что нового в async", now - 2 * hour, false, 0, { unread: 12, photo: "p1004", muted: true }),
  dialog(1005, "user", "Лиза", "Фото с выходных 📷", now - 5 * hour, false, 0, { unreadReactions: 1, photo: "p1005", presence: { kind: "recently", at: 0 } }),
  dialog(1006, "group", "Дизайн-ревью", "Иконку обновил, глянь", now - 9 * hour, true, 0, { readOutbox: 99, photo: "p1006" }),
  dialog(1007, "user", "Игорь", "Спасибо!", now - day, false, 0, { presence: { kind: "week", at: 0 } }),
  dialog(SAVED, "saved", "", "Список идей для релиза", now - 2 * day, true, 0, {}),
  dialog(1008, "channel", "project_alpha Updates", "α 0.0.0.1 «Исток»: Fluid Liquid Glass 2.0", now - 3 * day, false, 0, { photo: "p1008" }),
  dialog(1009, "user", "Ольга Белова", "Договорились 👍", now - 4 * day, false, 0, { photo: "p1009" }),
];

function dialog(
  id: number,
  kind: string,
  title: string,
  lastText: string,
  lastDate: number,
  lastOutgoing: boolean,
  _x: number,
  o: { muted?: boolean; pinned?: boolean; photo?: string; unread?: number; unreadReactions?: number; readOutbox?: number; presence?: Row },
): Row {
  return {
    id,
    kind,
    title,
    photoId: o.photo ?? null,
    lastText,
    lastDate,
    lastOutgoing,
    lastId: 100,
    unread: o.unread ?? 0,
    pinned: o.pinned ?? false,
    archived: false,
    localPinOrder: 0,
    readOutbox: o.readOutbox ?? 0,
    unreadReactions: o.unreadReactions ?? 0,
    muted: o.muted ?? false,
    contact: kind === "user",
    bot: false,
    presence: o.presence ?? null,
  };
}

let nextId = 1;
function message(peerId: number, out: boolean, text: string, date: number, extra: Row = {}): Row {
  return {
    id: nextId++,
    peerId,
    senderId: out ? ME.id : peerId,
    senderName: out ? ME.name : "Анна Морозова",
    date,
    text,
    kind: "text",
    outgoing: out,
    edited: false,
    imageW: 0,
    imageH: 0,
    fileName: "",
    fileSize: 0,
    playable: false,
    duration: 0,
    groupedId: null,
    reactions: [],
    replyToId: null,
    entities: [],
    web: null,
    ...extra,
  };
}

const t0 = now - 50 * min;
const annaChat: Row[] = [
  message(ANNA, false, "Привет! Слышала, ты свой клиент Telegram пишешь?", t0 - day),
  message(ANNA, true, "Да, project_alpha. Rust + WebView2, без TDLib", t0 - day + 2 * min),
  message(ANNA, true, "Главная цель — чтобы почти не ел память", t0 - day + 2 * min + 20),
  message(ANNA, false, "И сколько выходит?", t0 - day + 5 * min, { reactions: [{ emoji: "🤔", count: 1, mine: false }] }),
  message(ANNA, true, "Около 70 МБ с открытым окном, а в трее 5–6 МБ", t0 + 1 * min, { reactions: [{ emoji: "🔥", count: 1, mine: false }] }),
  message(ANNA, false, "Ого, это меньше, чем одна вкладка браузера 😄", t0 + 3 * min),
  message(ANNA, true, "", t0 + 6 * min, {
    kind: "photo",
    imageW: 640,
    imageH: 400,
    playable: true,
  }),
  message(ANNA, true, "Вот так сейчас выглядит, тёмная тема и узор свой", t0 + 6 * min + 10),
  message(ANNA, false, "Красиво! А реакции и ответы есть?", t0 + 20 * min, { reactions: [{ emoji: "❤️", count: 1, mine: true }] }),
];
const replyTarget = annaChat[8].id as number;
const readReceiptMsgId = annaChat[4].id as number;
const burstAt = now - 5 * min;
const stickerBurstAt = now - 6 * min;
annaChat.push(
  message(ANNA, true, "Есть: реакции, ответы, пересылка, правка, галочки прочтения", t0 + 22 * min, { replyToId: replyTarget }),
  message(ANNA, true, "Код тут: github.com/Moonishe/project_alpha — пиши @anna_design. Секрет: работает без TDLib, а сборка — npm run build", t0 + 30 * min, {
    entities: [{"kind":"bold","offset":0,"length":7},{"kind":"url","offset":9,"length":34},{"kind":"mention","offset":51,"length":12},{"kind":"spoiler","offset":73,"length":18},{"kind":"code","offset":104,"length":13}],
    web: { url: "https://example.com/project_alpha", site: "GitHub", title: "project_alpha", description: "Лёгкий клиент Telegram на Rust: около 70 МБ ОЗУ, 7 МБ exe." },
  }),
  message(ANNA, false, "", t0 + 40 * min, { kind: "video", imageW: 640, imageH: 360, playable: true, duration: 42, fileSize: 5200000 }),
  message(ANNA, false, "", t0 + 41 * min, { kind: "voice", playable: true, duration: 17, fileSize: 41000 }),
  message(ANNA, false, "", t0 + 42 * min, {
    kind: "round",
    fileName: "video.mp4",
    imageW: 360,
    imageH: 360,
    playable: true,
    duration: 14,
    fileSize: 842000,
    reactions: [{ emoji: "❤️", count: 1, mine: true }],
  }),
  ...Array.from({ length: 6 }, (_, i) =>
    message(ANNA, false, "🦊", stickerBurstAt, {
      kind: "sticker",
      fileName: "sticker.webp",
      imageW: 512,
      imageH: 512,
      reactions: i === 0 ? [{ emoji: "🔥", count: 2, mine: false }] : [],
    }),
  ),
  message(ANNA, false, "Ок, бегу!", burstAt),
  message(ANNA, false, "Ок, бегу!", burstAt),
  message(ANNA, false, "Ок, бегу!", burstAt),
  message(ANNA, false, "Ок, бегу!", burstAt),
  message(ANNA, false, "Ок, бегу!", burstAt),
  message(ANNA, false, "Скинь потом билд, хочу потыкать 🙌", now - 4 * min),
);
const photoMessageId = annaChat[6].id as number;

const groupChat: Row[] = [
  { ...message(1002, false, "Собрал релиз, exe 6,4 МБ", now - 40 * min), senderId: 1003, senderName: "Максим Котов" },
  { ...message(1002, false, "Память в трее 5,7 МБ, проверил", now - 18 * min), senderId: 1003, senderName: "Максим Котов" },
];

const channelPost = {
  ...message(-1001004, false, "Вышел Rust 1.95: что нового в async и стабилизация pin-эргономики", now - 2 * hour, {
    comments: true,
    repliesCount: 3,
    forwards: 1420,
  }),
  senderId: -1001004,
  senderName: "Rust по-русски",
};
const channelAdPost = {
  ...message(-1001004, false, "#реклама Скидка 30% на облачный CI для Rust-проектов по промокоду ALPHA", now - 90 * min, {
    forwards: 85,
  }),
  senderId: -1001004,
  senderName: "Rust по-русски",
};
const channelChat: Row[] = [channelPost, channelAdPost];

const channelComments: Row[] = [
  {
    ...message(-1009999, false, "Отлично, ждали Pin API уже два релиза!", now - 95 * min),
    senderId: 1003,
    senderName: "Максим Котов",
  },
  {
    ...message(-1009999, false, "Проверял на project_alpha — сборка стала на 12% быстрее 🚀", now - 72 * min),
    senderId: ANNA,
    senderName: "Анна Морозова",
  },
  {
    ...message(-1009999, true, "Да, размер exe почти не изменился!", now - 54 * min),
    senderId: ME.id,
    senderName: ME.name,
  },
];

const images: Record<string, string> = {
  p1000: avatar("#5a4ff0", "#2fd2c6"),
  p1001: avatar("#f78fb3", "#c56cf0"),
  p1002: avatar("#2a8cf0", "#2fd2c6"),
  p1003: avatar("#f7b731", "#fa8231"),
  p1004: avatar("#e15f41", "#c44569"),
  p1005: avatar("#26de81", "#20bf6b"),
  p1006: avatar("#a55eea", "#4b7bec"),
  p1008: avatar("#45aaf2", "#2d98da"),
  p1009: avatar("#fd9644", "#fc5c65"),
  p2000: avatar("#45aaf2", "#5a4ff0"),
};
const photo = picture("#607995", "#a9b8ce");

const demoSettings: Row = {
  ghostRead: false,
  ghostTyping: false,
  ghostOnline: false,
  saveDeleted: false,
  saveTtl: false,
  cacheRemovedChats: false,
  stripTrackingOnOpen: true,
  stripTrackingOnPaste: true,
  dateOfForwardedMsg: true,
  showResultsBeforeVoting: true,
  unlimitedPins: false,
  showSeconds: true,
  lazyAccounts: false,
  proxyUrl: "",
  deviceModel: "",
  systemVersion: "",
  appVersion: "",
};

const demoAccounts: Row[] = [
  {
    slot: String(ME.id),
    userId: ME.id,
    name: ME.name,
    username: ME.username,
    phone: ME.phone,
    photoId: ME.photoId,
    unread: 0,
    online: true,
  },
  {
    slot: "2000",
    userId: 2000,
    name: "Рабочий",
    username: "project_alpha_work",
    phone: null,
    photoId: "p2000",
    unread: 2,
    online: false,
  },
];

let demoUpdateChannel: "stable" | "unstable" = "unstable";

const info: Row = {
  id: ANNA,
  kind: "user",
  title: "Анна Морозова",
  photoId: "p1001",
  username: "anna_design",
  phone: "79001234567",
  about: "Дизайнер интерфейсов. Люблю тёмные темы и быстрые приложения.",
  members: null,
  online: null,
  birthday: "14.03",
  commonChats: 2,
  inviteLink: null,
  muted: false,
  media: [
    { kind: "photo", count: 24 },
    { kind: "file", count: 6 },
    { kind: "link", count: 11 },
  ],
};

let demoLocalChannels: Row[] = [
  {
    peerId: -1001004,
    accessHash: 1004001,
    username: "rust_ru",
    title: "Rust по-русски",
    photoId: null,
    lastMsgId: Number(channelAdPost.id),
    unreadCount: 2,
    lastText: String(channelPost.text),
    lastDate: now - 2 * hour,
    addedAt: now - 3 * day,
  },
];

mockIPC((cmd, args) => {
  const a = (args ?? {}) as Record<string, unknown>;
  switch (cmd) {
    case "get_state":
      return { stage: "ready", me: ME };
    case "plugin:app|version":
      return "0.0.2-unstable.1";
    case "cached_dialogs":
      return dialogs;
    case "load_dialogs":
      return { dialogs, done: true };
    case "cached_history":
    case "history":
      if (a.beforeId) return [];
      if (a.peerId === ANNA) return [...annaChat].reverse();
      if (a.peerId === 1002) return [...groupChat].reverse();
      if (a.peerId === -1001004) return [...channelChat].reverse();
      return [];
    case "peer_presence":
      return (dialogs.find((d) => d.id === a.peerId)?.presence as Row) ?? null;
    case "chat_receipts":
      return a.peerId === ANNA ? [{ maxId: readReceiptMsgId, at: t0 + 5 * min }] : [];
    case "list_local_message_pins":
      return [];
    case "inspect_round_video":
      return {
        platform: "iOS",
        confidence: "high",
        majorBrand: "mp42",
        encoder: "CoreMedia",
        fileName: "video.mp4",
        fileSize: 842000,
        note: "Определено по метаданным контейнера MP4",
      };
    case "list_local_channels":
      return [...demoLocalChannels];
    case "add_local_channel": {
      const raw = String(a.usernameOrLink ?? "").trim().replace(/^https?:\/\/t\.me\//, "").replace(/^@/, "");
      const peerId = -1002000 - demoLocalChannels.length;
      const channel: Row = {
        peerId,
        accessHash: Math.abs(peerId) * 10,
        username: raw || `channel_${demoLocalChannels.length + 1}`,
        title: raw ? `@${raw}` : "Локальный канал",
        photoId: null,
        lastMsgId: 1,
        unreadCount: 1,
        lastText: "Последний пост в локальном канале",
        lastDate: now - 10 * min,
        addedAt: now,
      };
      demoLocalChannels = [channel, ...demoLocalChannels];
      return { channel, softWarning: demoLocalChannels.length > 30 };
    }
    case "remove_local_channel":
      demoLocalChannels = demoLocalChannels.filter((c) => c.peerId !== a.peerId);
      return null;
    case "mark_local_channel_read":
      demoLocalChannels = demoLocalChannels.map((c) => (c.peerId === a.peerId ? { ...c, unreadCount: 0 } : c));
      return null;
    case "refresh_local_channels":
      return { refreshed: demoLocalChannels.length, newMessages: 0, floodWaitSec: null };
    case "channel_status": {
      const isLocal = demoLocalChannels.some((c) => c.peerId === a.peerId);
      return { joined: !isLocal, canPost: false, isPublic: true, username: "rust_ru", isLocal };
    }
    case "join_channel":
      demoLocalChannels = demoLocalChannels.filter((c) => c.peerId !== a.peerId);
      return { joined: true, canPost: false, isPublic: true, username: "rust_ru", isLocal: false };
    case "peer_info":
      return a.peerId === ANNA ? info : { ...info, id: a.peerId, title: "Демо", media: [] };
    case "shared_media":
      if (a.kind === "pinned") return a.peerId === ANNA ? [annaChat[4]] : [];
      return a.kind === "media" && !a.beforeId
        ? Array.from({ length: 9 }, (_, i) => ({
            ...message(ANNA, i % 2 === 0, "", now - i * day, { kind: "photo", imageW: 400, imageH: 400 }),
            id: 5000 + i,
          }))
        : [];
    case "avatar":
      return images[String(a.photoId)] ?? "";
    case "message_image":
      return a.messageId === photoMessageId || Number(a.messageId) >= 5000
        ? picture(
            ["#4b7bec", "#f78fb3", "#26de81", "#fa8231", "#a55eea"][Number(a.messageId) % 5],
            ["#26de81", "#c56cf0", "#45aaf2", "#f7b731", "#2fd2c6"][Number(a.messageId) % 5],
          )
        : photo;
    case "message_file":
      return photo;
    case "contacts":
      return dialogs
        .filter((d) => d.kind === "user")
        .map((d) => ({ id: d.id, title: d.title, photoId: d.photoId, presence: d.presence }));
    case "send_file":
      return message(ANNA, true, "", Math.floor(Date.now() / 1000), { kind: "photo", imageW: 640, imageH: 400, playable: true });
    case "subscribe": {
      // Keep the event channel: demoEmit() then plays events as if Telegram sent them.
      const channel = a.onEvent as { onmessage: (events: unknown[]) => void };
      (window as unknown as { demoEmit: (events: unknown[]) => void }).demoEmit = (events) => channel.onmessage(events);
      return null;
    }
    case "cache_size":
    case "clear_cache":
      return cmd === "cache_size" ? 48_500_000 : 0;
    case "plugin:autostart|is_enabled":
      return false;
    case "accounts_list":
      return demoAccounts;
    case "get_settings":
      return { ...demoSettings };
    case "set_setting":
      if (typeof a.key === "string" && a.key in demoSettings && typeof a.value === "boolean") {
        demoSettings[a.key] = a.value;
      }
      return { ...demoSettings };
    case "set_proxy":
      demoSettings.proxyUrl = String(a.url ?? "");
      return { ...demoSettings };
    case "set_device_fingerprint":
      demoSettings.deviceModel = String(a.deviceModel ?? "");
      demoSettings.systemVersion = String(a.systemVersion ?? "");
      demoSettings.appVersion = String(a.appVersion ?? "");
      return { ...demoSettings };
    case "upcoming_birthdays": {
      const today = new Date();
      const later = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 3);
      return [
        {
          peerId: ANNA,
          name: "Анна Морозова",
          photoId: "p1001",
          day: today.getDate(),
          month: today.getMonth() + 1,
          year: 1998,
        },
        {
          peerId: 1003,
          name: "Максим Котов",
          photoId: "p1003",
          day: later.getDate(),
          month: later.getMonth() + 1,
          year: 1995,
        },
      ];
    }
    case "transcribe_media":
      return new Promise<string>((resolve) =>
        setTimeout(
          () => resolve("Привет! Очень понравился новый интерфейс — скинь билд, хочу проверить в деле."),
          250,
        ),
      );
    case "get_discussion_message":
      return { discussionPeerId: -1009999, topMsgId: 9001 };
    case "get_replies":
      if (a.beforeId) return [];
      return [...channelComments].reverse();
    case "outgoing_queue":
      return [];
    case "outgoing_staging_generation":
      return "0";
    case "stage_file":
      return undefined;
    case "submit_outgoing":
    case "send_message": {
      const peerId = Number(a.peerId ?? ANNA);
      const submission = a.submission as { body?: string; markdown?: string; caption?: string } | undefined;
      const sent = message(peerId, true, String(a.text ?? submission?.body ?? submission?.markdown ?? submission?.caption ?? ""), Math.floor(Date.now() / 1000), {
        replyToId: typeof a.replyTo === "number" ? a.replyTo : null,
      });
      if (peerId === -1009999) {
        channelComments.push(sent);
        channelPost.repliesCount = Number(channelPost.repliesCount ?? 0) + 1;
      } else if (peerId === ANNA) {
        annaChat.push(sent);
      } else if (peerId === 1002) {
        groupChat.push(sent);
      }
      return cmd === "submit_outgoing" ? { queued: false, messages: [sent] } : sent;
    }
    case "cleaner_count_own":
      return 42;
    case "cleaner_purge_own": {
      const onProgress = a.onProgress as { onmessage?: (p: unknown) => void } | undefined;
      const peerId = Number(a.peerId ?? ANNA);
      onProgress?.onmessage?.({
        peerId,
        scanned: 42,
        deleted: 42,
        total: 42,
        done: true,
        cancelled: false,
        error: null,
      });
      return null;
    }
    case "cleaner_cancel":
    case "delete_chat":
    case "clear_history":
      return null;
    case "ghost_exceptions":
    case "ghost_typing_exceptions":
      return [];
    case "folders":
      return [
        { id: 1, title: "Личные", emoticon: null, contacts: true, nonContacts: true, groups: false, channels: false, bots: false, excludeMuted: false, excludeRead: false, excludeArchived: true, include: [], exclude: [] },
        { id: 2, title: "Пк/Телефончи", emoticon: null, contacts: false, nonContacts: false, groups: false, channels: false, bots: false, excludeMuted: false, excludeRead: false, excludeArchived: true, include: [1008, -1001004], exclude: [] },
        { id: 3, title: "Нейронки", emoticon: null, contacts: false, nonContacts: false, groups: false, channels: false, bots: false, excludeMuted: false, excludeRead: false, excludeArchived: true, include: [1006, 1008], exclude: [] },
        { id: 4, title: "Работа", emoticon: null, contacts: false, nonContacts: false, groups: true, channels: false, bots: false, excludeMuted: false, excludeRead: false, excludeArchived: true, include: [1003], exclude: [] },
      ];
    case "search_chat":
      return annaChat.filter((m) => String(m.text).toLowerCase().includes(String(a.query).toLowerCase())).reverse();
    case "search_global":
      return annaChat
        .filter((m) => String(m.text).toLowerCase().includes(String(a.query).toLowerCase()))
        .map((m) => ({ message: m, peer: { kind: "user", title: "Анна Морозова", photoId: "p1001" } }));
    case "resolve_username":
      return { id: ANNA, kind: "user", title: "Анна Морозова", photoId: "p1001" };
    case "user_approx_activity":
      return {
        at: now - 4 * min,
        source: "message",
        chatTitle: "Команда project_alpha",
      };
    case "current_session_device":
      return {
        deviceModel: "project_alpha Desktop",
        platform: "Windows 11",
        systemVersion: "Windows 11",
        appName: "project_alpha",
        appVersion: "5.13.1",
        country: "RU",
      };
    case "group_members":
      return [
        { id: ME.id, username: ME.username, firstName: ME.name, lastName: "", isBot: false, isSelf: true },
        { id: ANNA, username: "anna_design", firstName: "Анна", lastName: "Морозова", isBot: false, isSelf: false },
        { id: 1003, username: "max_kotov", firstName: "Максим", lastName: "Котов", isBot: false, isSelf: false },
      ];
    case "scam_registry_status":
      return { entryCount: 0, updatedAt: null };
    case "moderation_blocked_peers":
      return [];
    case "app_passcode_status":
      return {
        enabled: false,
        hasPanicCode: false,
        autoLockMinutes: 0,
        failedAttempts: 0,
        cooldownRemainingSec: 0,
        corrupt: false,
      };
    case "plugins_list":
      return { plugins: [], safeMode: false, strikes: 0 };
    case "stories_list":
      return [
        {
          peerId: ANNA,
          title: "Анна Морозова",
          username: "anna",
          photoId: "p1001",
          archived: false,
          muted: false,
          storiesHidden: false,
          maxReadId: 0,
          unreadCount: 1,
          items: [
            {
              id: 1,
              peerId: ANNA,
              date: now - 300,
              expireDate: now + 3600,
              caption: "История Анны",
              kind: "photo",
              duration: 0,
              pinned: false,
              closeFriends: false,
              noforwards: false,
              out: false,
              viewsCount: 7,
            },
          ],
        },
        {
          peerId: 1099,
          title: "Архивный канал",
          username: "arch_demo",
          photoId: null,
          archived: true,
          muted: false,
          storiesHidden: false,
          maxReadId: 0,
          unreadCount: 1,
          items: [
            {
              id: 2,
              peerId: 1099,
              date: now - 180,
              expireDate: now + 3600,
              caption: "История из архива",
              kind: "photo",
              duration: 0,
              pinned: false,
              closeFriends: false,
              noforwards: false,
              out: false,
              viewsCount: 14,
            },
          ],
        },
      ];
    case "updater_get_channel":
      return demoUpdateChannel;
    case "updater_set_channel": {
      const next = String(a.channel ?? "");
      if (next === "stable" || next === "unstable") demoUpdateChannel = next;
      return demoUpdateChannel;
    }
    case "updater_status":
      return { configured: true, channel: demoUpdateChannel, downloadedVersion: null };
    case "updater_check":
      return { status: "upToDate" };
    case "get_app_version":
    case "plugin:app|version":
      return "0.0.2-unstable.1";
    case "lookup_wiki_summary":
      return {
        title: String(a.query ?? "Эллада"),
        description: "самоназвание Греции и античной греческой культуры",
        extract: "Эллада — историческое и современное самоназвание Греции, вдохновившее стиль и иконографику project_alpha.",
        url: "https://ru.wikipedia.org/wiki/%D0%AD%D0%BB%D0%BB%D0%B0%D0%B4%D0%B0",
        lang: String(a.lang ?? "ru"),
      };
    case "lookup_github_info":
      return {
        kind: "repo",
        title: String(a.target ?? "Moonishe/project_alpha"),
        subtitle: "Rust · Svelte 5 · MIT",
        bio: "Fluid Liquid Glass 2.0 desktop Telegram client",
        url: "https://github.com/Moonishe/project_alpha",
        language: "Rust",
        primaryMetricLabel: "Звёзды",
        primaryMetricValue: 128,
        secondaryMetricLabel: "Форки",
        secondaryMetricValue: 14,
        tertiaryMetricLabel: "Issues",
        tertiaryMetricValue: 2,
      };
    case "set_typing":
    case "set_active_chat":
    case "set_unread":
    case "mark_read":
    case "set_muted":
      return null;
    default:
      return null;
  }
});

// Images come back as data URLs; serve them as they are.
(window as unknown as { __TAURI_INTERNALS__: { convertFileSrc: (p: string) => string } }).__TAURI_INTERNALS__.convertFileSrc = (
  path: string,
) => path;

const params = new URLSearchParams(location.search);
const scene = params.get("scene") ?? "chat";
const glassParam = params.get("glass");
const foldersParam = params.get("folders");
try {
  localStorage.removeItem("project_alpha.sidebarWidth");
  localStorage.removeItem("project_alpha.infoDocked");
} catch {
  // Storage may be off; the defaults are fine.
}

const { settings } = await import("../src/lib/settings.svelte");
if (glassParam === "realistic" || glassParam === "natural" || glassParam === "soft") {
  settings.glassTier = glassParam;
  settings.highQuality = true;
} else if (glassParam === "off") {
  settings.highQuality = false;
}
if (foldersParam === "side" || foldersParam === "top") {
  settings.folderPosition = foldersParam;
}
if (!settings.groqApiKey) {
  settings.groqApiKey = "gsk_demo_preview";
}
const { chooseTheme } = await import("../src/lib/theme");
chooseTheme(scene === "light" ? "light" : "dark");

await import("../src/main");

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Scenes for screenshots: ?scene=chat | context | menu | light | contacts | list
async function openAnna() {
  for (let i = 0; i < 100; i++) {
    const row = [...document.querySelectorAll<HTMLButtonElement>(".dialog")].find((b) =>
      b.textContent?.includes("Анна Морозова"),
    );
    if (row) {
      row.click();
      return;
    }
    await wait(50);
  }
}

if (scene !== "list") await openAnna();
for (let i = 0; i < 100 && document.querySelectorAll(".message").length < 5; i++) await wait(50);
await wait(400);
if (scene === "context") {
  const bubbles = [...document.querySelectorAll<HTMLElement>(".message")];
  const target = bubbles[bubbles.length - 3];
  const box = target?.getBoundingClientRect();
  if (target && box) {
    target.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 60, clientY: box.top + 10 }),
    );
  }
} else if (scene === "typing") {
  const host = window as unknown as { demoEmit?: (events: unknown[]) => void };
  for (let i = 0; i < 100 && !host.demoEmit; i++) await wait(50);
  host.demoEmit?.([
    { account: String(ME.id), event: { type: "typing", peerId: ANNA, userId: ANNA, action: "typing" } },
    { account: String(ME.id), event: { type: "typing", peerId: 1002, userId: 1003, action: "voice" } },
  ]);
} else if (scene === "menu") {
  document.querySelector<HTMLButtonElement>('aside header button[aria-label="Меню"]')?.click();
} else if (scene === "contacts") {
  document.querySelector<HTMLButtonElement>('aside header button[aria-label="Меню"]')?.click();
  await wait(100);
  [...document.querySelectorAll<HTMLButtonElement>(".drawer button")].find((b) => b.textContent?.includes("Контакты"))?.click();
}
