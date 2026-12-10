/**
 * App-level Tauri v2 updater controller.
 *
 * Coordinates background checks, real byte progress streaming via Tauri IPC Channel,
 * signature verification, draft flushing, active voice-recording deferral, and one-shot
 * completion sheen tokens.
 */
import { Channel, invoke } from "@tauri-apps/api/core";
import { CURRENT_RELEASE_META, formatDisplayVersion } from "./changelog";

export type ReleaseChannel = "stable" | "unstable";

export interface UpdateRelease {
  id: string;
  version: string;
  displayVersion: string;
  sizeBytes: number | null;
  notes: readonly string[];
}

export type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "disabled"; reason: string }
  | { kind: "available"; release: UpdateRelease; attemptId: string }
  | {
      kind: "downloading";
      release: UpdateRelease;
      attemptId: string;
      receivedBytes: number;
      totalBytes: number | null;
    }
  | {
      kind: "verifying";
      release: UpdateRelease;
      attemptId: string;
      step: "signature" | "drafts";
    }
  | { kind: "waiting_recording"; release: UpdateRelease; attemptId: string }
  | { kind: "ready_to_install"; release: UpdateRelease; attemptId: string }
  | { kind: "installing"; release: UpdateRelease; attemptId: string }
  | {
      kind: "error";
      release: UpdateRelease | null;
      attemptId: string;
      stage: "check" | "download" | "verify" | "prepare" | "install";
      message: string;
      retryable: boolean;
    };

type BackendCheckReply =
  | { status: "disabled"; reason: string }
  | { status: "up_to_date" }
  | {
      status: "available";
      id: string;
      version: string;
      notes: string | null;
      size_bytes: number | null;
    }
  | {
      status: "ready";
      id: string;
      version: string;
      notes: string | null;
    };

type BackendUpdateEvent =
  | { type: "downloading"; id: string; downloaded: number; total: number | null }
  | { type: "verifying"; id: string }
  | { type: "ready"; id: string };

const CHANNEL_STORAGE_KEY = "project_alpha.updateChannel";

function parseNotes(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*•]\s*/, "").trim())
    .filter((line) => line.length > 0)
    .slice(0, 8);
}

export function formatBytesRu(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  const fmt = (val: number, digits = 1) =>
    val.toLocaleString("ru-RU", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  if (bytes >= 1_000_000) return `${fmt(bytes / 1_000_000, 1)} МБ`;
  if (bytes >= 1_000) return `${fmt(bytes / 1_000, 0)} КБ`;
  return `${Math.round(bytes)} Б`;
}

function describeUpdaterError(err: unknown): string {
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return String(err || "Не удалось выполнить обновление.");
}

function inferChannelFromVersion(semver: string): ReleaseChannel {
  const withoutBuild = semver.split("+")[0] ?? "";
  return withoutBuild.includes("-") ? "unstable" : "stable";
}

function readInitialChannel(): ReleaseChannel {
  try {
    const saved = typeof localStorage !== "undefined" ? localStorage.getItem(CHANNEL_STORAGE_KEY) : null;
    if (saved === "stable" || saved === "unstable") return saved;
    if (saved === "alpha") {
      try {
        localStorage.setItem(CHANNEL_STORAGE_KEY, "unstable");
      } catch {
        // ignore persistence failures; still migrate in-memory value
      }
      return "unstable";
    }
  } catch {
    // ignore
  }
  return inferChannelFromVersion(CURRENT_RELEASE_META.semver);
}

function hasTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

type BackendUpdaterSnapshot = {
  phase?: string;
  enabled?: boolean;
  disabled_reason?: string | null;
  active_channel?: ReleaseChannel | null;
  update_id?: string | null;
  version?: string | null;
  notes?: string | null;
  self_update_supported?: boolean;
};

class UpdaterController {
  state = $state<UpdateState>({ kind: "idle" });
  channel = $state<ReleaseChannel>(readInitialChannel());
  recordingActive = $state(false);
  recordingBlockedForInstall = $state(false);
  editingPausedForInstall = $state(false);
  selfUpdateSupported = $state(true);
  lastCheckOutcome = $state<"up_to_date" | null>(null);
  channelError = $state<string | null>(null);
  private switchingChannel = $state(false);

  private attemptCounter = 0;
  private opGeneration = 0;
  private activeInstallPromise: Promise<void> | null = null;
  private consumedTokens = new Set<string>();
  private draftFlushers = new Set<() => Promise<void> | void>();
  private recordingIdleWaiters = new Set<() => void>();

  private nextAttemptId(): string {
    this.attemptCounter += 1;
    return `att-${this.attemptCounter}`;
  }

  get isBusy(): boolean {
    return (
      this.switchingChannel ||
      this.state.kind === "checking" ||
      this.state.kind === "downloading" ||
      this.state.kind === "verifying" ||
      this.state.kind === "waiting_recording" ||
      this.state.kind === "installing"
    );
  }

  async setChannel(next: ReleaseChannel): Promise<boolean> {
    if (this.channel === next) return true;
    // Refuse channel switches while a check, download, verification, or install is active.
    if (this.isBusy) {
      this.channelError = "Дождитесь завершения текущей операции обновления.";
      return false;
    }
    this.switchingChannel = true;
    this.channelError = null;
    try {
      if (hasTauriRuntime()) {
        try {
          await invoke("updater_set_channel", { channel: next });
        } catch (err) {
          this.channelError = describeUpdaterError(err);
          return false;
        }
      }
      this.channel = next;
      this.lastCheckOutcome = null;
      this.opGeneration += 1;
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(CHANNEL_STORAGE_KEY, next);
        }
      } catch {
        // ignore
      }
      if (
        this.state.kind === "available" ||
        this.state.kind === "ready_to_install" ||
        this.state.kind === "error"
      ) {
        this.state = { kind: "idle" };
      }
      return true;
    } finally {
      this.switchingChannel = false;
    }
  }

  registerDraftFlusher(flusher: () => Promise<void> | void): () => void {
    this.draftFlushers.add(flusher);
    return () => {
      this.draftFlushers.delete(flusher);
    };
  }

  setVoiceRecordingActive(active: boolean): void {
    this.recordingActive = active;
    if (!active) {
      for (const resolve of [...this.recordingIdleWaiters]) {
        resolve();
      }
      this.recordingIdleWaiters.clear();
    }
  }

  canStartVoiceRecording(): boolean {
    return !this.recordingBlockedForInstall;
  }

  hasConsumedCompletion(token: string): boolean {
    return this.consumedTokens.has(token);
  }

  markCompletionConsumed(token: string): void {
    this.consumedTokens.add(token);
  }

  /** Used in tests and demos to inject a deterministic update state. */
  setStateForTest(next: UpdateState): void {
    this.state = next;
  }

  private async flushAllDrafts(): Promise<void> {
    const tasks = [...this.draftFlushers].map((fn) => Promise.resolve().then(() => fn()));
    // Wait for every flusher to settle before releasing editing/recording barriers
    // so a failing flusher cannot allow new edits to race other in-flight writes.
    const results = await Promise.allSettled(tasks);
    const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (rejected) throw rejected.reason;
  }

  private waitForRecordingIdle(): Promise<void> {
    if (!this.recordingActive) return Promise.resolve();
    return new Promise((resolve) => {
      this.recordingIdleWaiters.add(resolve);
    });
  }

  private async recoverInFlightFromBackend(
    myGen: number,
    requestedChannel: ReleaseChannel,
    initialSnap: BackendUpdaterSnapshot,
  ): Promise<boolean> {
    const attemptId = this.nextAttemptId();
    const toRelease = (s: BackendUpdaterSnapshot): UpdateRelease | null => {
      if (!s.update_id || !s.version) return null;
      return {
        id: s.update_id,
        version: s.version,
        displayVersion: formatDisplayVersion(s.version),
        sizeBytes: null,
        notes: parseNotes(s.notes),
      };
    };

    let current: BackendUpdaterSnapshot | null = initialSnap;
    let acquiredInstallBarriers = false;
    let installConfirmedEnded = false;
    let consecutivePollErrors = 0;
    const deadline = Date.now() + 310_000;
    try {
      while (acquiredInstallBarriers || Date.now() < deadline) {
        if (myGen !== this.opGeneration || this.channel !== requestedChannel) return true;
        if (!current) {
          consecutivePollErrors += 1;
          if (!acquiredInstallBarriers && consecutivePollErrors >= 5) return false;
          await new Promise((resolve) => setTimeout(resolve, 400));
          current = await invoke<BackendUpdaterSnapshot>("updater_status").catch(() => null);
          continue;
        }
        consecutivePollErrors = 0;
        if (current.active_channel !== requestedChannel) {
          if (acquiredInstallBarriers && current.phase !== "installing") {
            installConfirmedEnded = true;
          }
          return false;
        }
        const rel = toRelease(current);
        if (current.phase === "ready" && rel) {
          if (acquiredInstallBarriers) installConfirmedEnded = true;
          this.state = { kind: "ready_to_install", release: rel, attemptId };
          return true;
        }
        if (current.phase === "available" && rel) {
          if (acquiredInstallBarriers) installConfirmedEnded = true;
          this.state = { kind: "available", release: rel, attemptId };
          return true;
        }
        if (current.phase === "installing") {
          if (!acquiredInstallBarriers) {
            acquiredInstallBarriers = true;
            this.recordingBlockedForInstall = true;
            this.editingPausedForInstall = true;
          }
          if (rel) {
            this.state = { kind: "installing", release: rel, attemptId };
          }
        } else if (current.phase === "downloading") {
          if (acquiredInstallBarriers) installConfirmedEnded = true;
          if (rel) {
            this.state = { kind: "downloading", release: rel, attemptId, receivedBytes: 0, totalBytes: null };
          }
        } else if (current.phase === "verifying") {
          if (acquiredInstallBarriers) installConfirmedEnded = true;
          if (rel) {
            this.state = { kind: "verifying", release: rel, attemptId, step: "signature" };
          }
        } else if (current.phase !== "checking") {
          if (acquiredInstallBarriers) installConfirmedEnded = true;
          return false;
        } else if (acquiredInstallBarriers) {
          installConfirmedEnded = true;
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
        current = await invoke<BackendUpdaterSnapshot>("updater_status").catch(() => null);
      }
      return false;
    } finally {
      if (acquiredInstallBarriers && installConfirmedEnded) {
        this.recordingBlockedForInstall = false;
        this.editingPausedForInstall = false;
      }
    }
  }

  async check(silent = false): Promise<void> {
    if (
      this.isBusy ||
      this.state.kind === "ready_to_install" ||
      (this.state.kind === "error" &&
        this.state.release !== null &&
        this.state.retryable &&
        (this.state.stage === "prepare" || this.state.stage === "install"))
    ) {
      return;
    }

    if (!hasTauriRuntime()) {
      if (!silent) {
        this.state = {
          kind: "disabled",
          reason: "Автообновление доступно в установленном приложении.",
        };
      }
      return;
    }

    const myGen = ++this.opGeneration;
    const requestedChannel = this.channel;
    this.channelError = null;
    this.lastCheckOutcome = null;
    this.state = { kind: "checking" };
    try {
      const snap = await invoke<BackendUpdaterSnapshot>("updater_status").catch(() => null);
      if (myGen !== this.opGeneration || this.channel !== requestedChannel) return;
      if (snap && typeof snap.self_update_supported === "boolean") {
        this.selfUpdateSupported = snap.self_update_supported;
      }
      // Recover an already downloaded & verified package or active backend operation
      // (e.g. after tray window recreation) instead of clobbering it with a redundant check.
      if (snap && snap.active_channel === requestedChannel) {
        if (snap.phase === "ready" && snap.update_id && snap.version) {
          this.state = {
            kind: "ready_to_install",
            release: {
              id: snap.update_id,
              version: snap.version,
              displayVersion: formatDisplayVersion(snap.version),
              sizeBytes: null,
              notes: parseNotes(snap.notes),
            },
            attemptId: this.nextAttemptId(),
          };
          return;
        }
        if (
          snap.phase === "checking" ||
          snap.phase === "downloading" ||
          snap.phase === "verifying" ||
          snap.phase === "installing"
        ) {
          const recovered = await this.recoverInFlightFromBackend(myGen, requestedChannel, snap);
          if (recovered || myGen !== this.opGeneration || this.channel !== requestedChannel) {
            return;
          }
        }
      }
      const reply = await invoke<BackendCheckReply>("updater_check", {
        channel: requestedChannel,
      });
      if (myGen !== this.opGeneration || this.channel !== requestedChannel) return;
      if (reply.status === "disabled") {
        this.state = silent
          ? { kind: "idle" }
          : { kind: "disabled", reason: reply.reason };
        return;
      }
      if (reply.status === "up_to_date") {
        this.state = { kind: "idle" };
        if (!silent) this.lastCheckOutcome = "up_to_date";
        return;
      }
      if (reply.status === "ready") {
        this.state = {
          kind: "ready_to_install",
          release: {
            id: reply.id,
            version: reply.version,
            displayVersion: formatDisplayVersion(reply.version),
            sizeBytes: null,
            notes: parseNotes(reply.notes),
          },
          attemptId: this.nextAttemptId(),
        };
        return;
      }
      this.state = {
        kind: "available",
        attemptId: this.nextAttemptId(),
        release: {
          id: reply.id,
          version: reply.version,
          displayVersion: formatDisplayVersion(reply.version),
          sizeBytes: reply.size_bytes ?? null,
          notes: parseNotes(reply.notes),
        },
      };
    } catch (err) {
      if (myGen !== this.opGeneration) return;
      if (silent) {
        this.state = { kind: "idle" };
      } else {
        this.state = {
          kind: "error",
          release: null,
          attemptId: this.nextAttemptId(),
          stage: "check",
          message: describeUpdaterError(err),
          retryable: true,
        };
      }
    }
  }

  async startDownload(autoInstall = true): Promise<void> {
    if (this.isBusy) return;
    const st = this.state;
    const release =
      st.kind === "available" || (st.kind === "error" && st.release)
        ? st.release
        : null;
    if (!release) return;

    const myGen = ++this.opGeneration;
    const attemptId = this.nextAttemptId();
    let settled = false;
    this.state = {
      kind: "downloading",
      release,
      attemptId,
      receivedBytes: 0,
      totalBytes: release.sizeBytes,
    };

    try {
      const channel = new Channel<BackendUpdateEvent>();
      channel.onmessage = (event) => {
        if (settled || myGen !== this.opGeneration || event.id !== release.id) return;
        if (event.type === "downloading") {
          const fallbackSize = this.currentRelease()?.sizeBytes ?? release.sizeBytes;
          const total = event.total && event.total > 0 ? event.total : fallbackSize;
          this.state = {
            kind: "downloading",
            release: total !== release.sizeBytes ? { ...release, sizeBytes: total } : release,
            attemptId,
            receivedBytes: event.downloaded,
            totalBytes: total,
          };
        } else if (event.type === "verifying") {
          this.state = {
            kind: "verifying",
            release: this.currentRelease() ?? release,
            attemptId,
            step: "signature",
          };
        }
        // Intentionally wait for `updater_download` promise resolution before marking
        // `ready_to_install` so install cannot race with a still-settling download command.
      };

      await invoke<void>("updater_download", {
        updateId: release.id,
        progress: channel,
      });
      settled = true;
      if (myGen !== this.opGeneration) return;

      const verifiedRelease = this.currentRelease() ?? release;
      this.state = {
        kind: "ready_to_install",
        release: verifiedRelease,
        attemptId,
      };

      if (autoInstall && this.selfUpdateSupported) {
        await this.installNow();
      }
    } catch (err) {
      settled = true;
      if (myGen !== this.opGeneration) return;
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : "download";
      const needsRecheck = code === "not_ready" || code === "stale_update";
      this.state = {
        kind: "error",
        release: needsRecheck ? null : this.currentRelease() ?? release,
        attemptId,
        stage: needsRecheck ? "check" : code === "signature" ? "verify" : "download",
        message: describeUpdaterError(err),
        retryable: code !== "signature" && code !== "unsupported",
      };
    }
  }

  async installNow(): Promise<void> {
    if (this.activeInstallPromise) return this.activeInstallPromise;
    if (this.isBusy) return;
    const st = this.state;
    if (
      st.kind !== "ready_to_install" &&
      !(st.kind === "error" && st.release && st.retryable && (st.stage === "prepare" || st.stage === "install"))
    ) {
      return;
    }

    const release = st.release;
    if (!release) return;
    if (!this.selfUpdateSupported) {
      this.state = {
        kind: "error",
        release,
        attemptId: st.attemptId,
        stage: "install",
        message: "Автоустановка поддерживается на Windows и Linux AppImage. Обновите пакет через пакетный менеджер или GitHub Releases.",
        retryable: false,
      };
      return;
    }

    const attemptId = st.attemptId;
    const myGen = ++this.opGeneration;

    const run = async () => {
      this.recordingBlockedForInstall = true;
      let installSucceeded = false;

      try {
        if (this.recordingActive) {
          this.state = {
            kind: "waiting_recording",
            release,
            attemptId,
          };
          await this.waitForRecordingIdle();
          if (myGen !== this.opGeneration) return;
        }

        // Pause editing BEFORE the unconditional final durable draft flush so no
        // edits can be written after the snapshot is captured.
        this.editingPausedForInstall = true;
        this.state = {
          kind: "verifying",
          release,
          attemptId,
          step: "drafts",
        };
        await this.flushAllDrafts();
        if (myGen !== this.opGeneration) return;

        this.state = {
          kind: "installing",
          release,
          attemptId,
        };
        await invoke<void>("install_and_relaunch", { updateId: release.id });
        installSucceeded = true;
      } catch (err) {
        if (myGen !== this.opGeneration) return;
        const code =
          err && typeof err === "object" && "code" in err && typeof err.code === "string"
            ? err.code
            : "install";
        if (code === "unsupported") {
          this.selfUpdateSupported = false;
        }
        const needsRecheck = code === "not_ready" || code === "stale_update";
        this.state = {
          kind: "error",
          release: needsRecheck ? null : release,
          attemptId,
          stage: needsRecheck
            ? "check"
            : this.state.kind === "installing"
              ? "install"
              : "prepare",
          message: describeUpdaterError(err),
          retryable: code !== "unsupported",
        };
      } finally {
        if (!installSucceeded) {
          this.editingPausedForInstall = false;
          this.recordingBlockedForInstall = false;
        }
      }
    };

    const promise = run().finally(() => {
      if (this.activeInstallPromise === promise) {
        this.activeInstallPromise = null;
      }
    });
    this.activeInstallPromise = promise;
    return promise;
  }

  async retry(): Promise<void> {
    const st = this.state;
    if (st.kind !== "error" || !st.retryable) return;
    if (st.stage === "check" || !st.release) {
      await this.check(false);
    } else if (st.stage === "prepare" || st.stage === "install") {
      await this.installNow();
    } else {
      await this.startDownload(true);
    }
  }

  private currentRelease(): UpdateRelease | null {
    const s = this.state;
    if ("release" in s) return s.release;
    return null;
  }

  get hasBadge(): boolean {
    return (
      this.state.kind === "available" ||
      this.state.kind === "downloading" ||
      this.state.kind === "verifying" ||
      this.state.kind === "waiting_recording" ||
      this.state.kind === "ready_to_install"
    );
  }
}

export const updater = new UpdaterController();
