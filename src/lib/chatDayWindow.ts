import type { Message } from "./ipc";

type Page = { messages: Message[]; nextBeforeId: number | null };

/** Telegram history is newest first and beforeId is exclusive. Probe the
 * adjacent page first, then halve the unsearched ID range. Only the matching
 * page may enter the timeline. Topic IDs can be sparse within a supergroup. */
export async function chatDayWindow(
  start: number,
  upper: number,
  load: (beforeId: number) => Promise<Page>,
  isCurrent: () => boolean,
): Promise<Message[]> {
  let lower = 1;
  let before = upper;
  let found: Message[] = [];
  while (lower < upper && isCurrent()) {
    const { messages, nextBeforeId } = await load(before);
    if (!isCurrent()) return [];
    const newest = messages[0];
    if (!newest || newest.date < start) {
      // This probe predates the day. The message at 'before' itself is still untested.
      lower = before;
    } else {
      // Keep this page while looking for an earlier result on the same day.
      found = messages;
      if (messages[messages.length - 1].date < start || nextBeforeId === null || nextBeforeId >= before) break;
      upper = nextBeforeId;
    }
    before = lower + Math.ceil((upper - lower) / 2);
  }
  return found;
}
