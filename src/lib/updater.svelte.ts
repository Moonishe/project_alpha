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
  manualOnly?: boolean;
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
      autoInstall: boolean;
      cancelPending?: boolean;
      cancelError?: string | null;
    }
  | {
      kind: "verifying";
      release: UpdateRelease;
      attemptId: string;
      step: "signature" | "drafts";
      autoInstall: boolean;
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
const SKIPPED_STORAGE_KEY = "project_alpha.updater.skipped";

type SkippedMap = Partial<Record<ReleaseChannel, string>>;

function readSkippedMap(): SkippedMap {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(SKIPPED_STORAGE_KEY) : null;
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    // Migrate legacy single-entry format `{ channel, version }` cleanly.
    if (
      (parsed.channel === "stable" || parsed.channel === "unstable") &&
      typeof parsed.version === "string" &&
      parsed.version.trim()
    ) {
      return { [parsed.channel]: parsed.version.trim() };
    }
    const out: SkippedMap = {};
    if (typeof parsed.stable === "string" && parsed.stable.trim()) {
      out.stable = parsed.stable.trim();
    }
    if (typeof parsed.unstable === "string" && parsed.unstable.trim()) {
      out.unstable = parsed.unstable.trim();
    }
    return out;
  } catch {
    // ignore storage errors
  }
  return {};
}

function writeSkippedMap(map: SkippedMap): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (map.stable || map.unstable) {
      localStorage.setItem(SKIPPED_STORAGE_KEY, JSON.stringify(map));
    } else {
      localStorage.removeItem(SKIPPED_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function parseNotes(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*•]\s*/, "").trim())
    .filter((line) => line.length > 0);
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
  downloaded_bytes?: number | null;
  total_bytes?: number | null;
  self_update_supported?: boolean;
};

function isBackendBusy({ phase }: BackendUpdaterSnapshot): boolean {
  return phase === "checking" || phase === "downloading" || phase === "verifying" || phase === "installing";
}

class UpdaterController {
  state = $state<UpdateState>({ kind: "idle" });
  channel = $state<ReleaseChannel>(readInitialChannel());
  recordingActive = $state(false);
  recordingBlockedForInstall = $state(false);
  editingPausedForInstall = $state(false);
  selfUpdateSupported = $state(true);
  lastCheckOutcome = $state<"up_to_date" | null>(null);
  channelError = $state<string | null>(null);
  get cancelError(): string | null {
    return this.state.kind === "downloading" ? this.state.cancelError ?? null : null;
  }
  skippedByChannel = $state<SkippedMap>(readSkippedMap());
  private switchingChannel = $state(false);
  private cancellingDownload = $state(false);
  private downloadInFlight = $state(false);
  private activeDownloadPromise: Promise<void> | null = null;
  private autoInstallRequested = false;

  private attemptCounter = 0;
  private opGeneration = 0;
  private activeInstallPromise: Promise<void> | null = null;
  private consumedTokens = new Set<string>();
  private draftFlushers = new Set<() => Promise<void> | void>();
  private recordingIdleWaiters = new Set<() => void>();
  private activeRecorders = new Set<symbol>();
  private pendingVoiceTasks = 0;
  private voiceFailures = 0;

  private nextAttemptId(): string {
    this.attemptCounter += 1;
    return `att-${this.attemptCounter}`;
  }

  get isBusy(): boolean {
    return (
      this.switchingChannel ||
      this.cancellingDownload ||
      this.downloadInFlight ||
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

  // Several chats can remain mounted at once. Only the owner can release its hold.
  holdVoiceRecording(): () => void {
    const owner = Symbol();
    this.activeRecorders.add(owner);
    this.syncVoiceActivity();
    return () => {
      if (this.activeRecorders.delete(owner)) this.syncVoiceActivity();
    };
  }

  // The recorder closes before the outbox accepts the audio or dictation reaches
  // the draft. Keep these operations alive independently of their chat's lifetime.
  async withVoiceTask(task: () => Promise<boolean | void>): Promise<void> {
    this.pendingVoiceTasks++;
    this.syncVoiceActivity();
    let succeeded = false;
    try {
      succeeded = (await task()) !== false;
    } finally {
      if (!succeeded) this.voiceFailures++;
      this.pendingVoiceTasks--;
      this.syncVoiceActivity();
    }
  }

  private syncVoiceActivity(): void {
    const active = this.activeRecorders.size > 0 || this.pendingVoiceTasks > 0;
    this.recordingActive = active;
    if (!active) this.wakeRecordingWaiters();
  }

  private wakeRecordingWaiters(): void {
    for (const resolve of this.recordingIdleWaiters) resolve();
    this.recordingIdleWaiters.clear();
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
    silent: boolean,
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
        manualOnly: !this.selfUpdateSupported,
      };
    };

    let current: BackendUpdaterSnapshot | null = initialSnap;
    let acquiredInstallBarriers = false;
    let installConfirmedEnded = false;
    let retryDelay = 400;
    const deadline = performance.now() + 310_000;
    try {
      while (true) {
        if (myGen !== this.opGeneration || this.channel !== requestedChannel) return true;
        // Process a final snapshot even at the deadline: it may confirm readiness
        // or an installation that must keep editing and recording paused.
        if (!acquiredInstallBarriers && performance.now() >= deadline &&
            (!current || (isBackendBusy(current) && current.phase !== "installing"))) {
          this.state = {
            kind: "error", stage: "check", attemptId, release: null, retryable: true,
            message: "Не удалось дождаться завершения обновления. Повторите проверку состояния.",
          };
          return true;
        }
        if (!current) {
          // A failed status request doesn't mean the backend operation ended.
          await new Promise((resolve) => setTimeout(resolve, retryDelay));
          retryDelay = Math.min(retryDelay * 2, 4_000);
          current = await invoke<BackendUpdaterSnapshot>("updater_status").catch(() => null);
          continue;
        }
        retryDelay = 400;
        // Follow any active operation after a reload, but only offer a package
        // from the selected channel when the operation is finished.
        if (current.active_channel !== requestedChannel && !isBackendBusy(current)) {
          if (acquiredInstallBarriers && current.phase !== "installing") {
            installConfirmedEnded = true;
          }
          return false;
        }
        const rel = toRelease(current);
        if (current.phase === "ready" && rel) {
          if (acquiredInstallBarriers) installConfirmedEnded = true;
          this.state = { kind: this.selfUpdateSupported ? "ready_to_install" : "available", release: rel, attemptId };
          return true;
        }
        if (current.phase === "available" && rel) {
          if (acquiredInstallBarriers) installConfirmedEnded = true;
          this.state = silent && initialSnap.phase === "checking" && this.skippedByChannel[requestedChannel] === rel.version
            ? { kind: "idle" }
            : { kind: "available", release: rel, attemptId };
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
            const received =
              typeof current.downloaded_bytes === "number" && Number.isFinite(current.downloaded_bytes)
                ? Math.max(0, current.downloaded_bytes)
                : 0;
            const total =
              typeof current.total_bytes === "number" && Number.isFinite(current.total_bytes) && current.total_bytes > 0
                ? current.total_bytes
                : null;
            const previous = this.state.kind === "downloading" && this.state.release.id === rel.id ? this.state : null;
            this.state = {
              kind: "downloading", release: rel, attemptId, receivedBytes: received, totalBytes: total, autoInstall: false,
              cancelPending: previous?.cancelPending, cancelError: previous?.cancelError,
            };
          }
        } else if (current.phase === "verifying") {
          if (acquiredInstallBarriers) installConfirmedEnded = true;
          if (rel) {
            this.state = { kind: "verifying", release: rel, attemptId, step: "signature", autoInstall: false };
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
    } finally {
      if (acquiredInstallBarriers && installConfirmedEnded) {
        this.recordingBlockedForInstall = false;
        this.editingPausedForInstall = false;
      }
    }
  }

  get canCheck(): boolean {
    return !(
      this.isBusy ||
      this.state.kind === "ready_to_install" ||
      (this.state.kind === "error" &&
        this.state.release !== null &&
        this.state.retryable &&
        (this.state.stage === "prepare" || this.state.stage === "install"))
    );
  }

  async check(silent = false): Promise<void> {
    if (!this.canCheck) return;
    // A timed check would replace the pending download and the user's retry choice.
    if (silent && this.state.kind === "error" && this.state.stage === "download" && this.state.retryable) return;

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
      let statusFailed = false;
      let snap = await invoke<BackendUpdaterSnapshot>("updater_status").catch(() => {
        statusFailed = true;
        return null;
      });
      // A transient status IPC failure must not be followed by a new check that
      // could overwrite an operation still running in the backend. Retry the
      // status query a couple of times before giving the user an explicit retry.
      for (let attempt = 1; statusFailed && attempt < 3; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        if (myGen !== this.opGeneration || this.channel !== requestedChannel) return;
        statusFailed = false;
        snap = await invoke<BackendUpdaterSnapshot>("updater_status").catch(() => {
          statusFailed = true;
          return null;
        });
      }
      if (myGen !== this.opGeneration || this.channel !== requestedChannel) return;
      if (statusFailed) {
        this.state = silent
          ? { kind: "idle" }
          : {
              kind: "error",
              release: null,
              attemptId: this.nextAttemptId(),
              stage: "check",
              message: "Не удалось получить состояние обновления. Повторите попытку.",
              retryable: true,
            };
        return;
      }
      if (snap && typeof snap.self_update_supported === "boolean") {
        this.selfUpdateSupported = snap.self_update_supported;
      }
      // Recover an already downloaded & verified package or active backend operation
      // (e.g. after tray window recreation) instead of clobbering it with a redundant check.
      if (snap) {
        if (snap.active_channel === requestedChannel && snap.phase === "ready" && snap.update_id && snap.version) {
          this.state = {
            kind: this.selfUpdateSupported ? "ready_to_install" : "available",
            release: {
              id: snap.update_id,
              version: snap.version,
              displayVersion: formatDisplayVersion(snap.version),
              sizeBytes: null,
              notes: parseNotes(snap.notes),
              manualOnly: !this.selfUpdateSupported,
            },
            attemptId: this.nextAttemptId(),
          };
          return;
        }
        if (isBackendBusy(snap)) {
          const recovered = await this.recoverInFlightFromBackend(myGen, requestedChannel, snap, silent);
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
          kind: this.selfUpdateSupported ? "ready_to_install" : "available",
          release: {
            id: reply.id,
            version: reply.version,
            displayVersion: formatDisplayVersion(reply.version),
            sizeBytes: null,
            notes: parseNotes(reply.notes),
            manualOnly: !this.selfUpdateSupported,
          },
          attemptId: this.nextAttemptId(),
        };
        return;
      }
      if (silent && this.skippedByChannel[requestedChannel] === reply.version) {
        this.state = { kind: "idle" };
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
          manualOnly: !this.selfUpdateSupported,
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
      st.kind === "available" || (st.kind === "error" && st.stage === "download" && st.retryable)
        ? st.release
        : null;
    if (!release || !this.selfUpdateSupported || release.manualOnly) return;
    if (this.skippedByChannel[this.channel] === release.version) {
      const next = { ...this.skippedByChannel };
      delete next[this.channel];
      this.skippedByChannel = next;
      writeSkippedMap(next);
    }

    const myGen = ++this.opGeneration;
    const attemptId = this.nextAttemptId();
    let settled = false;
    this.cancellingDownload = false;
    this.downloadInFlight = true;
    this.state = {
      kind: "downloading",
      release,
      attemptId,
      receivedBytes: 0,
      totalBytes: release.sizeBytes,
      autoInstall,
    };

    this.autoInstallRequested = autoInstall;

    const runDownload = async () => {
      try {
        const channel = new Channel<BackendUpdateEvent>();
        channel.onmessage = (event) => {
          if (settled || myGen !== this.opGeneration || event.id !== release.id) return;
          const current = this.state;
          if (current.kind !== "downloading") return;
          if (event.type === "downloading") {
            if (!Number.isFinite(event.downloaded) || event.downloaded < current.receivedBytes) return;
            const total = event.total && Number.isFinite(event.total) && event.total > 0 ? event.total : current.totalBytes;
            this.state = {
              kind: "downloading",
              release: total !== release.sizeBytes ? { ...release, sizeBytes: total } : release,
              attemptId,
              autoInstall: current.autoInstall,
              cancelPending: current.cancelPending,
              cancelError: current.cancelError,
              receivedBytes: event.downloaded,
              totalBytes: total,
            };
          } else if (event.type === "verifying") {
            this.state = {
              kind: "verifying",
              release: this.currentRelease() ?? release,
              attemptId,
              step: "signature",
              autoInstall: this.autoInstallRequested,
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
      } catch (err) {
        settled = true;
        if (myGen !== this.opGeneration) return;
        const code =
          err && typeof err === "object" && "code" in err && typeof err.code === "string"
            ? err.code
            : "download";
        if (code === "cancelled") {
          this.state = { kind: "available", release: this.currentRelease() ?? release, attemptId };
          return;
        }
        const needsRecheck = code === "not_ready" || code === "stale_update";
        this.state = {
          kind: "error",
          release: needsRecheck ? null : this.currentRelease() ?? release,
          attemptId,
          stage: needsRecheck ? "check" : code === "signature" ? "verify" : "download",
          message: describeUpdaterError(err),
          retryable: code !== "signature" && code !== "unsupported",
        };
      } finally {
        this.downloadInFlight = false;
      }
    };

    const promise = runDownload().finally(() => {
      if (this.activeDownloadPromise === promise) {
        this.activeDownloadPromise = null;
      }
    });
    this.activeDownloadPromise = promise;
    await promise;
    const afterKind = (this.state as UpdateState).kind;
    if (
      this.autoInstallRequested &&
      this.selfUpdateSupported &&
      myGen === this.opGeneration &&
      afterKind === "ready_to_install"
    ) {
      await this.installNow();
    }
  }

  /** Cancels an active download cleanly and waits for the backend download command to settle. */
  async cancelDownload(): Promise<void> {
    if (this.state.kind !== "downloading" || this.state.cancelPending || this.cancellingDownload) return;
    const release = this.state.release;
    const attemptId = this.state.attemptId;
    const myGen = this.opGeneration;
    const pendingDownload = this.activeDownloadPromise;
    // A failed cancel IPC may leave the download running, but must never trigger a restart.
    this.autoInstallRequested = false;
    this.cancellingDownload = true;
    this.state = { ...this.state, autoInstall: false, cancelPending: true, cancelError: null };
    try {
      if (hasTauriRuntime()) {
        await invoke("updater_cancel_download");
        // For restored downloads the recovery loop owns the transition. A cancel
        // acknowledgement only signals intent; verification may have won the race.
        if (pendingDownload) await pendingDownload;
      } else if (this.opGeneration === myGen && (this.state as UpdateState).kind === "downloading") {
        this.state = { kind: "available", release, attemptId };
      }
    } catch (err) {
      // Do NOT overwrite active downloading or already-ready state if the backend download is still running
      // or finished cleanly; surface the cancellation failure separately.
      if (this.opGeneration === myGen && this.state.kind === "downloading" && this.state.release.id === release.id) {
        this.state.cancelPending = false;
        this.state.cancelError = describeUpdaterError(err);
      }
    } finally {
      this.cancellingDownload = false;
    }
  }

  /** Skips the currently offered version for silent background checks on this channel. */
  skipCurrentUpdate(): void {
    const release = this.currentRelease();
    if (!release || this.isBusy) return;
    const next: SkippedMap = { ...this.skippedByChannel, [this.channel]: release.version };
    this.skippedByChannel = next;
    writeSkippedMap(next);
    this.state = { kind: "idle" };
  }

  /** Clears any skipped-version suppression (for the active channel, or all channels). */
  clearSkippedVersion(channel?: ReleaseChannel): void {
    if (channel) {
      const next = { ...this.skippedByChannel };
      delete next[channel];
      this.skippedByChannel = next;
      writeSkippedMap(next);
      return;
    }
    this.skippedByChannel = {};
    writeSkippedMap({});
  }

  postponeInstall(): void {
    const st = this.state;
    if (st.kind !== "waiting_recording") return;
    // Settle the current wait immediately, even if dictation is still running.
    // A subsequent install gets a fresh generation and its own wait.
    this.opGeneration++;
    this.autoInstallRequested = false;
    this.activeInstallPromise = null;
    this.recordingBlockedForInstall = false;
    this.state = { kind: "ready_to_install", release: st.release, attemptId: st.attemptId };
    this.wakeRecordingWaiters();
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
          const failures = this.voiceFailures;
          while (this.recordingActive) {
            await this.waitForRecordingIdle();
            if (myGen !== this.opGeneration) return;
          }
          if (failures !== this.voiceFailures) {
            throw new Error("Не удалось обработать запись. Проверьте голосовое сообщение или черновик и повторите установку.");
          }
        }

        // Pause editing BEFORE the unconditional final durable draft flush so no
        // edits can be written after the snapshot is captured.
        this.editingPausedForInstall = true;
        this.state = {
          kind: "verifying",
          release,
          attemptId,
          step: "drafts",
          autoInstall: true,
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
        if (!installSucceeded && myGen === this.opGeneration) {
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
      await this.startDownload(this.autoInstallRequested);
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
