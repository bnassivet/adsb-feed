import { describe, it, expect } from "vitest";
import { trackKeyOfPick, isClick, CLICK_TOLERANCE_PX, tooltipOfPick, isSecondaryPress } from "../pointer";
import { TRACK_LAYER_PREFIX } from "../layers/tracks";
import { AIRCRAFT_LAYER_ID } from "../layers/aircraft";

describe("trackKeyOfPick", () => {
  it("reads the track key off a track path or an aircraft", () => {
    expect(trackKeyOfPick(`${TRACK_LAYER_PREFIX}history`, { key: "A#1" })).toBe("A#1");
    expect(trackKeyOfPick(AIRCRAFT_LAYER_ID, { key: "B" })).toBe("B");
  });

  it("is null for anything else: dots, the ring, the ground", () => {
    expect(trackKeyOfPick("live-hot", { key: "A" })).toBeNull();
    expect(trackKeyOfPick(`${AIRCRAFT_LAYER_ID}-ring`, { key: "A" })).toBeNull();
    expect(trackKeyOfPick(undefined, undefined)).toBeNull();
    expect(trackKeyOfPick(AIRCRAFT_LAYER_ID, null)).toBeNull();
  });
});

// Right-drag rotates and tilts the map; only a press released where it
// started is a click (and opens a context menu).
describe("isClick", () => {
  it("is a click when the pointer barely moved", () => {
    expect(isClick({ x: 10, y: 10 }, { x: 12, y: 11 })).toBe(true);
  });
  it("is a drag beyond the tolerance", () => {
    expect(isClick({ x: 10, y: 10 }, { x: 10 + CLICK_TOLERANCE_PX + 1, y: 10 })).toBe(false);
  });
  it("is no click without a press", () => {
    expect(isClick(null, { x: 0, y: 0 })).toBe(false);
  });
});

describe("tooltipOfPick", () => {
  it("is the HTML a picked datum carries, or null", () => {
    expect(tooltipOfPick({ tooltip: "<b>x</b>" })).toBe("<b>x</b>");
    expect(tooltipOfPick({ key: "A" })).toBeNull();
    expect(tooltipOfPick(null)).toBeNull();
  });
});

// On a Mac, Ctrl + click is the right click: a LEFT press with ctrlKey. MapLibre
// also rotates and tilts on Ctrl + left drag, so the menu opens only when the
// press is released in place (isClick), as for the right button.
describe("isSecondaryPress", () => {
  it("is the right button anywhere", () => {
    expect(isSecondaryPress({ button: 2, ctrlKey: false }, false)).toBe(true);
    expect(isSecondaryPress({ button: 2, ctrlKey: false }, true)).toBe(true);
  });

  it("is Ctrl + left button on a Mac only", () => {
    expect(isSecondaryPress({ button: 0, ctrlKey: true }, true)).toBe(true);
    expect(isSecondaryPress({ button: 0, ctrlKey: true }, false)).toBe(false);
  });

  it("is not a plain left press", () => {
    expect(isSecondaryPress({ button: 0, ctrlKey: false }, true)).toBe(false);
  });
});
