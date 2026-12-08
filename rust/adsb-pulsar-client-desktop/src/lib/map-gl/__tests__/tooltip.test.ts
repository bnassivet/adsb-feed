import { describe, it, expect } from "vitest";
import { tooltipSide, TOOLTIP_OFFSET_PX, tooltipStyle } from "../tooltip";

// Leaflet's "auto" direction: right of the point in the left half of the map,
// left of it in the right half, so the box never runs off the near edge.
describe("tooltipSide", () => {
  it("opens to the right in the left half", () => {
    expect(tooltipSide(100, 1000)).toBe("right");
  });
  it("opens to the left in the right half", () => {
    expect(tooltipSide(800, 1000)).toBe("left");
  });
  it("opens to the right exactly at the middle", () => {
    expect(tooltipSide(500, 1000)).toBe("right");
  });
});

describe("tooltipStyle", () => {
  it("sits beside the point, vertically centred on it", () => {
    expect(tooltipStyle({ x: 100, y: 50 }, 1000)).toEqual({
      left: 100 + TOOLTIP_OFFSET_PX,
      top: 50,
      transform: "translateY(-50%)",
    });
    expect(tooltipStyle({ x: 900, y: 50 }, 1000)).toEqual({
      left: 900 - TOOLTIP_OFFSET_PX,
      top: 50,
      transform: "translate(-100%, -50%)",
    });
  });
});
