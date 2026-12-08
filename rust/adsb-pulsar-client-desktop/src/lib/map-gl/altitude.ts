import type { LayerProps } from "@deck.gl/core";

/**
 * How much of their real altitude the map's data is drawn at.
 *
 * deck.gl's camera is a perspective one, so a point at altitude drifts outward
 * from the screen centre even on a flat map: about 45 px at the edge for an
 * airliner at app zoom 10. A flat view must match the ground (and Leaflet)
 * exactly, so altitude starts at 0 on a flat map and grows with the pitch,
 * reaching true height at FULL_ALTITUDE_PITCH, where height becomes readable.
 * Applied as a layer `modelMatrix`: changing it re-uploads no buffer.
 */
export const FULL_ALTITUDE_PITCH = 30;

export function altitudeScale(pitch: number): number {
  if (!(pitch > 0)) return 0;
  return Math.min(1, pitch / FULL_ALTITUDE_PITCH);
}

/** deck.gl's model matrix type: 16 numbers, column-major. */
export type ModelMatrix = NonNullable<LayerProps["modelMatrix"]>;

const matrices = new Map<number, ModelMatrix>();

/** A model matrix scaling z by `k`, the same object for the same `k`. */
export function altitudeMatrix(k: number): ModelMatrix {
  let m = matrices.get(k);
  if (!m) {
    m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, k, 0, 0, 0, 0, 1] as ModelMatrix;
    if (matrices.size > 256) matrices.clear();
    matrices.set(k, m);
  }
  return m;
}

/**
 * Vertical exaggeration. True height barely shows at a receiver's scale: at
 * the default zoom a pixel is about 400 m, so an airliner rises ~26 px. One
 * factor for every layer, so dots, tracks, aircraft and labels stay together.
 */
export const DEFAULT_EXAGGERATION = 5;
export const MAX_EXAGGERATION = 10;

/** A usable exaggeration from a stored value: 1..MAX, the default if not a number. */
export function clampExaggeration(x: number): number {
  if (typeof x !== "number" || Number.isNaN(x)) return DEFAULT_EXAGGERATION;
  return Math.min(MAX_EXAGGERATION, Math.max(1, x));
}

/** The z scale for the model matrix: none when flat, exaggerated height when tilted. */
export function altitudeFactor(pitch: number, exaggeration: number): number {
  return altitudeScale(pitch) * clampExaggeration(exaggeration);
}
