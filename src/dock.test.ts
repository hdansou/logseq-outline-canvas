import { describe, expect, it } from "vitest";
import { DOCK_SEQ_ATTR, dockRulePrefix, framesBefore, neighbourOffset, nextSeq, type DockFrame } from "./dock";

const frame = (pid: string, left: number, o: Partial<DockFrame> = {}): DockFrame => ({ pid, visible: true, seq: null, left, right: 1800, ...o });

describe("the shared dock order", () => {
  it("names the attribute plugins stamp on their own container", () => {
    expect(DOCK_SEQ_ATTR).toBe("data-dock-seq");
  });

  it("the next stamp is one above every stamp on the page", () => {
    expect(nextSeq([])).toBe(1);
    expect(nextSeq([frame("a", 900, { seq: 4 }), frame("b", 1000), frame("c", 1200, { seq: 2, visible: false })])).toBe(5);
  });

  it("yields to visible frames stamped lower, and to ones that are not stamped; never to higher or hidden ones, or itself", () => {
    const frames = [
      frame("me", 1300, { seq: 5 }),
      frame("older", 1000, { seq: 2 }),
      frame("unknown", 1500),
      frame("later", 900, { seq: 9 }),
      frame("hidden", 800, { seq: 1, visible: false }),
    ];
    expect(framesBefore(frames, "me").map((f) => f.pid)).toEqual(["older", "unknown"]);
  });

  it("without its own stamp it yields to every visible frame", () => {
    expect(framesBefore([frame("me", 1300), frame("a", 1000, { seq: 3 })], "me").map((f) => f.pid)).toEqual(["a"]);
  });
});

describe("neighbourOffset", () => {
  it("is the widest frame on the right edge; floating, full-screen and empty frames do not count", () => {
    expect(neighbourOffset([], 1800)).toBe(0);
    expect(neighbourOffset([frame("a", 1400), frame("b", 1000)], 1800)).toBe(800);
    expect(neighbourOffset([{ left: 100, right: 700 }, { left: 0, right: 1800 }, { left: 1800, right: 1800 }], 1800)).toBe(0);
    expect(neighbourOffset([{ left: 1000, right: 1799 }], 1800)).toBe(800);
  });
});

describe("dockRulePrefix", () => {
  it("adds one :root for every frame docked before, so the innermost plugin's margin rule wins", () => {
    expect(dockRulePrefix(0)).toBe(":root");
    expect(dockRulePrefix(2)).toBe(":root:root:root");
  });
});
