/** Pre-computed altitude scale stops for dark theme (Jet colormap). */
export const ALTITUDE_SCALE_STOPS_DARK: { altitude: number; color: string }[] = [
  { altitude: 0, color: "rgb(0,0,255)" },
  { altitude: 6250, color: "rgb(0,128,255)" },
  { altitude: 12500, color: "rgb(0,255,255)" },
  { altitude: 18750, color: "rgb(0,255,128)" },
  { altitude: 25000, color: "rgb(0,255,0)" },
  { altitude: 31250, color: "rgb(128,255,0)" },
  { altitude: 37500, color: "rgb(255,255,0)" },
  { altitude: 43750, color: "rgb(255,128,0)" },
  { altitude: 50000, color: "rgb(255,0,0)" },
];

/**
 * Light-theme altitude scale: tar1090's `ColorByAlt` (github.com/wiedehopf/tar1090,
 * html/defaults.js), the de-facto ADS-B colouring on OpenStreetMap. Hue walks
 * orange → yellow → green → blue → magenta → red, with most of its range spent
 * below 11,000 ft where the detail around a receiver is. Lightness is set per hue,
 * so yellows and greens are darkened enough to read on a light basemap.
 */
const LIGHT_HUE_BY_ALTITUDE: readonly { at: number; val: number }[] = [
  { at: 0, val: 20 }, // orange
  { at: 2000, val: 32.5 },
  { at: 4000, val: 43 },
  { at: 6000, val: 54 }, // yellow
  { at: 8000, val: 72 },
  { at: 9000, val: 85 },
  { at: 11000, val: 140 }, // green
  { at: 40000, val: 300 }, // magenta
  { at: 51000, val: 360 }, // red
];
const LIGHT_SATURATION = 88;
const LIGHT_LIGHTNESS_BY_HUE: readonly { at: number; val: number }[] = [
  { at: 0, val: 53 }, { at: 20, val: 50 }, { at: 32, val: 54 }, { at: 40, val: 52 },
  { at: 46, val: 51 }, { at: 50, val: 46 }, { at: 60, val: 43 }, { at: 80, val: 41 },
  { at: 100, val: 41 }, { at: 120, val: 41 }, { at: 140, val: 41 }, { at: 160, val: 40 },
  { at: 180, val: 40 }, { at: 190, val: 44 }, { at: 198, val: 50 }, { at: 200, val: 58 },
  { at: 220, val: 58 }, { at: 240, val: 58 }, { at: 255, val: 55 }, { at: 266, val: 55 },
  { at: 270, val: 58 }, { at: 280, val: 58 }, { at: 290, val: 47 }, { at: 300, val: 43 },
  { at: 310, val: 48 }, { at: 320, val: 48 }, { at: 340, val: 52 }, { at: 360, val: 53 },
];

/** Piecewise-linear lookup, clamped to the first and last points. */
function piecewise(points: readonly { at: number; val: number }[], x: number): number {
  if (x <= points[0].at) return points[0].val;
  for (let i = 1; i < points.length; i++) {
    const b = points[i];
    if (x <= b.at) {
      const a = points[i - 1];
      return a.val + ((b.val - a.val) * (x - a.at)) / (b.at - a.at);
    }
  }
  return points[points.length - 1].val;
}

function hslToRgbString(h: number, s: number, l: number): string {
  const sat = s / 100;
  const lig = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sat * Math.min(lig, 1 - lig);
  const f = (n: number) => lig - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return `rgb(${Math.round(f(0) * 255)},${Math.round(f(8) * 255)},${Math.round(f(4) * 255)})`;
}

/** OSM's land colour, the background the light scale must stand out on. */
export const OSM_LAND = "#f2efe9";
/** WCAG 2.x minimum for graphical objects. */
const LIGHT_MIN_CONTRAST = 3;

/**
 * Light-theme colour for an altitude (feet). tar1090 outlines its markers in
 * black, so its yellows and greens (~1.5:1 on OSM land) still read there; our
 * dots and lines have no outline. Hue and saturation are kept, and lightness
 * is lowered only as far as 3:1 needs; blues and magentas already pass.
 */
function altitudeToColorLight(altitude: number): string {
  const hue = piecewise(LIGHT_HUE_BY_ALTITUDE, altitude) % 360;
  const base = piecewise(LIGHT_LIGHTNESS_BY_HUE, hue);
  const at = (l: number) => hslToRgbString(hue, LIGHT_SATURATION, l);
  if (contrastRatio(at(base), OSM_LAND) >= LIGHT_MIN_CONTRAST) return at(base);
  let lo = 0;
  let hi = base;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    if (contrastRatio(at(mid), OSM_LAND) >= LIGHT_MIN_CONTRAST) lo = mid;
    else hi = mid;
  }
  return at(lo);
}

/** Light-theme legend stops: the scale's own breakpoints, coloured by the scale. */
export const ALTITUDE_SCALE_STOPS_LIGHT: { altitude: number; color: string }[] = LIGHT_HUE_BY_ALTITUDE.map(p => ({
  altitude: p.at,
  color: altitudeToColorLight(p.at),
}));

/** @deprecated Use altitudeScaleStops(theme) instead. Kept for backward compatibility. */
export const ALTITUDE_SCALE_STOPS = ALTITUDE_SCALE_STOPS_DARK;

export type MapTheme = "light" | "dark";

/** Returns the altitude scale stops for the given theme. */
export function altitudeScaleStops(theme: MapTheme) {
  return theme === "light" ? ALTITUDE_SCALE_STOPS_LIGHT : ALTITUDE_SCALE_STOPS_DARK;
}

/** Maps altitude (feet) to a color on a Jet-like scale (dark theme).
 *
 * 0ft = blue, 12500ft = cyan, 25000ft = green, 37500ft = yellow, 50000ft = red.
 */
function altitudeToColorDark(altitude: number): string {
  const clamped = Math.max(0, Math.min(50000, altitude));
  const ratio = clamped / 50000;

  if (ratio < 0.25) {
    const t = ratio / 0.25;
    return interpolateColor([0, 0, 255], [0, 255, 255], t);
  } else if (ratio < 0.5) {
    const t = (ratio - 0.25) / 0.25;
    return interpolateColor([0, 255, 255], [0, 255, 0], t);
  } else if (ratio < 0.75) {
    const t = (ratio - 0.5) / 0.25;
    return interpolateColor([0, 255, 0], [255, 255, 0], t);
  } else {
    const t = (ratio - 0.75) / 0.25;
    return interpolateColor([255, 255, 0], [255, 0, 0], t);
  }
}

/** Maps altitude to color using the appropriate scale for the given theme. */
export function altitudeToColor(altitude: number | null, theme: MapTheme = "dark"): string {
  if (altitude == null) return "#888888";
  return theme === "light" ? altitudeToColorLight(altitude) : altitudeToColorDark(altitude);
}

/**
 * Maps a normalized density value (0-1) to a theme-appropriate color
 * with ramping opacity — visually distinct from the altitude colormap.
 *
 * Dark theme: purple → yellow → red (bright, high-contrast on dark basemap)
 * Light theme: dark teal → dark gold → dark brown (muted, visible on bright basemap)
 */
export function densityColor(normalized: number, theme: MapTheme = "dark"): { color: string; fillOpacity: number } {
  const t = Math.max(0, Math.min(1, normalized));

  let color: string;
  if (theme === "light") {
    if (t < 0.5) {
      // dark teal → dark gold
      const s = t / 0.5;
      color = interpolateColor([0, 100, 100], [180, 150, 0], s);
    } else {
      // dark gold → dark brown
      const s = (t - 0.5) / 0.5;
      color = interpolateColor([180, 150, 0], [140, 40, 0], s);
    }
  } else {
    if (t < 0.5) {
      // purple → yellow
      const s = t / 0.5;
      color = interpolateColor([128, 0, 128], [255, 255, 0], s);
    } else {
      // yellow → red
      const s = (t - 0.5) / 0.5;
      color = interpolateColor([255, 255, 0], [255, 0, 0], s);
    }
  }

  const fillOpacity = 0.12 + 0.22 * t;
  return { color, fillOpacity };
}

const COLOR_CACHE_MAX = 512;
const colorCacheDark = new Map<number | null, string>();
const colorCacheLight = new Map<number | null, string>();

/** Cached version of altitudeToColor — avoids recomputing the same rgb() string. */
export function cachedAltitudeToColor(altitude: number | null, theme: MapTheme = "dark"): string {
  const key = altitude ?? null;
  const cache = theme === "light" ? colorCacheLight : colorCacheDark;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const color = altitudeToColor(key, theme);

  if (cache.size >= COLOR_CACHE_MAX) {
    const firstKey = cache.keys().next().value;
    cache.delete(firstKey!);
  }
  cache.set(key, color);

  return color;
}

/** Clears the altitude color cache. Exported for testing. */
export function clearColorCache(): void {
  colorCacheDark.clear();
  colorCacheLight.clear();
}

function interpolateColor(
  from: [number, number, number],
  to: [number, number, number],
  t: number,
): string {
  const r = Math.round(from[0] + (to[0] - from[0]) * t);
  const g = Math.round(from[1] + (to[1] - from[1]) * t);
  const b = Math.round(from[2] + (to[2] - from[2]) * t);
  return `rgb(${r},${g},${b})`;
}

/** Parses `rgb(r,g,b)`, `rgba(r,g,b,a)` (alpha ignored), `#rrggbb` or `#rgb`. */
function parseRgb(color: string): [number, number, number] {
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(color.trim());
  if (short) return [parseInt(short[1] + short[1], 16), parseInt(short[2] + short[2], 16), parseInt(short[3] + short[3], 16)];
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color.trim());
  if (hex) return [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16)];
  const nums = color.match(/[\d.]+/g);
  if (!nums || nums.length < 3) throw new Error(`Unsupported colour: ${color}`);
  return [Number(nums[0]), Number(nums[1]), Number(nums[2])];
}

/** WCAG 2.x relative luminance of an sRGB colour, 0..1. */
function relativeLuminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio between two colours, 1..21. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(parseRgb(a));
  const lb = relativeLuminance(parseRgb(b));
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * `color` itself if it already reaches `minRatio` against `background`, otherwise
 * the least-lightened mix of it toward white that does. Hue is kept as far as
 * possible, so altitude-coloured text stays colour-coded. Only the dark end of the
 * scale (deep blue, which is ~2:1 on a dark chip) is lifted. Assumes a dark
 * background; on a light one, lightening cannot help and white is returned.
 */
export function readableOn(color: string, background: string, minRatio: number): string {
  if (contrastRatio(color, background) >= minRatio) return color;
  const [r, g, b] = parseRgb(color);
  const mix = (t: number) =>
    `rgb(${Math.round(r + (255 - r) * t)},${Math.round(g + (255 - g) * t)},${Math.round(b + (255 - b) * t)})`;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (contrastRatio(mix(mid), background) >= minRatio) hi = mid;
    else lo = mid;
  }
  return mix(hi);
}
