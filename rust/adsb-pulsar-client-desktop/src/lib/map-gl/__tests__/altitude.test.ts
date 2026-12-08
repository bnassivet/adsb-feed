import { describe, it, expect } from "vitest";
import {
  altitudeScale,
  altitudeMatrix,
  FULL_ALTITUDE_PITCH,
  altitudeFactor,
  clampExaggeration,
  DEFAULT_EXAGGERATION,
  MAX_EXAGGERATION,
} from "../altitude";

// A flat map must match Leaflet exactly: deck.gl's camera is perspective, so a
// point at altitude would otherwise drift outward from the screen centre even
// at pitch 0. Altitude grows with the pitch instead, reaching true height once
// the map is tilted enough for height to be read.
describe("altitudeScale", () => {
  it("is 0 on a flat map", () => {
    expect(altitudeScale(0)).toBe(0);
  });

  it("is 1 from FULL_ALTITUDE_PITCH on", () => {
    expect(altitudeScale(FULL_ALTITUDE_PITCH)).toBe(1);
    expect(altitudeScale(85)).toBe(1);
  });

  it("grows steadily in between", () => {
    const a = altitudeScale(FULL_ALTITUDE_PITCH / 4);
    const b = altitudeScale(FULL_ALTITUDE_PITCH / 2);
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    expect(b).toBeLessThan(1);
  });

  it("treats a negative or missing pitch as flat", () => {
    expect(altitudeScale(-3)).toBe(0);
    expect(altitudeScale(Number.NaN)).toBe(0);
  });
});

describe("altitudeMatrix", () => {
  it("scales z only", () => {
    expect(Array.from(altitudeMatrix(0.5))).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1]);
  });

  it("returns the same matrix for the same scale, so deck.gl sees no prop change", () => {
    expect(altitudeMatrix(0.25)).toBe(altitudeMatrix(0.25));
  });
});

// True height is ~26 px for an airliner at the default zoom (a pixel is ~400 m
// there), so altitude is exaggerated, and by one factor for every layer.
describe("altitudeFactor", () => {
  it("multiplies the pitch scale by the exaggeration", () => {
    expect(altitudeFactor(FULL_ALTITUDE_PITCH, 5)).toBe(5);
    expect(altitudeFactor(FULL_ALTITUDE_PITCH / 2, 4)).toBeCloseTo(2);
  });

  it("stays 0 on a flat map whatever the exaggeration", () => {
    expect(altitudeFactor(0, 10)).toBe(0);
  });

  it("clamps the exaggeration to 1..MAX", () => {
    expect(altitudeFactor(FULL_ALTITUDE_PITCH, 0.2)).toBe(1);
    expect(altitudeFactor(FULL_ALTITUDE_PITCH, 99)).toBe(MAX_EXAGGERATION);
  });
});

describe("clampExaggeration", () => {
  it("falls back to the default on a stored value that is not a number", () => {
    expect(clampExaggeration(Number.NaN)).toBe(DEFAULT_EXAGGERATION);
    expect(clampExaggeration("x" as unknown as number)).toBe(DEFAULT_EXAGGERATION);
  });

  it("defaults to x5", () => {
    expect(DEFAULT_EXAGGERATION).toBe(5);
  });
});
