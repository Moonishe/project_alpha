export type Context = "navigation" | "composer" | "message" | "link";
export type Group = "chats" | "messages" | "rightMouse" | "app";

/** `mod` means Ctrl on Windows/Linux and Cmd on macOS. `ctrl` is an exact Ctrl binding. */
export type Trigger =
  | { kind: "key"; code: string; mod?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean; repeat?: boolean }
  | { kind: "mouse"; button: number; clicks: 1 | 2; alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean; anyModifiers?: boolean };

export interface Command {
  id: string;
  label: string;
  group: Group;
  contexts: readonly Context[];
  defaults: readonly Trigger[];
  capability?: string;
}

const key = (code: string, flags: Omit<Extract<Trigger, { kind: "key" }>, "kind" | "code"> = {}): Trigger => ({ kind: "key", code, ...flags });
const mouse = (button: number, clicks: 1 | 2 = 1, alt = false): Trigger => ({ kind: "mouse", button, clicks, alt, ...(button >= 3 ? { anyModifiers: true } : {}) });
const everywhere: readonly Context[] = ["navigation", "composer", "message", "link"];

/** IDs shared by the settings editor and the owning Main/Chat handlers. */
export const COMMANDS: readonly Command[] = [
  { id: "chat.next", label: "Следующий чат", group: "chats", contexts: ["navigation", "composer", "message", "link"], defaults: [key("Tab", { ctrl: true, repeat: true }), key("ArrowDown", { alt: true, repeat: true })] },
  { id: "chat.previous", label: "Предыдущий чат", group: "chats", contexts: ["navigation", "composer", "message", "link"], defaults: [key("Tab", { ctrl: true, shift: true, repeat: true }), key("ArrowUp", { alt: true, repeat: true })] },
  { id: "history.back", label: "Назад по истории", group: "chats", contexts: ["navigation", "composer", "message", "link"], defaults: [mouse(3)], capability: "history.back" },
  { id: "history.forward", label: "Вперёд по истории", group: "chats", contexts: ["navigation", "composer", "message", "link"], defaults: [mouse(4)], capability: "history.forward" },
  { id: "quick-switcher.toggle", label: "Быстрый поиск чатов", group: "chats", contexts: ["navigation", "composer", "message", "link"], defaults: [key("Slash", { mod: true }), key("KeyK", { mod: true, shift: true })], capability: "quick-switcher.toggle" },
  ...Array.from({ length: 9 }, (_, index) => ({ id: `chat.quick.${index + 1}`, label: `Быстрый чат ${index + 1}`, group: "chats" as const, contexts: ["navigation"] as const, defaults: [key(`Digit${index + 1}`, { alt: true })], capability: `chat.quick.${index + 1}` })),
  { id: "app.lock", label: "Заблокировать приложение", group: "app", contexts: everywhere, defaults: [key("KeyL", { ctrl: true, shift: true })], capability: "app.lock" },
  { id: "privacy.toggle", label: "Режим приватности", group: "app", contexts: everywhere, defaults: [key("KeyP", { mod: true, shift: true })], capability: "privacy.toggle" },
  ...([ ["bold", "Жирный", "KeyB", false], ["italic", "Курсив", "KeyI", false], ["underline", "Подчёркнутый", "KeyU", false], ["link", "Вставить ссылку", "KeyK", false], ["strike", "Зачёркнутый", "KeyX", true], ["code", "Моноширинный", "KeyM", true], ["spoiler", "Спойлер", "KeyH", true] ] as const).map(([id, label, code, shift]) => ({ id: `format.${id}`, label, group: "messages" as const, contexts: ["composer"] as const, defaults: [key(code, { mod: true, ...(shift ? { shift: true } : {}) })] })),
  { id: "link.copy", label: "Копировать адрес ссылки", group: "messages", contexts: ["link"], defaults: [mouse(0, 1, true)], capability: "link.copy" },
  ...([ ["reply", "Ответить"], ["copy", "Копировать текст"], ["forward", "Выбрать пересылку"], ["pin", "Закрепить / открепить"], ["delete", "Подтвердить удаление"], ["select", "Выбрать сообщение"] ] as const).map(([id, label]) => ({ id: `message.${id}`, label, group: "rightMouse" as const, contexts: ["message", "link"] as const, defaults: [] as readonly Trigger[], capability: `message.${id}` })),
];

export type Overrides = Readonly<Record<string, readonly Trigger[] | null>>;
export interface Environment { context: Context; blocked?: boolean; capabilities?: Readonly<Record<string, boolean>> }

export interface ReservedBinding { id: string; label: string; contexts: readonly Context[]; triggers: readonly Trigger[]; existingCommandId?: string }
/** Shortcuts owned elsewhere in Main, Chat, the browser shell, or ordinary row activation. */
export const RESERVED_BINDINGS: readonly ReservedBinding[] = [
  { id: "reserved.quick-switcher", label: "Быстрый поиск чатов", existingCommandId: "quick-switcher.toggle", contexts: everywhere, triggers: [key("Slash", { mod: true }), key("KeyK", { mod: true, shift: true })] },
  { id: "reserved.composer-send", label: "Отправка сообщения", contexts: ["composer"], triggers: [key("Enter", { ctrl: true })] },
  { id: "reserved.focus-traversal", label: "Переход по элементам управления", contexts: everywhere, triggers: [key("Tab"), key("Tab", { shift: true })] },
  { id: "reserved.overlay-dismiss", label: "Закрытие верхнего слоя", contexts: everywhere, triggers: [key("Escape")] },
  { id: "reserved.row-click", label: "Открытие строки чата", contexts: ["navigation"], triggers: [mouse(0)] },
  { id: "reserved.message-context-menu", label: "Обычное меню сообщения", contexts: ["message", "link"], triggers: [mouse(2)] },
  { id: "reserved.close-tab", label: "Закрытие вкладки оболочки", contexts: everywhere, triggers: [key("KeyW", { mod: true })] },
  { id: "reserved.reload-view", label: "Обновление оболочки", contexts: everywhere, triggers: [key("KeyR", { mod: true })] },
  { id: "reserved.close-window", label: "Закрытие окна оболочки", contexts: everywhere, triggers: [key("F4", { alt: true })] },
  { id: "reserved.reload-page", label: "Обновление оболочки", contexts: everywhere, triggers: [key("F5")] },
];

/** `null` disables; `[]` leaves a command available with no assigned trigger. Missing keys inherit defaults. */
export function bindings(command: Command, overrides: Overrides): readonly Trigger[] {
  return overrides[command.id] === null ? [] : overrides[command.id] ?? command.defaults;
}

export function availability(command: Command, env: Environment, overrides: Overrides = {}): string | null {
  if (overrides[command.id] === null) return "Команда отключена";
  if (env.blocked) return "Ввод принадлежит другому слою";
  if (!command.contexts.includes(env.context)) return "Недоступно в этом контексте";
  if (command.capability && env.capabilities?.[command.capability] !== true) return "Действие недоступно";
  return null;
}

export function disableGroup(overrides: Overrides, group: Group): Overrides {
  const result = { ...overrides };
  for (const command of COMMANDS) if (command.group === group) result[command.id] = null;
  return result;
}

export function resetGroup(overrides: Overrides, group: Group): Overrides {
  const result = { ...overrides };
  for (const command of COMMANDS) if (command.group === group) delete result[command.id];
  return result;
}

export interface HydratedOverrides { overrides: Overrides; migrationComplete: true; source: "saved" | "legacy" | "empty" }
/**
 * Load the catalog and migrate the old double-RMB setting exactly once. Callers
 * must pass `undefined` only when the catalog key is absent. A saved `{}` is an
 * explicit empty catalog and always wins over the legacy preference.
 */
export function hydrateOverrides(catalog: unknown, legacyAction: unknown, migrationComplete: boolean): HydratedOverrides | null {
  if (catalog !== undefined) {
    const decoded = decodeOverrides(catalog);
    return decoded === null ? null : { overrides: decoded, migrationComplete: true, source: "saved" };
  }
  if (migrationComplete) return { overrides: {}, migrationComplete: true, source: "empty" };
  return {
    overrides: typeof legacyAction === "string" ? importLegacyDoubleRmb(legacyAction) : {},
    migrationComplete: true,
    source: typeof legacyAction === "string" && legacyAction !== "none" && COMMANDS.some(command => command.id === `message.${legacyAction}`) ? "legacy" : "empty",
  };
}

/** First migration only: callers must keep an existing catalog preference, even if it is empty. */
export function importLegacyDoubleRmb(action: string): Overrides {
  return COMMANDS.some(c => c.id === `message.${action}`) ? { [`message.${action}`]: [{ kind: "mouse", button: 2, clicks: 2, alt: false, anyModifiers: true }] } : {};
}

/** Validate JSON before using it as preferences. Invalid documents fail closed; `{}` stays distinct from invalid. */
export function decodeOverrides(value: unknown): Overrides | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const known = new Set(COMMANDS.map(command => command.id));
    const result: Record<string, readonly Trigger[] | null> = {};
    for (const [id, raw] of Object.entries(value)) {
      if (!known.has(id)) return null;
      if (raw === null) { result[id] = null; continue; }
      if (!Array.isArray(raw) || raw.length > 8) return null;
      const parsed: Trigger[] = [];
      for (const candidate of raw as unknown[]) {
        const trigger = decodeTrigger(candidate);
        if (!trigger) return null;
        if (parsed.some(existing => sameTrigger(existing, trigger))) return null;
        parsed.push(trigger);
      }
      result[id] = parsed;
    }
    return result;
  } catch {
    return null;
  }
}

function decodeTrigger(value: unknown): Trigger | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const x = value as Record<string, unknown>;
  const flagNames = x.kind === "key" ? ["mod", "ctrl", "alt", "shift", "repeat"]
    : x.kind === "mouse" ? ["alt", "ctrl", "meta", "shift", "anyModifiers"] : [];
  const fields = x.kind === "key" ? ["kind", "code", ...flagNames] : ["kind", "button", "clicks", ...flagNames];
  if (!flagNames.length || Object.keys(x).some(k => !fields.includes(k))) return null;
  if (flagNames.some(name => x[name] !== undefined && typeof x[name] !== "boolean")) return null;
  if (x.kind === "key") {
    if (typeof x.code !== "string" || !/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(x.code) || isModifierCode(x.code)) return null;
    if (x.mod && x.ctrl) return null;
    return { kind: "key", code: x.code, ...boolFields(x, flagNames) } as Trigger;
  }
  if (!Number.isInteger(x.button) || (x.button as number) < 0 || (x.button as number) > 4 || (x.clicks !== 1 && x.clicks !== 2)) return null;
  return { kind: "mouse", button: x.button as number, clicks: x.clicks, ...boolFields(x, flagNames) } as Trigger;
}

function boolFields(value: Record<string, unknown>, fields: string[]): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  for (const field of fields) if (value[field] !== undefined) result[field] = value[field] as boolean;
  return result;
}

function sameTrigger(a: Trigger, b: Trigger): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "mouse" && b.kind === "mouse") return a.button === b.button && a.clicks === b.clicks && !!a.anyModifiers === !!b.anyModifiers && (a.anyModifiers || ["alt", "ctrl", "meta", "shift"].every(k => !!a[k as keyof typeof a] === !!b[k as keyof typeof b]));
  return a.kind === "key" && b.kind === "key" && a.code === b.code && ["mod", "ctrl", "alt", "shift", "repeat"].every(k => !!a[k as keyof typeof a] === !!b[k as keyof typeof b]);
}

export function isModifierCode(code: string): boolean {
  return /^(Control|Shift|Alt|Meta|OS)(Left|Right)$/.test(code) || code === "AltGraph";
}

export function unsafeKeyInput(event: KeySample): boolean {
  return !!event.isComposing || event.keyCode === 229 || event.key === "Process" || event.key === "Dead" || !!event.getModifierState?.("AltGraph");
}

/** Capture uses physical codes too; pressing a modifier alone never completes it. */
export function captureKeyTrigger(event: KeySample): Extract<Trigger, { kind: "key" }> | null {
  if (event.defaultPrevented || event.repeat || unsafeKeyInput(event) || !event.code || isModifierCode(event.code) || (event.ctrlKey && event.metaKey)) return null;
  return decodeTrigger({ kind: "key", code: event.code, ...(event.ctrlKey || event.metaKey ? { mod: true } : {}), alt: !!event.altKey, shift: !!event.shiftKey }) as Extract<Trigger, { kind: "key" }> | null;
}

export interface KeySample { code: string; key?: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean; repeat?: boolean; isComposing?: boolean; keyCode?: number; defaultPrevented?: boolean; getModifierState?: (key: string) => boolean }
export function matchesKey(trigger: Trigger, event: KeySample): boolean {
  if (trigger.kind !== "key" || event.defaultPrevented || (event.repeat && !trigger.repeat) || unsafeKeyInput(event) || isModifierCode(event.code)) return false;
  const ctrl = !!event.ctrlKey;
  const meta = !!event.metaKey;
  const modifierMatches = trigger.mod ? (ctrl !== meta) : (!!trigger.ctrl === ctrl && !meta);
  return trigger.code === event.code && !!trigger.alt === !!event.altKey && !!trigger.shift === !!event.shiftKey && modifierMatches;
}

/** The existing handlers classify double RMB by the same message within 350 ms. */
export function matchesMouse(a: Trigger, b: Trigger): boolean {
  if (a.kind !== "mouse" || b.kind !== "mouse" || a.button !== b.button || a.clicks !== b.clicks) return false;
  if (a.anyModifiers || b.anyModifiers) return true;
  return !!a.alt === !!b.alt && !!a.ctrl === !!b.ctrl && !!a.meta === !!b.meta && !!a.shift === !!b.shift;
}

function overlaps(a: Trigger, b: Trigger): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "mouse") return matchesMouse(a, b);
  if (b.kind !== "key" || a.code !== b.code || !!a.alt !== !!b.alt || !!a.shift !== !!b.shift) return false;
  return [false, true].some(ctrlKey => [false, true].some(metaKey => matchesKey(a, { code: a.code, ctrlKey, metaKey, altKey: a.alt, shiftKey: a.shift }) && matchesKey(b, { code: b.code, ctrlKey, metaKey, altKey: b.alt, shiftKey: b.shift })));
}

export function conflicts(overrides: Overrides): { first: string; second: string; contexts: Context[] }[] {
  const found: { first: string; second: string; contexts: Context[] }[] = [];
  COMMANDS.forEach((a, i) => COMMANDS.slice(i + 1).forEach(b => {
    const contexts = a.contexts.filter(c => b.contexts.includes(c));
    if (contexts.length && bindings(a, overrides).some(x => bindings(b, overrides).some(y => overlaps(x, y)))) found.push({ first: a.id, second: b.id, contexts });
  }));
  COMMANDS.forEach(command => RESERVED_BINDINGS.forEach(reserved => {
    if (reserved.existingCommandId === command.id) return;
    const contexts = command.contexts.filter(context => reserved.contexts.includes(context));
    if (contexts.length && bindings(command, overrides).some(a => reserved.triggers.some(b => overlaps(a, b)))) {
      found.push({ first: command.id, second: reserved.id, contexts });
    }
  }));
  return found;
}

export function commandLabel(id: string): string {
  return COMMANDS.find(command => command.id === id)?.label
    ?? RESERVED_BINDINGS.find(binding => binding.id === id)?.label
    ?? id;
}

/** Refuse ambiguity instead of choosing a handler by registry order. */
export function resolveKey(event: KeySample, env: Environment, overrides: Overrides = {}): Command | null {
  const candidates = COMMANDS.filter(c => !availability(c, env, overrides) && bindings(c, overrides).some(t => matchesKey(t, event)));
  return candidates.length === 1 && !RESERVED_BINDINGS.some(reserved => reserved.existingCommandId !== candidates[0].id && reserved.contexts.includes(env.context) && reserved.triggers.some(t => matchesKey(t, event))) ? candidates[0] : null;
}

/** Input must already be classified by the existing owning handler; raw `dblclick` is not a reliable RMB signal. */
export function resolveMouse(gesture: Extract<Trigger, { kind: "mouse" }>, env: Environment, overrides: Overrides = {}): Command | null {
  const sample = { ...gesture, anyModifiers: false };
  const candidates = COMMANDS.filter(c => !availability(c, env, overrides) && bindings(c, overrides).some(t => matchesMouse(t, sample)));
  return candidates.length === 1 && !RESERVED_BINDINGS.some(reserved => reserved.existingCommandId !== candidates[0].id && reserved.contexts.includes(env.context) && reserved.triggers.some(t => matchesMouse(t, sample))) ? candidates[0] : null;
}
