/**
 * Track intensity: how strongly the tracks of interest (the selection, or the
 * aircraft held by Focus on track) and the rest of the traffic are drawn.
 * Four values per mode, set in Display Layers. Fade only: 1 is the unfaded
 * look. Kept apart from the map's layer code so the sidebar can read it
 * without importing deck.gl.
 */

/** Opacity factor of the other live traffic while Focus runs, by default. */
export const FOCUS_DIM = 0.05;
/**
 * Opacity factor of history, DB history and imported tracks while Focus runs, by
 * default: fainter still. They are the densest layers on the map, and none of
 * them is the traffic around the focused aircraft now. A changed Out of focus
 * keeps this ratio to the live traffic.
 */
export const FOCUS_DIM_HISTORY = 0.001;

/** Slider values, 0..1, as they look on screen (see `toLayerOpacity`). */
export interface TrackIntensity {
  selected: number;
  unselected: number;
  focused: number;
  unfocused: number;
}

/** deck.gl draws a layer's opacity as `opacity^(1/2.2)` (layer-uniforms.js). */
const GAMMA = 2.2;

/** The layer opacity that looks like `v`: the slider reads linearly. */
export function toLayerOpacity(v: number): number {
  const c = Math.min(1, Math.max(0, v));
  return c === 0 || c === 1 ? c : Math.pow(c, GAMMA);
}

/** Today's look: selection untouched, Focus at FOCUS_DIM. */
export const DEFAULT_TRACK_INTENSITY: Readonly<TrackIntensity> = Object.freeze({
  selected: 1,
  unselected: 1,
  focused: 1,
  unfocused: Math.pow(FOCUS_DIM, 1 / GAMMA),
});

const KEYS = ["selected", "unselected", "focused", "unfocused"] as const;
const usable = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1;

/** A stored value made safe: each bad or missing field takes its default. */
export function sanitizeTrackIntensity(x: unknown): TrackIntensity {
  const o = (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_TRACK_INTENSITY };
  for (const k of KEYS) if (usable(o[k])) out[k] = o[k];
  return out;
}

/** What the map does: fade the traffic, draw the tracks of interest on top. */
export interface EmphasisPlan {
  kind: "focus" | "selection";
  /** Layer opacity of the tracks of interest. */
  inOpacity: number;
  /** Layer opacity factor of the rest: live traffic, and history / DB / imported. */
  live: number;
  history: number;
  /** Whether the faded traffic still answers the pointer (selection only; Focus decides on its own). */
  pickable: boolean;
}

/**
 * Focus, when it runs, takes the focus pair. Otherwise a selection takes the
 * selection pair, unless both are at 100%: then nothing changes (null), and the
 * map keeps its layer list as it is.
 */
export function emphasisPlan(i: TrackIntensity, { focusing, selectedCount }: { focusing: boolean; selectedCount: number }): EmphasisPlan | null {
  if (focusing) {
    const live = toLayerOpacity(i.unfocused);
    return { kind: "focus", inOpacity: toLayerOpacity(i.focused), live, history: live * (FOCUS_DIM_HISTORY / FOCUS_DIM), pickable: false };
  }
  if (selectedCount === 0 || (i.selected >= 1 && i.unselected >= 1)) return null;
  const live = toLayerOpacity(i.unselected);
  return { kind: "selection", inOpacity: toLayerOpacity(i.selected), live, history: live, pickable: live > 0 };
}
