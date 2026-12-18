/** Horizontal geometry of Main's grid, in CSS pixels. The stored requests
 * stay untouched when a window, a forum or a second chat limits the room. */
export const COMPACT_W = 76;
export const MAX_W = 1200;
export const MIN_CHAT_W = 320;
export const MIN_SPLIT_WINDOW = 920;
export const INFO_MIN_W = 300;
export const INFO_MAX_W = 760;
const MAX_SIDEBAR_SHARE = 0.75;
export const SPLIT_GRIP_W = 6;

interface PaneRequest {
  width: number;
  sidebar: number;
  minimumSidebar: number;
  snap: number;
  forum: boolean;
  infoWidth: number | null;
  split: boolean;
}

export function paneLayout({ width, sidebar, minimumSidebar, snap, forum, infoWidth, split }: PaneRequest) {
  const splitVisible = split && width >= MIN_SPLIT_WINDOW;
  const minStage = splitVisible ? 2 * MIN_CHAT_W + SPLIT_GRIP_W : MIN_CHAT_W;
  const minDock = infoWidth === null ? 0 : INFO_MIN_W;
  // .layout.floating has two 8px insets, a gap per column and a 1px stage border.
  const frame = width >= 680 ? 16 + (infoWidth === null ? 8 : 16) + 2 : 0;
  const expandedRoom = width - frame - minDock;
  const sidebarCap = Math.min(
    MAX_W,
    expandedRoom - minStage,
    Math.max(460, Math.floor(expandedRoom * MAX_SIDEBAR_SHARE)),
  );
  const compact = sidebar < snap || sidebarCap < minimumSidebar;
  const sidebarW = compact ? COMPACT_W : Math.min(sidebarCap, Math.max(minimumSidebar, sidebar));
  const floating = !compact && width >= 680;
  const room = width - (floating ? frame : 0);
  const renderedSidebarW = forum
    ? Math.min(
        Math.max(sidebarW, Math.min(230, Math.round(width * 0.34))),
        Math.max(COMPACT_W, room - minDock - minStage),
      )
    : sidebarW;
  const maxDockW = Math.max(INFO_MIN_W, Math.min(INFO_MAX_W, room - renderedSidebarW - minStage));
  const effectiveDockW = infoWidth === null ? 0 : Math.max(INFO_MIN_W, Math.min(maxDockW, infoWidth));
  const stageWidth = Math.max(0, room - renderedSidebarW - effectiveDockW);
  const maxSplitW = Math.max(MIN_CHAT_W, stageWidth - MIN_CHAT_W - SPLIT_GRIP_W);
  return { sidebarCap, sidebarW, compact, floating, renderedSidebarW, maxDockW, effectiveDockW, splitVisible, maxSplitW };
}
