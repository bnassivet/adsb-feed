/**
 * Pixel work for the satellite clouds layer: what the `clouds://` protocol
 * does to EUMETSAT's images before MapLibre shows them. Pure, on plain
 * arrays, so it is tested without a canvas.
 *
 * EUMETSAT serves no values (its WCS has none of these layers), only
 * rendered PNGs, and ignores GeoServer's `interpolations` parameter. So:
 *
 * - Cloud-top height is decoded back to metres through its legend ramp
 *   (`decodeCth`), blurred in metres (`blurNormalized`) and recoloured with
 *   the aircraft's altitude colours (`cthPixels`): no ~10 km rectangles, and
 *   a blend between two cells is a real height, not a mix of two colours.
 * - Cloud cover takes *where* from the MSG cloud mask (binary, blurred into
 *   soft edges) and *how much* from MTG's 1 km infrared, whose grey is a
 *   fixed function of brightness temperature: colder is higher or thicker
 *   (`densityPixels`).
 *
 * Each tile is requested with a margin (`expandBbox`) and cropped back
 * (`cropCentre`), so the blur sees across tile edges and leaves no seams.
 */
import { altitudeToColor, type MapTheme } from "./colors";

// ── Normalised convolution ─────────────────────────────────────────────────

/** Box widths whose three passes approximate a Gaussian of this sigma. */
function boxRadii(sigma: number): number[] {
  const n = 3;
  const ideal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let lower = Math.floor(ideal);
  if (lower % 2 === 0) lower--;
  const upper = lower + 2;
  const m = Math.round((12 * sigma * sigma - n * lower * lower - 4 * n * lower - 3 * n) / (-4 * lower - 4));
  return Array.from({ length: n }, (_, i) => ((i < m ? lower : upper) - 1) / 2);
}

/**
 * One box pass along rows (`horizontal`) or columns: the mean of the samples
 * inside the image, so a known field keeps its full weight at the border.
 */
function boxPass(src: Float32Array, dst: Float32Array, w: number, h: number, r: number, horizontal: boolean): void {
  const lines = horizontal ? h : w;
  const len = horizontal ? w : h;
  const step = horizontal ? 1 : w;
  for (let line = 0; line < lines; line++) {
    const base = horizontal ? line * w : line;
    let sum = 0;
    for (let k = 0; k <= Math.min(r, len - 1); k++) sum += src[base + k * step];
    for (let i = 0; i < len; i++) {
      const count = Math.min(len - 1, i + r) - Math.max(0, i - r) + 1;
      dst[base + i * step] = sum / count;
      const add = i + r + 1;
      const drop = i - r;
      if (add < len) sum += src[base + add * step];
      if (drop >= 0) sum -= src[base + drop * step];
    }
  }
}

function gaussianish(data: Float32Array, w: number, h: number, sigma: number): Float32Array {
  let a = Float32Array.from(data);
  let b = new Float32Array(data.length);
  for (const r of boxRadii(sigma)) {
    if (r < 1) continue;
    boxPass(a, b, w, h, r, true);
    [a, b] = [b, a];
    boxPass(a, b, w, h, r, false);
    [a, b] = [b, a];
  }
  return a;
}

/**
 * Blur `values` counting only where `weights` say a value is known:
 * `value = blur(v·w) / blur(w)`. A gap is filled from its neighbours rather
 * than pulled toward zero, and `weight` (= `blur(w)`) fades at the border of
 * what is known, which is the soft edge of a cloud.
 */
export function blurNormalized(
  values: Float32Array,
  weights: Float32Array,
  w: number,
  h: number,
  sigmaPx: number,
): { value: Float32Array; weight: Float32Array } {
  if (sigmaPx < 0.5) return { value: Float32Array.from(values), weight: Float32Array.from(weights) };
  const vw = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) vw[i] = values[i] * weights[i];
  const num = gaussianish(vw, w, h, sigmaPx);
  const weight = gaussianish(weights, w, h, sigmaPx);
  const value = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) value[i] = weight[i] > 1e-6 ? num[i] / weight[i] : 0;
  return { value, weight };
}

// ── Cloud-top height ───────────────────────────────────────────────────────

/**
 * EUMETSAT's cloud-top height ramp, [metres, r, g, b], sampled every 12 px
 * from its legend (GetLegendGraphic for `msg_fes:cth`, 2026-12-10): ticks at
 * x = 148…634 for 320…16,000 m, linear.
 */
export const CTH_LEGEND_RAMP: readonly (readonly [number, number, number, number])[] = [
  [320, 0, 0, 0], [707, 26, 11, 0], [1094, 79, 35, 0], [1481, 105, 45, 5], [1869, 140, 27, 79],
  [2256, 164, 15, 133], [2643, 192, 0, 192], [3030, 122, 0, 215], [3417, 79, 0, 229], [3804, 4, 1, 253],
  [4192, 0, 25, 255], [4579, 0, 69, 255], [4966, 0, 107, 255], [5353, 0, 146, 255], [5740, 0, 190, 255],
  [6127, 0, 220, 255], [6515, 0, 248, 226], [6902, 0, 235, 177], [7289, 0, 211, 77], [7676, 5, 197, 17],
  [8063, 34, 200, 0], [8450, 77, 210, 0], [8838, 109, 219, 0], [9225, 159, 231, 0], [9612, 184, 237, 0],
  [9999, 233, 249, 0], [10386, 254, 241, 0], [10773, 254, 201, 0], [11160, 254, 158, 0], [11548, 254, 128, 0],
  [11935, 254, 77, 0], [12322, 254, 53, 0], [12709, 254, 3, 0], [13096, 233, 37, 37], [13483, 201, 88, 88],
  [13871, 172, 140, 140], [14258, 169, 169, 169], [14645, 193, 193, 193], [15032, 205, 205, 205],
  [15419, 230, 230, 230], [15806, 247, 247, 247], [16000, 255, 255, 255],
];

/** Further than this (RGB distance) from the ramp is a colour the server blended: unknown. */
export const CTH_MAX_RAMP_DISTANCE = 20;

/** The ramp at one entry per ~32 m, as decoding candidates. */
const CTH_DENSE: { m: number; r: number; g: number; b: number }[] = (() => {
  const out: { m: number; r: number; g: number; b: number }[] = [];
  for (let i = 0; i + 1 < CTH_LEGEND_RAMP.length; i++) {
    const [m0, r0, g0, b0] = CTH_LEGEND_RAMP[i];
    const [m1, r1, g1, b1] = CTH_LEGEND_RAMP[i + 1];
    const steps = Math.max(1, Math.round((m1 - m0) / 32));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      out.push({ m: m0 + (m1 - m0) * t, r: r0 + (r1 - r0) * t, g: g0 + (g1 - g0) * t, b: b0 + (b1 - b0) * t });
    }
  }
  const [m, r, g, b] = CTH_LEGEND_RAMP[CTH_LEGEND_RAMP.length - 1];
  out.push({ m, r, g, b });
  return out;
})();

/** Colour → height (or NaN), remembered: a tile has a few hundred distinct colours. */
const cthCache = new Map<number, number>();
const CTH_CACHE_LIMIT = 1 << 16;

function cthHeight(r: number, g: number, b: number): number {
  const key = (r << 16) | (g << 8) | b;
  const hit = cthCache.get(key);
  if (hit !== undefined) return hit;
  let best = Infinity;
  let m = NaN;
  for (const c of CTH_DENSE) {
    const d = (c.r - r) ** 2 + (c.g - g) ** 2 + (c.b - b) ** 2;
    if (d < best) {
      best = d;
      m = c.m;
    }
  }
  const height = best <= CTH_MAX_RAMP_DISTANCE ** 2 ? m : NaN;
  if (cthCache.size >= CTH_CACHE_LIMIT) cthCache.clear();
  cthCache.set(key, height);
  return height;
}

/** Heights (m MSL) and whether each is known; transparent or off-ramp pixels are not. */
export function decodeCth(rgba: Uint8ClampedArray): { heightsM: Float32Array; weights: Float32Array } {
  const n = rgba.length / 4;
  const heightsM = new Float32Array(n);
  const weights = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (rgba[i * 4 + 3] === 0) continue;
    const m = cthHeight(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
    if (Number.isNaN(m)) continue;
    heightsM[i] = m;
    weights[i] = 1;
  }
  return { heightsM, weights };
}

/** Where there is cloud at all: the image's alpha, 0 to 1. */
export function cloudPresence(rgba: Uint8ClampedArray): Float32Array {
  const out = new Float32Array(rgba.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = rgba[i * 4 + 3] / 255;
  return out;
}

const FT_PER_M = 3.28084;
const LUT_STEP_FT = 100;
const LUT_MAX_FT = 50_000;
const luts: Partial<Record<MapTheme, Uint8Array>> = {};

/** `altitudeToColor` every 100 ft, 0 to 50,000, as r,g,b triples: one call per entry, once. */
export function altitudeLut(theme: MapTheme): Uint8Array {
  const cached = luts[theme];
  if (cached) return cached;
  const n = LUT_MAX_FT / LUT_STEP_FT + 1;
  const lut = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    const [r, g, b] = altitudeToColor(i * LUT_STEP_FT, theme).match(/\d+/g)!.map(Number);
    lut.set([r, g, b], i * 3);
  }
  luts[theme] = lut;
  return lut;
}

/** Presence below this is clear sky; above the upper bound, fully drawn. */
const EDGE_FROM = 0.15;
const EDGE_TO = 0.6;

function smoothstep(from: number, to: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

/**
 * RGBA in the aircraft's altitude colours. `heightWeights` says where a
 * height is known, `presence` (blurred) where cloud is: alpha fades with it.
 */
export function cthPixels(heightsM: Float32Array, heightWeights: Float32Array, presence: Float32Array, theme: MapTheme): Uint8ClampedArray {
  const lut = altitudeLut(theme);
  const last = LUT_MAX_FT / LUT_STEP_FT;
  const out = new Uint8ClampedArray(heightsM.length * 4);
  for (let i = 0; i < heightsM.length; i++) {
    if (heightWeights[i] < 0.05) continue;
    const alpha = smoothstep(EDGE_FROM, EDGE_TO, presence[i]);
    if (alpha === 0) continue;
    const k = Math.max(0, Math.min(last, Math.round((heightsM[i] * FT_PER_M) / LUT_STEP_FT))) * 3;
    out[i * 4] = lut[k];
    out[i * 4 + 1] = lut[k + 1];
    out[i * 4 + 2] = lut[k + 2];
    out[i * 4 + 3] = Math.round(alpha * 255);
  }
  return out;
}

// ── Cloud cover with density ───────────────────────────────────────────────

/** The mask's cloud class is white; clear land (0,192,0) and sea (0,0,255) have a zero channel. */
export function maskWhiteness(rgba: Uint8ClampedArray): Float32Array {
  const out = new Float32Array(rgba.length / 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = (Math.min(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]) / 255) * (rgba[i * 4 + 3] / 255);
  }
  return out;
}

/**
 * IR 10.5 µm greys (fixed ColorMap: raw 1 → white, 255 → black) at or below
 * this are the warmest clouds; at or above `IR_GREY_COLD`, the coldest.
 * Measured 2026-12-10 over western France: 57-154 at night with a partly
 * clear sky, 103-192 at noon under solid cloud.
 */
export const IR_GREY_WARM = 100;
export const IR_GREY_COLD = 200;
/** A cloud the mask sees but infrared finds warm (low cloud, fog) still shows this much. */
export const DENSITY_FLOOR = 0.3;

/** 0 (warm: low or thin) to 1 (cold: high or thick), from the infrared grey. */
export function irColdness(rgba: Uint8ClampedArray): Float32Array {
  const out = new Float32Array(rgba.length / 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.max(0, Math.min(1, (rgba[i * 4] - IR_GREY_WARM) / (IR_GREY_COLD - IR_GREY_WARM)));
  }
  return out;
}

/** Thin → dense colours: grey to white on the dark map; on the light map, white is invisible, so pale to slate. */
export const DENSITY_COLOURS: Record<MapTheme, { thin: [number, number, number]; dense: [number, number, number] }> = {
  dark: { thin: [175, 180, 190], dense: [255, 255, 255] },
  light: { thin: [215, 220, 228], dense: [110, 120, 135] },
};

/** RGBA: `cloud` (blurred mask) says where, `coldness` how dense. */
export function densityPixels(cloud: Float32Array, coldness: Float32Array, theme: MapTheme): Uint8ClampedArray {
  const { thin, dense } = DENSITY_COLOURS[theme];
  const out = new Uint8ClampedArray(cloud.length * 4);
  for (let i = 0; i < cloud.length; i++) {
    const c = coldness[i];
    out[i * 4] = thin[0] + (dense[0] - thin[0]) * c;
    out[i * 4 + 1] = thin[1] + (dense[1] - thin[1]) * c;
    out[i * 4 + 2] = thin[2] + (dense[2] - thin[2]) * c;
    out[i * 4 + 3] = Math.round(Math.max(0, Math.min(1, cloud[i])) * (DENSITY_FLOOR + (1 - DENSITY_FLOOR) * c) * 255);
  }
  return out;
}

// ── Tiles with a margin ────────────────────────────────────────────────────

export type Bbox = [number, number, number, number];

/** The tile's bbox (EPSG:3857) widened by `marginPx` on every side, at its own scale. */
export function expandBbox(bbox: Bbox, marginPx: number, sizePx: number): { bbox: Bbox; size: number } {
  const [minx, miny, maxx, maxy] = bbox;
  const dx = ((maxx - minx) / sizePx) * marginPx;
  const dy = ((maxy - miny) / sizePx) * marginPx;
  return { bbox: [minx - dx, miny - dy, maxx + dx, maxy + dy], size: sizePx + 2 * marginPx };
}

/** The `size`-pixel centre of a square `full`-pixel RGBA image. */
export function cropCentre(rgba: Uint8ClampedArray, full: number, margin: number, size: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    const from = ((y + margin) * full + margin) * 4;
    out.set(rgba.subarray(from, from + size * 4), y * size * 4);
  }
  return out;
}

/** Past this the blur costs more than it shows: the map overzooms the tile anyway. */
export const MAX_SIGMA_PX = 16;
const EARTH_RADIUS_M = 6_378_137;

/** A ground distance as tile pixels: Mercator metres stretch by 1/cos(latitude). */
export function sigmaPixels(groundM: number, bbox: Bbox, sizePx: number): number {
  const [minx, miny, maxx, maxy] = bbox;
  const lat = Math.atan(Math.sinh((miny + maxy) / 2 / EARTH_RADIUS_M));
  const mercM = groundM / Math.cos(lat);
  return Math.min(MAX_SIGMA_PX, mercM / ((maxx - minx) / sizePx));
}

// ── One tile ───────────────────────────────────────────────────────────────

/** Ground scale of the blur: CTH cells are ~10 km, mask pixels ~3-5 km. */
export const CTH_SIGMA_M = 5000;
export const MASK_SIGMA_M = 3000;

export interface CloudTileSpec {
  product: "mask" | "top";
  theme: MapTheme;
  /** The expanded bbox the images cover. */
  bbox: Bbox;
  /** The images' size (square), the margin, and the tile's own size. */
  full: number;
  margin: number;
  size: number;
}

function need(images: Partial<Record<string, Uint8ClampedArray>>, layer: string, full: number): Uint8ClampedArray {
  const img = images[layer];
  if (!img) throw new Error(`cloud tile: no ${layer} image`);
  if (img.length !== full * full * 4) throw new Error(`cloud tile: ${layer} image is not ${full}×${full}`);
  return img;
}

/** The tile's RGBA (`size`², centre of the padded images), ready to encode. */
export function renderCloudTile(spec: CloudTileSpec, images: Partial<Record<"clm" | "ir" | "cth", Uint8ClampedArray>>): Uint8ClampedArray {
  const { product, theme, bbox, full, margin, size } = spec;
  const ones = new Float32Array(full * full).fill(1);
  let rgba: Uint8ClampedArray;
  if (product === "top") {
    const cth = need(images, "cth", full);
    const sigma = sigmaPixels(CTH_SIGMA_M, bbox, full);
    const { heightsM, weights } = decodeCth(cth);
    const heights = blurNormalized(heightsM, weights, full, full, sigma);
    const presence = blurNormalized(cloudPresence(cth), ones, full, full, sigma);
    rgba = cthPixels(heights.value, heights.weight, presence.value, theme);
  } else {
    const clm = need(images, "clm", full);
    const ir = need(images, "ir", full);
    const cloud = blurNormalized(maskWhiteness(clm), ones, full, full, sigmaPixels(MASK_SIGMA_M, bbox, full));
    rgba = densityPixels(cloud.value, irColdness(ir), theme);
  }
  return cropCentre(rgba, full, margin, size);
}
