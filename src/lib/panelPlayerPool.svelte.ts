import { getMotionPolicySnapshot, subscribeMotionPolicy } from "./liquidGlass/motionPolicy";

export const PANEL_PLAYER_LIMIT = 6;
export const PANEL_FRAME_MAX_ENTRIES = 250;
export const PANEL_FRAME_MAX_BYTES = 12 * 1024 * 1024;
export const PANEL_IDLE_MS = 15_000;
export type PanelFrameSize = 64 | 96;
export type PanelFrame =
  | { kind: "bitmap"; bitmap: ImageBitmap; size: PanelFrameSize; bytes: number }
  | { kind: "url"; url: string; size: PanelFrameSize; bytes: number };

function validateSlot(slot: string): void {
  if (!slot.trim() || slot.includes("..") || /[/\\]/.test(slot)) throw new Error("Invalid panel media slot");
}

function releaseFrame(frame: PanelFrame): void {
  if (frame.kind === "bitmap") frame.bitmap.close();
  else URL.revokeObjectURL(frame.url);
}

/** Owned by one picker/account. Returned frames are borrowed until eviction or clear. */
export class PanelFrameCache {
  readonly slot: string;
  private entries = new Map<string, PanelFrame>();
  private bytes = 0;
  private generation = 0;
  // A cache key can have more than one rasterization in flight. Keep only
  // the newest capture for that key; an older, slower toBlob() must not
  // replace a frame produced later.
  private captureVersions = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly onEvict?: (id: string, frame: PanelFrame) => void;

  constructor(slot: string, options: { maxEntries?: number; maxBytes?: number; onEvict?: (id: string, frame: PanelFrame) => void } = {}) {
    validateSlot(slot);
    this.slot = slot;
    const bounded = (value: number | undefined, limit: number) =>
      value !== undefined && Number.isFinite(value) ? Math.max(0, Math.min(limit, Math.floor(value))) : limit;
    this.maxEntries = bounded(options.maxEntries, PANEL_FRAME_MAX_ENTRIES);
    this.maxBytes = bounded(options.maxBytes, PANEL_FRAME_MAX_BYTES);
    this.onEvict = options.onEvict;
  }

  private key(id: string, size: PanelFrameSize): string { return JSON.stringify([id, size]); }

  get(id: string, size: PanelFrameSize = 64): PanelFrame | undefined {
    const key = this.key(id, size);
    const frame = this.entries.get(key);
    if (frame) { this.entries.delete(key); this.entries.set(key, frame); }
    return frame;
  }

  private store(id: string, frame: PanelFrame): boolean {
    if (!this.maxEntries || frame.bytes > this.maxBytes) { releaseFrame(frame); return false; }
    const key = this.key(id, frame.size);
    this.captureVersions.set(key, (this.captureVersions.get(key) ?? 0) + 1);
    const previous = this.entries.get(key);
    if (previous) { this.entries.delete(key); this.bytes -= previous.bytes; this.release(id, previous); }
    this.entries.set(key, frame);
    this.bytes += frame.bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.bytes -= oldest.bytes;
      this.release(this.idFromKey(oldestKey), oldest);
    }
    return true;
  }

  private idFromKey(key: string): string {
    try { return JSON.parse(key)[0] as string; } catch { return key; }
  }

  private release(id: string, frame: PanelFrame): void {
    const key = this.key(id, frame.size);
    try { this.onEvict?.(id, frame); } finally {
      // Do not retain a version for a key that has no cached frame. If a
      // capture is still in flight, deleting the version also invalidates it.
      if (!this.entries.has(key)) this.captureVersions.delete(key);
      releaseFrame(frame);
    }
  }

  /** Transfers ownership, including rejected bitmaps, to this cache. */
  setBitmap(id: string, bitmap: ImageBitmap): boolean {
    if ((bitmap.width !== 64 && bitmap.width !== 96) || bitmap.height !== bitmap.width) {
      bitmap.close();
      return false;
    }
    return this.store(id, { kind: "bitmap", bitmap, size: bitmap.width, bytes: bitmap.width * bitmap.height * 4 });
  }

  setBlob(id: string, blob: Blob, size: PanelFrameSize = 64): string | undefined {
    if (blob.type !== "image/webp" || (size !== 64 && size !== 96)) return;
    const url = URL.createObjectURL(blob);
    // Budget both the encoded blob and the decoded RGBA surface.
    return this.store(id, { kind: "url", url, size, bytes: blob.size + size * size * 4 }) ? url : undefined;
  }

  /** Rasterizes one decoded first frame without retaining its full-size decoder. */
  async capture(id: string, source: HTMLCanvasElement | HTMLVideoElement | HTMLImageElement,
    size: PanelFrameSize = 64, signal?: AbortSignal): Promise<PanelFrame | undefined> {
    if (signal?.aborted || (size !== 64 && size !== 96) || typeof document === "undefined") return;
    const width = "videoWidth" in source ? source.videoWidth : "naturalWidth" in source ? source.naturalWidth : source.width;
    const height = "videoHeight" in source ? source.videoHeight : "naturalHeight" in source ? source.naturalHeight : source.height;
    if (!(width > 0 && height > 0)) return;
    const generation = this.generation;
    const captureKey = this.key(id, size);
    const captureVersion = (this.captureVersions.get(captureKey) ?? 0) + 1;
    this.captureVersions.set(captureKey, captureVersion);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const current = () => !signal?.aborted && generation === this.generation &&
      this.captureVersions.get(captureKey) === captureVersion;
    try {
      const context = canvas.getContext("2d");
      if (!context) return;
      const scale = Math.min(size / width, size / height);
      context.drawImage(source, (size - width * scale) / 2, (size - height * scale) / 2, width * scale, height * scale);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp"));
      if (!blob || !current()) return;
      return this.setBlob(id, blob, size) ? this.get(id, size) : undefined;
    } catch {
      // Undecoded sources or asset protocols can reject drawing/taint canvases.
      return;
    } finally {
      if (this.captureVersions.get(captureKey) === captureVersion && !this.entries.has(captureKey)) {
        this.captureVersions.delete(captureKey);
      }
      canvas.width = canvas.height = 0;
    }
  }

  clear(): void {
    this.generation++;
    this.captureVersions.clear();
    const released = [...this.entries.entries()];
    this.entries.clear();
    this.bytes = 0;
    for (const [key, frame] of released) this.release(this.idFromKey(key), frame);
  }

  get stats() { return { entries: this.entries.size, bytes: this.bytes, maxEntries: this.maxEntries, maxBytes: this.maxBytes }; }
}

export interface PanelPlayerRegistration {
  /** Start only this lease. Cancel async loads and destroy its decoder on abort. */
  start: (signal: AbortSignal) => void | (() => void);
  /** Paint a borrowed static frame when this tile does not hold an animation lease. */
  showStatic?: (frame: PanelFrame | undefined) => void;
  frameSize?: PanelFrameSize;
}

type PlayerSlot = PanelPlayerRegistration & {
  id: string; element: HTMLElement; visible: boolean; hovered: boolean; top: number; order: number;
  controller?: AbortController; release?: () => void;
  enter: () => void; leave: () => void;
};

/** A picker-local decoder budget. Closing stops playback immediately; idle releases frames. */
export class PanelPlayerPool {
  readonly frames: PanelFrameCache;
  private slots = new Map<string, PlayerSlot>();
  private observer: IntersectionObserver | undefined;
  private unsubscribe: () => void;
  private restricted = getMotionPolicySnapshot().restricted;
  private opened = true;
  private disposed = false;
  private order = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly limit: number;
  private readonly onError?: (error: unknown) => void;
  private readonly onIdle?: () => void;

  constructor(slot: string, options: {
    root?: Element | null; maxActive?: number; onError?: (error: unknown) => void; onIdle?: () => void;
  } = {}) {
    this.frames = new PanelFrameCache(slot, { onEvict: (id) => {
      const player = this.slots.get(id);
      if (player && !player.controller) this.showStatic(player);
    } });
    this.limit = options.maxActive === undefined || !Number.isFinite(options.maxActive) ? PANEL_PLAYER_LIMIT :
      Math.max(0, Math.min(PANEL_PLAYER_LIMIT, Math.floor(options.maxActive)));
    this.onError = options.onError;
    this.onIdle = options.onIdle;
    if (typeof IntersectionObserver !== "undefined") {
      this.observer = new IntersectionObserver((entries) => {
        if (this.disposed) return;
        for (const entry of entries) {
          const player = [...this.slots.values()].find((item) => item.element === entry.target);
          if (player) { player.visible = entry.isIntersecting; player.top = entry.boundingClientRect.top; }
        }
        this.reconcile();
      }, { root: options.root ?? null, rootMargin: "40px", threshold: 0 });
    }
    this.unsubscribe = subscribeMotionPolicy((policy) => {
      this.restricted = policy.restricted;
      this.reconcile();
    });
  }

  private call(callback: () => void): void {
    try { callback(); } catch (error) { this.onError?.(error); }
  }

  register(id: string, element: HTMLElement, player: PanelPlayerRegistration): () => void {
    if (this.disposed) throw new Error("Panel player pool is disposed");
    if (this.slots.has(id)) throw new Error("Panel player is already registered");
    const slot: PlayerSlot = { ...player, id, element, visible: false, hovered: false, top: 0, order: this.order++,
      enter: () => this.setHovered(id, true), leave: () => this.setHovered(id, false) };
    this.slots.set(id, slot);
    element.addEventListener("pointerenter", slot.enter);
    element.addEventListener("pointerleave", slot.leave);
    element.addEventListener("focusin", slot.enter);
    element.addEventListener("focusout", slot.leave);
    this.showStatic(slot);
    this.observer?.observe(element);
    return () => {
      if (this.slots.get(id) !== slot) return;
      this.slots.delete(id);
      this.observer?.unobserve(element);
      element.removeEventListener("pointerenter", slot.enter);
      element.removeEventListener("pointerleave", slot.leave);
      element.removeEventListener("focusin", slot.enter);
      element.removeEventListener("focusout", slot.leave);
      this.stop(slot);
      this.reconcile();
    };
  }

  setVisible(id: string, visible: boolean, top = 0): void {
    const slot = this.slots.get(id);
    if (slot) { slot.visible = visible; slot.top = Number.isFinite(top) ? top : 0; this.reconcile(); }
  }

  setHovered(id: string, hovered: boolean): void {
    const slot = this.slots.get(id);
    if (slot) { slot.hovered = hovered; this.reconcile(); }
  }

  private showStatic(slot: PlayerSlot): void {
    this.call(() => slot.showStatic?.(this.frames.get(slot.id, slot.frameSize)));
  }

  /** Repaints a non-playing slot after a new raster has entered the cache. */
  refresh(id: string): void {
    const slot = this.slots.get(id);
    if (slot && !slot.controller) this.showStatic(slot);
  }

  private stop(slot: PlayerSlot): void {
    if (!slot.controller) return;
    const release = slot.release;
    slot.release = undefined;
    const controller = slot.controller;
    slot.controller = undefined;
    this.call(() => controller.abort());
    if (release) this.call(release);
    this.showStatic(slot);
  }

  private reconcile(): void {
    if (this.disposed) return;
    const selected = new Set((this.opened && !this.restricted ? [...this.slots.values()].filter((slot) => slot.visible)
      .sort((a, b) => Number(b.hovered) - Number(a.hovered) || a.top - b.top || a.order - b.order)
      .slice(0, this.limit) : []));
    // Release every previous lease before starting replacements, so the cap is never exceeded.
    for (const slot of this.slots.values()) if (!selected.has(slot)) this.stop(slot);
    for (const slot of selected) {
      if (slot.controller) continue;
      const controller = new AbortController();
      slot.controller = controller;
      try {
        slot.release = slot.start(controller.signal) || undefined;
      } catch (error) {
        this.call(() => this.onError?.(error));
        this.stop(slot);
      }
    }
  }

  open(): void {
    if (this.disposed) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.opened = true;
    this.reconcile();
  }

  close(): void {
    if (this.disposed || !this.opened) return;
    this.opened = false;
    this.reconcile();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.frames.clear();
      for (const slot of this.slots.values()) this.showStatic(slot);
      if (this.onIdle) this.call(this.onIdle);
    }, PANEL_IDLE_MS);
  }

  get activeIds(): readonly string[] { return [...this.slots.values()].filter((slot) => slot.controller).map((slot) => slot.id); }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.idleTimer);
    this.unsubscribe();
    this.observer?.disconnect();
    for (const slot of this.slots.values()) {
      this.stop(slot);
      slot.element.removeEventListener("pointerenter", slot.enter);
      slot.element.removeEventListener("pointerleave", slot.leave);
      slot.element.removeEventListener("focusin", slot.enter);
      slot.element.removeEventListener("focusout", slot.leave);
    }
    this.slots.clear();
    this.frames.clear();
  }
}

const idlePools = new Map<string, PanelPlayerPool>();

/** Reuses account-local static frames if the picker reopens within its idle window. */
export function acquirePanelPlayerPool(slot: string): PanelPlayerPool {
  validateSlot(slot);
  const existing = idlePools.get(slot);
  if (existing) {
    existing.open();
    return existing;
  }
  let created: PanelPlayerPool;
  created = new PanelPlayerPool(slot, {
    onIdle: () => {
      if (idlePools.get(slot) !== created) return;
      idlePools.delete(slot);
      created.dispose();
    },
  });
  idlePools.set(slot, created);
  return created;
}

/** Immediately releases cached media for a slot during logout or a slot wipe. */
export function clearPanelPlayerPool(slot: string): void {
  validateSlot(slot);
  const pool = idlePools.get(slot);
  if (!pool) return;
  idlePools.delete(slot);
  pool.dispose();
}

/** Stops leases immediately and schedules frame release after the idle timeout. */
export function releasePanelPlayerPool(pool: PanelPlayerPool): void {
  pool.close();
}
