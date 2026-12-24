// Demo mode: answers every backend command with made-up data, so the real
// interface can be shown without an account. Nothing here talks to Telegram.
import { mockIPC } from "@tauri-apps/api/mocks";
import pkg from "../package.json";
import { demoProfile, demoSong, eveningPortrait, portrait, showcase, summerPortrait } from "./profile";
import { localToday } from "../src/lib/activityCalendar";
import { demoCommonGroups, demoPeerInfo } from "./peerInfo";

const DEMO_SAMPLE_PDF_TEXT = [
  "%PDF-1.4",
  "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
  "2 0 obj << /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >> endobj",
  "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj",
  "4 0 obj << /Length 58 >> stream",
  "BT /F1 14 Tf 40 720 Td (Oxigram Roadmap - Page 1) Tj ET",
  "endstream endobj",
  "5 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R >> endobj",
  "6 0 obj << /Length 62 >> stream",
  "BT /F1 14 Tf 40 720 Td (Local PDF Viewer Demo - Page 2) Tj ET",
  "endstream endobj",
  "7 0 obj << /Title (Oxigram Roadmap) /Author (project_alpha) >> endobj",
  "trailer << /Root 1 0 R /Info 7 0 R >>",
  "%%EOF",
].join("\n");
const DEMO_SAMPLE_PDF_BYTES = new TextEncoder().encode(DEMO_SAMPLE_PDF_TEXT);

function profileGiftItems(collectionId?: unknown) {
  return demoProfile.gifts.filter(g => collectionId == null || (g.artwork === "planet" ? 1 : 2) === collectionId);
}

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

const demoStickerSet = {
  id: "demo-sticker-pack",
  accessHash: "0",
  title: "Демо-пак",
  shortName: "demo_pack",
  count: 3,
};
const demoStickerItems = [
  { docId: "demo-sticker-fox", alt: "Лиса", mimeType: "image/webp", width: 512, height: 512, animated: false, video: false },
  { docId: "demo-sticker-star", alt: "Звезда", mimeType: "image/webp", width: 512, height: 512, animated: false, video: false },
  { docId: "demo-sticker-heart", alt: "Сердце", mimeType: "image/webp", width: 512, height: 512, animated: false, video: false },
];
const demoSavedGifs = [
  { docId: "demo-gif-wave", mimeType: "image/gif", width: 640, height: 360 },
];
const demoPickerThumbs: Record<string, string> = {
  "demo-sticker-fox": picture("#fb923c", "#db2777", 180, 180, '<text x="90" y="120" text-anchor="middle" font-size="82">🦊</text>'),
  "demo-sticker-star": picture("#38bdf8", "#6366f1", 180, 180, '<text x="90" y="120" text-anchor="middle" font-size="82">⭐</text>'),
  "demo-sticker-heart": picture("#fb7185", "#be123c", 180, 180, '<text x="90" y="120" text-anchor="middle" font-size="82">💖</text>'),
  "demo-gif-wave": picture("#06b6d4", "#8b5cf6", 320, 180, '<text x="160" y="112" text-anchor="middle" font-size="58">👋</text>'),
};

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
  message(ANNA, false, "", now - 5 * min, {
    kind: "file",
    fileName: "oxigram-roadmap.pdf",
    fileSize: DEMO_SAMPLE_PDF_BYTES.byteLength,
    mime: "application/pdf",
  }),
  message(ANNA, false, "", now - 4 * min - 30, {
    kind: "todo",
    fileName: [
      "План релиза Oxigram",
      "☑ Единый контракт постраничного поиска",
      "☑ Безопасная отмена операций с папками",
      "☑ Свайпы архива и левая панель действий",
      "☑ Честный редактор команд и захват клавиш",
      "☑ Синхронизированные тексты песен (LRCLIB)",
      "☐ Локальный PDF-просмотрщик без внешней сети",
      "☐ Центр загрузок «Сейчас / Готовые / Ошибки»",
      "☐ Проверка в живом Windows WebView2",
    ].join("\n"),
  }),
  message(ANNA, false, "Скинь потом билд, хочу потыкать 🙌", now - 4 * min),
);
const photoMessageId = annaChat[6].id as number;

const groupChat: Row[] = [
  { ...message(1002, false, "Собрал релиз, exe 6,4 МБ", now - 40 * min), senderId: 1003, senderName: "Максим Котов" },
  { ...message(1002, false, "Память в трее 5,7 МБ, проверил", now - 18 * min), senderId: 1003, senderName: "Максим Котов" },
];

const channelPost: Row = {
  ...message(-1001004, false, "Вышел Rust 1.95: что нового в async и стабилизация pin-эргономики", now - 2 * hour, {
    comments: true,
    repliesCount: 3,
    forwards: 1420,
  }),
  senderId: -1001004,
  senderName: "Rust по-русски",
};
const channelAdPost: Row = {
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
  p1001: portrait,
  summerPortrait, eveningPortrait,
  previous1: picture("#52639b", "#eeab8e", 850, 850),
  previous2: picture("#38716d", "#87d3ae", 920, 920),
  previous3: picture("#475698", "#ed598e", 960, 960),
  design: picture("#e27f90", "#6556d0", 140, 140),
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

let demoRevision = 0;
const demoSettings: Row = {
  accountPrivacy: {},
  spoilerChatsBySlot: {},
  autoTranslateChatsBySlot: {},
  streamerMode: false,
  markReadAfterSend: false,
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
  autoMuteNewChats: false,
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

const info = {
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
  showcase,
  commonChats: 2,
  inviteLink: null,
  muted: false,
  media: [
    { kind: "media", count: 24 },
    { kind: "file", count: 6 },
    { kind: "link", count: 11 },
    { kind: "audio", count: 4 },
    { kind: "voice", count: 8 },
  ],
} satisfies Row;

let demoLocalSequence = 0;
const demoChannelIds = new Map<string, number>([["rust_ru", -1001004]]);
let demoLocalChannels: Row[] = [
  {
    peerId: -1001004,
    subscriptionId: "demo-0",
    accessHash: 1004001,
    username: "rust_ru",
    title: "Rust по-русски",
    photoId: null,
    lastMsgId: Number(channelAdPost.id),
    readThroughId: Number(channelAdPost.id),
    unreadCount: 2,
    lastText: String(channelPost.text),
    lastDate: now - 2 * hour,
    addedAt: now - 3 * day,
  },
];

// Keep the identity of explicitly discovered channels after joining/removing
// their local subscription. A persisted demo route never becomes a fake DM.
const demoKnownLocalChannels = new Map(demoLocalChannels.map(channel => [channel.peerId, channel]));

function getDemoPeer(id: unknown) {
  return demoPeerInfo(id, dialogs, [...demoKnownLocalChannels.values()]);
}

const histories = new Map<number, Row[]>([
  [ANNA, annaChat],
  [1002, groupChat],
  [-1001004, channelChat],
  [-1009999, channelComments],
]);
const demoBlocked = new Set<number>();
const demoScheduledByPeer = new Map<number, Array<{ id: number; peerId: number; date: number; text: string; kind: string; fileName: string | null }>>();
let blockRevision = 1;
const demoFolders: Row[] = [
  { id: 1, title: "Личные", emoticon: null, contacts: true, nonContacts: true, groups: false, channels: false, bots: false, excludeMuted: false, excludeRead: false, excludeArchived: true, include: [], exclude: [], pinnedPeers: [] },
  { id: 2, title: "Пк/Телефончи", emoticon: null, contacts: false, nonContacts: false, groups: false, channels: false, bots: false, excludeMuted: false, excludeRead: false, excludeArchived: true, include: [1008, -1001004], exclude: [], pinnedPeers: [] },
  { id: 3, title: "Нейронки", emoticon: null, contacts: false, nonContacts: false, groups: false, channels: false, bots: false, excludeMuted: false, excludeRead: false, excludeArchived: true, include: [1006, 1008], exclude: [], pinnedPeers: [] },
  { id: 4, title: "Работа", emoticon: null, contacts: false, nonContacts: false, groups: true, channels: false, bots: false, excludeMuted: false, excludeRead: false, excludeArchived: true, include: [1003], exclude: [], pinnedPeers: [] },
];
let demoMembershipSeq = 0;
const demoMembershipPending = new Map<string, { slot: string; generation: number; selfId: number; folderId: number; peerIds: number[]; excludedIds: number[]; operation: "add" | "remove" }>();
const demoMembershipUndo = new Map<string, { slot: string; generation: number; folderId: number; delta: Array<{ peerId: number; beforeInclude: number[]; afterInclude: number[]; beforeExclude: number[]; afterExclude: number[] }> }>();
const paginateDemo = <T>(rows: T[], cursor: unknown, limit: number) => {
  const offset = typeof cursor === "string" && /^d\d+$/.test(cursor) ? Number(cursor.slice(1)) : 0;
  const messages = rows.slice(offset, offset + limit);
  const nextOffset = offset + messages.length;
  const hasMore = nextOffset < rows.length;
  return { messages, nextCursor: hasMore ? `d${nextOffset}` : null, hasMore };
};

// Keep simulated attachments, activity and jump targets in sync without
// adding hundreds of old messages to the initial render of the chat.
const sampleMessages = new Map<number, Row>();
function sharedExamples(kind: string) {
  const count = info.media.find(row => row.kind === kind)?.count ?? 0;
  const base = 6000 + ["media", "file", "link", "audio", "voice"].indexOf(kind) * 100;
  return Array.from({ length: count }, (_, i) => {
    const id = base - i;
    const track = demoProfile.tracks[i % demoProfile.tracks.length];
    const file = ["Макеты профиля.fig", "Обзор проекта.pdf", "Палитра.zip", "Оформление_чата_и_меню_версия_4.fig"][i % 4];
    const link = ["https://telegram.org/", "https://github.com/telegramdesktop/tdesktop", "https://github.com/Ajaxy/telegram-tt"][i % 3];
    const extra = kind === "media" ? { kind: "photo", imageW: 400, imageH: 400 }
      : kind === "link" ? { kind: "text" }
      : kind === "file" ? { kind, fileName: file, fileSize: (i + 1) * 123400, exportProtected: i === 2 }
      : { kind, playable: true, fileSize: 768044, duration: track.duration,
          fileName: kind === "voice" ? "" : track.artist + " — " + track.title + ".wav" };
    const row = message(ANNA, i % 2 === 0, kind === "link" ? "Посмотри, что нашла " + link : "", now - i * day, { ...extra, id });
    sampleMessages.set(id, row);
    return row;
  });
}
function demoActivity(seed: number) {
  return Array.from({ length: 365 }, (_, i) => {
    const date = new Date(now * 1000);
    date.setDate(date.getDate() - (364 - i));
    const n = Math.abs(seed) + i;
    const noise = Math.sin(n * 12.9898) * 43758.5453;
    const sample = (noise - Math.floor(noise)) * (0.78 + 0.22 * Math.cos(n / 11));
    const level = i === 364 ? 3 : [0.17, 0.34, 0.50, 0.69].filter(t => sample >= t).length;
    const value = level === 0 ? 0 : level === 1 ? 1 : Math.round(Math.pow(2.4, level - 1) + n % level);
    return { date: localToday(date), value, level };
  });
}

mockIPC((cmd, args) => {
  const a = (args ?? {}) as Record<string, unknown>;
  switch (cmd) {
    case "get_state":
      return { stage: "ready", me: ME };
    case "cached_dialogs":
      return dialogs;
    case "load_dialogs":
      return { dialogs, done: true };
    case "cached_history":
    case "history": {
      const limit = Number(a.limit) || 50;
      const messages = [...(histories.get(Number(a.peerId)) ?? [])]
        .reverse()
        .filter((message) => a.beforeId == null || Number(message.id) < Number(a.beforeId))
        .slice(0, limit);
      if (cmd === "cached_history") return messages;
      return {
        messages,
        serverHeadId: messages[0]?.id ?? null,
        nextBeforeId: messages.length === limit ? messages.at(-1)?.id : null,
      };
    }
    case "peer_presence":
      return (dialogs.find((d) => d.id === a.peerId)?.presence as Row) ?? null;
    case "chat_receipts":
      return a.peerId === ANNA ? [{ maxId: readReceiptMsgId, at: t0 + 5 * min }] : [];
    case "sticker_sets_list":
      return [{ ...demoStickerSet }];
    case "sticker_set_items":
      return a.setId === demoStickerSet.id ? demoStickerItems.map((item) => ({ ...item })) : [];
    case "saved_gifs_list":
      return demoSavedGifs.map((item) => ({ ...item }));
    case "picker_media_thumb":
      return demoPickerThumbs[String(a.docId)] ?? null;
    case "picker_media_thumbs_cached": {
      const docIds = Array.isArray(a.docIds) ? a.docIds.filter((id): id is string => typeof id === "string") : [];
      return Object.fromEntries(docIds.flatMap((id) => demoPickerThumbs[id] ? [[id, demoPickerThumbs[id]]] : []));
    }
    case "picker_media_animation":
      return null;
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
      const username = raw || `channel_${demoLocalChannels.length + 1}`;
      const key = username.toLowerCase();
      const peerId = demoChannelIds.get(key) ?? -1002000 - demoChannelIds.size;
      if (a.expectedPeerId != null && a.expectedPeerId !== peerId) {
        throw { code: "CHANNEL_USERNAME_CHANGED", message: "Channel username changed", waitSeconds: null };
      }
      const existing = demoLocalChannels.find((c) => c.peerId === peerId);
      if (existing) return { channel: existing, softWarning: demoLocalChannels.length > 30 };
      demoChannelIds.set(key, peerId);
      const channel: Row = {
        peerId,
        subscriptionId: `demo-${++demoLocalSequence}`,
        accessHash: Math.abs(peerId) * 10,
        username,
        title: raw ? `@${raw}` : "Локальный канал",
        photoId: null,
        lastMsgId: 1,
        readThroughId: 1,
        unreadCount: 1,
        lastText: "Последний пост в локальном канале",
        lastDate: now - 10 * min,
        addedAt: now,
      };
      demoKnownLocalChannels.set(peerId, channel);
      demoLocalChannels = [channel, ...demoLocalChannels];
      return { channel, softWarning: demoLocalChannels.length > 30 };
    }
    case "remove_local_channel": {
      const row = demoLocalChannels.find((c) => c.peerId === a.peerId && c.subscriptionId === a.subscriptionId);
      if (!row) return false;
      demoLocalChannels = demoLocalChannels.filter((c) => c !== row);
      return true;
    }
    case "mark_local_channel_read": {
      const row = demoLocalChannels.find((c) => c.peerId === a.peerId && c.subscriptionId === a.subscriptionId);
      if (!row || !(Number(a.maxId) >= Number(row.readThroughId))) return false;
      demoLocalChannels = demoLocalChannels.map((c) => c === row ? { ...c, unreadCount: 0 } : c);
      return true;
    }
    case "refresh_local_channels":
      return { refreshed: demoLocalChannels.length, newMessages: 0, floodWaitSec: null };
    case "channel_status": {
      const local = demoLocalChannels.find((c) => c.peerId === a.peerId);
      const peer = getDemoPeer(a.peerId);
      return { joined: !local, canPost: false, isPublic: !!peer?.username, username: local?.username ?? peer?.username ?? null, isLocal: !!local };
    }
    case "join_channel":
      const peer = getDemoPeer(a.peerId);
      demoLocalChannels = demoLocalChannels.filter((c) => c.peerId !== a.peerId);
      return { joined: true, canPost: false, isPublic: !!peer?.username, username: peer?.username ?? null, isLocal: false };
    case "contact_last_seen":
      return a.peerId === ANNA ? { kind: "online", at: now + 300 } : null;
    case "profile_common_groups":
      return { groups: demoCommonGroups, nextMaxId: null };
    case "profile_gift_collections":
      return ["Космос", "Самоцветы"].map((title, i) => {
        const items = profileGiftItems(i + 1);
        return { id: i + 1, title, count: items.length, icon: items[0]?.artwork ?? null, animation: items[0]?.animation ?? null };
      });
    case "profile_gifts": {
      const items = profileGiftItems(a.collectionId);
      if (a.byValue) items.reverse();
      return { gifts: items, total: items.length, nextOffset: null };
    }
    case "profile_music":
      return { tracks: demoProfile.tracks, total: demoProfile.tracks.length, nextOffset: null };
    case "profile_artwork":
      return a.animation ? demoProfile.animation(String(a.documentId)) : demoProfile.artwork(String(a.documentId));
    case "profile_music_url":
      return demoSong(String(a.documentId));
    case "peer_media_counts":
      return a.peerId === ANNA ? info.media : [];
    case "peer_info": {
      if (a.peerId === ANNA) return info;
      if (a.peerId === ME.id) {
        const self = getDemoPeer(ME.id)!;
        return { ...self, title: ME.name, username: ME.username, photoId: ME.photoId, phone: ME.phone };
      }
      const peer = getDemoPeer(a.peerId);
      if (!peer) throw { code: "PEER_UNKNOWN", message: "Демо-профиль недоступен", waitSeconds: null };
      return peer;
    }
    case "chat_activity": {
      const peer = Number(a.peerId);
      const history = histories.get(peer);
      if (!history?.length) return [];
      return demoActivity(peer).filter(row => row.level).map(row => {
        const existing = history.find(m => localToday(new Date(Number(m.date) * 1000)) === row.date);
        const messageId = Number(existing?.id ?? 10000 + Math.floor(Date.parse(row.date) / 86400000));
        if (!existing) sampleMessages.set(messageId, {
          ...history[0], id: messageId, date: new Date(row.date + "T12:00:00").getTime() / 1000,
          text: "Из истории чата за " + row.date,
        });
        return { date: row.date, count: row.value, messageId };
      });
    }
    case "public_activity": {
      const waka = a.provider === "wakatime";
      const days = demoActivity(waka ? 31 : 5).map(d => waka ? { ...d, value: d.value * 920 } : d);
      return { provider: a.provider, username: a.username, days, total: days.reduce((sum, d) => sum + d.value, 0),
        week: waka ? { totalSeconds: 91260, languages: [
          { name: "Rust", percent: 54.5 }, { name: "Svelte", percent: 30 }, { name: "TypeScript", percent: 15.5 },
        ] } : null };
    }
    case "messages_around": {
      const target = sampleMessages.get(Number(a.messageId));
      return target?.peerId === a.peerId ? [target] : [];
    }
    case "shared_media":
      if (a.peerId !== ANNA) return [];
      if (a.kind === "pinned") return [annaChat[4]];
      return !a.beforeId ? sharedExamples(String(a.kind)) : [];
    case "profile_photos": {
      const current = a.peerId === ME.id ? ME.photoId : getDemoPeer(a.peerId)?.photoId;
      const history = a.peerId === ANNA ? ["summerPortrait", "eveningPortrait"] : ["previous1", "previous2"];
      const photos = current ? [current, ...history, "previous3"].map((id, i) => ({
        id, date: now - (3 + i * 105) * day,
      })) : [];
      return { photos, total: photos.length, nextCursor: null };
    }
    case "profile_photo":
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
      if (["voice", "audio"].includes(String(sampleMessages.get(Number(a.messageId))?.kind))) {
        const index = (100 - Number(a.messageId) % 100) % 100;
        return demoSong(demoProfile.tracks[index % demoProfile.tracks.length].id);
      }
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
    case "toggle_spoiler_chat":
    case "toggle_chat_auto_translate": {
      const key = cmd === "toggle_spoiler_chat" ? "spoilerChatsBySlot" : "autoTranslateChatsBySlot";
      const bySlot = { ...demoSettings[key] as Record<string, number[]> };
      const slot = String(a.slot);
      const peers = new Set(bySlot[slot]);
      const peer = Number(a.peerId);
      if (a.enabled) peers.add(peer);
      else peers.delete(peer);
      if (peers.size) bySlot[slot] = [...peers];
      else delete bySlot[slot];
      demoSettings[key] = bySlot;
      demoSettings.revision = ++demoRevision;
      return { ...demoSettings };
    }
    case "toggle_account_ghost":
    case "set_account_privacy":
    case "patch_account_privacy":
    case "clear_account_privacy": {
      const slot = String(a.slot);
      const profiles = { ...demoSettings.accountPrivacy as Record<string, Row> };
      if (cmd === "clear_account_privacy") {
        delete profiles[slot];
      } else if (cmd === "patch_account_privacy") {
        const patch = (a.patch ?? {}) as Record<string, unknown>;
        const base = profiles[slot] ?? demoSettings;
        const next: Row = {
          ghostRead: base.ghostRead, ghostTyping: base.ghostTyping, ghostOnline: base.ghostOnline,
          markReadAfterSend: base.markReadAfterSend, saveDeleted: base.saveDeleted,
          saveTtl: base.saveTtl, cacheRemovedChats: base.cacheRemovedChats,
          spoilerChatIds: base.spoilerChatIds ?? [],
        };
        for (const k of [
          "ghostRead", "ghostTyping", "ghostOnline",
          "markReadAfterSend", "saveDeleted", "saveTtl", "cacheRemovedChats",
        ]) {
          if (typeof patch[k] === "boolean") next[k] = patch[k];
        }
        profiles[slot] = next;
      } else if (cmd === "set_account_privacy") {
        const profile = a.profile as Row;
        const field = a.field;
        const base = profiles[slot] ?? demoSettings;
        profiles[slot] = typeof field === "string" ? {
          ghostRead: base.ghostRead, ghostTyping: base.ghostTyping, ghostOnline: base.ghostOnline,
          markReadAfterSend: base.markReadAfterSend, saveDeleted: base.saveDeleted,
          saveTtl: base.saveTtl, cacheRemovedChats: base.cacheRemovedChats,
          spoilerChatIds: base.spoilerChatIds ?? [],
          [field]: profile[field],
        } : { ...profile };
      } else {
        const base = profiles[slot] ?? demoSettings;
        const enabled = !(base.ghostRead || base.ghostTyping || base.ghostOnline);
        profiles[slot] = {
          ghostRead: enabled, ghostTyping: enabled, ghostOnline: enabled,
          markReadAfterSend: base.markReadAfterSend, saveDeleted: base.saveDeleted,
          saveTtl: base.saveTtl, cacheRemovedChats: base.cacheRemovedChats,
          spoilerChatIds: base.spoilerChatIds ?? [],
        };
      }
      demoSettings.accountPrivacy = profiles;
      demoSettings.revision = ++demoRevision;
      return { ...demoSettings };
    }
    case "patch_global_privacy": {
      const patch = (a.patch ?? {}) as Record<string, unknown>;
      let touched = false;
      for (const k of [
        "ghostRead", "ghostTyping", "ghostOnline",
        "markReadAfterSend", "saveDeleted", "saveTtl", "cacheRemovedChats",
        "shredBeforeDelete",
      ]) {
        if (typeof patch[k] === "boolean") {
          demoSettings[k] = patch[k];
          touched = true;
        }
      }
      if (touched) demoSettings.revision = ++demoRevision;
      return { ...demoSettings };
    }
    case "set_setting":
      if (typeof a.key === "string" && typeof a.value === "boolean") {
        demoSettings.revision = ++demoRevision;
        demoSettings[a.key] = a.value;
      }
      return { ...demoSettings };
    case "set_proxy":
      demoSettings.revision = ++demoRevision;
      demoSettings.proxyUrl = String(a.url ?? "");
      return { ...demoSettings };
    case "set_device_fingerprint":
      demoSettings.revision = ++demoRevision;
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
    case "staging_generation":
      return 0;
    case "stage_file":
      return 0;
    case "submit_outgoing":
    case "send_message": {
      const peerId = Number(a.peerId ?? ANNA);
      const submission = a.submission as { body?: string; markdown?: string; caption?: string } | undefined;
      const sent = message(peerId, true, String(a.text ?? submission?.body ?? submission?.markdown ?? submission?.caption ?? ""), Math.floor(Date.now() / 1000), {
        replyToId: typeof a.replyTo === "number" ? a.replyTo : null,
      });
      const history = histories.get(peerId) ?? [];
      history.push(sent);
      histories.set(peerId, history);
      if (peerId === -1009999) {
        channelPost.repliesCount = Number(channelPost.repliesCount ?? 0) + 1;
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
    case "archive_dialog": {
      const target = dialogs.find((d) => d.id === Number(a.peerId));
      if (target) target.archived = Boolean(a.archived);
      return null;
    }
    case "folders":
      return demoFolders.map((f) => ({
        ...f,
        include: [...(f.include as number[])],
        exclude: [...(f.exclude as number[])],
        pinnedPeers: [...(f.pinnedPeers as number[])],
      }));
    case "prepare_folder_membership": {
      const slot = String(a.slot ?? "1");
      const selfId = Number(a.selfId ?? ME.id);
      const input = (a.input ?? {}) as { folderId?: number; peerIds?: number[]; operation?: "add" | "remove" };
      const folderId = Number(input.folderId ?? 0);
      const peerIds = [...new Set((input.peerIds ?? []).map(Number))];
      const operation = input.operation === "remove" ? "remove" : "add";
      const folder = demoFolders.find((f) => f.id === folderId);
      const exclude = new Set((folder?.exclude as number[] | undefined) ?? []);
      const excludedIds = peerIds.filter((id) => exclude.has(id));
      const token = `demo-fm-${++demoMembershipSeq}`;
      demoMembershipPending.set(token, { slot, generation: 1, selfId, folderId, peerIds, excludedIds, operation });
      return { token, slot, generation: 1, selfId, folderId, peerIds, excludedIds };
    }
    case "apply_folder_membership": {
      const token = String(a.token ?? "");
      const confirmExclusions = Boolean(a.confirmExclusions);
      const plan = demoMembershipPending.get(token);
      if (!plan) throw new Error("Предпросмотр операции с папкой устарел");
      demoMembershipPending.delete(token);
      const folder = demoFolders.find((f) => f.id === plan.folderId);
      if (!folder) throw new Error("Папка не найдена");
      const include = folder.include as number[];
      const exclude = folder.exclude as number[];
      const confirmedIds: number[] = [];
      const unchangedIds: number[] = [];
      const delta: Array<{ peerId: number; beforeInclude: number[]; afterInclude: number[]; beforeExclude: number[]; afterExclude: number[] }> = [];
      for (const peerId of plan.peerIds) {
        const beforeInclude = [...include];
        const beforeExclude = [...exclude];
        if (plan.operation === "add") {
          const inExclude = exclude.includes(peerId);
          if (inExclude && !confirmExclusions) { unchangedIds.push(peerId); continue; }
          if (inExclude) exclude.splice(exclude.indexOf(peerId), 1);
          if (!include.includes(peerId)) include.push(peerId);
          else if (!inExclude) { unchangedIds.push(peerId); continue; }
          confirmedIds.push(peerId);
        } else {
          if (!include.includes(peerId)) { unchangedIds.push(peerId); continue; }
          include.splice(include.indexOf(peerId), 1);
          confirmedIds.push(peerId);
        }
        delta.push({ peerId, beforeInclude, afterInclude: [...include], beforeExclude, afterExclude: [...exclude] });
      }
      const undoToken = delta.length > 0 ? `demo-undo-${++demoMembershipSeq}` : null;
      if (undoToken) demoMembershipUndo.set(undoToken, { slot: plan.slot, generation: plan.generation, folderId: plan.folderId, delta });
      return { slot: plan.slot, generation: plan.generation, folderId: plan.folderId, confirmedIds, unchangedIds, delta, undoToken, uncertain: false };
    }
    case "undo_folder_membership": {
      const token = String(a.token ?? "");
      const saved = demoMembershipUndo.get(token);
      if (!saved) throw new Error("Токен отмены устарел");
      demoMembershipUndo.delete(token);
      const folder = demoFolders.find((f) => f.id === saved.folderId);
      if (!folder) throw new Error("Папка не найдена");
      const first = saved.delta[0];
      if (first) {
        folder.include = [...first.beforeInclude];
        folder.exclude = [...first.beforeExclude];
      }
      return {
        slot: saved.slot,
        generation: saved.generation,
        folderId: saved.folderId,
        confirmedIds: saved.delta.map((c) => c.peerId),
        unchangedIds: [],
        delta: saved.delta,
        undoToken: null,
        uncertain: false,
      };
    }
    case "search_chat": {
      const needle = String(a.query ?? "").trim().toLowerCase();
      const rows = needle
        ? (histories.get(Number(a.peerId)) ?? [])
            .filter((m) => String(m.text ?? "").toLowerCase().includes(needle))
            .slice()
            .reverse()
        : [];
      return paginateDemo(rows, a.cursor, 50);
    }
    case "search_global": {
      const needle = String(a.query ?? "").trim().toLowerCase();
      const filter = String(a.filter ?? "all").toLowerCase();
      const rows: Row[] = [];
      for (const [pid, history] of histories) {
        const profile = getDemoPeer(pid);
        if (!profile) continue;
        const peer = { kind: profile.kind, title: profile.title, photoId: profile.photoId };
        if (filter === "channels" && peer.kind !== "channel") continue;
        if (filter === "groups" && peer.kind !== "group") continue;
        if (filter === "users" && peer.kind !== "user" && peer.kind !== "saved") continue;
        for (const m of history) {
          if (filter === "photos" && m.kind !== "photo") continue;
          if (filter === "video" && m.kind !== "video") continue;
          if (filter === "files" && m.kind !== "file") continue;
          if (filter === "voice" && m.kind !== "voice") continue;
          if (filter === "music" && m.kind !== "audio") continue;
          if (filter === "links" && !String(m.text ?? "").includes("http")) continue;
          if (needle && !String(m.text ?? "").toLowerCase().includes(needle)) continue;
          rows.push({ message: m, peer });
        }
      }
      rows.sort((l, r) => Number((r.message as Row).date ?? 0) - Number((l.message as Row).date ?? 0));
      return paginateDemo(rows, a.cursor, 30);
    }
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
      return { peers: [...demoBlocked], revision: blockRevision, ready: true };
    case "moderation_set_peer_blocked":
      if (a.blocked) demoBlocked.add(Number(a.peerId));
      else demoBlocked.delete(Number(a.peerId));
      return { peers: [...demoBlocked], revision: ++blockRevision, ready: true };
    case "moderation_blocked_details":
      return [...demoBlocked].map((id) => ({
        id, name: dialogs.find((d) => d.id === id)?.title ?? "Демо",
        username: null, isBot: false, blockedDate: now,
      }));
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
    case "demo_sample_pdf":
    case "read_local_pdf_bytes":
    case "download_media":
    case "download_doc":
      return Array.from(DEMO_SAMPLE_PDF_BYTES);
    case "save_file": {
      const peerId = Number(a.peerId ?? ANNA);
      const messageId = Number(a.messageId ?? 0);
      const hit = (histories.get(peerId) ?? []).find((row) => row.id === messageId);
      const fileName = typeof hit?.fileName === "string" && hit.fileName.trim()
        ? hit.fileName.trim()
        : "oxigram-roadmap.pdf";
      return `Downloads/project_alpha/${fileName}`;
    }
    case "cancel_download":
      return true;
    case "cancel_save_file":
      return true;
    case "open_downloaded_file": {
      const path = typeof a.path === "string" ? a.path.trim() : "";
      if (!path) throw new Error("Не указан путь к скачанному файлу.");
      return null;
    }
    case "saved_sources_page": {
      const availableTags = ["Релиз", "Идеи", "Важное"];
      const allSources = [
        {
          peerId: ANNA,
          title: "Анна Морозова",
          kind: "user",
          hiddenAuthor: false,
          topMessageId: 101,
          lastDate: now - 15 * min,
          lastText: "Макет экрана профиля и цвета для светлой темы",
          unreadCount: 0,
          pinned: true,
          tags: ["Релиз", "Важное"],
        },
        {
          peerId: 1002,
          title: "Команда разработки",
          kind: "group",
          hiddenAuthor: false,
          topMessageId: 202,
          lastDate: now - 40 * min,
          lastText: "Идея с компактными карточками и жестами",
          unreadCount: 1,
          pinned: false,
          tags: ["Идеи"],
        },
        {
          peerId: -1001004,
          title: "Новости Oxigram",
          kind: "channel",
          hiddenAuthor: false,
          topMessageId: 303,
          lastDate: now - 3 * 3600,
          lastText: "План публикации релиза 0.0.3",
          unreadCount: 0,
          pinned: false,
          tags: ["Релиз"],
        },
        {
          peerId: -1008888,
          title: "Переслано (скрытый автор)",
          kind: "user",
          hiddenAuthor: true,
          topMessageId: 404,
          lastDate: now - 6 * 3600,
          lastText: "Заметка без раскрытия исходного отправителя",
          unreadCount: 0,
          pinned: false,
          tags: ["Важное"],
        },
        {
          peerId: -1001012,
          title: "Архив ссылок",
          kind: "channel",
          hiddenAuthor: false,
          topMessageId: 505,
          lastDate: now - day,
          lastText: "Подборка статей по WebView2 и Rust",
          unreadCount: 0,
          pinned: false,
          tags: ["Идеи", "Важное"],
        },
      ];
      const tagFilter = typeof a.tag === "string" && a.tag.trim() ? a.tag.trim() : null;
      const filtered = tagFilter ? allSources.filter((s) => s.tags.includes(tagFilter)) : allSources;
      const cursorRaw = typeof a.cursor === "string" ? a.cursor : "";
      const offset = cursorRaw.startsWith("sd:") ? Math.max(0, Number.parseInt(cursorRaw.slice(3), 10) || 0) : 0;
      const limit = Math.max(1, Math.min(30, Number(a.limit ?? 30) || 30));
      const slice = filtered.slice(offset, offset + limit);
      const nextOffset = offset + slice.length;
      const hasMore = nextOffset < filtered.length;
      return {
        items: slice,
        nextCursor: hasMore ? `sd:${nextOffset}` : null,
        hasMore,
        availableTags,
      };
    }
    case "chat_permissions":
      return {
        canViewAdmins: true,
        canViewAdminLog: true,
        canSendPolls: true,
        canPinMessages: true,
        canDeleteMessages: true,
        canBanUsers: true,
        isCreator: false,
        isAdmin: true,
      };
    case "chat_admins": {
      const allAdmins = [
        {
          userId: ME.id,
          name: "Владелец проекта",
          username: "owner_dev",
          rank: "Создатель",
          isCreator: true,
          canEdit: false,
          rights: ["all"],
        },
        {
          userId: ANNA,
          name: "Анна Морозова",
          username: "anna_design",
          rank: "Дизайн",
          isCreator: false,
          canEdit: true,
          rights: ["pinMessages", "deleteMessages", "postMessages"],
        },
        {
          userId: 1003,
          name: "Максим Котов",
          username: "mkotov",
          rank: "Модератор",
          isCreator: false,
          canEdit: true,
          rights: ["banUsers", "deleteMessages"],
        },
      ];
      const offset = Math.max(0, Math.floor(Number(a.offset ?? 0) || 0));
      const rawLimit = Number(a.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : allAdmins.length;
      const items = allAdmins.slice(offset, offset + limit);
      const nextOffset = offset + items.length < allAdmins.length ? offset + items.length : null;
      return {
        items,
        nextOffset,
        hasMore: nextOffset !== null,
        totalCount: allAdmins.length,
      };
    }
    case "chat_admin_log": {
      const entries = [
        { id: 904, date: now - 10 * min, actorId: ANNA, actorName: "Анна Морозова", actionKind: "pin", summary: "Закреплено сообщение с планом релиза" },
        { id: 903, date: now - 35 * min, actorId: 1003, actorName: "Максим Котов", actionKind: "delete", summary: "Удалено спам-сообщение" },
        { id: 902, date: now - 2 * 3600, actorId: ME.id, actorName: "Владелец проекта", actionKind: "permissions", summary: "Обновлены права участников по умолчанию" },
        { id: 901, date: now - day, actorId: ANNA, actorName: "Анна Морозова", actionKind: "title", summary: "Обновлено описание группы" },
      ];
      const q = typeof a.query === "string" ? a.query.trim().toLowerCase() : "";
      const maxId = typeof a.maxId === "number" && a.maxId > 0 ? a.maxId : Number.POSITIVE_INFINITY;
      const limit = Math.max(1, Math.min(50, Number(a.limit ?? 50) || 50));
      const matched = entries.filter((e) => e.id < maxId && (!q || e.summary.toLowerCase().includes(q) || e.actorName.toLowerCase().includes(q)));
      const page = matched.slice(0, limit);
      const hasMore = matched.length > page.length;
      return {
        entries: page,
        nextMaxId: hasMore && page.length > 0 ? page[page.length - 1].id : null,
        hasMore,
      };
    }
    case "list_scheduled_messages": {
      const peerId = Number(a.peerId ?? ANNA);
      if (!demoScheduledByPeer.has(peerId)) {
        demoScheduledByPeer.set(peerId, Array.from({ length: 8 }, (_, idx) => ({
          id: 700 + idx,
          peerId,
          date: now + (idx + 1) * 3600,
          text: `Отложенное сообщение #${idx + 1}: проверка очереди`,
          kind: idx === 3 ? "file" : "text",
          fileName: idx === 3 ? "release-notes.pdf" : null,
        })));
      }
      return [...(demoScheduledByPeer.get(peerId) ?? [])].sort((x, y) => x.date - y.date);
    }
    case "send_scheduled_now":
    case "delete_scheduled_messages": {
      const peerId = Number(a.peerId ?? ANNA);
      const ids = Array.isArray(a.ids) ? a.ids.map((id) => Number(id)) : [];
      const removeSet = new Set(ids);
      const current = demoScheduledByPeer.get(peerId) ?? [];
      demoScheduledByPeer.set(peerId, current.filter((item) => !removeSet.has(item.id)));
      return ids;
    }
    case "reschedule_message": {
      const peerId = Number(a.peerId ?? ANNA);
      const id = Number(a.id ?? 0);
      const scheduleDate = Number(a.scheduleDate ?? 0);
      const currentNow = Math.floor(Date.now() / 1000);
      if (!Number.isFinite(scheduleDate) || scheduleDate <= currentNow) {
        throw new Error("Нельзя перенести сообщение в прошлое");
      }
      const list = demoScheduledByPeer.get(peerId) ?? [];
      const hit = list.find((item) => item.id === id);
      if (!hit) throw new Error("Отложенное сообщение не найдено");
      const updated = { ...hit, date: Math.floor(scheduleDate) };
      demoScheduledByPeer.set(
        peerId,
        list.map((item) => (item.id === id ? updated : item)).sort((x, y) => x.date - y.date),
      );
      return updated;
    }
    case "send_album": {
      const peerId = Number(a.peerId ?? ANNA);
      const items = Array.isArray(a.items) ? (a.items as Array<{ path?: string; spoiler?: boolean }>) : [];
      const caption = typeof a.caption === "string" ? a.caption : "";
      const sent = items.map((item, idx) =>
        message(peerId, true, idx === 0 ? caption : "", now + idx, {
          kind: "photo",
          spoiler: Boolean(item?.spoiler),
        }),
      );
      const history = histories.get(peerId) ?? [];
      history.push(...sent);
      histories.set(peerId, history);
      return sent;
    }
    case "get_app_version":
    case "plugin:app|version":
      return pkg.version;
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
    case "filter_preset_packs":
      return [];
    case "filter_match_batch":
      throw new Error("Проверка правил доступна в настольном приложении");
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
// Optional ?perf=200 or ?perf=5000 query flag appends synthetic dialogs for repeatable list benchmarks.
const extra = Number(params.get("perf"));
if (extra === 200 || extra === 5000) {
  for (let i = 0; i < extra; i++) {
    dialogs.push(dialog(10000 + i, "user", "Диалог " + i, "Сообщение " + i, now - 2 * day - i, false, 0, {
      unread: i % 5, presence: { kind: "offline", at: now - 2 * day },
    }));
  }
}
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
chooseTheme(scene === "light" || params.get("theme") === "light" ? "light" : "dark");

await import("../src/main");

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Scenes for screenshots: ?scene=chat | context | menu | light | contacts | list | profile
// The first Vite transform of Chat can take longer than five seconds.
// Observe the actual scene instead of polling while the app is still loading.
function waitForScene<T>(read: () => T | undefined): Promise<T | undefined> {
  const ready = read();
  if (ready !== undefined) return Promise.resolve(ready);
  return new Promise((resolve) => {
    const finish = (result: T | undefined) => {
      clearTimeout(timer);
      observer.disconnect();
      resolve(result);
    };
    const observer = new MutationObserver(() => {
      const result = read();
      if (result !== undefined) finish(result);
    });
    const timer = setTimeout(() => finish(undefined), 45_000);
    observer.observe(document.getElementById("app")!, { childList: true, subtree: true, characterData: true });
  });
}

if (scene !== "list") {
  const samplePeer = scene === "profile" ? dialogs.find(d => d.id === Number(params.get("peer"))) : null;
  const row = await waitForScene(() =>
    [...document.querySelectorAll<HTMLButtonElement>(".dialog")].find((b) => b.textContent?.includes(String(samplePeer?.title || "Анна Морозова"))),
  );
  if (row) {
    row.click();
    await waitForScene(() => document.querySelectorAll(".message").length >= (samplePeer ? 1 : 5) ? true : undefined);
  }
}
await wait(400);
if (scene === "profile") {
  const peer = await waitForScene(() => document.querySelector<HTMLButtonElement>('button.peer[aria-label="Информация о чате"]') ?? undefined);
  peer?.click();
} else if (scene === "context") {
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
