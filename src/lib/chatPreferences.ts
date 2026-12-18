import { SvelteMap } from "svelte/reactivity";
import { accountJobIsCurrent, api, describeError, startAccountJob, type AppSettings } from "./ipc";
import { showToast } from "./notify.svelte";

type Preference = "translate" | "spoiler";
type Pending = { enabled: boolean; result: Promise<AppSettings | null> };

/** Owned by the account view. Message panes can be replaced during an IPC write. */
export function createChatPreferences(
  live: (slot: string) => boolean,
  accept: (snapshot: AppSettings) => void,
  visible: (peer: number) => boolean,
) {
  const writes = new SvelteMap<string, Pending>();
  function pending(kind: Preference, slot: string, peer: number) {
    return writes.get(`${kind}:${slot}:${peer}`)?.enabled;
  }

  // Hide immediately. Even a quick undo must wait for confirmation before
  // exposing the text in previews, search results, or keyword notifications.
  function covered(slot: string, saved: readonly number[]) {
    const peers = new Set(saved);
    const prefix = `spoiler:${slot}:`;
    for (const key of writes.keys()) {
      if (key.startsWith(prefix)) peers.add(Number(key.slice(prefix.length)));
    }
    return peers;
  }

  async function set(kind: Preference, slot: string, peer: number, enabled: boolean) {
    const job = startAccountJob(slot);
    const current = () => live(slot) && accountJobIsCurrent(job);
    if (!current()) return;
    const key = `${kind}:${slot}:${peer}`;
    const previous = writes.get(key);
    const write = async () => {
      if (!current()) return null;
      return kind === "translate"
        ? api.toggleChatAutoTranslate(peer, enabled, slot)
        : api.toggleSpoilerChat(slot, peer, enabled);
    };
    const result = previous ? previous.result.then(write, write) : write();
    writes.set(key, { enabled, result });
    const latest = () => writes.get(key)?.result === result;
    try {
      const saved = await result;
      if (!saved || !current()) return;
      accept(saved);
      if (kind === "translate" && latest() && visible(peer)) {
        showToast(enabled ? "Автоперевод чата включён" : "Автоперевод чата выключен");
      }
    } catch (error) {
      if (current() && latest()) showToast(describeError(error), "error");
    } finally {
      if (latest()) writes.delete(key);
    }
  }
  return { set, pending, covered };
}
