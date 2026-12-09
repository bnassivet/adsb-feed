import { describe, expect, it } from "vitest";
import type { WeatherGrid } from "../weather";
import type { WindField } from "../wind-particles";
import {
  FIELD_RAMP_KT,
  mercatorRowLatitudes,
  rasterizeWindField,
  windSpeedColor,
  WIND_SPEED_RAMP,
} from "../wind-field-raster";

/** A field from per-point speeds, all blowing east (u = speed, v = 0). */
function eastward(grid: WeatherGrid, speeds: number[]): WindField {
  return { grid, u: Float64Array.from(speeds), v: new Float64Array(speeds.length) };
}

const grid3: WeatherGrid = { lat0: 44, lon0: -4, dlat: 1, dlon: 1, nlat: 3, nlon: 3 };

function pixel(r: { width: number; data: Uint8ClampedArray }, x: number, y: number): number[] {
  const i = 4 * (y * r.width + x);
  return Array.from(r.data.slice(i, i + 4));
}

describe("windSpeedColor", () => {
  it("hits each stop exactly at its speed", () => {
    for (const stop of WIND_SPEED_RAMP) {
      expect(windSpeedColor(stop.kt)).toEqual([...stop.rgb, 255]);
    }
  });

  it("runs from calm to the jet, one stop per 20 kt", () => {
    expect(FIELD_RAMP_KT).toEqual([0, 20, 40, 60, 80, 100, 120]);
  });

  it("blends halfway between two stops", () => {
    const [a, b] = WIND_SPEED_RAMP;
    const mid = windSpeedColor((a.kt + b.kt) / 2);
    // Rounded to a byte: within one of the exact midpoint.
    for (let k = 0; k < 3; k++) expect(Math.abs(mid[k] - (a.rgb[k] + b.rgb[k]) / 2)).toBeLessThanOrEqual(1);
  });

  it("is clamped below calm and above the last stop", () => {
    const last = WIND_SPEED_RAMP[WIND_SPEED_RAMP.length - 1];
    expect(windSpeedColor(200)).toEqual([...last.rgb, 255]);
    expect(windSpeedColor(-5)).toEqual([...WIND_SPEED_RAMP[0].rgb, 255]);
  });
});

describe("mercatorRowLatitudes", () => {
  it("runs north to south, ends on the bounds, evenly spaced in Mercator y", () => {
    const lats = mercatorRowLatitudes(40, 60, 21);
    expect(lats[0]).toBeCloseTo(60, 9);
    expect(lats[20]).toBeCloseTo(40, 9);
    const y = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
    const step = y(lats[0]) - y(lats[1]);
    for (let i = 1; i < 20; i++) expect(y(lats[i]) - y(lats[i + 1])).toBeCloseTo(step, 9);
  });

  it("is not evenly spaced in latitude: the middle row is north of the mean", () => {
    const lats = mercatorRowLatitudes(40, 60, 21);
    expect(lats[10]).toBeGreaterThan(50.3);
  });
});

describe("rasterizeWindField", () => {
  const speeds = [0, 20, 40, 20, 40, 60, 40, 60, 120];
  const r = rasterizeWindField(eastward(grid3, speeds), { upsample: 4 })!;

  it("upsamples (n - 1) * k + 1 pixels per axis", () => {
    expect(r.width).toBe(9);
    expect(r.height).toBe(9);
    expect(r.data).toHaveLength(9 * 9 * 4);
  });

  it("covers the grid from first to last sample", () => {
    expect(r.bounds).toEqual({ south: 44, west: -4, north: 46, east: -2 });
  });

  it("gives the north and south rows the samples' colours at multiples of k", () => {
    // Image row 0 is the north edge: grid row 2.
    for (let col = 0; col < 3; col++) {
      expect(pixel(r, col * 4, 0)).toEqual(windSpeedColor(speeds[2 * 3 + col]));
      expect(pixel(r, col * 4, 8)).toEqual(windSpeedColor(speeds[col]));
    }
  });

  it("never overshoots the neighbouring samples (no ringing)", () => {
    // A step: 0 kt on the west column, 100 kt elsewhere. Catmull-Rom alone
    // would dip below 0 / rise above 100 next to the edge.
    const step = eastward(grid3, [0, 100, 100, 0, 100, 100, 0, 100, 100]);
    const out = rasterizeWindField(step, { upsample: 8, speedOut: true })!;
    for (const s of out.speedKt!) {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(100 + 1e-9);
    }
  });

  it("interpolates the vector, so opposite winds cancel between them", () => {
    // East at 40 kt on the west column, west at 40 kt on the east column.
    const g: WeatherGrid = { lat0: 0, lon0: 0, dlat: 1, dlon: 1, nlat: 2, nlon: 2 };
    const f: WindField = { grid: g, u: Float64Array.from([40, -40, 40, -40]), v: new Float64Array(4) };
    const out = rasterizeWindField(f, { upsample: 2, speedOut: true })!;
    expect(out.speedKt![1]).toBeCloseTo(0, 6);
  });

  it("leaves a cell with a missing corner transparent", () => {
    const holed = eastward(grid3, [10, 10, 10, 10, 10, NaN, 10, 10, 10]);
    const out = rasterizeWindField(holed, { upsample: 4 })!;
    // Grid point (row 1, col 2) is missing: every cell touching it is empty,
    // the far corner (south-west cell) is drawn.
    expect(pixel(out, 6, 2)[3]).toBe(0); // north-east cell
    expect(pixel(out, 6, 6)[3]).toBe(0); // south-east cell
    expect(pixel(out, 1, 7)[3]).toBe(255); // south-west cell
  });

  it("is null for a grid with fewer than two points per axis", () => {
    const g: WeatherGrid = { lat0: 0, lon0: 0, dlat: 1, dlon: 1, nlat: 1, nlon: 3 };
    expect(rasterizeWindField(eastward(g, [1, 2, 3]))).toBeNull();
  });
});
