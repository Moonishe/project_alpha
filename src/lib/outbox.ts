import { invoke } from "@tauri-apps/api/core";
import { stageFile, type Message } from "./ipc";

export type QueueEntry = { id: number; label: string; error: string | null; sending: boolean };
export type OutboxReceipt = { queued: boolean; messages: Message[] };
type Scope = { slot: string; peerId: number; topicId: number | null };
type Attachment = { token: string; name: string; size: number; asPhoto: boolean; video: string };
type FileEntry = { file: File; token: string; asPhoto: boolean; video: string };
type FileGroup = { caption: string; files: Attachment[] };
type Submission =
  | { kind: "text"; body: string; silent: boolean }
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
    const generation = await invoke<string>("outgoing_staging_generation", { slot: scope.slot, peerId: scope.peerId });
    const groups: FileGroup[] = [];
    for (const group of entries) {
      const files: Attachment[] = [];
      for (const { file, token, asPhoto, video } of group) {
        await stageFile(file, token, scope.slot);
        files.push({ token, name: file.name || "Файл", size: file.size, asPhoto, video });
      }
      groups.push({ caption: groups.length === 0 ? caption : "", files });
    }
    return submit(scope, replyTo, groups.length === 1 ? { kind: "files", ...groups[0] } : { kind: "fileGroups", groups }, generation);
  },
  voice: async (scope: Scope, replyTo: number | null, recording: Blob) => {
    const generation = await invoke<string>("outgoing_staging_generation", { slot: scope.slot, peerId: scope.peerId });
    const token = `voice-${crypto.randomUUID()}`;
    await stageFile(recording, token, scope.slot);
    return submit(scope, replyTo, { kind: "voice", token, size: recording.size }, generation);
  },
};
