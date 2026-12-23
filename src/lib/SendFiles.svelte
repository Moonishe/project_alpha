<script lang="ts">
  import { rangeFill } from "./rangeFill";
  import { onMount, untrack } from "svelte";
  import { formatFileSize } from "./ipc";
  import {
    DEFAULT_MAX_SIDE,
    NO_DOWNSCALE,
    normalizeRotateDeg,
    reencodeImageFile,
    type ReencodeOutput,
    type ReencodeResult,
    type RotateDeg,
  } from "./jpegQuality";
  import { saveSettings, settings } from "./settings.svelte";
  import { stripImageMetadataFile, supportsMetadataStrip } from "./metadataStrip";
  import Icon from "./Icon.svelte";
  import { trapFocusInContainer } from "./overlay";
  import { mediaInputBlocked, mediaKeyBlocked } from "./mediaOverlay";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";

  let {
    files,
    onsend,
    onadd,
    onpick,
    onremove,
    onclose,
    initialCaption = "",
    mode = "send",
    initialSpoiler = false,
    initialItemSpoilers = [],
  }: {
    files: File[];
    /** `asPhoto`: send pictures compressed as photos rather than as files. */
    onsend: (files: File[], caption: string, asPhoto: boolean, spoiler?: boolean, itemSpoilers?: boolean[]) => void | Promise<void>;
    /** Opens the file picker to add more. */
    onadd: () => void;
    /** Files pasted while the box is open. */
    onpick: (files: FileList) => void;
    onremove: (index: number) => void;
    onclose: () => void;
    initialCaption?: string;
    mode?: "send" | "replace";
    initialSpoiler?: boolean;
    initialItemSpoilers?: boolean[];
  } = $props();

  let box = $state<HTMLDivElement>();
  let captionInput = $state<HTMLTextAreaElement>();
  let compressionDetailsEl = $state<HTMLDetailsElement>();
  let invoker: HTMLElement | null = null;
  const itemLabelPrefix = $props.id();
  let reorderStatus = $state("");

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    captionInput?.focus();
    return () => {
      unmounted = true;
      previewGen += 1;
      estimatorGen += 1;
      purgeCancelledJobs();
      clearAllReencodeCaches();
      const active = document.activeElement;
      if ((!active || active === document.body || box?.contains(active)) && invoker?.isConnected) invoker.focus();
    };
  });

  function onpaste(event: ClipboardEvent) {
    if (encoding || event.defaultPrevented || mediaInputBlocked(box)) return;
    if (event.target instanceof HTMLElement && event.target !== document.body && !box?.contains(event.target)) return;
    // The caption textarea pastes text. When the clipboard also carries an
    // image (copied rich content), let the text reach the field instead of
    // silently attaching the image and swallowing the text.
    if (
      event.target instanceof HTMLTextAreaElement &&
      event.clipboardData?.getData("text/plain")
    ) {
      return;
    }
    const pasted = event.clipboardData?.files;
    if (pasted && pasted.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      onpick(pasted);
    }
  }

  /** Formats Telegram accepts as a compressed photo (WebP stickers stay raw). */
  const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/bmp"]);
  /** Telegram's limit for a photo; larger pictures go as files. */
  const PHOTO_MAX = 10 * 1024 * 1024;

  function formatExtLabel(file: File): string {
    if (file.type === "image/jpeg") return "JPG";
    const dot = file.name.lastIndexOf(".");
    if (dot > 0 && dot < file.name.length - 1) {
      const ext = file.name.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
      if (ext) return ext.slice(0, 5);
    }
    const subtype = file.type.split("/")[1]?.split("+")[0]?.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    return (subtype || "FILE").slice(0, 5);
  }

  const pictures = $derived(files.filter((file) => isPictureFile(file)));
  let asPhoto = $state(settings.sendImagesCompressed);
  let caption = $state(untrack(() => initialCaption));
  let spoiler = $state(untrack(() => initialSpoiler));
  let jpegQuality = $state(Math.max(10, Math.min(100, settings.defaultJpegQuality || 88)));
  let rememberChoice = $state(settings.rememberImageCompression);
  let flipped = $state<Record<number, boolean>>({});
  let rotations = $state<Record<number, RotateDeg>>({});
  let spoilers = $state<Record<number, boolean>>({});
  let masterSpoilerEl = $state<HTMLInputElement>();
  let order = $state<number[]>([]);
  let prevFiles: File[] = [];
  let selectionGeneration = 0;
  let encoding = $state(false);
  let encodeFallbackWarning = $state("");
  let pendingFallbackFiles = $state<File[] | null>(null);
  let estimatedCompressedBytes = $state<number | null>(null);

  $effect(() => {
    void files.slice();
    void order.join(",");
    void asPhoto;
    void jpegQuality;
    void JSON.stringify(rotations);
    void JSON.stringify(flipped);
    encodeFallbackWarning = "";
    pendingFallbackFiles = null;
  });

  const MAX_CONCURRENT = 2;
  const MAX_CACHE_PER_FILE = 12;
  const MAX_TOTAL_CACHE_BYTES = 24 * 1024 * 1024;
  type JobPriority = 3 | 2 | 1;
  const PRIORITY_SUBMIT: JobPriority = 3;
  const PRIORITY_PREVIEW: JobPriority = 2;
  const PRIORITY_ESTIMATOR: JobPriority = 1;

  type QueuedJob = {
    priority: JobPriority;
    seq: number;
    isCancelled: () => boolean;
    execute: () => Promise<void>;
    cancel: () => void;
  };

  type CachedReencode = {
    file: File;
    key: string;
    bytes: number;
    result?: ReencodeResult;
  };

  type InFlightReencode = {
    token: symbol;
    promise: Promise<ReencodeResult>;
  };

  let unmounted = false;
  let previewGen = 0;
  let estimatorGen = 0;
  let activeHeavyJobs = 0;
  let jobSeq = 0;
  const heavyQueue: QueuedJob[] = [];

  const reencodeCache = new Map<File, Map<string, CachedReencode>>();
  // Keep lightweight sizes after eviction. Only entries in this LRU hold output files.
  const cachedOutputs = new Set<CachedReencode>();
  let totalCacheBytes = 0;
  const inFlightReencodes = new Map<File, Map<string, InFlightReencode>>();

  function purgeCancelledJobs() {
    for (let i = heavyQueue.length - 1; i >= 0; i -= 1) {
      if (heavyQueue[i].isCancelled()) {
        const [removed] = heavyQueue.splice(i, 1);
        removed.cancel();
      }
    }
  }

  function pumpHeavyQueue() {
    while (activeHeavyJobs < MAX_CONCURRENT && heavyQueue.length > 0) {
      let bestIdx = -1;
      for (let i = 0; i < heavyQueue.length; i += 1) {
        const job = heavyQueue[i];
        if (job.isCancelled()) {
          heavyQueue.splice(i, 1);
          job.cancel();
          i -= 1;
          continue;
        }
        if (
          bestIdx === -1 ||
          job.priority > heavyQueue[bestIdx].priority ||
          (job.priority === heavyQueue[bestIdx].priority && job.seq < heavyQueue[bestIdx].seq)
        ) {
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;
      const [next] = heavyQueue.splice(bestIdx, 1);
      if (next.isCancelled()) {
        next.cancel();
        continue;
      }
      activeHeavyJobs += 1;
      void next.execute()
        .catch(() => {})
        .finally(() => {
          activeHeavyJobs -= 1;
          pumpHeavyQueue();
        });
    }
  }

  function enqueueHeavyJob<T>(
    priority: JobPriority,
    isCancelled: () => boolean,
    task: () => Promise<T>,
  ): Promise<T | undefined> {
    if (isCancelled()) return Promise.resolve(undefined);
    return new Promise<T | undefined>((resolve, reject) => {
      heavyQueue.push({
        priority,
        seq: ++jobSeq,
        isCancelled,
        cancel: () => resolve(undefined),
        execute: async () => {
          if (isCancelled()) {
            resolve(undefined);
            return;
          }
          try {
            const value = await task();
            resolve(value);
          } catch (err) {
            reject(err);
          }
        },
      });
      pumpHeavyQueue();
    });
  }

  function reencodeKey(
    quality: number,
    flipHorizontal: boolean,
    rotateDeg: RotateDeg,
    maxSide: number,
    output: ReencodeOutput = "jpeg",
  ): string {
    const clampedQuality = Math.max(10, Math.min(100, Math.round(quality)));
    const rot = normalizeRotateDeg(rotateDeg);
    return `${output}:${clampedQuality}:${flipHorizontal ? 1 : 0}:${rot}:${maxSide}`;
  }

  const activeVariantKeys = $derived.by(() => {
    const active = new WeakMap<File, Set<string>>();
    const sendAsPhoto = asPhoto && pictures.length > 0;
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      if (!isPictureFile(f)) continue;
      const rot = rotations[i] ?? 0;
      const flip = Boolean(flipped[i]);
      if (!sendAsPhoto && rot === 0 && !flip) continue;
      const key = sendAsPhoto
        ? reencodeKey(jpegQuality, flip, rot, DEFAULT_MAX_SIDE, "jpeg")
        : reencodeKey(100, flip, rot, NO_DOWNSCALE, "source");
      let set = active.get(f);
      if (!set) {
        set = new Set();
        active.set(f, set);
      }
      set.add(key);
    }
    return active;
  });

  function releaseOutput(entry: CachedReencode) {
    if (!cachedOutputs.delete(entry)) return;
    totalCacheBytes -= entry.bytes;
    entry.result = undefined;
  }

  function setCachedReencode(file: File, key: string, result: ReencodeResult) {
    let variants = reencodeCache.get(file);
    if (!variants) {
      variants = new Map();
      reencodeCache.set(file, variants);
    }
    const previous = variants.get(key);
    if (previous) {
      releaseOutput(previous);
      variants.delete(key);
    } else if (variants.size >= MAX_CACHE_PER_FILE) {
      const active = activeVariantKeys.get(file);
      const oldest = [...variants.values()].find((entry) => !active?.has(entry.key))
        ?? variants.values().next().value!;
      releaseOutput(oldest);
      variants.delete(oldest.key);
    }

    const bytes = result.compressedBytes;
    const entry: CachedReencode = { file, key, bytes };
    variants.set(key, entry);
    if (bytes > MAX_TOTAL_CACHE_BYTES) return;
    entry.result = result;
    cachedOutputs.add(entry);
    totalCacheBytes += bytes;
    if (totalCacheBytes <= MAX_TOTAL_CACHE_BYTES) return;

    // Prefer the current selection, but even a single large batch must fit the budget.
    for (const candidate of cachedOutputs) {
      if (activeVariantKeys.get(candidate.file)?.has(candidate.key)) continue;
      releaseOutput(candidate);
      if (totalCacheBytes <= MAX_TOTAL_CACHE_BYTES) return;
    }
    for (const candidate of cachedOutputs) {
      releaseOutput(candidate);
      if (totalCacheBytes <= MAX_TOTAL_CACHE_BYTES) return;
    }
  }

  function clearFileCache(file: File) {
    const variants = reencodeCache.get(file);
    if (variants) for (const entry of variants.values()) releaseOutput(entry);
    reencodeCache.delete(file);
    inFlightReencodes.delete(file);
  }

  function clearAllReencodeCaches() {
    reencodeCache.clear();
    cachedOutputs.clear();
    totalCacheBytes = 0;
    inFlightReencodes.clear();
  }

  async function reencodeWithQueue<T>(
    file: File,
    opts: {
      quality: number;
      flipHorizontal: boolean;
      rotateDeg: RotateDeg;
      maxSide?: number;
      output?: ReencodeOutput;
    },
    priority: JobPriority,
    isCancelled: () => boolean,
    select: (result: ReencodeResult | undefined, bytes: number) => T | undefined,
  ): Promise<T | undefined> {
    const maxSide = opts.maxSide ?? DEFAULT_MAX_SIDE;
    const output: ReencodeOutput = opts.output ?? "jpeg";
    const key = reencodeKey(opts.quality, opts.flipHorizontal, opts.rotateDeg, maxSide, output);

    const readCached = () => {
      const variants = reencodeCache.get(file);
      const entry = variants?.get(key);
      if (!variants || !entry) return undefined;
      variants.delete(key);
      variants.set(key, entry);
      if (cachedOutputs.delete(entry)) cachedOutputs.add(entry);
      return select(entry.result, entry.bytes);
    };
    const selectFresh = (res: ReencodeResult) => select(res, res.compressedBytes);
    const cached = readCached();
    if (cached !== undefined) return cached;

    const existingFlight = inFlightReencodes.get(file)?.get(key);
    if (existingFlight) {
      const res = await existingFlight.promise;
      return isCancelled() ? undefined : selectFresh(res);
    }

    return enqueueHeavyJob(priority, isCancelled, async () => {
      const cachedNow = readCached();
      if (cachedNow !== undefined) return cachedNow;

      const flightNow = inFlightReencodes.get(file)?.get(key);
      if (flightNow) return selectFresh(await flightNow.promise);

      const token = Symbol("reencode");
      const promise = reencodeImageFile(file, {
        quality: opts.quality,
        flipHorizontal: opts.flipHorizontal,
        rotateDeg: opts.rotateDeg,
        maxSide,
        output,
      }).then((res) => {
        if (!unmounted && inFlightReencodes.get(file)?.get(key)?.token === token) {
          setCachedReencode(file, key, res);
        }
        return res;
      });

      let flightMap = inFlightReencodes.get(file);
      if (!flightMap) {
        flightMap = new Map();
        inFlightReencodes.set(file, flightMap);
      }
      flightMap.set(key, { token, promise });

      try {
        return selectFresh(await promise);
      } finally {
        const curMap = inFlightReencodes.get(file);
        if (curMap?.get(key)?.token === token) {
          curMap.delete(key);
          if (curMap.size === 0) inFlightReencodes.delete(file);
        }
      }
    });
  }

  $effect(() => {
    const currentFiles = files.slice();
    untrack(() => {
      if (prevFiles.length !== currentFiles.length || prevFiles.some((file, i) => file !== currentFiles[i])) {
        selectionGeneration++;
        purgeCancelledJobs();
      }
      if (prevFiles.length === 0) {
        order = currentFiles.map((_, idx) => idx);
        rotations = {};
        flipped = {};
        const initSpoilers: Record<number, boolean> = {};
        currentFiles.forEach((f, idx) => {
          if (
            (Boolean(initialItemSpoilers[idx]) || (initialSpoiler && (isSpoilerEligible(f) || mode === "replace"))) &&
            (isSpoilerEligible(f) || mode === "replace")
          ) initSpoilers[idx] = true;
        });
        spoilers = initSpoilers;
        prevFiles = currentFiles;
        return;
      }

      // Match each occurrence once, including repeated references to the same File.
      // Reverse insertion makes pop() return the earliest unused index.
      const indices = new Map<File, number[]>();
      for (let i = currentFiles.length - 1; i >= 0; i--) {
        const file = currentFiles[i];
        const slots = indices.get(file);
        if (slots) slots.push(i);
        else indices.set(file, [i]);
      }
      const usedNew = new Set<number>();
      const oldToNew = new Map<number, number>();
      for (let oldIdx = 0; oldIdx < prevFiles.length; oldIdx += 1) {
        const newIdx = indices.get(prevFiles[oldIdx])?.pop();
        if (newIdx !== undefined) {
          oldToNew.set(oldIdx, newIdx);
          usedNew.add(newIdx);
        }
      }

      const nextOrder: number[] = [];
      for (const oldIdx of order) {
        const newIdx = oldToNew.get(oldIdx);
        if (newIdx !== undefined) nextOrder.push(newIdx);
      }
      for (let newIdx = 0; newIdx < currentFiles.length; newIdx += 1) {
        if (!usedNew.has(newIdx)) {
          nextOrder.push(newIdx);
        }
      }

      const nextRotations: Record<number, RotateDeg> = {};
      for (const [oldKey, deg] of Object.entries(rotations)) {
        const newIdx = oldToNew.get(Number(oldKey));
        if (newIdx !== undefined && deg) nextRotations[newIdx] = deg;
      }

      const nextFlipped: Record<number, boolean> = {};
      for (const [oldKey, val] of Object.entries(flipped)) {
        const newIdx = oldToNew.get(Number(oldKey));
        if (newIdx !== undefined && val) nextFlipped[newIdx] = true;
      }

      const nextSpoilers: Record<number, boolean> = {};
      for (const [oldKey, val] of Object.entries(spoilers)) {
        const newIdx = oldToNew.get(Number(oldKey));
        if (newIdx !== undefined && val) nextSpoilers[newIdx] = true;
      }

      for (const oldFile of prevFiles) {
        if (!indices.has(oldFile)) {
          clearFileCache(oldFile);
        }
      }

      order = nextOrder;
      rotations = nextRotations;
      flipped = nextFlipped;
      spoilers = nextSpoilers;
      prevFiles = currentFiles;
    });
  });

  const displayOrder = $derived(
    order.length === files.length && order.every((i) => i >= 0 && i < files.length)
      ? order
      : files.map((_, idx) => idx),
  );

  const originalPictureBytes = $derived(pictures.reduce((sum, f) => sum + f.size, 0));

  function isPictureFile(file: File): boolean {
    if (file.type === "image/webp" || /\.webp$/i.test(file.name)) return false;
    return PHOTO_TYPES.has(file.type) && file.size <= PHOTO_MAX;
  }

  function isSpoilerEligible(file: File): boolean {
    return (
      file.type.startsWith("image/") ||
      file.type.startsWith("video/") ||
      /\.(jpe?g|png|gif|webp|bmp|mp4|mov|webm|mkv)$/i.test(file.name)
    );
  }

  const eligibleSpoilerIndices = $derived(
    displayOrder.filter((idx) => files[idx] && isSpoilerEligible(files[idx])),
  );
  const selectedSpoilerCount = $derived(
    eligibleSpoilerIndices.filter((idx) => Boolean(spoilers[idx])).length,
  );
  const allSpoilersSelected = $derived(
    eligibleSpoilerIndices.length > 0 && selectedSpoilerCount === eligibleSpoilerIndices.length,
  );
  const someSpoilersSelected = $derived(
    selectedSpoilerCount > 0 && selectedSpoilerCount < eligibleSpoilerIndices.length,
  );

  $effect(() => {
    if (masterSpoilerEl) {
      masterSpoilerEl.indeterminate = someSpoilersSelected;
    }
  });

  function toggleItemSpoiler(index: number) {
    spoilers = { ...spoilers, [index]: !spoilers[index] };
  }

  function toggleAllSpoilers() {
    const nextValue = !allSpoilersSelected;
    const next: Record<number, boolean> = { ...spoilers };
    for (const idx of eligibleSpoilerIndices) {
      if (nextValue) next[idx] = true;
      else delete next[idx];
    }
    spoilers = next;
  }

  function toggleFlip(index: number) {
    flipped = { ...flipped, [index]: !flipped[index] };
  }

  function rotateImage(index: number) {
    const next = (((rotations[index] ?? 0) + 90) % 360) as RotateDeg;
    rotations = { ...rotations, [index]: next };
  }

  function moveItem(pos: number, delta: -1 | 1) {
    const targetPos = pos + delta;
    const current = [...displayOrder];
    if (pos < 0 || pos >= current.length || targetPos < 0 || targetPos >= current.length) return;
    const [item] = current.splice(pos, 1);
    current.splice(targetPos, 0, item);
    order = current;
    const movedName = files[item]?.name || "Файл";
    reorderStatus = `${movedName}: позиция ${targetPos + 1} из ${current.length}`;
  }

  function previewTransform(index: number): string {
    const parts: string[] = [];
    if (flipped[index]) parts.push("scaleX(-1)");
    const deg = rotations[index] ?? 0;
    if (deg !== 0) parts.push(`rotate(${deg}deg)`);
    return parts.join(" ");
  }

  function persistCompressionChoice() {
    if (rememberChoice) {
      settings.sendImagesCompressed = asPhoto;
      settings.defaultJpegQuality = jpegQuality;
      settings.rememberImageCompression = true;
    } else {
      settings.rememberImageCompression = false;
    }
    saveSettings();
  }

  function handleCompressionDetailsKeydown(e: KeyboardEvent) {
    const details = e.currentTarget as HTMLDetailsElement;
    if (e.key === "Escape" && details.open) {
      e.preventDefault();
      e.stopPropagation();
      details.open = false;
      details.querySelector<HTMLElement>("summary")?.focus();
    }
  }

  function handleCompressionModeKeydown(e: KeyboardEvent) {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const next = !asPhoto;
      setCompressionMode(next);
      const group = e.currentTarget as HTMLElement;
      const radios = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
      radios[next ? 0 : 1]?.focus();
    }
  }

  function setCompressionMode(compressed: boolean) {
    asPhoto = compressed;
    if (rememberChoice) persistCompressionChoice();
  }

  function setJpegQuality(quality: number) {
    jpegQuality = quality;
    if (rememberChoice) persistCompressionChoice();
  }

  $effect(() => {
    if (!asPhoto || pictures.length === 0) {
      estimatedCompressedBytes = null;
      return;
    }
    const q = jpegQuality;
    const targets = displayOrder
      .map((origIndex) => ({
        file: files[origIndex],
        flipHorizontal: Boolean(flipped[origIndex]),
        rotateDeg: rotations[origIndex] ?? 0,
      }))
      .filter((item) => isPictureFile(item.file));
    const gen = ++estimatorGen;
    let cancelled = false;
    const isStale = () => cancelled || unmounted || gen !== estimatorGen;
    const timer = setTimeout(() => {
      if (isStale()) return;
      void (async () => {
        const sizes = await Promise.all(
          targets.map((item) =>
            reencodeWithQueue(
              item.file,
              {
                quality: q,
                flipHorizontal: item.flipHorizontal,
                rotateDeg: item.rotateDeg,
                maxSide: DEFAULT_MAX_SIDE,
              },
              PRIORITY_ESTIMATOR,
              isStale,
              (_, bytes) => bytes,
            ),
          ),
        );
        if (isStale()) return;
        let total = 0;
        for (const bytes of sizes) {
          if (bytes === undefined) return;
          total += bytes;
        }
        if (!isStale()) estimatedCompressedBytes = total;
      })().catch(() => {});
    }, 120);
    return () => {
      cancelled = true;
      if (estimatorGen === gen) estimatorGen += 1;
      clearTimeout(timer);
      purgeCancelledJobs();
    };
  });

  const savingsPct = $derived.by(() => {
    if (estimatedCompressedBytes === null || originalPictureBytes <= 0) return 0;
    return Math.round(((originalPictureBytes - estimatedCompressedBytes) / originalPictureBytes) * 100);
  });

  // Previews only for pictures; revoked when the dialog closes. Decoded at a
  // thumbnail size, not the full resolution (a 4000x3000 photo would otherwise
  // decode a ~48MB bitmap per preview).
  let previews = $state<(string | null)[]>([]);
  $effect(() => {
    const currentFiles = files;
    const gen = ++previewGen;
    let current = true;
    const urls: (string | null)[] = new Array(currentFiles.length).fill(null);
    const isStale = () => !current || unmounted || gen !== previewGen;
    // An async completion that lands after teardown must revoke its URL, or the
    // full-file blob leaks past dialog close.
    const publish = (url: string, index: number) => {
      if (isStale()) {
        URL.revokeObjectURL(url);
        return;
      }
      if (urls[index] === url) return;
      if (urls[index]) URL.revokeObjectURL(urls[index]!);
      urls[index] = url;
      previews[index] = url;
    };
    const make = async (file: File, index: number) => {
      if (!PHOTO_TYPES.has(file.type)) return;
      if (typeof createImageBitmap !== "function") {
        publish(URL.createObjectURL(file), index);
        return;
      }
      await enqueueHeavyJob(PRIORITY_PREVIEW, isStale, async () => {
        if (isStale()) return;
        let bitmap: ImageBitmap | null = null;
        let canvas: HTMLCanvasElement | null = null;
        try {
          try {
            bitmap = await createImageBitmap(file, { resizeWidth: 128 });
          } catch {
            // Browsers that reject resizeWidth must not decode the original
            // image as a fallback: a single large photo can consume tens of MB.
            return;
          }
          if (isStale()) return;
          const scale = Math.min(1, 128 / Math.max(1, bitmap.width));
          canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(bitmap.width * scale));
          canvas.height = Math.max(1, Math.round(bitmap.height * scale));
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            publish(URL.createObjectURL(file), index);
            return;
          }
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        } catch {
          publish(URL.createObjectURL(file), index);
          return;
        } finally {
          if (bitmap) {
            try {
              bitmap.close();
            } catch {
              // Ignore close errors.
            }
            bitmap = null;
          }
        }
        if (isStale() || !canvas) return;
        const mime =
          file.type === "image/png" || file.type === "image/webp" ? "image/png" : "image/jpeg";
        let out: Blob | null = null;
        try {
          if (typeof canvas.toBlob === "function") {
            out = await new Promise<Blob | null>((resolve) => {
              try {
                canvas!.toBlob((blob) => resolve(blob), mime, 0.8);
              } catch {
                resolve(null);
              }
            });
          }
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
        publish(out ? URL.createObjectURL(out) : URL.createObjectURL(file), index);
      });
    };
    untrack(() => {
      previews = new Array(currentFiles.length).fill(null);
      currentFiles.forEach((file, index) => void make(file, index));
    });
    return () => {
      current = false;
      if (previewGen === gen) previewGen += 1;
      purgeCancelledJobs();
      urls.forEach((url) => url && URL.revokeObjectURL(url));
    };
  });

  /** Russian plural for «файл»: 1 файл, 2–4 файла, 5+ файлов (11–14 — файлов). */
  function fileWord(n: number): string {
    const tens = n % 100;
    const ones = n % 10;
    if (tens >= 11 && tens <= 14) return "файлов";
    if (ones === 1) return "файл";
    if (ones >= 2 && ones <= 4) return "файла";
    return "файлов";
  }

  const title = $derived.by(() => {
    if (mode === "replace") return "Заменить вложение";
    if (files.length === 1) return pictures.length === 1 && asPhoto ? "Отправить фото" : "Отправить файл";
    return `Отправить ${files.length} ${fileWord(files.length)}`;
  });

  // svelte-ignore state_referenced_locally
  let stripMetadata = $state(settings.stripMediaMetadata);
  const hasStrippableImages = $derived(files.some((f) => supportsMetadataStrip(f)));

  // The parent can still replace the selection by drag/drop while heavy work
  // is in flight. Never submit a previous selection or offer stale originals.
  function selectionIsCurrent(generation: number): boolean {
    if (unmounted) return false;
    if (generation === selectionGeneration && prevFiles.length === files.length &&
        prevFiles.every((file, i) => file === files[i])) return true;
    encodeFallbackWarning = "Список файлов изменился. Проверьте вложения и нажмите «Отправить» ещё раз.";
    return false;
  }

  async function prepareAndDispatchSend(
    list: File[],
    photoMode: boolean,
    generation: number,
    orderedItemSpoilers?: boolean[],
  ) {
    let finalList = list;
    if (stripMetadata) {
      const strippedFiles: File[] = [];
      let failedCount = 0;
      for (const f of list) {
        if (!supportsMetadataStrip(f)) {
          strippedFiles.push(f);
          continue;
        }
        const res = await stripImageMetadataFile(f);
        if (!selectionIsCurrent(generation)) return;
        if (!res.stripped && res.reason) {
          failedCount += 1;
        } else {
          strippedFiles.push(res.file);
        }
      }
      if (failedCount > 0) {
        encodeFallbackWarning =
          failedCount === 1
            ? "Не удалось безопасно очистить метаданные изображения (повреждённый контейнер или размер >24 МБ). Отключите очистку метаданных или уберите файл."
            : `Не удалось безопасно очистить метаданные у ${failedCount} файлов. Отключите очистку метаданных или уберите эти файлы.`;
        return;
      }
      finalList = strippedFiles;
    }
    if (!selectionIsCurrent(generation)) return;
    const itemSpoilers =
      orderedItemSpoilers && orderedItemSpoilers.length === finalList.length
        ? orderedItemSpoilers
        : displayOrder.map((idx) => Boolean(spoilers[idx]));
    const anySpoiler = mode === "replace" ? Boolean(spoiler || itemSpoilers.some(Boolean)) : itemSpoilers.some(Boolean);
    await Promise.resolve(
      mode === "replace" || anySpoiler
        ? onsend(finalList, caption, photoMode, anySpoiler, itemSpoilers)
        : onsend(finalList, caption, photoMode),
    );
  }

  async function confirmFallbackSend() {
    if (!pendingFallbackFiles || encoding) return;
    const filesToSend = pendingFallbackFiles;
    const itemSpoilers = displayOrder.map((idx) => Boolean(spoilers[idx]));
    encodeFallbackWarning = "";
    pendingFallbackFiles = null;
    encoding = true;
    try {
      await prepareAndDispatchSend(filesToSend, false, selectionGeneration, itemSpoilers);
    } catch (err) {
      console.warn("SendFiles fallback send failed:", err);
      if (!unmounted) {
        encodeFallbackWarning = "Не удалось отправить файлы.";
      }
    } finally {
      encoding = false;
    }
  }

  async function submit() {
    if (files.length === 0 || encoding) return;
    encodeFallbackWarning = "";
    pendingFallbackFiles = null;
    if (pictures.length > 0) {
      persistCompressionChoice();
    }
    const generation = selectionGeneration;
    const orderedIndices = displayOrder;
    const orderedFiles = orderedIndices.map((idx) => files[idx]);
    const orderedSpoilers = orderedIndices.map((idx) => Boolean(spoilers[idx]));
    const sendAsPhoto = asPhoto && pictures.length > 0;
    const hasImageTransform = orderedIndices.some(
      (idx) => isPictureFile(files[idx]) && ((rotations[idx] ?? 0) !== 0 || Boolean(flipped[idx])),
    );
    if (!sendAsPhoto && !hasImageTransform) {
      encoding = true;
      try {
        await prepareAndDispatchSend(orderedFiles, false, generation, orderedSpoilers);
      } catch (err) {
        console.warn("SendFiles send failed:", err);
        if (!unmounted) {
          encodeFallbackWarning = "Не удалось отправить файлы.";
        }
      } finally {
        encoding = false;
      }
      return;
    }
    encoding = true;
    try {
      let encodeFallbackCount = 0;
      let transformFallbackCount = 0;
      const processed = await Promise.all(
        orderedIndices.map(async (origIndex) => {
          const file = files[origIndex];
          const rot = rotations[origIndex] ?? 0;
          const flip = Boolean(flipped[origIndex]);
          if (!isPictureFile(file)) return file;
          if (!sendAsPhoto && rot === 0 && !flip) return file;
          const res = await reencodeWithQueue(
            file,
            sendAsPhoto
              ? {
                  quality: jpegQuality,
                  flipHorizontal: flip,
                  rotateDeg: rot,
                  maxSide: DEFAULT_MAX_SIDE,
                  output: "jpeg",
                }
              : {
                  quality: 100,
                  flipHorizontal: flip,
                  rotateDeg: rot,
                  maxSide: NO_DOWNSCALE,
                  output: "source",
                },
            PRIORITY_SUBMIT,
            () => unmounted || selectionGeneration !== generation,
            (result) => result,
          );
          if (!res || res.fallback) {
            if (rot !== 0 || flip) transformFallbackCount += 1;
            else if (sendAsPhoto) encodeFallbackCount += 1;
          }
          return res ? res.file : file;
        }),
      );
      if (!selectionIsCurrent(generation)) return;
      const totalFallbacks = transformFallbackCount + encodeFallbackCount;
      if (totalFallbacks > 0) {
        // One send has one mode. Never mix transformed JPEGs into an originals batch.
        pendingFallbackFiles = orderedFiles;
        if (orderedFiles.length > 1) {
          encodeFallbackWarning =
            "Не удалось обработать часть изображений. Можно отправить все файлы без сжатия, поворота и отражения.";
        } else if (transformFallbackCount > 0) {
          encodeFallbackWarning =
            transformFallbackCount === 1
              ? "Не удалось применить поворот/отражение к изображению. Вы можете отменить или отправить оригинал без изменений."
              : `Не удалось применить поворот/отражение к ${transformFallbackCount} изображениям. Вы можете отменить или отправить оригиналы без изменений.`;
        } else {
          encodeFallbackWarning =
            encodeFallbackCount === 1
              ? "Не удалось сжать изображение. Вы можете отменить или отправить оригинал без сжатия."
              : `Не удалось сжать ${encodeFallbackCount} изображений. Вы можете отменить или отправить оригиналы без сжатия.`;
        }
        return;
      }
      await prepareAndDispatchSend(processed, sendAsPhoto, generation, orderedSpoilers);
    } catch (err) {
      console.warn("SendFiles reencode failed:", err);
      if (!unmounted) {
        encodeFallbackWarning = "Ошибка обработки изображения перед отправкой.";
      }
    } finally {
      encoding = false;
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key !== "Escape" && event.key !== "Tab" && event.key !== "Enter") return;
    if (mediaKeyBlocked(event, box)) return;
    if (event.key === "Escape") {
      // Capture + stopImmediate: a live VoiceRecorder underneath also listens
      // on the window bubble phase; stopPropagation alone would not stop it,
      // and one Escape would close the sendbox AND cancel the recording
      // (final-accept MED-2). Peel open compression settings before closing the dialog.
      event.preventDefault();
      event.stopImmediatePropagation();
      const details = compressionDetailsEl;
      if (details?.open) {
        const focusInside = details.contains(document.activeElement);
        details.open = false;
        if (focusInside) {
          (details.querySelector<HTMLElement>("summary") ?? details).focus();
        }
        return;
      }
      onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, box);
    } else if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.isComposing &&
      !event.repeat &&
      event.target === captionInput
    ) {
      // Enter sends only from the caption. On «Убрать», «Добавить» or
      // «Отмена» it must activate that button, not send the files by accident.
      event.preventDefault();
      submit();
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} onpastecapture={onpaste} />

<div class="sendfiles">
  <div class="backdrop" onclick={onclose} role="presentation"></div>
  <div
    class="sendbox glass-panel-static glass-sheet"
    role="dialog"
    aria-modal="true"
    aria-label={title}
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "send-files", minWidth: 380, minHeight: 320 }}
  >
    <header class="send-head">
      <h2>{title}</h2>
      <button
        type="button"
        class="sheet-close-btn"
        aria-label="Закрыть"
        onclick={onclose}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >
        <Icon name="close" size={16} />
      </button>
    </header>

    <div class="items">
      {#each displayOrder as origIndex, pos (origIndex)}
        {@const file = files[origIndex]}
        {@const itemName = file.name || "Файл"}
        {@const itemLabelId = `${itemLabelPrefix}-item-${origIndex}`}
        {@const transformStyle = previewTransform(origIndex)}
        <div
          class="item"
          class:photo={!!previews[origIndex] && asPhoto}
          role="group"
          aria-labelledby={itemLabelId}
        >
          <span id={itemLabelId} class="sr-only">
            {itemName}{files.length > 1 ? `, позиция ${pos + 1} из ${displayOrder.length}` : ""}, {formatFileSize(file.size)}
          </span>
          {#if previews[origIndex]}
            <img
              src={previews[origIndex]}
              alt={itemName}
              decoding="async"
              style:transform={transformStyle || undefined}
            />
          {:else}
            <span class="icon" aria-hidden="true">
              <Icon name="file" size={20} tone="solid" />
            </span>
          {/if}
          {#if !previews[origIndex] || !asPhoto}
            <span class="meta">
              <span class="name">{itemName}</span>
              <span class="size">{formatFileSize(file.size)}</span>
            </span>
          {/if}
          {#if files.length > 1 || (previews[origIndex] && asPhoto) || spoilers[origIndex]}
            <span class="item-pills" aria-hidden="true">
              {#if files.length > 1}
                <span class="item-pill order">#{pos + 1}</span>
              {/if}
              {#if spoilers[origIndex]}
                <span class="item-pill spoiler">Спойлер</span>
              {/if}
              {#if previews[origIndex] && asPhoto}
                <span class="item-pill info">{formatExtLabel(file)} · {formatFileSize(file.size)}</span>
              {/if}
            </span>
          {/if}
          <div class="item-actions">
            {#if files.length > 1}
              <button
                type="button"
                class="item-icon-btn"
                onclick={() => moveItem(pos, -1)}
                disabled={encoding || pos === 0}
                aria-label="Переместить влево"
                aria-describedby={itemLabelId}
                title="Переместить влево"
                use:squish={{ dragPull: true, scale: 0.94 }}
              >
                <Icon name="chevron-left" size={14} />
              </button>
              <button
                type="button"
                class="item-icon-btn"
                onclick={() => moveItem(pos, 1)}
                disabled={encoding || pos === displayOrder.length - 1}
                aria-label="Переместить вправо"
                aria-describedby={itemLabelId}
                title="Переместить вправо"
                use:squish={{ dragPull: true, scale: 0.94 }}
              >
                <Icon name="chevron-right" size={14} />
              </button>
            {/if}
            {#if previews[origIndex] && isPictureFile(file)}
              <button
                type="button"
                class="item-icon-btn"
                class:active={(rotations[origIndex] ?? 0) !== 0}
                disabled={encoding}
                onclick={() => rotateImage(origIndex)}
                aria-label="Повернуть на 90°"
                aria-describedby={itemLabelId}
                title="Повернуть 90°"
                use:squish={{ dragPull: true, scale: 0.94 }}
              >
                <Icon name="rotate" size={14} />
              </button>
              <button
                type="button"
                class="flip-btn"
                class:active={Boolean(flipped[origIndex])}
                disabled={encoding}
                onclick={() => toggleFlip(origIndex)}
                aria-pressed={Boolean(flipped[origIndex])}
                aria-describedby={itemLabelId}
                title="Отразить по горизонтали"
                use:squish={{ dragPull: true, scale: 0.94 }}
              >
                <Icon name="flip" size={14} />
                <span>Отразить</span>
              </button>
            {/if}
            {#if isSpoilerEligible(file) && mode !== "replace"}
              <button
                type="button"
                class="flip-btn spoiler-btn"
                class:active={Boolean(spoilers[origIndex])}
                disabled={encoding}
                onclick={() => toggleItemSpoiler(origIndex)}
                aria-pressed={Boolean(spoilers[origIndex])}
                aria-label={`Спойлер для ${itemName}`}
                title="Скрыть под спойлером"
                use:squish={{ dragPull: true, scale: 0.94 }}
              >
                <Icon name="eye-off" size={14} />
                <span>Спойлер</span>
              </button>
            {/if}
            <button
              type="button"
              class="remove"
              disabled={encoding}
              onclick={() => { if (!encoding) onremove(origIndex); }}
              aria-label="Убрать"
              aria-describedby={itemLabelId}
              use:squish={{ dragPull: true, scale: 0.94 }}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>
      {/each}
    </div>
    <span class="sr-only" role="status" aria-live="polite">{reorderStatus}</span>

    {#if pictures.length > 0}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <details
        class="compression-card compression-details"
        bind:this={compressionDetailsEl}
        onkeydown={handleCompressionDetailsKeydown}
      >
        <summary class="compression-summary">
          <span class="compression-summary-label">
            {#if asPhoto}
              Сжатие · JPEG {jpegQuality}%
            {:else}
              Без сжатия · {formatFileSize(originalPictureBytes)}
            {/if}
          </span>
          {#if asPhoto}
            <span class="compression-badge">
              {formatFileSize(originalPictureBytes)} →
              {estimatedCompressedBytes !== null ? formatFileSize(estimatedCompressedBytes) : "…"}
              {#if estimatedCompressedBytes !== null}
                ({savingsPct > 0 ? `−${savingsPct}%` : savingsPct < 0 ? `+${Math.abs(savingsPct)}%` : "0%"})
              {/if}
            </span>
          {/if}
          <span class="compression-chevron" aria-hidden="true"></span>
        </summary>
        <div class="compression-body">
          <!-- svelte-ignore a11y_interactive_supports_focus -->
          <div
            class="compression-seg"
            role="radiogroup"
            aria-label="Режим отправки изображений"
            onkeydown={handleCompressionModeKeydown}
          >
            <button
              type="button"
              role="radio"
              disabled={encoding}
              aria-checked={asPhoto}
              tabindex={asPhoto ? 0 : -1}
              class="seg-btn"
              class:active={asPhoto}
              onclick={() => setCompressionMode(true)}
              use:squish={{ dragPull: true, scale: 0.94 }}
            >Сжатие (как фото)</button>
            <button
              type="button"
              role="radio"
              disabled={encoding}
              aria-checked={!asPhoto}
              tabindex={!asPhoto ? 0 : -1}
              class="seg-btn"
              class:active={!asPhoto}
              onclick={() => setCompressionMode(false)}
              use:squish={{ dragPull: true, scale: 0.94 }}
            >Без сжатия (как файл)</button>
          </div>

          {#if asPhoto}
            <div class="quality-box">
              <div class="quality-head">
                <span>Качество JPEG: <strong>{jpegQuality}%</strong></span>
              </div>
              <input
                use:rangeFill={jpegQuality}
                aria-valuetext="{jpegQuality}%"
                type="range"
                class="os-range quality-slider"
                min="10"
                max="100"
                step="1"
                disabled={encoding}
                bind:value={jpegQuality}
                onchange={() => {
                  if (rememberChoice) persistCompressionChoice();
                }}
                aria-label="Качество JPEG"
              />
              <div class="quality-chips">
                {#each [60, 80, 90, 100] as preset (preset)}
                  <button
                    type="button"
                    class="chip"
                    class:active={jpegQuality === preset}
                    disabled={encoding}
                    onclick={() => setJpegQuality(preset)}
                    use:squish={{ dragPull: true, scale: 0.94 }}
                  >{preset}%</button>
                {/each}
              </div>
            </div>
          {:else}
            <div class="original-hint">
              Без сжатия · {formatFileSize(originalPictureBytes)}
            </div>
          {/if}

          <label class="check remember-check">
            <span>Запомнить выбор</span>
            <input
              type="checkbox"
              class="sr-only-input"
              bind:checked={rememberChoice}
              onchange={persistCompressionChoice}
            />
            <span class="os-switch compact" class:on={rememberChoice} aria-hidden="true"></span>
          </label>
        </div>
      </details>
    {/if}

    {#if hasStrippableImages}
      <label
        class="check metadata-strip-row"
        title="Удаляет EXIF, GPS, XMP и комментарии из JPEG/PNG/WebP без перекодирования. Для JPEG может сброситься EXIF-ориентация."
      >
        <span class="meta-strip-copy">
          <span>Очистить метаданные</span>
          <small>EXIF, GPS, XMP · JPEG/PNG/WebP · поворот EXIF может сброситься</small>
        </span>
        <input type="checkbox" class="sr-only-input" disabled={encoding} bind:checked={stripMetadata} />
        <span class="os-switch compact" class:on={stripMetadata} aria-hidden="true"></span>
      </label>
    {/if}

    <textarea
      readonly={encoding}
      bind:this={captionInput}
      bind:value={caption}
      rows="1"
      maxlength="1024"
      placeholder="Подпись"
      aria-label="Подпись"
    ></textarea>
    {#if caption.length > 0}
      <div
        class="caption-counter"
        class:near={caption.length >= 800}
        class:danger={caption.length >= 960}
      >{caption.length}/1024</div>
    {/if}

    {#if encodeFallbackWarning}
      <div class="encode-warning" role="alert">
        <span>{encodeFallbackWarning}</span>
        {#if pendingFallbackFiles}
          <button
            type="button"
            class="ghost warn-send-original"
            onclick={confirmFallbackSend}
          >{pendingFallbackFiles.length > 1 ? "Отправить все оригиналы" : "Отправить оригинал"}</button>
        {/if}
      </div>
    {/if}

    {#if mode === "replace"}
      <label class="spoiler-choice"><input type="checkbox" bind:checked={spoiler} disabled={encoding} /> Спойлер</label>
    {:else if eligibleSpoilerIndices.length > 1}
      <label class="check spoiler-master">
        <input
          type="checkbox"
          bind:this={masterSpoilerEl}
          checked={allSpoilersSelected}
          aria-checked={someSpoilersSelected ? "mixed" : allSpoilersSelected}
          disabled={encoding}
          onchange={toggleAllSpoilers}
        />
        <span>Спойлер для всех ({selectedSpoilerCount}/{eligibleSpoilerIndices.length})</span>
      </label>
    {/if}
    <div class="actions">
      <button
        type="button"
        class="ghost add"
        disabled={encoding}
        onclick={onadd}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >{mode === "replace" ? "Выбрать другой" : "Добавить"}</button>
      <button
        type="button"
        class="ghost"
        onclick={onclose}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >Отмена</button>
      <button
        type="button"
        class="primary"
        disabled={files.length === 0 || encoding}
        onclick={submit}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >
        {encoding ? "Подготовка…" : mode === "replace" ? "Сохранить" : "Отправить"}
      </button>
    </div>
  </div>
</div>

<style>
  .sendfiles {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .backdrop {
    position: absolute;
    inset: 0;
    background: var(--scrim);
    animation: send-backdrop-in 170ms ease both;
  }

  .sendbox {
    position: relative;
    width: min(420px, 100%);
    max-height: 100%;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 16px;
    border-radius: var(--radius-sheet);
    overflow-y: auto;
    overflow-x: hidden;
    animation: send-box-in 220ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .sendbox > :not(.items) {
    flex-shrink: 0;
  }

  @keyframes send-backdrop-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes send-box-in {
    from {
      opacity: 0;
      transform: translateY(10px) scale(0.97);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .send-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  h2 {
    margin: 0;
    font-size: var(--fs-lg);
    font-weight: 600;
  }

  .items {
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  @media (max-height: 520px) {
    .items {
      flex: 0 0 auto;
      min-height: 120px;
      max-height: none;
      overflow-y: visible;
    }
  }

  .item {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }

  .item-pills {
    position: absolute;
    left: 6px;
    bottom: 6px;
    z-index: 2;
    display: inline-flex;
    gap: 4px;
    pointer-events: none;
  }

  .item:not(.photo) .item-pills {
    position: static;
    flex: none;
    align-self: center;
  }

  .item-pill {
    background: rgb(10 14 22 / 78%);
    color: #f4f7fb;
    border: 1px solid rgb(255 255 255 / 16%);
    border-radius: 999px;
    font-size: var(--fs-xs);
    font-weight: 600;
    padding: 1px 6px;
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
  }

  :global(:root[data-theme="light"]) .item:not(.photo) .item-pill {
    background: rgb(15 23 42 / 8%);
    color: var(--text);
    border-color: rgb(15 23 42 / 14%);
  }

  .remove {
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .remove:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .add {
    margin-right: auto;
  }

  .item img {
    width: 56px;
    height: 56px;
    flex: none;
    border-radius: 10px;
    object-fit: cover;
    transition: transform 160ms ease;
  }

  .item.photo img {
    flex: 1;
    min-width: 0;
    width: 0;
    height: auto;
    max-height: min(240px, 36dvh);
    border-radius: 12px;
    object-fit: contain;
    background: var(--bg-input);
    transition: transform 160ms ease;
  }

  .item-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 6px;
    flex: none;
  }

  .item.photo .item-actions {
    max-width: 170px;
  }

  .item-icon-btn {
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    color: var(--text);
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease;
  }

  .item-icon-btn:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  .item-icon-btn:disabled {
    opacity: 0.38;
    cursor: default;
  }

  .item-icon-btn.active {
    background: color-mix(in srgb, var(--accent) 22%, var(--bg-input));
    border-color: var(--accent);
    color: var(--accent);
  }

  .flip-btn {
    min-height: 32px;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 0 10px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .flip-btn:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  .flip-btn.active {
    background: color-mix(in srgb, var(--accent) 22%, var(--bg-input));
    border-color: var(--accent);
    color: var(--accent);
  }

  .compression-card {
    display: block;
    padding: 0;
    border-radius: var(--radius-card);
    background: color-mix(in srgb, var(--bg-input) 55%, transparent);
    border: 1px solid var(--hairline);
    box-shadow: none;
    overflow: hidden;
  }

  .compression-details > summary {
    list-style: none;
  }

  .compression-details > summary::-webkit-details-marker {
    display: none;
  }

  .compression-summary {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-height: var(--ctrl-h-sm);
    padding: 6px 10px;
    cursor: pointer;
    user-select: none;
    font-size: var(--fs-sm);
    color: var(--text);
  }

  .compression-summary:hover {
    background: var(--hover-quiet, var(--bg-hover));
  }

  .compression-summary:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .compression-summary-label {
    font-weight: 500;
  }

  .compression-badge {
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
  }

  .compression-chevron {
    flex: none;
    margin-left: auto;
    width: 7px;
    height: 7px;
    border-right: 1.6px solid currentColor;
    border-bottom: 1.6px solid currentColor;
    transform: rotate(45deg);
    opacity: 0.72;
    transition: transform 140ms ease;
  }

  .compression-details[open] .compression-chevron {
    transform: rotate(-135deg);
  }

  .compression-body {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 0 12px 12px;
  }

  .item-pill.spoiler {
    background: color-mix(in srgb, var(--accent) 82%, #000);
    color: var(--accent-text);
    border-color: var(--accent);
  }

  .spoiler-master {
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    user-select: none;
  }

  @media (forced-colors: active) {
    .item-pill.spoiler,
    .spoiler-btn,
    .spoiler-btn.active {
      border: 1px solid CanvasText;
    }
    .spoiler-btn.active {
      border-color: Highlight;
      background: Highlight;
      color: HighlightText;
    }
    .spoiler-btn:focus-visible,
    .spoiler-master input:focus-visible {
      outline: 2px solid Highlight;
      outline-offset: 2px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .compression-chevron {
      transition: none;
    }
  }

  .compression-seg {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
    padding: 3px;
    border-radius: 11px;
    background: color-mix(in srgb, var(--bg-input) 80%, transparent);
    border: 1px solid var(--contour-edge);
  }

  .seg-btn {
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--text-dim);
    padding: 6px 8px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .seg-btn:hover:not(.active) {
    color: var(--text);
    background: color-mix(in srgb, var(--bg-hover) 60%, transparent);
  }

  .seg-btn.active {
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 600;
  }

  .original-hint {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    padding: 2px 2px;
  }

  .remember-check {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    user-select: none;
    cursor: pointer;
  }

  .remember-check .os-switch {
    flex: none;
  }

  .quality-box {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 10px;
    border-radius: 11px;
    background: color-mix(in srgb, var(--bg-input) 78%, transparent);
    border: 1px solid var(--contour-edge);
  }

  .quality-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: var(--fs-sm);
  }

  .quality-slider {
    width: 100%;
    accent-color: var(--accent);
    margin: 0;
    padding: 0;
  }

  .quality-chips {
    display: flex;
    gap: 6px;
  }

  .chip {
    padding: 3px 9px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: transparent;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .chip.active {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
  }

  .icon {
    width: 48px;
    height: 48px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: var(--accent);
    color: var(--accent-text);
  }

  .meta {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .size {
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .check {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .check input {
    flex: none;
    width: 16px;
    height: 16px;
    margin: 0;
    padding: 0;
    accent-color: var(--accent);
  }

  textarea {
    min-width: 0;
    min-height: 44px;
    max-height: 160px;
    resize: none;
    padding: 9px 12px;
    border: 1px solid var(--field-border);
    border-radius: var(--radius-control);
    background: var(--field-bg);
    color: var(--text);
    font: inherit;
  }

  textarea:focus {
    border-color: var(--accent);
  }

  .caption-counter {
    text-align: right;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-variant-numeric: tabular-nums;
    color: var(--text-dim);
    margin-top: -4px;
  }

  .caption-counter.near {
    color: #f59e0b;
  }

  :global(:root[data-theme="light"]) .caption-counter.near {
    color: #b45309;
  }

  .caption-counter.danger {
    color: var(--danger);
    font-weight: 600;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
  }

  .actions button {
    border-radius: var(--radius-control, 12px);
  }

  .primary {
    min-width: 104px;
    background: var(--accent);
    color: var(--accent-text);
  }

  .primary:hover:not(:disabled) {
    filter: brightness(1.06);
  }

  :global(:root[data-theme="light"]) .compression-seg {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 2px rgb(15 23 42 / 8%);
  }

  :global(:root[data-theme="light"]) .seg-btn:hover:not(.active) {
    color: var(--text);
    background: rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .seg-btn.active {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 92%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 96%),
      0 1px 3px rgb(15 23 42 / 10%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .quality-box {
    background: rgb(255 255 255 / 72%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .item-icon-btn,
  :global(:root[data-theme="light"]) .flip-btn {
    background: rgb(255 255 255 / 80%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .item-icon-btn:hover:not(:disabled),
  :global(:root[data-theme="light"]) .flip-btn:hover:not(:disabled) {
    background: rgb(255 255 255 / 96%);
    border-color: rgb(15 23 42 / 18%);
  }

  :global(:root[data-theme="light"]) .item-icon-btn.active,
  :global(:root[data-theme="light"]) .flip-btn.active {
    background: color-mix(in srgb, var(--accent) 14%, rgb(255 255 255 / 92%));
    border-color: var(--accent);
    color: var(--accent);
  }

  :global(:root[data-theme="light"]) .primary:hover:not(:disabled) {
    filter: brightness(0.95);
  }

  .metadata-strip-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 11px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: var(--field-bg);
    cursor: pointer;
    user-select: none;
  }

  .meta-strip-copy {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }

  .meta-strip-copy > span {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    color: var(--text);
  }

  .meta-strip-copy > small {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .encode-warning {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    border-radius: var(--radius-sm, 10px);
    border: 1px solid color-mix(in srgb, var(--danger, #e5534b) 42%, transparent);
    background: color-mix(in srgb, var(--danger, #e5534b) 12%, transparent);
    color: var(--text);
    font-size: var(--fs-xs, 12px);
    line-height: 1.35;
  }

  .warn-send-original {
    flex: none;
    padding: 4px 10px;
    font-size: var(--fs-xs, 12px);
  }

  .item-pill.spoiler {
    background: color-mix(in srgb, var(--accent) 82%, #000);
    color: var(--accent-text);
    border-color: var(--accent);
  }

  .spoiler-master {
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    user-select: none;
  }

  @media (forced-colors: active) {
    .item-pill.spoiler,
    .spoiler-btn,
    .spoiler-btn.active {
      border: 1px solid CanvasText;
    }
    .spoiler-btn.active {
      border-color: Highlight;
      background: Highlight;
      color: HighlightText;
    }
    .spoiler-btn:focus-visible,
    .spoiler-master input:focus-visible {
      outline: 2px solid Highlight;
      outline-offset: 2px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .sendbox {
      animation: none;
    }

    .remove,
    .item img,
    .item.photo img,
    .item-icon-btn,
    .flip-btn,
    .seg-btn {
      transition: none;
    }
  }
</style>
