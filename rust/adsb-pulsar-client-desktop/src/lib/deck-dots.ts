/**
 * Typed-array buffers for drawing track positions as deck.gl dots
 * (see components/DeckDotsOverlay.tsx and docs/MAP_BENCH.md).
 *
 * One buffer holds every point of a dot set. Per point there are 8 bytes of
 * lng/lat (Float32: about 1 m at these latitudes, below one pixel at any useful
 * zoom) and 4 bytes of RGBA. There is no per-point track index: `starts` gives
 * each track's first point, and `locateDot` binary-searches it on hover only.
 */
import { cachedAltitudeToColor, type MapTheme } from "./colors";
import { isColumnar, trackKey, type AircraftTrack, type AltitudeColorMode } from "./types";

export type Rgb = [number, number, number];

export interface DotBuffers {
  length: number;
  /** Floats per point: 2 (lng, lat), or 3 with altitude in metres. */
  size: 2 | 3;
  /** Interleaved lng, lat[, altitude m]. */
  positions: Float32Array;
  /** Interleaved r, g, b, a. */
  colors: Uint8Array;
  /** Track k owns points [starts[k], starts[k+1]). */
  starts: Uint32Array;
  /** The tracks drawn, in buffer order. */
  tracks: AircraftTrack[];
  /** Chunked buffers only: the position index in its track of each track's
   *  first point here (`from`). Absent means every track starts at 0. */
  firsts?: Uint32Array;
}

export interface DotBufferOptions {
  colorMode: AltitudeColorMode;
  theme: MapTheme;
  /** 0–1, written into every point's alpha byte. */
  alpha: number;
  /** Keep only these track keys (used for the selected-track overlay). */
  only?: ReadonlySet<string>;
  /** Pack each track from this position index on (chunked trails,
   *  `deck-dot-chunks.ts`). A track with nothing past it is left out. */
  from?: (t: AircraftTrack) => number;
  /** Add each point's altitude in metres as z (unknown: on the ground), for
   *  a map that can be pitched (MapLibre). */
  withAltitude?: boolean;
  /** Leave out tracks with fewer positions. Default 2: one point is no trail
   *  of dots, but it is a place to hang a leg from (`map-gl/layers/legs.ts`). */
  minPoints?: number;
}

const FT_TO_M = 0.3048;

const rgbCache = new Map<string, Rgb>();

/** Parses the two colour forms `colors.ts` produces: `rgb(r,g,b)` and `#rrggbb`. */
export function cssToRgb(css: string): Rgb {
  const hit = rgbCache.get(css);
  if (hit) return hit;
  let rgb: Rgb;
  if (css.startsWith("#")) {
    const n = parseInt(css.slice(1, 7), 16);
    rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  } else {
    const m = css.match(/\d+/g) ?? ["0", "0", "0"];
    rgb = [Number(m[0]), Number(m[1]), Number(m[2])];
  }
  if (rgbCache.size > 4096) rgbCache.clear();
  rgbCache.set(css, rgb);
  return rgb;
}

function altAt(t: AircraftTrack, i: number): number | null {
  const p = t.positions;
  if (isColumnar(p)) {
    const a = p.alt[i];
    return Number.isNaN(a) ? null : a;
  }
  return p[i][2];
}

/** Tracks with fewer than two positions are skipped, as `DotsLayer` did. */
export function buildDotBuffers(tracks: readonly AircraftTrack[], opts: DotBufferOptions): DotBuffers {
  const from = opts.from;
  const kept = tracks.filter(
    (t) =>
      t.positions.length >= (opts.minPoints ?? 2) &&
      (!opts.only || opts.only.has(trackKey(t))) &&
      (!from || from(t) < t.positions.length),
  );
  const firsts = from ? Uint32Array.from(kept, (t) => from(t)) : undefined;
  const starts = new Uint32Array(kept.length + 1);
  for (let k = 0; k < kept.length; k++) starts[k + 1] = starts[k] + kept[k].positions.length - (firsts?.[k] ?? 0);
  const length = starts[kept.length];
  const size = opts.withAltitude ? 3 : 2;
  const positions = new Float32Array(length * size);
  const colors = new Uint8Array(length * 4);
  const alpha = Math.round(Math.max(0, Math.min(1, opts.alpha)) * 255);

  for (let k = 0; k < kept.length; k++) {
    const t = kept[k];
    const p = t.positions;
    const base = starts[k];
    const first = firsts?.[k] ?? 0;
    const n = p.length - first;
    const trackRgb = opts.colorMode === "plot" ? null : cssToRgb(cachedAltitudeToColor(t.altitude, opts.theme));
    if (isColumnar(p)) {
      for (let i = 0; i < n; i++) {
        positions[size * (base + i)] = p.lng[first + i];
        positions[size * (base + i) + 1] = p.lat[first + i];
      }
    } else {
      for (let i = 0; i < n; i++) {
        positions[size * (base + i)] = p[first + i][1];
        positions[size * (base + i) + 1] = p[first + i][0];
      }
    }
    if (size === 3) {
      for (let i = 0; i < n; i++) positions[3 * (base + i) + 2] = (altAt(t, first + i) ?? 0) * FT_TO_M;
    }
    for (let i = 0; i < n; i++) {
      const rgb = trackRgb ?? cssToRgb(cachedAltitudeToColor(altAt(t, first + i), opts.theme));
      const o = 4 * (base + i);
      colors[o] = rgb[0];
      colors[o + 1] = rgb[1];
      colors[o + 2] = rgb[2];
      colors[o + 3] = alpha;
    }
  }
  return { length, size, positions, colors, starts, tracks: kept, ...(firsts ? { firsts } : {}) };
}

export interface LocatedDot {
  track: AircraftTrack;
  /** Index into `track.positions`. */
  index: number;
  lat: number;
  lng: number;
  alt: number | null;
  /** When the point was received (ms since epoch), or null if the track has no per-point times. */
  time: number | null;
  isLast: boolean;
}

/** Maps a deck.gl picking index back to the track and position it came from. */
export function locateDot(buf: DotBuffers, i: number): LocatedDot | null {
  if (!Number.isInteger(i) || i < 0 || i >= buf.length) return null;
  let lo = 0;
  let hi = buf.tracks.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (buf.starts[mid] <= i) lo = mid;
    else hi = mid - 1;
  }
  const track = buf.tracks[lo];
  const index = (buf.firsts?.[lo] ?? 0) + i - buf.starts[lo];
  const p = track.positions;
  const [lat, lng] = isColumnar(p) ? [p.lat[index], p.lng[index]] : [p[index][0], p[index][1]];
  const t = track.position_times?.[index];
  const time = t !== undefined && Number.isFinite(t) ? t : null;
  return { track, index, lat, lng, alt: altAt(track, index), time, isLast: index === p.length - 1 };
}
