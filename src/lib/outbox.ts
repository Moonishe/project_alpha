import { invoke } from "@tauri-apps/api/core";
import { api, captureStagingGeneration, discardStagedFile, hasOwnMessageIds, stageFile, type ChatUiEvent, type Message, type LinkPreviewOptions } from "./ipc";

const MAX_MUTATIONS = 500;
type Mutation = { peerId: number | null; id: number; value: Message | null; verified: boolean };

/** Live mutations can precede both the queue event and the submit command's reply. */
export class OutboxConfirmations {
  private readonly updates = new Map<string, Mutation>();
  // Fixed-size upper bounds for evicted IDs. A collision can only cause an
  // extra local lookup. It never authorizes or suppresses a confirmation.
  private readonly evicted = new Array<{ maxId: number } | undefined>(1024);
  private readonly checking = new Set<string>();
  private generation = 0;

  clear() {
    this.generation++;
    this.updates.clear();
    this.evicted.fill(undefined);
    this.checking.clear();
  }

  private bucket(peerId: number | null, id: number) {
    return ((peerId ?? 0) ^ id) & (this.evicted.length - 1);
  }

  private record(peerId: number | null, id: number, value: Message | null, verified = false) {
    const key = String(peerId) + ":" + id;
    if (this.updates.get(key)?.value === null) return;
    this.updates.delete(key);
    this.updates.set(key, { peerId, id, value, verified });
    if (this.updates.size > MAX_MUTATIONS) {
      const [oldest, entry] = this.updates.entries().next().value!;
      this.updates.delete(oldest);
      const bucket = this.bucket(entry.peerId, entry.id);
      this.evicted[bucket] = { maxId: Math.max(entry.id, this.evicted[bucket]?.maxId ?? 0) };
    }
  }

  remember(event: ChatUiEvent) {
    if (event.type === "deleted") {
      for (const id of event.ids) this.record(event.peerId, id, null);
    } else if (event.type === "edited" && event.message.outgoing) {
      const row = event.message;
      this.record(row.peerId, row.id, row.deleted ? null : row);
    }
  }

  /** A delayed live edit or stale page must not restore a known deletion. */
  isDeleted(peerId: number, id: number): boolean {
    return this.updates.get(peerId + ":" + id)?.value === null ||
      (!hasOwnMessageIds(peerId) && this.updates.has("null:" + id));
  }

  /** Return immediately on the common path. Only a possible eviction needs SQLite. */
  current(slot: string, peerId: number, row: Message, recovered: (message: Message) => void): Message | null {
    const { id } = row;
    if (row.peerId !== peerId || row.deleted || id <= 0) return null;
    const shared = !hasOwnMessageIds(peerId);
    const key = peerId + ":" + id;
    if (shared && this.updates.has("null:" + id)) return null;
    const latest = this.updates.get(key);
    // A delayed edit cannot invalidate a previously evicted deletion.
    if (latest?.value === null || latest?.verified) return latest.value;
    const own = this.bucket(peerId, id);
    const global = shared ? this.bucket(null, id) : own;
    const localBound = this.evicted[own];
    const sharedBound = this.evicted[global];
    if (id > Math.max(localBound?.maxId ?? 0, sharedBound?.maxId ?? 0)) return latest?.value ?? row;
    if (this.checking.has(key)) return null;
    const generation = this.generation;
    if (this.checking.size < MAX_MUTATIONS) this.checking.add(key);
    void api.cachedMessage(peerId, id, slot).then((cached) => {
      if (generation !== this.generation) return;
      this.checking.delete(key);
      if (shared && this.updates.has("null:" + id)) return;
      // A second flood may have evicted a newer edit or deletion while the
      // read was running. Recheck in that case, never restore a stale snapshot.
      if (localBound === this.evicted[own] && sharedBound === this.evicted[global] && latest === this.updates.get(key)) {
        if (cached && (cached.peerId !== peerId || cached.id !== id)) return;
        this.record(peerId, id, cached && !cached.deleted ? cached : null, true);
      }
      const current = this.current(slot, peerId, row, recovered);
      if (current) recovered(current);
    }, () => {
      // Don't resurrect an uncertain row on IPC failure. A replay can retry.
      if (generation === this.generation) this.checking.delete(key);
    });
    return null;
  }
}

export type QueueEntry = { id: number; label: string; error: string | null; sending: boolean };
export type OutboxReceipt = { queued: boolean; messages: Message[] };
type Scope = { slot: string; peerId: number; topicId: number | null };
type Attachment = { token: string; name: string; size: number; asPhoto: boolean; video: string; spoiler?: boolean };
type FileEntry = { file: File; token: string; asPhoto: boolean; video: string; spoiler?: boolean };
type FileGroup = { caption: string; files: Attachment[] };
type Submission =
  | { kind: "text"; body: string; silent: boolean; linkPreview?: LinkPreviewOptions }
  | { kind: "rich"; markdown: string }
  | { kind: "files"; caption: string; files: Attachment[] }
  | { kind: "fileGroups"; groups: FileGroup[] }
  | { kind: "voice"; token: string; size: number };

function submit(scope: Scope, replyTo: number | null, submission: Submission, stagingGeneration?: string) {
  return invoke<OutboxReceipt>("submit_outgoing", {
    ...scope, replyTo, submission, ...(stagingGeneration === undefined ? {} : { stagingGeneration }),
  });
}

export const outboxApi = {
  submit,
  list: (scope: Scope) => invoke<QueueEntry[]>("outgoing_queue", scope),
  change: (slot: string, id: number, cancel: boolean) => invoke<void>("change_outgoing", { slot, id, cancel }),
  files: async (scope: Scope, replyTo: number | null, entries: FileEntry[][], caption: string) => {
    const lifecycleGeneration = await captureStagingGeneration(scope.slot);
    const generation = await invoke<string>("outgoing_staging_generation", { slot: scope.slot, peerId: scope.peerId });
    const groups: FileGroup[] = [];
    const stagedTokens: string[] = [];
    try {
      for (const group of entries) {
        const files: Attachment[] = [];
        for (const { file, token, asPhoto, video, spoiler } of group) {
          await stageFile(file, token, scope.slot, lifecycleGeneration);
          stagedTokens.push(token);
          files.push({ token, name: file.name || "Файл", size: file.size, asPhoto, video, ...(spoiler !== undefined ? { spoiler } : {}) });
        }
        groups.push({ caption: groups.length === 0 ? caption : "", files });
      }
    } catch (error) {
      // No queue entry exists yet; clear earlier members of this failed batch.
      await Promise.all(stagedTokens.map((token) => discardStagedFile(scope.slot, token, lifecycleGeneration).catch(() => {})));
      throw error;
    }
    return submit(scope, replyTo, groups.length === 1 ? { kind: "files", ...groups[0] } : { kind: "fileGroups", groups }, generation);
  },
  voice: async (scope: Scope, replyTo: number | null, recording: Blob) => {
    const lifecycleGeneration = await captureStagingGeneration(scope.slot);
    const generation = await invoke<string>("outgoing_staging_generation", { slot: scope.slot, peerId: scope.peerId });
    const token = `voice-${crypto.randomUUID()}`;
    await stageFile(recording, token, scope.slot, lifecycleGeneration);
    return submit(scope, replyTo, { kind: "voice", token, size: recording.size }, generation);
  },
};
