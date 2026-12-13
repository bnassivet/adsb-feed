import { describe, it, expect } from "vitest";
import {
  DEFAULT_TRACK_INTENSITY,
  emphasisPlan,
  sanitizeTrackIntensity,
  toLayerOpacity,
  type TrackIntensity,
} from "../track-intensity";
import { FOCUS_DIM, FOCUS_DIM_HISTORY } from "../map-gl/focus-dim";

describe("toLayerOpacity", () => {
  it("undoes deck.gl's gamma, so the slider reads linearly", () => {
    expect(toLayerOpacity(1)).toBe(1);
    expect(toLayerOpacity(0)).toBe(0);
    // deck.gl draws opacity^(1/2.2): the result looks like the slider value.
    expect(Math.pow(toLayerOpacity(0.5), 1 / 2.2)).toBeCloseTo(0.5, 6);
  });

  it("clamps out-of-range values", () => {
    expect(toLayerOpacity(2)).toBe(1);
    expect(toLayerOpacity(-1)).toBe(0);
  });
});

describe("DEFAULT_TRACK_INTENSITY", () => {
  it("is today's look: selection untouched, focus at FOCUS_DIM", () => {
    expect(DEFAULT_TRACK_INTENSITY.selected).toBe(1);
    expect(DEFAULT_TRACK_INTENSITY.unselected).toBe(1);
    expect(DEFAULT_TRACK_INTENSITY.focused).toBe(1);
    expect(toLayerOpacity(DEFAULT_TRACK_INTENSITY.unfocused)).toBeCloseTo(FOCUS_DIM, 6);
  });
});

describe("sanitizeTrackIntensity", () => {
  it("keeps valid values and replaces missing or bad ones by the default", () => {
    expect(sanitizeTrackIntensity({ selected: 0.4, unselected: "x", focused: 2 })).toEqual({
      ...DEFAULT_TRACK_INTENSITY,
      selected: 0.4,
    });
    expect(sanitizeTrackIntensity(null)).toEqual(DEFAULT_TRACK_INTENSITY);
    expect(sanitizeTrackIntensity(42)).toEqual(DEFAULT_TRACK_INTENSITY);
  });
});

describe("emphasisPlan", () => {
  const i = (over: Partial<TrackIntensity> = {}): TrackIntensity => ({ ...DEFAULT_TRACK_INTENSITY, ...over });

  it("under Focus, uses the focus pair; history fades by today's ratio; dimmed traffic is deaf", () => {
    const p = emphasisPlan(i({ focused: 0.5, unfocused: 0.5, selected: 0.1 }), { focusing: true, selectedCount: 3 });
    expect(p).not.toBeNull();
    expect(p!.kind).toBe("focus");
    expect(p!.inOpacity).toBeCloseTo(toLayerOpacity(0.5), 9);
    expect(p!.live).toBeCloseTo(toLayerOpacity(0.5), 9);
    expect(p!.history).toBeCloseTo(toLayerOpacity(0.5) * (FOCUS_DIM_HISTORY / FOCUS_DIM), 9);
  });

  it("keeps today's Focus values at the defaults", () => {
    const p = emphasisPlan(i(), { focusing: true, selectedCount: 0 })!;
    expect(p.inOpacity).toBe(1);
    expect(p.live).toBeCloseTo(FOCUS_DIM, 6);
    expect(p.history).toBeCloseTo(FOCUS_DIM_HISTORY, 6);
  });

  it("without Focus, uses the selection pair, one factor for all traffic, which stays clickable", () => {
    const p = emphasisPlan(i({ selected: 0.8, unselected: 0.3 }), { focusing: false, selectedCount: 1 })!;
    expect(p.kind).toBe("selection");
    expect(p.inOpacity).toBeCloseTo(toLayerOpacity(0.8), 9);
    expect(p.live).toBeCloseTo(toLayerOpacity(0.3), 9);
    expect(p.history).toBe(p.live);
    expect(p.pickable).toBe(true);
  });

  it("faded to nothing, the rest is no longer clickable", () => {
    expect(emphasisPlan(i({ unselected: 0 }), { focusing: false, selectedCount: 1 })!.pickable).toBe(false);
  });

  it("is null with no selection, or with the selection pair at 100%", () => {
    expect(emphasisPlan(i({ unselected: 0.2 }), { focusing: false, selectedCount: 0 })).toBeNull();
    expect(emphasisPlan(i(), { focusing: false, selectedCount: 4 })).toBeNull();
  });
});
