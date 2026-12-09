/**
 * The H3 resolution of the density cells at each zoom level, as a table the
 * user can edit. One entry per app (Leaflet-unit) zoom level: the map runs at
 * MapLibre's default range, 0-22, which is app zoom 1-23 (`map-gl/zoom.ts`).
 * The defaults are the built-in rule, `zoomToH3Resolution`, so an untouched
 * table draws exactly what the app always drew.
 */
import { getHexagonEdgeLengthAvg, UNITS } from "h3-js";
import { zoomToH3Resolution } from "./types";

export const H3_APP_ZOOM_MIN = 1;
export const H3_APP_ZOOM_MAX = 23;
export const H3_RES_MIN = 0;
export const H3_RES_MAX = 15;

/** Index of an app zoom in the table. */
const indexOf = (appZoom: number) => appZoom - H3_APP_ZOOM_MIN;

export const DEFAULT_RESOLUTION_TABLE: readonly number[] = Object.freeze(
  Array.from({ length: H3_APP_ZOOM_MAX - H3_APP_ZOOM_MIN + 1 }, (_, i) => zoomToH3Resolution(i + H3_APP_ZOOM_MIN)),
);

const clampRes = (r: number) => Math.min(H3_RES_MAX, Math.max(H3_RES_MIN, Math.round(r)));

/** The resolution for an app zoom: rounded, and clamped to the table's ends. */
export function resolutionForZoom(table: readonly number[], appZoom: number): number {
  const z = Math.min(H3_APP_ZOOM_MAX, Math.max(H3_APP_ZOOM_MIN, Math.round(appZoom)));
  return table[indexOf(z)] ?? DEFAULT_RESOLUTION_TABLE[indexOf(z)];
}

/**
 * A stored table made safe: every entry a whole resolution in 0-15, the
 * default wherever the stored one is missing or not a number, and exactly one
 * entry per zoom level. A stale or hand-edited value never breaks the map.
 */
export function normalizeResolutionTable(raw: unknown): number[] {
  const src = Array.isArray(raw) ? raw : [];
  return DEFAULT_RESOLUTION_TABLE.map((d, i) => {
    const v = src[i];
    return typeof v === "number" && Number.isFinite(v) ? clampRes(v) : d;
  });
}

/** A copy of the table with one zoom's resolution changed; zooms outside it are ignored. */
export function withResolution(table: readonly number[], appZoom: number, res: number): number[] {
  const next = normalizeResolutionTable(table);
  const i = indexOf(appZoom);
  if (Number.isInteger(appZoom) && i >= 0 && i < next.length) next[i] = clampRes(res);
  return next;
}

export function isDefaultResolutionTable(table: readonly number[]): boolean {
  return DEFAULT_RESOLUTION_TABLE.every((d, i) => table[i] === d);
}

/** A cell's average edge length, for a label: "69 km", "1.4 km", "531 m", "0.6 m". */
export function formatH3EdgeLength(res: number): string {
  const km = getHexagonEdgeLengthAvg(res, UNITS.km);
  if (km >= 10) return `${Math.round(km)} km`;
  if (km >= 1) return `${km.toFixed(1)} km`;
  const m = km * 1000;
  return m >= 1 ? `${Math.round(m)} m` : `${m.toFixed(1)} m`;
}
