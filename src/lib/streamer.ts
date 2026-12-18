import { getContext, setContext } from "svelte";
import { settings } from "./settings.svelte";

const STREAMER = Symbol("streamer");

/** Use a temporary number, never part of the Telegram ID. Keep it stable
 * across sorting, scrolling and split panes, and discard it with the view. */
export function createStreamerLabels() {
  const peers = new Map<number, number>();
  return (id: number) => {
    let number = peers.get(id);
    if (number === undefined) {
      number = peers.size + 1;
      peers.set(id, number);
    }
    return `Чат ${number}`;
  };
}

type ScreenMask = {
  enabled: () => boolean;
  label: (id: number) => string;
  coverPortal?: (node: HTMLElement) => () => void;
};

export function provideScreenMask(
  enabled: ScreenMask["enabled"],
  label: ScreenMask["label"],
  onCover: (open: boolean) => void,
) {
  const covered = new Set<HTMLElement>();
  // Observe only direct children of the few mounted editor portals while masked.
  // Editors can finish loading or disappear during an account or pane change.
  function coverPortal(node: HTMLElement) {
    function update() {
      if (node.childElementCount) covered.add(node);
      else covered.delete(node);
      onCover(covered.size > 0);
    }
    const observer = new MutationObserver(update);
    observer.observe(node, { childList: true });
    update();
    return () => {
      observer.disconnect();
      if (covered.delete(node)) onCover(covered.size > 0);
    };
  }
  setContext<ScreenMask>(STREAMER, { enabled, label, coverPortal });
}

export function screenMask(): ScreenMask {
  return getContext<ScreenMask>(STREAMER) ?? { enabled: () => settings.streamerMode, label: createStreamerLabels() };
}
