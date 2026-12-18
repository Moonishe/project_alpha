import type { IconName } from "./iconPaths";

// Feedback stays in the 24-unit drawing grid. There is deliberately no entry
// animation: virtualized messages and newly opened menus should settle at once.
type Motion = readonly [x: number, y: number, degrees: number, duration: 150 | 180 | 210];

const motions = {
  // Navigation follows the direction of the destination.
  open: [.6, -.6, 0, 180],
  external: [.85, -.85, 0, 180],
  close: [0, 0, 6, 150],
  back: [-.85, 0, 0, 150],
  "chevron-right": [.75, 0, 0, 150],
  "chevron-left": [-.75, 0, 0, 150],
  "chevron-up": [0, -.75, 0, 150],
  "chevron-down": [0, .75, 0, 150],
  "arrow-down": [0, .9, 0, 180],
  menu: [.45, 0, 0, 180],
  more: [0, -.4, 0, 150],
  expand: [0, 0, -3, 180],
  grip: [0, -.45, 0, 150],
  search: [-.25, -.25, -4, 180],
  plus: [0, 0, 5, 150],
  minus: [0, .35, 0, 150],

  // Message tools: delivery advances, storage seats, destructive tools tip.
  sent: [.4, -.3, -2, 150],
  read: [.55, -.2, -1, 180],
  unread: [0, -.45, 0, 150],
  chat: [0, -.5, -1.5, 180],
  send: [.6, -.6, -2, 180],
  reply: [-.75, 0, -2, 180],
  forward: [.75, 0, 2, 180],
  pin: [0, .35, -5, 180],
  "pin-shared": [0, .25, -3, 180],
  "pin-personal": [.2, .3, -4, 180],
  "pin-list": [0, .4, -2, 180],
  unpin: [.35, -.45, 5, 180],
  archive: [0, .55, 0, 180],
  unarchive: [0, -.55, 0, 180],
  clear: [.65, .15, -4, 180],
  delete: [0, -.15, 1.5, 180],
  "trash-chat": [0, .35, 2, 180],
  leave: [.85, 0, 0, 180],
  copy: [.45, -.45, 0, 180],
  link: [0, 0, -5, 180],
  download: [0, .3, 0, 180],
  upload: [0, -.3, 0, 180],
  edit: [.35, -.35, -4, 180],
  select: [0, -.2, -2, 150],
  cut: [0, 0, -5, 180],
  paste: [0, .5, 0, 180],
  selectAll: [0, -.25, 1.5, 180],
  bookmark: [0, .4, 0, 180],
  folder: [0, -.35, -2, 180],
  "folder-open": [.3, -.35, -3, 180],
  briefcase: [0, -.5, 1, 180],
  inbox: [0, .5, -1, 180],

  // Formatting stays close to the text baseline.
  bold: [0, .2, 0, 150],
  italic: [.3, 0, -2.5, 150],
  underline: [0, .25, 0, 150],
  strike: [.35, 0, 0, 150],
  code: [0, 0, -2, 150],
  spoiler: [0, -.2, 0, 150],
  quote: [-.3, 0, -1, 180],

  // Media tools follow their physical support rather than floating in a loop.
  image: [0, -.35, -1, 180],
  video: [.4, 0, 0, 180],
  play: [.7, 0, 0, 150],
  pause: [0, .25, 0, 150],
  music: [0, -.35, -3, 210],
  mic: [0, -.25, 0, 180],
  "voice-wave": [0, -.2, 0, 180],
  transcript: [.35, 0, 0, 180],
  volume: [.2, 0, 0, 180],
  mute: [0, 0, -2, 150],
  attach: [0, -.25, -5, 180],
  smile: [0, -.3, 3, 180],
  flip: [0, 0, 4, 180],
  rotate: [0, 0, 12, 210],
  refresh: [0, 0, 14, 210],
  pip: [.4, .35, 0, 180],
  file: [0, -.3, -1.5, 180],

  // Status indicators animate only when their containing control is used.
  info: [0, -.3, 0, 150],
  "check-circle": [.15, -.2, -2, 180],
  "alert-triangle": [0, -.3, -1, 150],
  clock: [0, 0, 1.5, 210],
  "loading-ring": [0, 0, 0, 180],
  "alert-circle": [0, -.25, 1, 150],
  ban: [0, 0, -3, 180],
  calendar: [0, -.35, 0, 180],
  "calendar-clock": [0, -.3, 1.5, 210],
  at: [0, 0, -4, 180],
  hash: [.25, 0, -1.5, 150],
  heart: [0, -.4, -2, 180],
  "reaction-unread": [.15, -.35, -2.5, 180],
  star: [0, -.25, 5, 180],
  gift: [0, -.4, 1.5, 180],
  cake: [0, -.3, 1, 180],
  hand: [0, 0, 5, 210],
  leaf: [.15, -.25, -4, 210],
  cup: [0, -.35, -3, 180],
  phone: [0, -.2, -5, 180],
  broadcast: [0, -.15, 0, 180],

  // Personalization and privacy retain a steady, legible silhouette.
  user: [0, -.4, 0, 180],
  users: [.2, -.3, 0, 180],
  settings: [0, 0, 5, 210],
  "qr-code": [0, -.2, 0, 150],
  command: [0, 0, 3, 180],
  puzzle: [.35, -.35, -2, 180],
  sparkle: [0, 0, 4, 180],
  sun: [0, 0, 2, 210],
  moon: [.2, -.15, -5, 210],
  "theme-day": [0, -.2, 3, 210],
  "theme-night": [.25, -.2, -4, 210],
  cpu: [0, -.2, 1, 150],
  shield: [0, -.25, -2, 180],
  "shield-check": [.1, -.3, -1, 180],
  wrench: [0, 0, -6, 210],
  layout: [.25, 0, 0, 180],
  eye: [0, -.1, 0, 180],
  "eye-off": [0, .15, -1, 150],
  ghost: [0, -.55, 2, 210],

  // Network and hardware: route, frequency, hinge and lever responses.
  globe: [0, 0, 4, 210],
  wifi: [0, -.3, 0, 180],
  "wifi-off": [0, .2, -1.5, 150],
  server: [0, -.25, 0, 180],
  route: [.4, -.2, 0, 210],
  activity: [.45, 0, 0, 180],
  key: [0, 0, -5, 180],
  lock: [0, -.2, 0, 180],
  sliders: [.4, 0, 0, 180],
  zap: [.25, -.45, -1, 150],
  rss: [.25, -.25, -2, 180],
  terminal: [.3, 0, 0, 150],
  palette: [0, 0, -4, 210],
  bell: [0, 0, -2, 210],
  "bell-off": [0, 0, 2, 180],
  "chat-muted": [0, .2, -1, 150],
  database: [0, .25, 0, 180],
  keyboard: [0, .2, 0, 150],
  monitor: [0, -.3, 0, 180],
  laptop: [0, -.2, -1.5, 180],
  layers: [0, -.4, 0, 180],
  languages: [.25, 0, -1, 180],
  smartphone: [0, -.3, 2, 180],
  tablet: [0, -.3, -2, 180],
  filter: [0, .35, 0, 180],
  "filter-active": [0, .25, -1, 180],
  "filter-lines": [.3, 0, 0, 150],
  camera: [0, -.25, -2, 180],
  poll: [0, -.3, -2, 180],
  sticker: [0, -.35, 2, 180],
  topic: [-.2, -.3, -1.5, 180],
} as const satisfies Record<IconName, Motion>;

// The drawing module owns the split and pivot; these responses only supply
// movement. Compact and filled masters keep their complete silhouette.
const partResponses: Partial<Record<IconName, string>> = {
  bell: "rotate(-9deg)",
  clock: "rotate(14deg)",
  delete: "rotate(-7deg)",
  settings: "rotate(15deg)",
  send: "translate(.55px, -.55px)",
  mic: "scaleY(1.035)",
  eye: "translateX(.7px)",
  download: "translateY(.9px)",
  upload: "translateY(-.9px)",
  sun: "rotate(10deg)",
  volume: "scaleX(1.06)",
};

function pose(x: number, y: number, degrees: number, scale = 1): string {
  return `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) rotate(${degrees.toFixed(2)}deg) scale(${scale})`;
}

export function alphaMotionStyle(name: IconName): string {
  const [x, y, degrees, duration] = motions[name];
  return [
    `--alpha-duration:${duration}ms`,
    `--alpha-hover:${pose(x, y, degrees)}`,
    `--alpha-press:${pose(-x * .18, -y * .18, -degrees * .18, .96)}`,
    "--alpha-selected:none",
    `--alpha-part-hover:${partResponses[name] ?? "none"}`,
    "--alpha-part-press:none",
    "--alpha-part-selected:none",
  ].join(";");
}

// A glyph rule is reused by every instance, including masks. No listeners,
// observers, animation objects or timers are allocated for individual icons.
const sheets = new WeakMap<Document, { style: HTMLStyleElement; names: Set<IconName> }>();

export function attachAlphaMotion(node: Element, name: IconName): void {
  const doc = node.ownerDocument;
  let entry = sheets.get(doc);
  if (!entry?.style.isConnected) {
    const style = doc.createElement("style");
    style.dataset.alphaMotion = "";
    doc.head.append(style);
    entry = { style, names: new Set() };
    sheets.set(doc, entry);
  }
  if (entry.names.has(name) || !Object.hasOwn(motions, name)) return;
  const sheet = entry.style.sheet;
  if (!sheet) return;
  sheet.insertRule(`.ox-icon[data-alpha-motion="${name}"]{${alphaMotionStyle(name)}}`, sheet.cssRules.length);
  entry.names.add(name);
}
