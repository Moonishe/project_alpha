import type { IconName } from "./iconPaths";
import { HELLAS_MOTION_PARTS, type HellasPartMotion } from "./hellasIconPaths";

type Scale = readonly [x: number, y: number];
type MotionProfile = {
  origin: string;
  start: Scale;
  accent: Scale;
  settle: Scale;
  rebound: number;
  opacity: number;
};

const profiles = {
  slide:   { origin: "50% 50%", start: [.97, .97], accent: [1.035, 1], settle: [.99, 1], rebound: .25, opacity: .76 },
  turn:    { origin: "50% 50%", start: [.91, .94], accent: [1.025, 1.025], settle: [1, 1], rebound: .23, opacity: .76 },
  hinge:   { origin: "50% 24%", start: [.96, .91], accent: [1.01, 1.04], settle: [1, 1], rebound: .19, opacity: .79 },
  scroll:  { origin: "17% 50%", start: [.69, .97], accent: [1.046, 1], settle: [.991, 1], rebound: .12, opacity: .82 },
  stamp:   { origin: "50% 69%", start: [.9, .92], accent: [1.075, .905], settle: [.984, 1.02], rebound: .1, opacity: .68 },
  seat:    { origin: "50% 83%", start: [.96, .85], accent: [1.025, .958], settle: [.995, 1.017], rebound: .08, opacity: .82 },
  lift:    { origin: "50% 79%", start: [.94, .88], accent: [1.02, 1.055], settle: [.997, .997], rebound: .22, opacity: .78 },
  bloom:   { origin: "50% 54%", start: [.76, .76], accent: [1.095, 1.095], settle: [.981, .981], rebound: .16, opacity: .69 },
  pluck:   { origin: "50% 61%", start: [.89, .98], accent: [1.065, .98], settle: [.967, 1.02], rebound: .54, opacity: .83 },
  shutter: { origin: "50% 50%", start: [1, .53], accent: [.995, 1.075], settle: [1, .989], rebound: .15, opacity: .86 },
} as const satisfies Record<string, MotionProfile>;

type Motion = readonly [
  profile: keyof typeof profiles,
  x: number,
  y: number,
  degrees: number,
  durationMs: number,
];

// Travel is in the icon's 24-unit viewBox. A moving part stays tied to
// its visual point of support, such as a portico's base or a fibula's head.
const motions = {
  // Navigation
  open: ["hinge", -1.05, 1.1, -13, 270],
  external: ["slide", -2.05, 1.9, -6, 235],
  close: ["shutter", .15, -.4, 17, 205],
  back: ["slide", 2.5, 0, 0, 228],
  "chevron-right": ["slide", -1.75, 0, 0, 205],
  "chevron-left": ["slide", 1.75, 0, 0, 205],
  "chevron-up": ["slide", 0, 1.65, 0, 208],
  "chevron-down": ["slide", 0, -1.65, 0, 208],
  "arrow-down": ["slide", 0, -2.6, 0, 235],
  menu: ["scroll", -.65, .05, 0, 288],
  more: ["pluck", .45, .05, 0, 236],
  expand: ["bloom", 0, 0, -4, 245],
  grip: ["seat", 0, -1.2, 0, 226],
  search: ["turn", 1.05, .5, -12, 255],
  plus: ["bloom", 0, .1, 0, 210],
  minus: ["shutter", 0, .2, 0, 195],

  // Messages, delivery and actions
  sent: ["stamp", -1.35, -1.05, -8, 217],
  read: ["stamp", -1.75, -.85, -4, 245],
  unread: ["stamp", 0, -1.5, 9, 260],
  chat: ["scroll", -.7, .66, -1, 265],
  send: ["slide", -2.25, 2.05, -9, 255],
  reply: ["turn", 1.8, .25, -14, 238],
  forward: ["turn", -1.8, .25, 14, 238],
  pin: ["hinge", -.35, -.15, -20, 286],
  "pin-shared": ["hinge", 0, -.85, -12, 299],
  "pin-personal": ["hinge", .2, -.25, 8, 280],
  "pin-list": ["seat", 0, -1.45, -2, 257],
  unpin: ["hinge", .65, .45, 22, 262],
  archive: ["seat", 0, -2.2, 0, 296],
  unarchive: ["lift", -1.7, 1.05, -4, 270],
  clear: ["slide", 1.85, -1.25, -13, 252],
  delete: ["seat", 0, -1.7, 8, 257],
  "trash-chat": ["shutter", 0, -1.1, 2, 246],
  leave: ["slide", -2.35, .1, -2, 242],
  copy: ["slide", -1.75, -1.4, -4, 249],
  link: ["turn", .9, -.55, 19, 269],
  download: ["seat", 0, -2.8, 0, 262],
  upload: ["lift", 0, 2.45, 0, 254],
  edit: ["slide", 1.55, -1.75, 10, 248],
  select: ["stamp", 0, -.8, -3, 228],
  cut: ["hinge", .35, -.25, 20, 242],
  paste: ["seat", .35, -1.75, -3, 253],
  selectAll: ["bloom", 0, -.25, 2, 235],
  bookmark: ["hinge", 0, -.9, -9, 261],
  folder: ["seat", -.6, -1.5, -3, 241],
  "folder-open": ["hinge", 0, .65, -12, 265],
  briefcase: ["lift", 0, 1.5, 3, 252],
  inbox: ["seat", 0, -2.15, 2, 264],

  // Typography
  bold: ["stamp", 0, -.85, 0, 232],
  italic: ["turn", -.7, .45, 10, 223],
  underline: ["lift", 0, .95, 0, 222],
  strike: ["slide", -1.65, 0, -2, 215],
  code: ["bloom", 0, -.05, -3, 221],
  spoiler: ["shutter", .15, .55, 0, 248],
  quote: ["scroll", -.5, .15, -3, 269],

  // Media and recording
  image: ["seat", -.2, -1.1, -4, 241],
  video: ["slide", -1.15, .15, -3, 239],
  play: ["slide", -2.0, 0, -4, 217],
  pause: ["seat", 0, -1, 0, 215],
  music: ["pluck", -.4, .45, -9, 306],
  mic: ["lift", 0, 1.25, -2, 264],
  "voice-wave": ["pluck", -.55, .15, -2, 277],
  transcript: ["scroll", -.85, .3, -1, 279],
  volume: ["pluck", -1, 0, -3, 259],
  mute: ["shutter", .45, 0, 4, 216],
  attach: ["hinge", -.5, .15, -14, 267],
  smile: ["turn", .1, 1.15, -10, 275],
  flip: ["shutter", 0, 0, 12, 252],
  rotate: ["turn", 0, 0, -30, 278],
  refresh: ["turn", 0, 0, -22, 267],
  pip: ["seat", 1.1, -.95, 5, 238],
  file: ["scroll", -.6, .7, -4, 302],

  // Status and metadata
  info: ["seat", 0, -1.15, 2, 250],
  "check-circle": ["stamp", 0, -1.85, -5, 271],
  "alert-triangle": ["seat", 0, -1.75, -6, 230],
  clock: ["turn", 0, .2, -17, 248],
  "loading-ring": ["bloom", 0, 0, 0, 224],
  "alert-circle": ["stamp", 0, -1.75, 3, 239],
  ban: ["stamp", .2, -.8, -10, 249],
  calendar: ["hinge", 0, -.6, -8, 257],
  "calendar-clock": ["hinge", .3, -.9, -11, 268],
  at: ["turn", -.2, .4, -21, 257],
  hash: ["stamp", .35, -1.1, 6, 218],
  heart: ["bloom", 0, .3, -5, 262],
  "reaction-unread": ["bloom", -.25, .6, -7, 295],
  star: ["bloom", 0, 0, -18, 270],
  gift: ["seat", .25, -1.65, 4, 279],
  cake: ["lift", 0, .95, -2, 266],
  hand: ["hinge", -.65, .6, 13, 247],
  leaf: ["hinge", -.4, .75, -16, 296],
  cup: ["hinge", .2, .95, 11, 294],
  phone: ["turn", 1.25, 1.0, 13, 242],
  broadcast: ["pluck", 0, .2, 0, 281],

  // People and appearance
  user: ["seat", 0, -1.35, 3, 246],
  users: ["seat", -.7, -1.3, -3, 273],
  settings: ["turn", 0, 0, -20, 265],
  "qr-code": ["slide", 0, -1.25, 0, 185],
  command: ["turn", 0, 0, -15, 230],
  puzzle: ["seat", 1.2, -1.4, -6, 260],
  sparkle: ["bloom", -.1, .45, -10, 282],
  sun: ["bloom", 0, .5, -14, 263],
  moon: ["turn", 1.1, 1.2, -19, 284],
  "theme-day": ["lift", 0, 2.05, -8, 297],
  "theme-night": ["turn", 1.25, 1.25, -24, 305],
  cpu: ["stamp", 0, -1, -2, 221],
  shield: ["turn", -.35, -.2, -16, 252],
  "shield-check": ["stamp", -.25, -1.15, -7, 275],
  wrench: ["hinge", -.5, .35, -18, 256],
  layout: ["seat", 0, -1.65, 0, 267],
  eye: ["shutter", 0, 0, 0, 246],
  "eye-off": ["shutter", .25, -.25, -9, 239],
  ghost: ["lift", -.45, 1.45, 4, 289],

  // Network, controls and hardware
  globe: ["turn", -.35, 0, 17, 270],
  wifi: ["lift", 0, 1.2, 0, 263],
  "wifi-off": ["shutter", .35, -.25, 6, 243],
  server: ["seat", 0, -1.55, 0, 237],
  route: ["scroll", -.8, 0, 0, 268],
  activity: ["pluck", -.75, 0, -3, 271],
  key: ["hinge", -.6, -.1, -17, 253],
  lock: ["seat", 0, -1.25, 1, 241],
  sliders: ["slide", 1.45, 0, 0, 237],
  zap: ["stamp", -.3, -2.3, 4, 210],
  rss: ["bloom", -.7, .6, -7, 247],
  terminal: ["scroll", -.75, .2, -1, 226],
  palette: ["turn", -.55, .15, -17, 278],
  bell: ["hinge", 0, -.1, -15, 282],
  "bell-off": ["hinge", .3, -.1, 11, 242],
  "chat-muted": ["shutter", -.3, .15, 6, 239],
  database: ["seat", 0, -1.8, 2, 265],
  keyboard: ["seat", .2, -.8, -2, 211],
  monitor: ["seat", 0, -1.3, 0, 242],
  laptop: ["hinge", 0, .45, -11, 268],
  layers: ["seat", 0, -1.9, -3, 272],
  languages: ["scroll", -.7, .55, -2, 260],
  smartphone: ["lift", .45, 1.25, 4, 238],
  tablet: ["lift", -.45, 1.05, -4, 246],
  filter: ["shutter", 0, -.65, 0, 233],
  "filter-active": ["stamp", 0, -.9, 2, 235],
  "filter-lines": ["scroll", -.65, .2, 1, 218],
  camera: ["shutter", 0, .2, 0, 175],
  poll: ["stamp", 0, -.8, 0, 225],
  sticker: ["bloom", 0, -.45, 2, 230],
  topic: ["scroll", -.65, .25, -2, 246],
} as const satisfies Record<IconName, Motion>;

type Response = {
  enter: string;
  hover: string;
  press: string;
  selected: string;
};

const partResponses = {
  needle: {
    enter: "rotate(-16deg)",
    hover: "rotate(9deg)",
    press: "rotate(-4deg)",
    selected: "rotate(2deg)",
  },
  pediment: {
    enter: "translateY(-1.6px)",
    hover: "translateY(-.8px)",
    press: "translateY(.35px)",
    selected: "translateY(-.15px)",
  },
  strings: {
    enter: "skewX(-8deg)",
    hover: "skewX(7deg)",
    press: "skewX(-4deg)",
    selected: "skewX(1deg)",
  },
  dart: {
    enter: "translateY(1px)",
    hover: "translateY(-.55px)",
    press: "translateY(.25px)",
    selected: "translateY(-.1px)",
  },
  clapper: {
    enter: "rotate(-12deg)",
    hover: "rotate(10deg)",
    press: "rotate(-5deg)",
    selected: "rotate(2deg)",
  },
  gear: {
    enter: "rotate(-16deg)",
    hover: "rotate(10deg)",
    press: "rotate(-4deg)",
    selected: "rotate(3deg)",
  },
  rays: {
    enter: "rotate(-8deg) scale(.96)",
    hover: "rotate(6deg) scale(1.025)",
    press: "rotate(-3deg) scale(.98)",
    selected: "rotate(2deg)",
  },
  lid: {
    enter: "rotate(-8deg)",
    hover: "rotate(-6deg)",
    press: "rotate(2deg)",
    selected: "rotate(-1deg)",
  },
  waves: {
    enter: "scale(.94, .97)",
    hover: "scale(1.035, 1.025)",
    press: "scale(.98)",
    selected: "scale(1.01)",
  },
  iris: {
    enter: "scale(.96, .92)",
    hover: "scale(1.025, .96)",
    press: "scale(.98, .92)",
    selected: "scale(1.01)",
  },
  crest: {
    enter: "translateY(.7px) scale(.96)",
    hover: "translateY(-.35px) scale(1.025)",
    press: "translateY(.2px) scale(.98)",
    selected: "scale(1.01)",
  },
  meander: {
    enter: "scaleX(.74)",
    hover: "translateX(.7px) scaleX(.95)",
    press: "scaleX(.88)",
    selected: "scaleX(1.02)",
  },
  mask: {
    enter: "scaleY(.72)",
    hover: "translateY(-.45px) scale(1.07, 1.18)",
    press: "scaleY(.65)",
    selected: "scaleX(1.04)",
  },
  fillet: {
    enter: "translateX(-1.25px) rotate(-4deg)",
    hover: "translateX(.65px) rotate(2deg)",
    press: "translateX(-.3px)",
    selected: "translateX(.15px)",
  },
  nib: {
    enter: "translate(.5px, -.5px) rotate(6deg)",
    hover: "translate(-.35px, .35px) rotate(-5deg)",
    press: "translate(.15px, -.15px) rotate(2deg)",
    selected: "rotate(-1deg)",
  },
} satisfies Record<HellasPartMotion, Response>;

const defaultDetail: Response = {
  enter: "scale(.94)",
  hover: "scale(1.025)",
  press: "scale(.98)",
  selected: "scale(1.01)",
};

const detailKinds: Partial<Record<IconName, HellasPartMotion>> = {
  "theme-day": "rays",
  "theme-night": "rays",
  sparkle: "rays",
  star: "rays",
  "reaction-unread": "rays",
  cake: "rays",
  leaf: "crest",
  eye: "iris",
  moon: "crest",
  broadcast: "waves",
  wifi: "waves",
  rss: "waves",
  zap: "dart",
  shield: "crest",
  bookmark: "crest",
};

function clamp(value: number, limit: number) {
  return Math.max(-limit, Math.min(limit, value));
}

function responseTokens(prefix: string, response: Response) {
  return [
    `--${prefix}-enter:${response.enter}`,
    `--${prefix}-hover:${response.hover}`,
    `--${prefix}-press:${response.press}`,
    `--${prefix}-selected:${response.selected}`,
  ];
}

function pose(x: number, y: number, angle: number, [scaleX, scaleY]: Scale) {
  return `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) rotate(${angle.toFixed(2)}deg) scale(${scaleX}, ${scaleY})`;
}

function motionStyle(name: IconName, [profile, x, y, angle, duration]: Motion) {
  const { origin, start, accent, settle, rebound, opacity } = profiles[profile];

  const part = HELLAS_MOTION_PARTS[name];
  const partResponse = part ? partResponses[part.motion] : defaultDetail;

  const detailKind = detailKinds[name];
  const detailResponse = detailKind ? partResponses[detailKind] : defaultDetail;

  // Oppose the entrance direction: e.g. a send arrow advances toward its target on hover.
  const hoverX = clamp(-x * .48, 1.05);
  const hoverY = clamp(-y * .48, 1.05);
  const hoverAngle = clamp(-angle * .28, 5);

  const time = duration + 25;
  const entryX = clamp(x, 2.2);
  const entryY = clamp(y, 2.2);
  const entryAngle = clamp(angle, 18);
  const entryScale: Scale = [
    Math.max(.92, start[0]),
    Math.max(.92, start[1]),
  ];

  return [
    `--glyph-duration:${time}ms`,
    `--glyph-origin:${origin}`,
    `--glyph-opacity:${opacity}`,
    `--glyph-enter:${pose(entryX, entryY, entryAngle, entryScale)}`,
    `--glyph-accent:${pose(-entryX * rebound, -entryY * rebound, -entryAngle * rebound, accent)}`,
    `--glyph-settle:${pose(entryX * .06, entryY * .06, entryAngle * .045, settle)}`,
    `--glyph-hover:${pose(hoverX, hoverY, hoverAngle, [1.035, 1.035])}`,
    `--glyph-press:${pose(-hoverX * .22, -hoverY * .22, -hoverAngle * .35, [.97, .97])}`,
    `--glyph-selected:${pose(hoverX * .16, hoverY * .16, hoverAngle * .25, [1.015, 1.015])}`,
    ...responseTokens("part", partResponse),
    ...responseTokens("detail", detailResponse),
  ].join(";");
}

export function hellasMotionStyle(name: IconName) {
  return motionStyle(name, motions[name]);
}

// Reuse one CSS rule per glyph in each window. In long chats hundreds of SVGs
// can share the same poses. The map is bounded by the built-in icon catalog.
const sheets = new WeakMap<Document, {
  style: HTMLStyleElement;
  names: Set<IconName>;
  reducedMotion?: MediaQueryList;
}>();

export function attachHellasMotion(node: SVGSVGElement, name: IconName) {
  const doc = node.ownerDocument;
  let entry = sheets.get(doc);
  if (!entry?.style.isConnected) {
    const style = doc.createElement("style");
    style.dataset.hellasMotion = "";
    doc.head.append(style);
    entry = {
      style,
      names: new Set(),
      reducedMotion: doc.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)"),
    };
    sheets.set(doc, entry);
  }
  if (!entry.names.has(name) && Object.hasOwn(motions, name)) {
    const sheet = entry.style.sheet;
    if (sheet) {
      sheet.insertRule(`.ox-icon-svg[data-hellas-motion="${name}"]{${hellasMotionStyle(name)}}`, sheet.cssRules.length);
      entry.names.add(name);
    }
  }

  // A zero-duration CSS animation still queues events and can restart when
  // normal speed returns. Skip just this entrance, keeping hover/press live.
  const { eco, bgIdle, reducedMotion, hq } = doc.documentElement.dataset;
  if (eco === "true" || bgIdle === "true" || reducedMotion === "true" || hq === "false" || entry.reducedMotion?.matches) {
    node.setAttribute("data-hellas-skip-entry", "");
    return () => node.removeAttribute("data-hellas-skip-entry");
  }
}
