/**
 * The wind speed field as an image: one level of a snapshot, upsampled and
 * coloured, for a deck.gl `BitmapLayer` under the wind particles (the Windy
 * look: colour carries the speed, the particles the flow).
 *
 * Pure and allocation-heavy by design: built once per snapshot and level,
 * never per frame.
 *
 * - **u/v, not speed, is interpolated.** It matches what the particles sample
 *   (`sampleWind`), and two opposite winds meeting give the calm between them
 *   that speed interpolation would hide.
 * - **Catmull-Rom, clamped.** An 11 x 17 grid drawn bilinearly shows its cells
 *   as diamonds. The cubic is clamped to the cell's corner values so a sharp
 *   step cannot ring past them.
 * - **Rows are evenly spaced in Web Mercator y.** `BitmapLayer` stretches the
 *   texture linearly on the map, which is Mercator: rows spaced evenly in
 *   latitude would drift by several percent across ten degrees.
 */
import type { GeoBounds, WindField } from "./wind-particles";
import { fieldBounds } from "./wind-particles";

export interface RampStop {
  kt: number;
  rgb: [number, number, number];
}

/**
 * Speed colours, calm to jet. The same hues as the particle buckets (blue,
 * yellow, orange, red), with a purple top for jet cores, as Windy shows them.
 * Shared by the field and its legend.
 */
export const WIND_SPEED_RAMP: readonly RampStop[] = [
  { kt: 0, rgb: [59, 76, 192] },
  { kt: 20, rgb: [56, 152, 220] },
  { kt: 40, rgb: [64, 190, 160] },
  { kt: 60, rgb: [234, 200, 40] },
  { kt: 80, rgb: [245, 140, 50] },
  { kt: 100, rgb: [225, 60, 70] },
  { kt: 120, rgb: [150, 40, 120] },
];

export const FIELD_RAMP_KT = WIND_SPEED_RAMP.map((s) => s.kt);

/** Pixels per grid step along each axis. */
export const FIELD_UPSAMPLE = 8;

/** Opaque RGBA for a speed, linear between stops, clamped at both ends. */
export function windSpeedColor(kt: number): [number, number, number, number] {
  const ramp = WIND_SPEED_RAMP;
  if (!(kt > ramp[0].kt)) return [...ramp[0].rgb, 255];
  for (let i = 1; i < ramp.length; i++) {
    const b = ramp[i];
    if (kt <= b.kt) {
      const a = ramp[i - 1];
      const t = (kt - a.kt) / (b.kt - a.kt);
      return [
        Math.round(a.rgb[0] + (b.rgb[0] - a.rgb[0]) * t),
        Math.round(a.rgb[1] + (b.rgb[1] - a.rgb[1]) * t),
        Math.round(a.rgb[2] + (b.rgb[2] - a.rgb[2]) * t),
        255,
      ];
    }
  }
  return [...ramp[ramp.length - 1].rgb, 255];
}

const DEG = Math.PI / 180;
const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * DEG) / 2));
const invMercY = (y: number) => (2 * Math.atan(Math.exp(y)) - Math.PI / 2) / DEG;

/** `rows` latitudes from north to south, evenly spaced in Mercator y. */
export function mercatorRowLatitudes(south: number, north: number, rows: number): Float64Array {
  const y0 = mercY(north);
  const y1 = mercY(south);
  const out = new Float64Array(rows);
  for (let i = 0; i < rows; i++) out[i] = rows === 1 ? north : invMercY(y0 + ((y1 - y0) * i) / (rows - 1));
  out[0] = north;
  out[rows - 1] = south;
  return out;
}

export interface WindFieldRaster {
  width: number;
  height: number;
  /** RGBA, row 0 at the north edge. */
  data: Uint8ClampedArray;
  /** The area the image covers, first grid sample to last. */
  bounds: GeoBounds;
  /** Speed per pixel, kt (NaN where transparent); only with `speedOut`. */
  speedKt?: Float64Array;
}

export interface RasterOptions {
  upsample?: number;
  /** Also return the interpolated speeds (for tests and probes). */
  speedOut?: boolean;
}

/** Catmull-Rom through p1..p2 at t, from four neighbours. */
function cubic(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}

/**
 * One component at fractional grid position (r, c): bicubic over the 4 x 4
 * stencil, clamped to the cell's corners; bilinear where the stencil reaches a
 * missing value; NaN when a corner itself is missing.
 */
function sampleComponent(a: Float64Array, nlat: number, nlon: number, r: number, c: number): number {
  const r0 = Math.min(Math.floor(r), nlat - 2);
  const c0 = Math.min(Math.floor(c), nlon - 2);
  const fr = r - r0;
  const fc = c - c0;
  const at = (rr: number, cc: number) =>
    a[Math.min(Math.max(rr, 0), nlat - 1) * nlon + Math.min(Math.max(cc, 0), nlon - 1)];

  const q00 = at(r0, c0), q01 = at(r0, c0 + 1), q10 = at(r0 + 1, c0), q11 = at(r0 + 1, c0 + 1);
  if (Number.isNaN(q00 + q01 + q10 + q11)) return NaN;

  const rows = [0, 0, 0, 0];
  let complete = true;
  for (let k = 0; k < 4 && complete; k++) {
    const rr = r0 - 1 + k;
    const v = cubic(at(rr, c0 - 1), at(rr, c0), at(rr, c0 + 1), at(rr, c0 + 2), fc);
    if (Number.isNaN(v)) complete = false;
    rows[k] = v;
  }
  const lo = Math.min(q00, q01, q10, q11);
  const hi = Math.max(q00, q01, q10, q11);
  if (complete) {
    const v = cubic(rows[0], rows[1], rows[2], rows[3], fr);
    if (!Number.isNaN(v)) return Math.min(hi, Math.max(lo, v));
  }
  return (q00 * (1 - fc) + q01 * fc) * (1 - fr) + (q10 * (1 - fc) + q11 * fc) * fr;
}

/** The field's speed as an image over its grid, or null for a degenerate grid. */
export function rasterizeWindField(field: WindField, opts: RasterOptions = {}): WindFieldRaster | null {
  const { nlat, nlon, lat0, dlat } = field.grid;
  if (nlat < 2 || nlon < 2) return null;
  const k = Math.max(1, Math.round(opts.upsample ?? FIELD_UPSAMPLE));
  const width = (nlon - 1) * k + 1;
  const height = (nlat - 1) * k + 1;
  const bounds = fieldBounds(field.grid);
  const lats = mercatorRowLatitudes(bounds.south, bounds.north, height);
  const data = new Uint8ClampedArray(width * height * 4);
  const speeds = opts.speedOut ? new Float64Array(width * height) : undefined;

  for (let y = 0; y < height; y++) {
    const r = Math.min(Math.max((lats[y] - lat0) / dlat, 0), nlat - 1);
    for (let x = 0; x < width; x++) {
      const c = x / k;
      const u = sampleComponent(field.u, nlat, nlon, r, c);
      const v = sampleComponent(field.v, nlat, nlon, r, c);
      const p = y * width + x;
      if (Number.isNaN(u) || Number.isNaN(v)) {
        if (speeds) speeds[p] = NaN;
        continue; // transparent
      }
      const s = Math.hypot(u, v);
      if (speeds) speeds[p] = s;
      const rgba = windSpeedColor(s);
      data[4 * p] = rgba[0];
      data[4 * p + 1] = rgba[1];
      data[4 * p + 2] = rgba[2];
      data[4 * p + 3] = rgba[3];
    }
  }
  return { width, height, data, bounds, ...(speeds && { speedKt: speeds }) };
}
