import { isValidPrivacySlot } from "./ghostModeState";

export type DownloadStatus = "active" | "completed" | "failed" | "cancelled";

export interface DownloadItem {
  id: string;
  slot: string;
  fileKey: string;
  fileName: string;
  mimeType: string;
  totalBytes: number | null;
  loadedBytes: number;
  progress: number;
  status: DownloadStatus;
  error: string | null;
  localPath: string | null;
  createdAt: number;
  updatedAt: number;
  consumers: ReadonlySet<string>;
}

export interface DownloadRunContext {
  signal: AbortSignal;
  reportProgress: (loadedBytes: number, totalBytes?: number | null) => void;
}

export type DownloadRunner = (ctx: DownloadRunContext) => Promise<string | null | void>;

const MAX_TERMINAL_HISTORY_PER_SLOT = 200;
const MAX_ACTIVE_DOWNLOADS_PER_SLOT = 64;

export interface StartDownloadInput {
  slot: string;
  fileKey: string;
  fileName: string;
  consumerId: string;
  mimeType?: string;
  totalBytes?: number | null;
  runner?: DownloadRunner;
  onCancel?: () => void;
  reuseCompleted?: boolean;
}

type ActiveControl = {
  controller: AbortController;
  onCancel?: () => void;
  runner?: DownloadRunner;
  promise?: Promise<string>;
  generation: number;
};

function computeProgress(loadedBytes: number, totalBytes: number | null): number {
  if (totalBytes === null || !Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((Math.max(0, loadedBytes) / totalBytes) * 100)));
}

function normalizeBytes(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function errorText(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  return "Ошибка загрузки";
}

function entryKey(slot: string, id: string): string {
  return JSON.stringify([slot, id]);
}

function assertValidSlot(slot: string): string {
  if (!isValidPrivacySlot(slot)) {
    throw new Error("Некорректный идентификатор аккаунта для загрузки.");
  }
  return slot;
}

export function createDownloadRegistry() {
  let recordsBySlot = $state.raw<Record<string, readonly DownloadItem[]>>({});
  const controls = new Map<string, ActiveControl>();
  let nextId = 0;

  function list(slot: string): readonly DownloadItem[] {
    if (!isValidPrivacySlot(slot)) return [];
    return recordsBySlot[slot] ?? [];
  }

  function writeSlot(slot: string, items: readonly DownloadItem[]): void {
    recordsBySlot = { ...recordsBySlot, [slot]: items };
  }

  function trimTerminalHistory(slot: string): void {
    const items = list(slot);
    const terminal = items.filter((item) => item.status !== "active");
    if (terminal.length <= MAX_TERMINAL_HISTORY_PER_SLOT) return;

    const retainedIds = new Set(
      [...terminal]
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
        .slice(0, MAX_TERMINAL_HISTORY_PER_SLOT)
        .map((item) => item.id),
    );
    const next = items.filter((item) => item.status === "active" || retainedIds.has(item.id));
    for (const item of terminal) {
      if (!retainedIds.has(item.id)) controls.delete(entryKey(slot, item.id));
    }
    writeSlot(slot, next);
  }

  function hasActiveCapacity(slot: string): boolean {
    return list(slot).filter((item) => item.status === "active").length < MAX_ACTIVE_DOWNLOADS_PER_SLOT;
  }

  function replaceItem(slot: string, id: string, update: (current: DownloadItem) => DownloadItem): DownloadItem | null {
    const items = list(slot);
    const index = items.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const updated = update(items[index]);
    const next = [...items];
    next[index] = updated;
    writeSlot(slot, next);
    return updated;
  }

  function launchRunner(slot: string, id: string, control: ActiveControl): void {
    const runner = control.runner;
    if (!runner) return;
    const key = entryKey(slot, id);
    const isLive = () => controls.get(key) === control && !control.controller.signal.aborted;
    const promise = new Promise<string>((resolve, reject) => {
      let run: Promise<string | null | void>;
      try {
        run = Promise.resolve(
          runner({
            signal: control.controller.signal,
            reportProgress: (loadedBytes, totalBytes) => {
              if (!isLive()) return;
              updateProgress(slot, id, loadedBytes, totalBytes);
            },
          }),
        );
      } catch (err) {
        const message = errorText(err);
        if (isLive()) markFailed(slot, id, message);
        reject(err instanceof Error ? err : new Error(message));
        return;
      }
      void run
        .then((localPath) => {
          const resolvedPath = typeof localPath === "string" ? localPath : "";
          if (!isLive()) {
            reject(new Error("Загрузка отменена."));
            return;
          }
          markCompleted(slot, id, resolvedPath || undefined);
          resolve(resolvedPath);
        })
        .catch((err) => {
          const message = errorText(err);
          if (isLive()) markFailed(slot, id, message);
          reject(err instanceof Error ? err : new Error(message));
        });
    });
    control.promise = promise;
    // Prevent unhandled rejection when caller uses startDownload() fire-and-forget without awaitDownload().
    void promise.catch(() => {});
  }

  function startDownload(input: StartDownloadInput): DownloadItem {
    const slot = assertValidSlot(input.slot);
    const fileKey = input.fileKey.trim();
    const consumerId = input.consumerId.trim();
    if (!fileKey) throw new Error("Не указан ключ файла.");
    if (!consumerId) throw new Error("Не указан потребитель загрузки.");

    const now = Date.now();
    const existing = list(slot).find((item) => item.fileKey === fileKey);
    if (existing) {
      if (existing.status === "active") {
        // Deduplicate concurrent requests for the same (slot, fileKey) by attaching consumerId.
        const nextConsumers = new Set(existing.consumers);
        nextConsumers.add(consumerId);
        const key = entryKey(slot, existing.id);
        const currentControl = controls.get(key);
        if (currentControl) {
          if (!currentControl.runner && input.runner) currentControl.runner = input.runner;
          if (!currentControl.onCancel && input.onCancel) currentControl.onCancel = input.onCancel;
        }
        return (
          replaceItem(slot, existing.id, (item) => ({
            ...item,
            consumers: nextConsumers,
            updatedAt: now,
          })) ?? existing
        );
      }
      if (existing.status === "completed" && (input.reuseCompleted || !input.runner)) {
        const nextConsumers = new Set(existing.consumers);
        nextConsumers.add(consumerId);
        return (
          replaceItem(slot, existing.id, (item) => ({
            ...item,
            consumers: nextConsumers,
            updatedAt: now,
          })) ?? existing
        );
      }
      if (!hasActiveCapacity(slot)) {
        throw new Error("Слишком много активных загрузок. Дождитесь завершения или отмените часть из них.");
      }
      // Failed, cancelled, or explicitly re-downloaded completed entry: restart cleanly under the same record id.
      const key = entryKey(slot, existing.id);
      const prevControl = controls.get(key);
      const control: ActiveControl = {
        controller: new AbortController(),
        onCancel: input.onCancel ?? prevControl?.onCancel,
        runner: input.runner ?? prevControl?.runner,
        generation: (prevControl?.generation ?? 0) + 1,
      };
      controls.set(key, control);
      const restarted =
        replaceItem(slot, existing.id, (item) => ({
          ...item,
          fileName: input.fileName || item.fileName,
          mimeType: input.mimeType ?? item.mimeType,
          totalBytes: normalizeBytes(input.totalBytes) ?? item.totalBytes,
          loadedBytes: 0,
          progress: 0,
          status: "active",
          error: null,
          updatedAt: now,
          consumers: new Set([consumerId]),
        })) ?? existing;
      launchRunner(slot, existing.id, control);
      return restarted;
    }

    if (!hasActiveCapacity(slot)) {
      throw new Error("Слишком много активных загрузок. Дождитесь завершения или отмените часть из них.");
    }

    const id = `dl-${++nextId}`;
    const totalBytes = normalizeBytes(input.totalBytes);
    const created: DownloadItem = {
      id,
      slot,
      fileKey,
      fileName: input.fileName.trim() || "Файл",
      mimeType: input.mimeType?.trim() || "application/octet-stream",
      totalBytes,
      loadedBytes: 0,
      progress: 0,
      status: "active",
      error: null,
      localPath: null,
      createdAt: now,
      updatedAt: now,
      consumers: new Set([consumerId]),
    };
    const control: ActiveControl = {
      controller: new AbortController(),
      onCancel: input.onCancel,
      runner: input.runner,
      generation: 1,
    };
    controls.set(entryKey(slot, id), control);
    writeSlot(slot, [created, ...list(slot)]);
    launchRunner(slot, id, control);
    return created;
  }

  function abortEntry(slot: string, id: string): void {
    const key = entryKey(slot, id);
    const control = controls.get(key);
    if (control) {
      control.generation += 1;
      try {
        control.onCancel?.();
      } catch {
        // The local AbortSignal must still transition even if a best-effort
        // backend cancellation request cannot be queued.
      } finally {
        control.controller.abort();
      }
      // Retain runner/onCancel metadata so retryDownload can restart the same file.
      controls.set(key, {
        controller: control.controller,
        onCancel: control.onCancel,
        runner: control.runner,
        generation: control.generation,
      });
    }
    replaceItem(slot, id, (item) => ({
      ...item,
      status: "cancelled",
      error: null,
      updatedAt: Date.now(),
      consumers: new Set(),
    }));
    trimTerminalHistory(slot);
  }

  function cancelConsumer(slot: string, fileKey: string, consumerId: string): boolean {
    if (!isValidPrivacySlot(slot)) return false;
    const item = list(slot).find((candidate) => candidate.fileKey === fileKey && candidate.status === "active");
    if (!item || !item.consumers.has(consumerId)) return false;
    const nextConsumers = new Set(item.consumers);
    nextConsumers.delete(consumerId);
    if (nextConsumers.size > 0) {
      replaceItem(slot, item.id, (current) => ({
        ...current,
        consumers: nextConsumers,
        updatedAt: Date.now(),
      }));
      return true;
    }
    abortEntry(slot, item.id);
    return true;
  }

  function cancelDownload(slot: string, id: string): boolean {
    if (!isValidPrivacySlot(slot)) return false;
    const item = list(slot).find((candidate) => candidate.id === id && candidate.status === "active");
    if (!item) return false;
    abortEntry(slot, item.id);
    return true;
  }

  function updateProgress(slot: string, id: string, loadedBytes: number, totalBytes?: number | null): DownloadItem | null {
    if (!isValidPrivacySlot(slot)) return null;
    return replaceItem(slot, id, (item) => {
      if (item.status !== "active") return item;
      const nextLoaded = Number.isFinite(loadedBytes) ? Math.max(0, Math.floor(loadedBytes)) : item.loadedBytes;
      const nextTotal = totalBytes === undefined ? item.totalBytes : normalizeBytes(totalBytes);
      return {
        ...item,
        loadedBytes: nextLoaded,
        totalBytes: nextTotal,
        progress: computeProgress(nextLoaded, nextTotal),
        updatedAt: Date.now(),
      };
    });
  }

  function markCompleted(slot: string, id: string, localPath?: string | null): DownloadItem | null {
    if (!isValidPrivacySlot(slot)) return null;
    const updated = replaceItem(slot, id, (item) => {
      if (item.status !== "active") return item;
      const finalLoaded = item.totalBytes ?? item.loadedBytes;
      return {
        ...item,
        status: "completed",
        loadedBytes: finalLoaded,
        progress: 100,
        error: null,
        localPath: localPath !== undefined ? localPath : item.localPath,
        updatedAt: Date.now(),
      };
    });
    if (updated?.status === "completed") trimTerminalHistory(slot);
    return updated;
  }

  function markFailed(slot: string, id: string, error: string): DownloadItem | null {
    if (!isValidPrivacySlot(slot)) return null;
    const updated = replaceItem(slot, id, (item) => {
      if (item.status !== "active") return item;
      return {
        ...item,
        status: "failed",
        error: error.trim() || "Ошибка загрузки",
        updatedAt: Date.now(),
      };
    });
    if (updated?.status === "failed") trimTerminalHistory(slot);
    return updated;
  }

  function retryDownload(slot: string, id: string, consumerId = "download-center"): DownloadItem | null {
    const validSlot = assertValidSlot(slot);
    const existing = list(validSlot).find((item) => item.id === id);
    if (!existing || (existing.status !== "failed" && existing.status !== "cancelled")) return null;
    if (!hasActiveCapacity(validSlot)) return null;
    const key = entryKey(validSlot, id);
    const prev = controls.get(key);
    const control: ActiveControl = {
      controller: new AbortController(),
      onCancel: prev?.onCancel,
      runner: prev?.runner,
      generation: (prev?.generation ?? 0) + 1,
    };
    controls.set(key, control);
    const updated = replaceItem(validSlot, id, (item) => ({
      ...item,
      status: "active",
      loadedBytes: 0,
      progress: 0,
      error: null,
      updatedAt: Date.now(),
      consumers: new Set([consumerId.trim() || "download-center"]),
    }));
    launchRunner(validSlot, id, control);
    return updated;
  }

  /** Removes a finished/failed/cancelled record from the list without touching files on disk. */
  function removeRecord(slot: string, id: string): boolean {
    if (!isValidPrivacySlot(slot)) return false;
    const items = list(slot);
    const target = items.find((item) => item.id === id);
    if (!target || target.status === "active") return false;
    controls.delete(entryKey(slot, id));
    writeSlot(
      slot,
      items.filter((item) => item.id !== id),
    );
    return true;
  }

  function clearSlot(slot: string): void {
    if (!isValidPrivacySlot(slot)) return;
    for (const item of list(slot)) {
      const key = entryKey(slot, item.id);
      const control = controls.get(key);
      if (item.status === "active" && control) {
        control.generation += 1;
        try {
          control.onCancel?.();
        } catch {
          // Clearing local history must not be blocked by a best-effort IPC.
        }
        control.controller.abort();
      }
      controls.delete(key);
    }
    const next = { ...recordsBySlot };
    delete next[slot];
    recordsBySlot = next;
  }

  function clearAll(): void {
    for (const [slot, items] of Object.entries(recordsBySlot)) {
      for (const item of items) {
        if (item.status === "active") {
          try {
            controls.get(entryKey(slot, item.id))?.onCancel?.();
          } catch {
            // Clearing local history must not be blocked by a best-effort IPC.
          }
        }
      }
    }
    for (const control of controls.values()) {
      control.generation += 1;
      control.controller.abort();
    }
    controls.clear();
    recordsBySlot = {};
  }

  function activeItems(slot: string): readonly DownloadItem[] {
    return list(slot).filter((item) => item.status === "active");
  }

  function completedItems(slot: string): readonly DownloadItem[] {
    return list(slot).filter((item) => item.status === "completed");
  }

  function failedItems(slot: string): readonly DownloadItem[] {
    return list(slot).filter((item) => item.status === "failed" || item.status === "cancelled");
  }

  function awaitDownload(slot: string, id: string): Promise<string> {
    if (!isValidPrivacySlot(slot)) {
      return Promise.reject(new Error("Некорректный идентификатор аккаунта для загрузки."));
    }
    const item = list(slot).find((candidate) => candidate.id === id);
    if (!item) {
      return Promise.reject(new Error("Загрузка не найдена."));
    }
    if (item.status === "completed") {
      return Promise.resolve(item.localPath ?? "");
    }
    if (item.status === "failed") {
      return Promise.reject(new Error(item.error ?? "Ошибка загрузки"));
    }
    if (item.status === "cancelled") {
      return Promise.reject(new Error("Загрузка отменена."));
    }
    const control = controls.get(entryKey(slot, id));
    if (control?.promise) return control.promise;
    return Promise.reject(new Error("Загрузка выполняется без активного обработчика."));
  }

  return {
    itemsForSlot: list,
    activeItems,
    completedItems,
    failedItems,
    startDownload,
    awaitDownload,
    cancelConsumer,
    cancelDownload,
    updateProgress,
    markCompleted,
    markFailed,
    retryDownload,
    removeRecord,
    clearSlot,
    clearAll,
  };
}

export type DownloadRegistry = ReturnType<typeof createDownloadRegistry>;
export const downloadRegistry: DownloadRegistry = createDownloadRegistry();
