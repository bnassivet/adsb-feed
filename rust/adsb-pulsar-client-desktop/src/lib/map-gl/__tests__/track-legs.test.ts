import { describe, it, expect } from "vitest";
import { DEFAULT_TRACK_LEGS, MIN_LEG_OPACITY, normalizeTrackLegs } from "../track-legs";

describe("normalizeTrackLegs", () => {
  it("defaults to faint lines, so legs no longer hide the map", () => {
    expect(normalizeTrackLegs(undefined)).toEqual(DEFAULT_TRACK_LEGS);
    expect(DEFAULT_TRACK_LEGS).toEqual({ enabled: true, opacity: 0.3, style: "lines", groundTrack: false, includeOpenSky: false, color: "altitude" });
  });

  it("fills the fields a partial stored value lacks", () => {
    expect(normalizeTrackLegs({ style: "markers" })).toEqual({ ...DEFAULT_TRACK_LEGS, style: "markers" });
    expect(normalizeTrackLegs({ enabled: false })).toEqual({ ...DEFAULT_TRACK_LEGS, enabled: false });
  });

  it("clamps the opacity, so a leg never vanishes while 'on' and never exceeds full", () => {
    expect(normalizeTrackLegs({ opacity: 0 }).opacity).toBe(MIN_LEG_OPACITY);
    expect(normalizeTrackLegs({ opacity: 7 }).opacity).toBe(1);
    expect(normalizeTrackLegs({ opacity: 0.5 }).opacity).toBe(0.5);
    expect(normalizeTrackLegs({ opacity: "x" }).opacity).toBe(DEFAULT_TRACK_LEGS.opacity);
    expect(normalizeTrackLegs({ opacity: NaN }).opacity).toBe(DEFAULT_TRACK_LEGS.opacity);
  });

  it("rejects an unknown style and a non-boolean switch", () => {
    expect(normalizeTrackLegs({ style: "curtain" }).style).toBe("lines");
    expect(normalizeTrackLegs({ enabled: "no" }).enabled).toBe(true);
    expect(normalizeTrackLegs({ groundTrack: "yes" }).groundTrack).toBe(false);
    expect(normalizeTrackLegs({ groundTrack: true }).groundTrack).toBe(true);
    expect(normalizeTrackLegs({ includeOpenSky: 1 }).includeOpenSky).toBe(false);
    expect(normalizeTrackLegs({ includeOpenSky: true }).includeOpenSky).toBe(true);
    expect(normalizeTrackLegs({ color: "shade" }).color).toBe("shade");
    expect(normalizeTrackLegs({ color: "pink" }).color).toBe("altitude");
  });

  it("survives anything local storage can hold", () => {
    for (const v of [null, 42, "lines", [], true]) expect(normalizeTrackLegs(v)).toEqual(DEFAULT_TRACK_LEGS);
  });
});
