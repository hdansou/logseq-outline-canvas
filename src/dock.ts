/**
 * Docking beside other plugins on the window's right edge (shared with Planner's src/ui/dock-neighbours.ts: keep the
 * two contracts equal).
 *
 * Logseq has no dock slot for plugins, so two that pin a frame to `right: 0` cover each other, and the host margin each
 * reserves is not the sum. The contract: a plugin that docks puts DOCK_SEQ_ATTR on its own container, a number one
 * above every stamp on the page, and removes it when it stops docking. It sits left of every visible frame stamped lower
 * or not stamped at all (a plugin that does not know the contract) and ignores higher ones: whoever docked first keeps
 * the edge. Its host margin is its offset plus its width, under a rule with one `:root` more for every frame before it, so
 * the innermost plugin's (widest) rule wins on the shared `#app-container-wrapper`.
 */
export const DOCK_SEQ_ATTR = "data-dock-seq";

export interface DockFrame {
  pid: string;
  visible: boolean;
  /** The stamp, null when the plugin does not know the contract. */
  seq: number | null;
  left: number;
  right: number;
}

/** The next place in the dock order: one above every stamp on the page. */
export const nextSeq = (frames: DockFrame[]): number => Math.max(0, ...frames.map((f) => f.seq ?? 0)) + 1;

/** The visible frames of other plugins that `ownPid` yields to. */
export function framesBefore(frames: DockFrame[], ownPid: string): DockFrame[] {
  const mine = frames.find((f) => f.pid === ownPid)?.seq ?? null;
  return frames.filter((f) => f.pid !== ownPid && f.visible && (mine === null || (f.seq ?? -1) < mine));
}

const EDGE_SLACK_PX = 2;

/** How far in from the right edge the widest frame touching it reaches; full-screen and floating frames do not count. */
export function neighbourOffset(rects: { left: number; right: number }[], viewport: number): number {
  let offset = 0;
  for (const r of rects) {
    if (r.right < viewport - EDGE_SLACK_PX || r.left <= 0 || r.left >= viewport - EDGE_SLACK_PX) continue;
    offset = Math.max(offset, Math.round(viewport - r.left));
  }
  return offset;
}

/** The selector prefix of the host margin rule: `rank` = how many frames are docked before this one. */
export const dockRulePrefix = (rank: number): string => ":root".repeat(rank + 1);
