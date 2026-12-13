import type { Layer } from "@deck.gl/core";
import { AIRCRAFT_LAYER_ID } from "./layers/aircraft";
import { LABEL_LAYER_PREFIX } from "./layers/labels";
import { OPENSKY_LAYER_PREFIX } from "./layers/opensky";
import { TRACK_LAYER_PREFIX } from "./layers/tracks";
import type { DotSetType } from "../dot-tooltip";
import type { DotSet } from "../deck-dot-layers";
import { trackKey } from "../types";

/**
 * Focus on track (lib/camera-mode.ts) fades the rest of the traffic so the
 * focused aircraft stands out. Done on whole layers, by id, so no layer
 * builder has to know about focus: a layer's `opacity` is a uniform, and
 * changing it re-uploads no buffer. The focused aircraft is then drawn again,
 * alone, on top (`asFocusOverlay`).
 */
// The default fading factors live with the Display Layers setting they seed.
import { FOCUS_DIM, FOCUS_DIM_HISTORY } from "../track-intensity";
export { FOCUS_DIM, FOCUS_DIM_HISTORY };
/**
 * Whether the dimmed traffic still answers hover and click while focusing.
 * Off: faded aircraft and tracks show no tooltip and cannot be selected; the
 * focused aircraft's overlay takes its picks instead (`pickedLayerId`).
 */
export const FOCUS_PICK_DIMMED = false;
/** Ids of the focused aircraft's own copy, drawn over the dimmed traffic. */
export const FOCUS_OVERLAY_PREFIX = "focus-";
/**
 * Ids of the focused aircraft's own position dots. They come from a builder
 * of their own (`focusDotSets`), whose ids would collide with the main one's
 * `-selected` layers under FOCUS_OVERLAY_PREFIX; the prefix also tells the
 * hover code which builder to ask about a dot.
 */
export const FOCUS_DOTS_PREFIX = "focus-dots-";

const DOT_TYPES: readonly DotSetType[] = ["history", "live", "imported", "dbHistory"];
// Dot sets and their legs are `${type}-...`.
const TRAFFIC_PREFIXES = [
  ...DOT_TYPES.map((t) => `${t}-`),
  TRACK_LAYER_PREFIX,
  LABEL_LAYER_PREFIX,
  `${AIRCRAFT_LAYER_ID}-`,
  OPENSKY_LAYER_PREFIX,
];
const TRAFFIC_IDS = new Set([AIRCRAFT_LAYER_ID, "sim-routes"]);
// Drawn regions, not traffic.
const OPENSKY_AREAS = `${OPENSKY_LAYER_PREFIX}area`;

const HISTORY_TYPES: readonly DotSetType[] = ["history", "dbHistory", "imported"];
// Dots and legs `${type}-...`, lines `tracks-${type}`.
const HISTORY_PREFIXES = HISTORY_TYPES.flatMap((t) => [`${t}-`, `${TRACK_LAYER_PREFIX}${t}`]);

/** History, DB history and imported: their dots, legs and lines. */
export function isHistoryLayer(id: string): boolean {
  return HISTORY_PREFIXES.some((p) => id.startsWith(p));
}

/** Aircraft, their trails, position dots, legs, labels, OpenSky and simulated routes. */
export function isTrafficLayer(id: string): boolean {
  if (TRAFFIC_IDS.has(id)) return true;
  if (id.startsWith(OPENSKY_AREAS)) return false;
  return TRAFFIC_PREFIXES.some((p) => id.startsWith(p));
}

/**
 * The layers, with every traffic layer's opacity multiplied (history by
 * `history`, the rest by `live`), no longer writing depth once faded, and,
 * unless `pickable`, deaf to the pointer.
 */
export function dimTrafficLayers(
  layers: readonly Layer[],
  { live = FOCUS_DIM, history = FOCUS_DIM_HISTORY, pickable = FOCUS_PICK_DIMMED }: { live?: number; history?: number; pickable?: boolean } = {},
): Layer[] {
  return layers.map((l) => {
    if (!isTrafficLayer(l.id)) return l;
    const dim = isHistoryLayer(l.id) ? history : live;
    // In 3D a faded layer that still wrote depth would hide whatever lies
    // behind it, the full-strength tracks of interest drawn afterwards
    // included, while being itself nearly invisible. It keeps testing depth
    // (the ground still hides it) but no longer writes it.
    const depth = dim < 1 ? { parameters: { ...l.props.parameters, depthWriteEnabled: false } } : {};
    return l.clone({ opacity: (l.props.opacity ?? 1) * dim, ...depth, ...(pickable ? {} : { pickable: false }) });
  });
}

/**
 * The focused aircraft's own layers as an overlay, renamed (deck.gl keys
 * layers by id). Pickable exactly when the dimmed copy underneath is not, so
 * one of the two answers the pointer; the pick code reads overlay ids through
 * `pickedLayerId`.
 */
export function asFocusOverlay(
  layers: readonly Layer[],
  { pickable = !FOCUS_PICK_DIMMED, prefix = FOCUS_OVERLAY_PREFIX, opacity = 1 }: { pickable?: boolean; prefix?: string; opacity?: number } = {},
): Layer[] {
  return layers.map((l) =>
    l.clone({ id: `${prefix}${l.id}`, pickable, ...(opacity !== 1 && { opacity: (l.props.opacity ?? 1) * opacity }) }),
  );
}

const SELECTION_ONLY = new RegExp(`^(${DOT_TYPES.join("|")})-(selected|leg-selected|leg-marker-selected|leg-ground-track)$`);

/**
 * A layer that holds selected tracks only: the selected dots drawn over each
 * set, and the legs and ground track hung under them. Under selection
 * emphasis they leave the faded traffic for the overlay.
 */
export function isSelectionLayer(id: string): boolean {
  return SELECTION_ONLY.test(id);
}

/** The id the pick code knows: an overlay layer's original one. */
export function pickedLayerId(id: string | undefined): string | undefined {
  if (id?.startsWith(FOCUS_DOTS_PREFIX)) return id.slice(FOCUS_DOTS_PREFIX.length);
  return id?.startsWith(FOCUS_OVERLAY_PREFIX) ? id.slice(FOCUS_OVERLAY_PREFIX.length) : id;
}

/** The dot sets restricted to the focused aircraft, so their positions are drawn at full strength too. */
export function focusDotSets(sets: readonly DotSet[], keys: ReadonlySet<string>): DotSet[] {
  if (keys.size === 0) return [];
  const out: DotSet[] = [];
  for (const set of sets) {
    const tracks = set.tracks.filter((t) => keys.has(trackKey(t)));
    if (tracks.length > 0) out.push({ ...set, tracks });
  }
  return out;
}
