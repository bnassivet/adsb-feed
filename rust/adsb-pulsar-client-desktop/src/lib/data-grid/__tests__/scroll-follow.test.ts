import { describe, it, expect } from "vitest";
import { anchorAt, countNew, edgeOf, restoreScrollTop } from "../scroll-follow";

describe("edgeOf", () => {
  it("is top at the start, bottom at the end, null in between", () => {
    expect(edgeOf(0, 1000, 200)).toBe("top");
    expect(edgeOf(800, 1000, 200)).toBe("bottom");
    expect(edgeOf(400, 1000, 200)).toBeNull();
  });

  it("allows a couple of pixels either side (fractional scroll positions)", () => {
    expect(edgeOf(1.5, 1000, 200)).toBe("top");
    expect(edgeOf(798.6, 1000, 200)).toBe("bottom");
    expect(edgeOf(3, 1000, 200)).toBeNull();
  });

  it("is top when everything fits", () => {
    expect(edgeOf(0, 150, 200)).toBe("top");
  });
});

describe("anchorAt", () => {
  const tops = [0, 24, 48, 72, 96];
  const heights = [24, 24, 24, 24, 24];

  it("is the first row still showing below the scroll position, with its offset", () => {
    expect(anchorAt(["a", "b", "c", "d", "e"], tops, heights, 30)).toEqual({ key: "b", offset: -6 });
    expect(anchorAt(["a", "b", "c", "d", "e"], tops, heights, 48)).toEqual({ key: "c", offset: 0 });
  });

  it("skips rows without a key (group headers)", () => {
    expect(anchorAt([null, "b", "c", "d", "e"], tops, heights, 0)).toEqual({ key: "b", offset: 24 });
  });

  it("is null when no row is showing", () => {
    expect(anchorAt([], [], [], 0)).toBeNull();
  });
});

describe("restoreScrollTop", () => {
  it("goes to 0 when stuck at the top, to the end when stuck at the bottom", () => {
    expect(restoreScrollTop({ stuck: "top", anchorTop: 500, anchorOffset: 0, maxScrollTop: 900, current: 300 })).toBe(0);
    expect(restoreScrollTop({ stuck: "bottom", anchorTop: 500, anchorOffset: 0, maxScrollTop: 900, current: 300 })).toBe(900);
  });

  it("keeps the anchor row where it was on screen while held", () => {
    expect(restoreScrollTop({ stuck: null, anchorTop: 548, anchorOffset: -6, maxScrollTop: 900, current: 30 })).toBe(554);
  });

  it("clamps to the scrollable range", () => {
    expect(restoreScrollTop({ stuck: null, anchorTop: 2000, anchorOffset: 0, maxScrollTop: 900, current: 30 })).toBe(900);
    expect(restoreScrollTop({ stuck: null, anchorTop: 0, anchorOffset: 50, maxScrollTop: 900, current: 30 })).toBe(0);
  });

  it("stays put when the anchor row is gone", () => {
    expect(restoreScrollTop({ stuck: null, anchorTop: null, anchorOffset: 0, maxScrollTop: 900, current: 300 })).toBe(300);
  });
});

describe("countNew", () => {
  it("counts the keys not seen when the hold began", () => {
    expect(countNew(["x", "a", "y", "b"], new Set(["a", "b", "c"]))).toBe(2);
    expect(countNew([], new Set(["a"]))).toBe(0);
  });
});
