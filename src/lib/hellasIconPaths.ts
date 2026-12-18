import type { IconName } from "./iconPaths";

export type HellasPartMotion =
  | "needle"
  | "pediment"
  | "strings"
  | "dart"
  | "clapper"
  | "gear"
  | "rays"
  | "lid"
  | "waves"
  | "iris"
  | "crest"
  | "nib"
  | "meander"
  | "mask"
  | "fillet";

export type ArticulatedIcon = {
  // These two strings concatenate to the original source verbatim.
  body: string;
  part: string;
  motion: HellasPartMotion;
  // Absolute coordinates in the 24 x 24 viewBox.
  origin?: string;
  // Render-only pen anchor for a fragment beginning with relative `m`.
  partD?: string;
  // Some silhouettes place the moving subpath first.
  moving?: "body" | "part";
};

const articulated = {
  pin: {
    body: "M5 6.75A2.25 2.25 0 1 0 7.25 4.5h9.5A2.25 2.25 0 1 0 19 6.75M7.25 8.75l1.5 2.25-2 3.25h10.5l-2-3.25 1.5-2.25",
    part: "M12 14.25v6",
    motion: "needle",
  },
  "pin-shared": {
    body: "M8 4h8m-6 0v3l-2.25 2.75h8.5L14 7V4M3 20.5l2.25-2.75h3l2.25 2.75m3 0 2.25-2.75h3L21 20.5",
    part: "M12 9.75v3",
    motion: "needle",
  },
  "pin-personal": {
    body: "M13 4h7m-5.5 0v3.25L12 10h8.75L18.25 7.25V4M3 20.5l1-4.75 3.25-1.75 3.5 1.75 3.5-2.75h2",
    part: "M16.25 10v8.25",
    motion: "needle",
  },
  archive: {
    body: "M5.75 8.25v8.5m6.25-8.5v8.5m6.25-8.5v8.5M5 17h14m-16 3h18",
    part: "M3 8.25 12 3.75l9 4.5z",
    motion: "pediment",
  },
  music: {
    body: "M6.5 4C3.75 5.5 3.5 8 4.5 11l4 6.5h7l4-6.5c1-3 .75-5.5-2-7M4.25 7.5h15.5M8.25 20h7.5",
    part: "M9.5 7.5v10M14.5 7.5v10",
    motion: "strings",
  },
} as const satisfies Partial<Record<IconName, ArticulatedIcon>>;

// Pediments, vessel profiles, coin impressions and geometric vase borders
// form the silhouettes. Paths share the Icon component's 24-unit viewBox.
export const HELLAS_ICON_PATHS = {
  // Navigation
  open: "M3.5 8.5 9.5 4l5 3.75M5.5 8.5v10m-2 1.5h11.25M9 15l11-8m-5.5 0H20v5.5",
  external: "M4.5 19.5 15 9M12 19H5v-6",
  close: "M6 6l12 12M18 6 6 18m0-14 2 2m8 12 2 2M4 18l2 2M18 4l2 2",
  back: "M19.5 12h-14m5.5-5.5L5.5 12l5.5 5.5M18.5 8.75 16 12l2.5 3.25",
  "chevron-right": "M10 5.5l6.5 6.5-6.5 6.5m-4-10L9.5 12 6 15.5",
  "chevron-left": "M14 5.5 7.5 12l6.5 6.5m4-10L14.5 12l3.5 3.5",
  "chevron-up": "M5.5 14 12 7.5l6.5 6.5m-10 4 3.5-3.5 3.5 3.5",
  "chevron-down": "M5.5 10 12 16.5l6.5-6.5m-10-4L12 9.5 15.5 6",
  "arrow-down": "M12 4.5V20m-5.25-5.25L12 20l5.25-5.25M9 5l3 2.5L15 5",
  menu: "M3 15.75h6V5h12v10.75h-8v-6.5h4v2.25M3 10h2M3 20h18",
  more: "M12 12",
  expand: "M11 4H4v7h3.5V7.5m5.5 12.5h7v-7h-3.5v3.5m4-12.5-6.25 6.25M3.5 20l6.25-6.25",
  grip: "M12 12",
  search: "M10 3.75a6.25 6.25 0 1 0 0 12.5 6.25 6.25 0 0 0 0-12.5zM14.75 14.75l5.4 5.4m-3.75-2.5 1.25-1.25m-11-7.15 1.5-1.5",
  plus: "M12 5v14M5 12h14M10.5 5h3m-3 14h3M5 10.5v3m14-3v3",
  minus: "M5 12h14M5 10v4m14-4v4",

  // Messages, delivery and actions
  sent: "M12 12",
  read: "M12 12",
  unread: "M12 12",
  chat: "M3.5 4.5h17V16h-10l-7 4.5zM7.25 8.5h9.5V12H12",
  send: "M3.5 10.5 20.75 4.5 15 19.75l-3.5-6L7 17.25v-5l-3.5-1.75zM7 12.25 15.75 8m-4.25 5.75L15.75 8",
  reply: "M10 5 3 11.5 10 18v-4h3.75L20.5 19v-5l-5-5H10z",
  forward: "M14 5 21 11.5 14 18v-4h-3.75L3.5 19v-5l5-5H14z",
  pin: articulated.pin.body + articulated.pin.part,
  "pin-shared": articulated["pin-shared"].body + articulated["pin-shared"].part,
  "pin-personal": articulated["pin-personal"].body + articulated["pin-personal"].part,
  "pin-list": "M4 5h9m-7 0v4l-1.75 2.5H13L11.25 9V5m-2.75 6.5v5M16 7h4m-4 5h4m-4 5h4M4 20h16",
  unpin: "M4 4l16 16M11 4.75h6.5a2 2 0 0 1 0 4m-9.25 1.75-2 3.5H14m-2 0v6.25",
  archive: articulated.archive.body + articulated.archive.part,
  unarchive: "M2.75 8.5 9.75 4.25l7 4.25zM5 8.5v8.75m5-8.75v8.75M3 19.5h10M15.5 18.25 21 12.75m-4.25 0H21V17",
  clear: "m12.25 11 6.25-7.25 2 2-6 7.25M8 11.75l4.25-.75 4.25 4.5L11.75 20 3.5 19.5zm1.75 3-2.25 4.75",
  delete: "M5 7h14m-10.5 0V4.25h7V7m-9 0 1 5v4.25L10 20h4l2.5-3.75V12l1-5M9.75 11.25h4.5",
  "trash-chat": "M4 4.5h16v11.25h-9.75L4 20zm4.25 4.25h7.5m-6.5 0 .75 4h4l.75-4",
  leave: "M10 4.5H3.5m5 0V7h-3v10h3v2.5h1.5m-6.5 0h5M9.5 12h10.75m-3.75-3.75L20.25 12l-3.75 3.75",
  copy: "M8.25 9h11.5v11H8.25zm3.25 3.75h5m-5 3.5h3.5m-11.25-1V5h11.5",
  link: "M11 7.5 13.75 4.75h5.5v5.5l-3 3v-4h-4m.75 7.25-2.75 2.75h-5.5v-5.5l3-3v4h4",
  download: "M12 4v10.5m-4.25-4.25L12 14.5l4.25-4.25M4 14.5 6.5 18h11l2.5-3.5M8 20.5h8",
  upload: "M12 14.5V4m-4.25 4.25L12 4l4.25 4.25M4 14.5 6.5 18h11l2.5-3.5M8 20.5h8",
  edit: "m4.5 19.75 1-5 11-11 3.75 3.75-11 11zm9.75-13.5L18 10m-12.5 4.75 3.75 3.75",
  select: "M4.5 4.5h15v15h-15zM8 12l2.5 2.5 5.5-5.5",
  cut: "M19.75 5 10.5 9 7 6.5C3.5 4.5 2 9.5 5 12c-3 2.5-1.5 7.5 2 5.5l3.5-2.5 9.25 4m-9.25-10L15 12l-4.5 3",
  paste: "M8.5 4h7v4h-7zm0 2.25h-4V20h15V6.25h-4m-7 6h7m-7 4h5",
  selectAll: "M4 8V4h4m8 0h4v4m0 8v4h-4m-8 0H4v-4m5-7h6m-6 3.5h6M9 16h6",
  bookmark: "M5.5 4.5h13v16L12 16.25 5.5 20.5zM4.5 4.5h15",
  folder: "M3.5 19.5V5h6.75L13 7.75h7.5V19.5zM7.5 11.75h9v4h-4.75",
  "folder-open": "M4 19.5v-14h6L12 8h6v2.5M4 19.5l3-7.75h13.5L18 19.5zm5.5-4.25h7",
  briefcase: "M4 8.5h16V19H4zm5 0V5h6v3.5m-11 4h6v2.25h4V12.5h6M6 19v1.25m12-1.25v1.25",
  inbox: "M3.75 7.75 7.5 5h9l3.75 2.75V18H3.75zm0 4.5h5.5v2.75h5.5v-2.75h5.5M6.5 20.25h11",

  // Typography
  bold: "M12 12",
  italic: "M11 5h7M6 19h7m1.5-14-5 14",
  underline: "M6 5h3m6 0h3m-10.5 0v7.5L10 15h4l2.5-2.5V5M5 19.5h14",
  strike: "M17 5.25H7l5.5 6.75L7 18.75h10M4.5 12h15",
  code: "M7.5 7.5 3.75 12l3.75 4.5m9-9 3.75 4.5-3.75 4.5m-3-10.5-3 12",
  spoiler: "M4 6h16v12H4zm3.25 7.5h3V9.75h6.5v4.5h-3",
  quote: "M12 12",

  // Media and recording
  image: "M4 4.5h16v15H4zm1 12 4.5-4.25 3.5 3 2.75-2.75 3.25 3.5",
  camera: "M4.5 7.5h3l2.25-3.25h4.5L16.5 7.5h3q1 0 1 1v9.5q0 1-1 1h-15q-1 0-1-1V8.5q0-1 1-1zM12 9a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7z",
  poll: "M3.5 20h17M6.5 20v-6.5H9V20m1.75 0V9h2.5v11m1.75 0V4h2.5v16",
  sticker: "M5 4.5h10.5l4 4v11H5zM15.5 4.5v4h4M8 12h7m-7 3.5h4",
  topic: "M4.5 4.5H12q2 0 2 2V10M9.25 8H17q2.5 0 2.5 2.5V15q0 2.5-2.5 2.5h-3L10 20v-2.5h-1q-2.5 0-2.5-2.5v-4.5Q6.5 8 9.25 8z",
  video: "M3.75 7h12.5v10h-12.5zm12.5 3L21 7.5v9l-4.75-2.5M7 10.5h6v3m-6 6h6",
  play: "M12 12",
  pause: "M12 12",
  music: articulated.music.body + articulated.music.part,
  mic: "M5.5 11v1.25l1 2.25L10 17h4l3.5-2.5 1-2.25V11M12 17v3.25M8 20.25h8M8.75 5.5 10.5 3.75h3l1.75 1.75v6.25L13.5 14h-3l-1.75-2.25zM9 8.75h3",
  "voice-wave": "M4.25 10.5v3m4-6.5v10M12 4v16m3.75-13v10m4-6.5v3M11 4h2m-2 16h2",
  transcript: "M3.75 5h16.5m-15 0v14m13.5-14v14M3.75 19h16.5m-12-10h7.5m-7.5 3.25h7.5m-7.5 3.25h4.5",
  volume: "M3.5 9.75h3.25l4.75-4.5v13.5l-4.75-4.5H3.5zm11.5-.5 2 2.75-2 2.75m3-7.5 3 4.75-3 4.75",
  mute: "M3.5 9.75h3.25l4.75-4.5v13.5l-4.75-4.5H3.5zm11.5-.5 5.5 5.5m0-5.5-5.5 5.5",
  attach: "M20.5 10.25 12 19c-2 2-5.5 2-7.5 0s-2-5.25 0-7.25L12 4l3-.5 3 3-.5 3-6.75 6.75M14 8.25l-6.25 6.5 1.5 1.5",
  smile: "M3.75 4.75 12 6.5l8.25-1.75-.75 9.5-3.25 4.25L12 21l-4.25-2.5-3.25-4.25zM7.75 10l2 .5m4.5 0 2-.5M8.25 13.75Q12 18.5 15.75 13.75",
  flip: "M12 4.75v14.5m-1.5-14.5h3m-3 14.5h3M8 7.5 3.75 12 8 16.5zm8 0 4.25 4.5L16 16.5z",
  rotate: "M18.5 9.5V5.25m0 4.25h-4.25M18.5 9.5 16 6h-7L5 10v5l3.5 3.5H15l2.75-2.75M8.25 13V10h5v3H11",
  refresh: "M4.5 9.75 8 5h8.5l3 4.25m0-4.25v4.25h-4.25M19.5 14.25 16 19H7.5l-3-4.25m0 4.25v-4.25h4.25",
  pip: "M4 5.25h16v13.5H4zm3 3h4v3H7m5.75.5H17V16h-4.25z",
  file: "M6.5 4.5h11.25a2.25 2.25 0 0 1 0 4.5h-1.5v9l-1.75 2H6.75L5 18.25v-2.5h3V6l-1.5-1.5zm1.5 11.25h6m-3-5.5h2.5",

  // Status and metadata
  info: "M5.75 4.25v15.5m12.5-15.5v15.5M4 4.25h16M4 19.75h16M10.5 11H12v4.75m-2.25 0h4.5",
  "check-circle": "M12 12",
  "alert-triangle": "M3.75 18.5 12 4l8.25 14.5zM12 9.5v3.75m0 2.5h.01",
  clock: "M5 16.75v-5.5a7 7 0 1 1 14 0v5.5zM4 20h16m-8-12.25v4.5l3.5 2.25",
  "loading-ring": "M14 4.25A8 8 0 1 1 4.25 10M13.75 4.25l2.75-1m-2.75 1 1.5 2.75",
  "alert-circle": "M12 12",
  ban: "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM6.35 6.35l11.3 11.3m-10.75-9 8.45 8.45",
  calendar: "M4 6h16v13H4zM7 4v4m10-4v4M4 10h16M8 14.5h.01m3.99 0h.01m3.99 0h.01M7 20.5h10",
  "calendar-clock": "M4 6h14v4M7.5 4v4m7-4v4M4 10h10m-10-4v13h6m6.25-8a4.75 4.75 0 1 0 0 9.5 4.75 4.75 0 0 0 0-9.5zm0 2v2.75l1.75 1",
  at: "M19 18.75H8L4.25 15V9L8 5.25h8.25L20 9v5.5h-5.5V9.75H9.75v4.75h4.75",
  hash: "M9.5 4.5 7 19.5m10-15-2.5 15M4.5 9h15m-15 6h15",
  heart: "M12 20 6 14.75C2.5 11.75 3.5 6.25 7 5.5c2.25-.5 4.25.75 5 2.75.75-2 2.75-3.25 5-2.75 3.5.75 4.5 6.25 1 9.25zm0-6V9",
  "reaction-unread": "M11 19.75 5.75 15C2.5 12 3.75 6 7.5 5.75c1.5 0 2.75.75 3.5 2m0 12 5.25-4.75c.75-.75 1.25-1.5 1.5-2.5",
  star: "M12 12",
  gift: "M4 9h16v3H4zm1.75 3v6.75h12.5V12M4.75 20.5h14.5M12 9c-9 .25-6.75-6.5-2.75-4.25C10.5 5.5 11.5 7 12 9c9 .25 6.75-6.5 2.75-4.25C13.5 5.5 12.5 7 12 9zm0 3v6.75",
  cake: "M5 18.25v-5l2-1.75h10l2 1.75v5M3.75 18.25h16.5m-13 2.25h9.5M5 15h14m-7-3.5V9",
  hand: "M12 12",
  leaf: "M4.5 20C10.75 16.5 14.75 12.75 18.5 5",
  cup: "M6.25 6.5h11.5c0 4.25-2.25 7.25-5.75 7.25s-5.75-3-5.75-7.25zm0 1.5H3.5c0 3.25 1.25 4.5 4.5 4.5m9.75-4.5h2.75c0 3.25-1.25 4.5-4.5 4.5M12 13.75v4.75m-4.75 0h9.5m-11.75 2h14",
  phone: "M6.5 4.75h3l1.75 4.5L9 11.5l3.5 3.5 2.25-2.25 4.5 1.75v3l-2 2-4-1.25-4.25-3-3-4.25-1.25-4zm0 2.75h2.75m7 9.25v1.5",
  broadcast: "M8 7.5 5.5 12 8 16.5m8-9 2.5 4.5-2.5 4.5M5.25 4.75 2.75 12l2.5 7.25m13.5-14.5 2.5 7.25-2.5 7.25",

  // People and appearance
  user: "M4.75 20.25v-1.5l4.75-3h5l4.75 3v1.5zM8 10V6l2.25-2.5h4L16 5.25v1.5l1.5 2.5-1.75.5V12l-2.25 1.25h-4zM6.5 7.25l7.25-1",
  users: "M2.75 20v-2l3.5-2.75h4.5l3.5 2.75v2zM5.25 10.75V6.5l2-2H10L11.75 7 13 9l-1.75.5V12L9.5 13H6.75zM14.5 4.5h2.25L18.5 7l1.25 2-1.75.5V12l-1.75 1H15M15 15.25h2.75l3.5 2.75v2h-3.5",
  settings: "M9.25 3.25h5.5v3.5H18v2.5h2.75v5.5h-3.5V18h-2.5v2.75h-5.5v-3.5H6v-2.5H3.25v-5.5h3.5V6h2.5zM12 8.75 15.25 12 12 15.25 8.75 12z",
  "qr-code": "M3.5 4h6v6h-6zM7 7h-.5m8-3h6v6h-6zM18 7h-.5M3.5 14h6v6h-6zM7 17h-.5m8-3h5.5v6h-6v-2.5h2.5",
  command: "M8 8h8v8H8zM8 8H5.75A2.25 2.25 0 1 1 8 5.75zm8 0V5.75A2.25 2.25 0 1 1 18.25 8zm0 8h2.25A2.25 2.25 0 1 1 16 18.25zm-8 0v2.25A2.25 2.25 0 1 1 5.75 16z",
  puzzle: "M3.75 6.25H9v-2L10.75 2.5h2.5L15 4.25v2h5.25v4h-1.75l-1.75 1.5v1.75L18.5 15h1.75v5.25h-5v-2l-1.75-1.75h-3L8.75 18.25v2h-5zM7.75 9.75H13V13h-2.25",
  sparkle: "M9 18.75V8m0 8.5c-1-2.75-2.75-4.5-5.5-5 .5 3.25 2 5 5.5 5 3.5 0 5-1.75 5.5-5-2.75.5-4.5 2.25-5.5 5M5 20h8",
  sun: "M12 7.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM12 3.5v1.25m0 14.5v1.25M3.5 12h1.25m14.5 0h1.25M6 6l1 1m10 10 1 1M6 18l1-1m10-10 1-1",
  moon: "M12 12",
  "theme-day": "M12 8.75a3.25 3.25 0 1 0 0 6.5 3.25 3.25 0 0 0 0-6.5z",
  "theme-night": "M12.5 3.75a8.25 8.25 0 1 0 7.25 12.5c-5.75 1.5-10.25-5-7.25-12.5z",
  cpu: "M6.5 6.5h11v11h-11zm3 3h5v5h-5zM9 3.5v3m6-3v3m-6 11v3m6-3v3M3.5 9h3m-3 6h3m11-6h3m-3 6h3",
  shield: "M12 3.5c4.75 0 8.5 3.75 8.5 8.5s-3.75 8.5-8.5 8.5S3.5 16.75 3.5 12 7.25 3.5 12 3.5zm-4 12.25 4-7.5 4 7.5",
  "shield-check": "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM5 10.5v3m14-3v3M8.25 11.75 11 14.5l5-5",
  wrench: "M18.5 4.5 15 8l2.75 2.75 3.25-3.25c.5 3.25-2 6.25-5.5 6.25h-1.75l-6.5 6.5H5.5l-1.75-1.75v-1.75l6.5-6.5V8.5c0-3.5 2.75-5.75 6-5.5zM6.75 17.25l1 1",
  layout: "M3.5 4.5h17M5 4.5v15m14-15v15M3.5 19.5h17M5 8h14M10 8v11.5",
  eye: "M3.25 12C8.5 5 15.5 5 20.75 12c-5.25 7-12.25 7-17.5 0zm2.5-2.5-2.5-1.75m15 1.75 2.5-1.75",
  "eye-off": "M4 4l16 16M3.25 12c1-1.35 2.25-2.5 3.5-3.25m4.5-1.5c3-.25 6.25 1.5 9.5 4.75a16 16 0 0 1-2.5 2.75M6 14.75c2.75 2.25 5.5 2.75 8.25 1.75",
  ghost: "M4.5 20.5V10a7.5 7.5 0 1 1 15 0v10.5l-3.75-3L12 20l-3.75-2.5zM5 7.5l7-1.25 7 1.25M8.25 11.25l1.5.5m4.5 0 1.5-.5",

  // Network, controls and hardware
  globe: "M12 3.75a8.25 8.25 0 1 0 0 16.5 8.25 8.25 0 0 0 0-16.5zm0 0L8.75 9v6L12 20.25 15.25 15V9zM4 12h16",
  wifi: "M3.75 8.5 7.5 6h9l3.75 2.5M6.75 12l2.75-1.75h5L17.25 12m-7.75 3 2.5-1 2.5 1",
  "wifi-off": "M4 4l16 16M3.75 8.5 6 7m4-1h6.5l3.75 2.5M6.75 12l2-1.25m6.25-.25 2.25 1.5",
  server: "M4 5.5h16V11H4zm0 8h16V19H4zm3.5-5.25h.01m-.01 8h.01M11 8.25h5.5m-5.5 8h5.5",
  route: "M7.5 17.5h8V13H8.5V7h8",
  activity: "M3.75 12h4.5l2-6.5L14 19l2.25-7h4M4 15h2m12-6h2",
  key: "M11.75 9.5h8.5v7h-3v-3h-5.5l-2.5 2.5H6l-2-2V9.5l2-2h3.25zM7 11.75h.01",
  lock: "M5.5 9.75h13v10.5h-13zM4.5 9.75h15m-15 10.5h15M8 9.5V7.25a4 4 0 1 1 8 0V9.5M12 13.5v3",
  sliders: "M4 6.5h4m4 0h8M4 12h8m4 0h4M4 17.5h2.25m4 0H20",
  zap: "M12 12",
  rss: "M5 10l5.5 2.5L13 18M5 5l9 4 4 9",
  terminal: "M4 5.5h16v13H4zM7.5 9 11 12l-3.5 3m6 .25h3.5",
  palette: "M12 4.25a7.75 7.75 0 1 0 0 15.5h1.25c1.25 0 2.25-1.25 1.75-2.5-.75-1.75.75-3 2.25-2.75h1c1.5 0 2-1.25 1.5-3C19 7.25 16 4.25 12 4.25zM8 11h.01m3.99-2.75h.01m3.99 2.75h.01",
  bell: "M6 15.25v-4.5a6 6 0 0 1 12 0v4.5l2 2H4zm4 4.5 2 1 2-1M8 14h8",
  "bell-off": "M4 4l16 16M10 5.25a6 6 0 0 1 8 5.5v2.75M6 11v4.25l-2 2h10m-4 2.5 2 1 2-1",
  "chat-muted": "M4 4l16 16M9.5 5H20v10.5h-1.5M4 8.5V20l6.75-4.5h2.75",
  database: "M4.5 7.5c0-2 3.35-3.25 7.5-3.25s7.5 1.25 7.5 3.25-3.35 3.25-7.5 3.25-7.5-1.25-7.5-3.25zm0 0V17c0 2 3.35 3.25 7.5 3.25s7.5-1.25 7.5-3.25V7.5m-15 4.75c0 2 3.35 3.25 7.5 3.25s7.5-1.25 7.5-3.25",
  keyboard: "M3.5 6.5h17v11h-17zM8 14.5h8",
  monitor: "M3.5 5.25h17v10.5h-17zm8.5 10.5v2.5M8 18.25h8m-10 2h12",
  laptop: "M6 5.5h12v9H6zm0 9L3.5 18v1.25h17V18L18 14.5m-8 2.75h4",
  layers: "M3 12.25 12 17l9-4.75M3 16.5l9 4.75 9-4.75M12 3 21 8 12 12.75 3 8z",
  languages: "M3.5 13.5 7.5 4.25l4 9.25m-6.25-3h4.5m3.75 8.75H16v-1.5a3.5 3.5 0 1 1 2 0v1.5h2.5",
  smartphone: "M7 4h10v16H7zm0 12.5h10M10.5 18.25h3",
  tablet: "M4 6.25h16v11.5H4zm12.5 0v11.5m1.75-7v2.5",
  filter: "M4.25 5.25h15.5v2l-5.75 6v4.75l-4 2v-6.75L4.25 7.25z",
  "filter-active": "M12 12",
  "filter-lines": "M4.25 6h15.5m-12.75 6h10m-7.5 6h5M4.25 5v2m15.5-2v2",
} as const satisfies Record<IconName, string>;

export const HELLAS_FILLED_PATHS: Partial<Record<IconName, string>> = {
  external: "M12.25 6.5 20.5 3.5l-3 8.25-1.6-3.68z",
  more: "M5 9.9a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2zm7 0a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2zm7 0a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2z",
  grip: "m8 2.75 2.25 2.25L8 7.25 5.75 5zm8 0L18.25 5 16 7.25 13.75 5zM8 9.75 10.25 12 8 14.25 5.75 12zm8 0L18.25 12 16 14.25 13.75 12zm-8 7L10.25 19 8 21.25 5.75 19zm8 0L18.25 19 16 21.25 13.75 19z",
  sent: "M4.25 11.5 9 14.75l10.75-8.5 1 1.7L9 18.5 3.5 13z",
  read: "M2.75 11.75 6.6 14.7l8.4-7.9 1.25 1.5-9.65 9.45L2 13.2zM9.3 14.9l2.1 2L20.7 8l1.25 1.55-10.55 10-3.4-3.2z",
  unread: "M12 4.5a7.5 7.5 0 1 1 0 15 7.5 7.5 0 0 1 0-15zm0 4.25L8.75 12 12 15.25 15.25 12z",
  "pin-shared": "M6.75 11.5a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm10.5 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4z",
  "pin-personal": "M7.25 7.25a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5z",
  bookmark: "M12 7 13.5 9.25 16 10.25 13.5 11.25 12 13.5 10.5 11.25 8 10.25 10.5 9.25z",
  info: "M12 6.5 13.5 8 12 9.5 10.5 8z",
  bold: "M5 4.5h8l3.75 2v3L14.5 12l3.25 2.25V18L14 20H5v-2h1.75V6.5H5zm5.25 2.5v3.75H13l1.25-1.25v-1.5L13 7zm0 6v4.5h3l1.5-1.25v-1.75l-1.5-1.5z",
  italic: "M10 4l8.75.75-.25 1.5h-9zM5.5 17.75h8.75L14 20l-8.75-.75z",
  quote: "M4 8.5 9.5 5.5v3L7.25 10v2.25H11v6H4zm9 0 5.5-3v3L16.25 10v2.25H20v6h-7z",
  image: "M14 7h3v3h-3z",
  play: "M6.5 4.25 20 12 6.5 19.75v-3L9 12 6.5 7.25z",
  pause: "M5.25 4.75h5v2h-1v10.5h1v2h-5v-2h1V6.75h-1zm8.5 0h5v2h-1v10.5h1v2h-5v-2h1V6.75h-1z",
  "check-circle": "M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zm-5.25 8.75L10 16l7.5-7.25-1.5-1.5-6 5.75-1.75-2.25z",
  "alert-circle": "M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM10.6 6.75l.35 6.5h2.1l.35-6.5zm.1 8.5V18h2.6v-2.75z",
  hash: "m8.85 8.25 1.5 1.5-1.5 1.5-1.5-1.5zm6.8 4.4 1.5 1.5-1.5 1.5-1.5-1.5z",
  "reaction-unread": "m17.75 2 1.35 2.35 2.65.65-1.05 2.5 1.05 2.5-2.65.65L17.75 13l-1.35-2.35-2.65-.65 1.05-2.5-1.05-2.5 2.65-.65z",
  star: "m12 3.5 2.6 5.9L20.5 12l-5.9 2.6L12 20.5l-2.6-5.9L3.5 12l5.9-2.6zm0 6.25L9.75 12 12 14.25 14.25 12z",
  cake: "M12 3c2 2.5 2.75 4.25 0 5.5-2.75-1.25-2-3 0-5.5z",
  hand: "M3.5 12.5c1-.75 2.5-.5 3.5.75l1 1.25V7c0-1.6 2.25-1.6 2.25 0v3.25h1V4.75c0-1.6 2.25-1.6 2.25 0v5.5h1V6.25c0-1.6 2.25-1.6 2.25 0v4h1v-1.5c0-1.6 2.25-1.6 2.25 0v6.5L18.5 19l-2.25 1.75h-5.5L7.5 18z",
  leaf: "M10.2 16.1C5.7 16 4.8 13.2 4.6 10c3.65.8 5.35 2.55 5.6 6.1zm3.5-3.35c-3.75-.5-4.6-3.5-4.25-6.75 3.25 1.25 4.75 3.3 4.25 6.75zm1-.45c.75-4 3.35-5.5 6.5-5.25-.65 3-2.6 5.25-6.5 5.25z",
  broadcast: "m12 9.75 2.25 2.25L12 14.25 9.75 12z",
  sparkle: "m17.5 2.75 1.25 2.5 2.5 1.25-2.5 1.25-1.25 2.5-1.25-2.5-2.5-1.25 2.5-1.25z",
  moon: "M13.75 3.75c-2.25 3.5-1.75 7.75 1.25 10.25 1.75 1.5 3.75 1.75 5.5 1.25a8.75 8.75 0 1 1-6.75-11.5z",
  "theme-day": "m12 2 1.85 3.75h-3.7zm0 20 1.85-3.75h-3.7zM2 12l3.75 1.85v-3.7zm20 0-3.75 1.85v-3.7zM5 5l4 1.65L6.65 9zm14 0-4 1.65L17.35 9zM5 19l1.65-4L9 17.35zm14 0-1.65-4L15 17.35z",
  "theme-night": "m18 3 1.25 2.75L22 7l-2.75 1.25L18 11l-1.25-2.75L14 7l2.75-1.25z",
  shield: "M11 3h2v2h-2zm0 16h2v2h-2z",
  eye: "M12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6z",
  wifi: "m12 17 1.9 1.9L12 20.8 10.1 18.9z",
  "wifi-off": "m12 17 1.9 1.9L12 20.8 10.1 18.9z",
  route: "m5.25 15 2.5 2.5-2.5 2.5-2.5-2.5zm13.5-10.5 2.5 2.5-2.5 2.5L16.25 7z",
  camera: "M5 7.5h3l2-3h4l2 3h3q2 0 2 2v7q0 2-2 2H5q-2 0-2-2v-7q0-2 2-2zm7 2a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7z",
  poll: "M4 20h16m-12 0v-7m4 7V9m4 11V4",
  sticker: "M5 4h11l4 4v11H5zm11 0v4h4",
  topic: "M5 5h8q2 0 2 2v3m-4-1h7q2 0 2 2v5q0 2-2 2h-4l-4 3v-3H9q-2 0-2-2v-4q0-3 3-3z",
  sliders: "M8 4.5h4v4H8zm4 5.5h4v4h-4zm-5.75 5.5h4v4h-4z",
  zap: "M13.75 3.5 4.5 14.25h6.25L10 21l9.5-11h-6.25z",
  rss: "m5.75 15.75 2.25 2.25-2.25 2.25L3.5 18z",
  keyboard: "M6.5 9h2.5v2.5H6.5zm5.5-.5 1.75 1.75L12 12l-1.75-1.75zm3 .5h2.5v2.5H15z",
  "filter-active": "M4.25 5.25h15.5v2l-5.75 6v4.75l-4 2v-6.75L4.25 7.25z",
};

// Keep the marker or device silhouette legible at the 12–14 px metadata sizes.
export const HELLAS_SMALL_ICONS: Partial<Record<IconName, { path: string; detail?: string }>> = {
  "pin-personal": {
    path: "M3.5 20v-1.75l3-3.75h3l3.25 2.5 3.75-4.25M16.5 7.5v12",
    detail: "M8 6.25a3.1 3.1 0 1 1 0 6.2 3.1 3.1 0 0 1 0-6.2zM13 4h7v3.5h-7z",
  },
  "reaction-unread": {
    path: "M11 20 5.75 15.5C2 12.5 3.5 7 7.25 6.75c1.5 0 2.75.75 3.5 2m.25 11.25 5.5-5.25 1-2",
    detail: "m17.75 2.75 1.45 2.8 2.8 1.45-2.8 1.45-1.45 2.8-1.45-2.8L13.5 7l2.8-1.45z",
  },
  eye: { path: "M2.5 12Q12 .25 21.5 12 12 23.75 2.5 12z", detail: "M12 8.75a3.25 3.25 0 1 1 0 6.5 3.25 3.25 0 0 1 0-6.5z" },
  pin: { path: "M5 4.5h14M8 5v5l-3.5 4.5h15L16 10V5M12 14.5v6.25" },
  "bell-off": { path: "M3.5 3.5l17 17M10 5a6 6 0 0 1 8 6v2M6 10v4l-2 3h10m-4 3h4" },
  archive: { path: "M3 8 12 3l9 5zM6 8v9.5M12 8v9.5M18 8v9.5M3 19h18" },
  menu: { path: "M3 15h6V5h12v10h-7v-5M3 20h18" },
  info: { path: "M4 3.75h16M6 4v16m12-16v16M4 20.25h16M12 11.75v4", detail: "M10.5 7h3v3h-3z" },
  mic: { path: "M8 6l2.5-2.5h3L16 6v6l-2.5 2.5h-3L8 12zM4.5 12l4 5.5h7l4-5.5M12 18v3" },
  user: { path: "M4 20.5l5-5h6l5 5zM8 11V6l3-3h3l4 5-2.5 1V12l-5 1z" },
  settings: { path: "M9 3h6v4h2v2h4v6h-4v2h-2v4H9v-4H7v-2H3V9h4V7h2z", detail: "M12 9 15 12 12 15 9 12z" },
  puzzle: { path: "M4 6h5V3h6v3h5v4h-4v5h4v5h-5v-4H9v4H4z" },
  chat: { path: "M3.5 4.5h17V16h-10l-7 4.5zM8 10h8" },
  lock: { path: "M5.5 9.75h13V20h-13zM8 9.5V7a4 4 0 1 1 8 0v2.5M12 14v2" },
  ghost: { path: "M4.5 20V10a7.5 7.5 0 1 1 15 0v10L16 17 12 20l-4-3zM8 10h1.75m4.5 0H16" },
  smile: { path: "M3.75 4.75 12 6.5l8.25-1.75-.75 9.5L12 21l-7.5-6.75zM8 10.5h1.5m5 0H16m-7 3L12 16l3-2.5" },
  smartphone: { path: "M7 3.75h10.25v16.5H7zm0 12.75h10.25" },
  tablet: { path: "M3.75 6.25h16.5v11.5H3.75zm12.75 0v11.5" },
  laptop: { path: "M6.25 5.25h11.5v9h-11.5zm0 9L3.5 18v1.25h17V18l-2.75-3.75" },
  monitor: { path: "M3.75 4.75h16.5v10.5H3.75zM12 15.25v4m-5.25 0h10.5" },
  video: { path: "M3.75 7h12.5v10h-12.5zm12.5 3L21 7.5v9l-4.75-2.5" },
  camera: { path: "M5 7.5h3l2-3h4l2 3h3q2 0 2 2v7q0 2-2 2H5q-2 0-2-2v-7q0-2 2-2zm7 2a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7z" },
  poll: { path: "M4 20h16m-12 0v-7m4 7V9m4 11V4" },
  sticker: { path: "M5 4h11l4 4v11H5zm11 0v4h4" },
  topic: { path: "M5 5h8q2 0 2 2v3m-4-1h7q2 0 2 2v5q0 2-2 2h-4l-4 3v-3H9q-2 0-2-2v-4q0-3 3-3z" },
};

function split(
  name: IconName,
  part: string,
  motion: HellasPartMotion,
  origin: string,
  anchor?: readonly [number, number],
  moving: "body" | "part" = "part",
): ArticulatedIcon {
  const source: string = HELLAS_ICON_PATHS[name];

  if (!part || !source.endsWith(part) || (part[0] !== "M" && part[0] !== "m")) {
    throw new Error(`Invalid Hellas subpath split: ${name}`);
  }

  if (part[0] === "m" && !anchor) {
    throw new Error(`Missing Hellas pen anchor: ${name}`);
  }

  return {
    body: source.slice(0, source.length - part.length),
    part,
    motion,
    origin,
    moving,
    partD: anchor ? `M${anchor[0]} ${anchor[1]}${part}` : undefined,
  };
}

const signatureParts = {
  // Existing drawings, with explicit anatomical pivots in 24x24 viewBox units.
  pin: {
    ...articulated.pin,
    origin: "12px 14.25px",
  },
  "pin-shared": {
    ...articulated["pin-shared"],
    origin: "12px 9.75px",
  },
  "pin-personal": {
    ...articulated["pin-personal"],
    origin: "16.25px 10px",
  },
  archive: {
    ...articulated.archive,
    origin: "12px 8.25px",
  },
  music: {
    ...articulated.music,
    origin: "12px 7.5px",
  },

  // Borders, portrait fillets, theatre masks and mechanisms in the main controls.
  menu: split("menu", "M3 20h18", "meander", "3px 20px"),
  chat: split("chat", "M7.25 8.5h9.5V12H12", "meander", "7px 10px"),
  folder: split("folder", "M7.5 11.75h9v4h-4.75", "meander", "7.5px 13px"),
  layers: split("layers", "M12 3 21 8 12 12.75 3 8z", "pediment", "12px 8px"),
  mic: split("mic", "M8.75 5.5 10.5 3.75h3l1.75 1.75v6.25L13.5 14h-3l-1.75-2.25zM9 8.75h3", "waves", "12px 14px"),
  smile: split("smile", "M8.25 13.75Q12 18.5 15.75 13.75", "mask", "12px 13.75px"),
  info: split("info", "M10.5 11H12v4.75m-2.25 0h4.5", "crest", "12px 16px"),
  user: split("user", "M6.5 7.25l7.25-1", "fillet", "13.75px 6.25px"),
  users: split("users", "M14.5 4.5h2.25L18.5 7l1.25 2-1.75.5V12l-1.75 1H15M15 15.25h2.75l3.5 2.75v2h-3.5", "fillet", "18px 18px"),
  settings: split("settings", "M12 8.75 15.25 12 12 15.25 8.75 12z", "gear", "12px 12px"),
  puzzle: split("puzzle", "M7.75 9.75H13V13h-2.25", "meander", "7.75px 11.5px"),
  "shield-check": split("shield-check", "M8.25 11.75 11 14.5l5-5", "crest", "11px 14.5px"),
  ghost: split("ghost", "M8.25 11.25l1.5.5m4.5 0 1.5-.5", "mask", "12px 11.5px"),
  lock: split("lock", "M12 13.5v3", "needle", "12px 13.5px"),
  layout: split("layout", "M10 8v11.5", "fillet", "10px 19.5px"),
  attach: split("attach", "M14 8.25l-6.25 6.5 1.5 1.5", "fillet", "14px 8.25px"),
  // Dart: folded plane, arrow shaft, and directional travel.
  send: split(
    "send",
    "M7 12.25 15.75 8m-4.25 5.75L15.75 8",
    "dart",
    "11.5px 13.75px",
  ),
  external: split(
    "external",
    "M12 19H5v-6",
    "dart",
    "15px 9px",
    undefined,
    "body",
  ),
  upload: split(
    "upload",
    "M4 14.5 6.5 18h11l2.5-3.5M8 20.5h8",
    "dart",
    "12px 14.5px",
    undefined,
    "body",
  ),
  download: split(
    "download",
    "M4 14.5 6.5 18h11l2.5-3.5M8 20.5h8",
    "dart",
    "12px 4px",
    undefined,
    "body",
  ),

  // Clapper: lower bell subpaths retain their original relative pen position.
  bell: split(
    "bell",
    "m4 4.5 2 1 2-1M8 14h8",
    "clapper",
    "12px 15.25px",
    [6, 15.25],
  ),

  // Gear: inner mechanism, complementary arc, and clock hands.
  rotate: split(
    "rotate",
    "M8.25 13V10h5v3H11",
    "gear",
    "10.75px 11.5px",
  ),
  refresh: split(
    "refresh",
    "M19.5 14.25 16 19H7.5l-3-4.25m0 4.25v-4.25h4.25",
    "gear",
    "12px 12px",
  ),
  clock: split(
    "clock",
    "m-8-12.25v4.5l3.5 2.25",
    "gear",
    "12px 12.25px",
    [20, 20],
  ),

  // Rays: helios outer crown.
  sun: split(
    "sun",
    "M12 3.5v1.25m0 14.5v1.25M3.5 12h1.25m14.5 0h1.25M6 6l1 1m10 10 1 1M6 18l1-1m10-10 1-1",
    "rays",
    "12px 12px",
  ),

  // Lid: amphora vessel lid and gift lid (folder-open stays single-path for DOM test contract).
  delete: split(
    "delete",
    "m-9 0 1 5v4.25L10 20h4l2.5-3.75V12l1-5M9.75 11.25h4.5",
    "lid",
    "5px 7px",
    [15.5, 7],
    "body",
  ),
  gift: split(
    "gift",
    "m1.75 3v6.75h12.5V12M4.75 20.5h14.5M12 9c-9 .25-6.75-6.5-2.75-4.25C10.5 5.5 11.5 7 12 9c9 .25 6.75-6.5 2.75-4.25C13.5 5.5 12.5 7 12 9zm0 3v6.75",
    "lid",
    "12px 12px",
    [4, 9],
    "body",
  ),

  // Waves: finite expansion around acoustic or signal sources.
  "voice-wave": split(
    "voice-wave",
    "m4-6.5v10M12 4v16m3.75-13v10m4-6.5v3M11 4h2m-2 16h2",
    "waves",
    "12px 12px",
    [4.25, 13.5],
  ),
  volume: split(
    "volume",
    "m11.5-.5 2 2.75-2 2.75m3-7.5 3 4.75-3 4.75",
    "waves",
    "11.5px 12px",
    [3.5, 9.75],
  ),
  broadcast: split(
    "broadcast",
    "M5.25 4.75 2.75 12l2.5 7.25m13.5-14.5 2.5 7.25-2.5 7.25",
    "waves",
    "12px 12px",
  ),
  wifi: split(
    "wifi",
    "M6.75 12l2.75-1.75h5L17.25 12m-7.75 3 2.5-1 2.5 1",
    "waves",
    "12px 18.9px",
  ),
  rss: split(
    "rss",
    "M5 5l9 4 4 9",
    "waves",
    "5px 18px",
  ),

  // Iris: optical aperture and lens rim.
  eye: split(
    "eye",
    "m2.5-2.5-2.5-1.75m15 1.75 2.5-1.75",
    "iris",
    "12px 12px",
    [3.25, 12],
    "body",
  ),
  search: split(
    "search",
    "M14.75 14.75l5.4 5.4m-3.75-2.5 1.25-1.25m-11-7.15 1.5-1.5",
    "iris",
    "10px 10px",
    undefined,
    "body",
  ),

  // Crest: lambda emblem and heart incision.
  shield: split(
    "shield",
    "m-4 12.25 4-7.5 4 7.5",
    "crest",
    "12px 12px",
    [12, 3.5],
  ),
  heart: split(
    "heart",
    "m0-6V9",
    "crest",
    "12px 12px",
    [12, 20],
  ),

  // Nib: stylus facet and lifted rear sheet.
  edit: split(
    "edit",
    "m9.75-13.5L18 10m-12.5 4.75 3.75 3.75",
    "nib",
    "14.25px 6.25px",
    [4.5, 19.75],
  ),
  copy: split(
    "copy",
    "m-11.25-1V5h11.5",
    "nib",
    "3.75px 15.25px",
    [15, 16.25],
  ),
} satisfies Partial<Record<IconName, ArticulatedIcon>>;

export const HELLAS_MOTION_PARTS: Partial<Record<IconName, ArticulatedIcon>> = signatureParts;
