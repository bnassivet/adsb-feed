/**
 * Camera modes for one aircraft (DESIGN.md → Focus and Follow).
 *
 * - **Focus** frames the aircraft with its recent trail, its nearest
 *   neighbours and the antenna, then moves the map only when the aircraft
 *   nears the edge of the screen. Everything else is dimmed.
 * - **Follow** is a chase view: the aircraft stays mid-screen on every update
 *   and, on a tilted map, the camera sits behind it and turns with its heading.
 *
 * Both stay on until stopped: by Stop, a second press, Esc, a drag of the map
 * or the aircraft leaving the map. Zoom, pitch and rotation are the user's to
 * adjust while a mode runs. This module is the pure part; MapGlInner moves
 * the camera.
 */
import { FT_TO_M, trackPoint, type GeoPoint } from "./center-on";
import { haversineDistanceNm } from "./geo";
import { isColumnar, trackKey, type AircraftTrack } from "./types";

export type CameraModeKind = "focus" | "follow";
/**
 * The active mode and the aircraft (`trackKey`) it is bound to, or none.
 * Focus can hold other aircraft too (`added`, "Add to focus"): drawn at full
 * strength and kept in the frame with it.
 */
export type CameraMode = { kind: CameraModeKind; key: string; added?: readonly string[] } | null;

/** How many other aircraft "Add to focus" takes beside the focused one. */
export const FOCUS_MAX_ADDED = 4;

/** Every aircraft a running Focus holds, the focused one first; none otherwise. */
export function focusedKeys(mode: CameraMode): string[] {
  return mode?.kind === "focus" ? [mode.key, ...(mode.added ?? [])] : [];
}

/** One row of the Focus band's list. */
export interface FocusMember {
  key: string;
  /** Callsign, else hex. */
  name: string;
  hex: string;
  /** Feet, null when unknown. */
  altitude: number | null;
  /** The aircraft Focus started on (the others were added). */
  focused: boolean;
  /** In the map selection. */
  selected: boolean;
}

/**
 * The aircraft a running Focus holds, for the band's list: the focused one
 * first, then those added, in order. One no longer on the map is skipped.
 */
export function focusMembers(
  mode: CameraMode,
  tracks: ReadonlyMap<string, AircraftTrack>,
  selected: ReadonlySet<string>,
): FocusMember[] {
  const out: FocusMember[] = [];
  for (const key of focusedKeys(mode)) {
    const t = tracks.get(key);
    if (!t) continue;
    out.push({
      key,
      name: t.callsign?.trim() || t.hex_ident,
      hex: t.hex_ident,
      altitude: t.altitude,
      focused: key === mode?.key,
      selected: selected.has(key),
    });
  }
  return out;
}

/**
 * Words for each mode, shared by every entry point. "Follow with camera",
 * never plain "Follow": "Follow on OpenSky" is another feature.
 */
export const CAMERA_MODE_TEXT: Record<CameraModeKind, { start: string; stop: string; key: string; on: string }> = {
  focus: { start: "Focus on track", stop: "Stop focus", key: "F", on: "Focus on" },
  follow: { start: "Follow with camera", stop: "Stop following", key: "Shift+F", on: "Following" },
};

/**
 * What "Add to focus" means for an aircraft: add it, remove it (added
 * already), full (the limit is reached), or nothing (no Focus running, or it
 * is the focused aircraft).
 */
export function addFocusState(mode: CameraMode, key: string): "add" | "remove" | "full" | null {
  if (mode?.kind !== "focus" || mode.key === key) return null;
  const added = mode.added ?? [];
  if (added.includes(key)) return "remove";
  return added.length >= FOCUS_MAX_ADDED ? "full" : "add";
}

/** The words of each "Add to focus" state, shared by the menu and the details panel. */
export const ADD_FOCUS_TEXT = {
  add: { label: "Add to focus", title: "Keep this aircraft in view too, at full strength (A)" },
  remove: { label: "Remove from focus", title: "Fade this aircraft with the rest of the traffic again (A)" },
  full: { label: `Add to focus (max ${FOCUS_MAX_ADDED})`, title: "Remove an aircraft from the focus first" },
} as const;

/**
 * The track menu's camera entries for one aircraft: each mode reads "Stop"
 * when it is the one running on this aircraft. While Focus runs on another
 * aircraft, "Add to focus" (or "Remove from focus" once added) comes first.
 */
export function cameraModeMenuItems(
  mode: CameraMode,
  key: string,
  toggle: (kind: CameraModeKind) => void,
  focus?: { add: () => void; remove: () => void },
): { label: string; onSelect: () => void; disabled?: boolean; title?: string }[] {
  const items: { label: string; onSelect: () => void; disabled?: boolean; title?: string }[] = [];
  const state = focus ? addFocusState(mode, key) : null;
  if (focus && state) {
    const text = ADD_FOCUS_TEXT[state];
    items.push({
      label: text.label,
      title: text.title,
      onSelect: state === "add" ? focus.add : state === "remove" ? focus.remove : () => {},
      ...(state === "full" && { disabled: true }),
    });
  }
  for (const kind of ["focus", "follow"] as const) {
    items.push({
      label: mode?.kind === kind && mode.key === key ? CAMERA_MODE_TEXT[kind].stop : CAMERA_MODE_TEXT[kind].start,
      onSelect: () => toggle(kind),
    });
  }
  return items;
}

/** What the agent's tool can ask: a mode, stop, or an aircraft into / out of the running focus. */
export type CameraModeRequest = CameraModeKind | "stop" | "add" | "remove";

/** What a camera-mode request did, as the agent's tool reports it. */
export type CameraModeResult =
  | { changed: true; mode: CameraModeRequest; aircraft?: string }
  | { changed: false; reason: string };

export type CameraModeAction =
  | { type: "start"; kind: CameraModeKind; key: string }
  /** The same mode on the same aircraft stops it; anything else starts. */
  | { type: "toggle"; kind: CameraModeKind; key: string }
  | { type: "stop" }
  /** The user dragged the map. Follow ends (they want to look elsewhere);
   *  Focus stops only when asked (Esc, the pill's ×, a Stop action), and a
   *  press on the map that moves a few pixels is a drag too. */
  | { type: "userDrag" }
  /** "Add to focus": another aircraft held by a running Focus. */
  | { type: "addFocus"; key: string }
  | { type: "removeFocus"; key: string }
  /** The aircraft is no longer on the map: the mode ends, or an added one drops out. */
  | { type: "trackGone"; key: string };

export function cameraModeReducer(state: CameraMode, action: CameraModeAction): CameraMode {
  switch (action.type) {
    case "start":
      return state?.kind === action.kind && state.key === action.key ? state : { kind: action.kind, key: action.key };
    case "toggle":
      return state?.kind === action.kind && state.key === action.key ? null : { kind: action.kind, key: action.key };
    case "stop":
      return null;
    case "userDrag":
      return state?.kind === "focus" ? state : null;
    case "addFocus": {
      if (state?.kind !== "focus" || state.key === action.key) return state;
      const added = state.added ?? [];
      if (added.includes(action.key) || added.length >= FOCUS_MAX_ADDED) return state;
      return { ...state, added: [...added, action.key] };
    }
    case "removeFocus":
    case "trackGone": {
      if (!state) return state;
      if (action.type === "trackGone" && state.key === action.key) return null;
      if (!state.added?.includes(action.key)) return state;
      return { ...state, added: state.added.filter((k) => k !== action.key) };
    }
  }
}

/** Trail kept in the frame: the last 10 minutes when positions carry times... */
export const FOCUS_TRAIL_MS = 10 * 60_000;
/** ...otherwise the last positions by count. */
export const FOCUS_TRAIL_COUNT = 30;
/** Nearby traffic framed with the aircraft: the nearest, within the radius. */
export const FOCUS_NEIGHBOURS = 8;
export const FOCUS_RADIUS_NM = 25;
/**
 * The antenna is framed only this close. Further away it would shrink the
 * aircraft and its surroundings, which is what Focus is for.
 */
export const ANTENNA_MAX_NM = 60;

function positionAt(t: AircraftTrack, i: number): GeoPoint {
  const p = isColumnar(t.positions) ? t.positions.get(i) : t.positions[i];
  return { lat: p[0], lng: p[1], altM: p[2] != null ? p[2] * FT_TO_M : null };
}

function trailPoints(t: AircraftTrack): GeoPoint[] {
  const n = t.positions.length;
  const times = t.position_times;
  let from = Math.max(0, n - FOCUS_TRAIL_COUNT);
  if (times && times.length === n && n > 0 && Number.isFinite(times[n - 1])) {
    const since = times[n - 1] - FOCUS_TRAIL_MS;
    from = n;
    while (from > 0 && !(times[from - 1] < since)) from--;
  }
  const out: GeoPoint[] = [];
  for (let i = from; i < n; i++) out.push(positionAt(t, i));
  return out;
}

/**
 * What Focus frames: the aircraft first, its recent trail, its nearest
 * neighbours and, when near enough, the antenna. Null without a position.
 */
export function focusPoints(
  t: AircraftTrack,
  tracks: Iterable<AircraftTrack>,
  receiver: { lat: number; lng: number } | null,
): { points: GeoPoint[]; antenna: boolean } | null {
  const self = trackPoint(t);
  if (!self) return null;
  const points: GeoPoint[] = [self, ...trailPoints(t)];
  const key = trackKey(t);
  const near: { d: number; p: GeoPoint }[] = [];
  for (const o of tracks) {
    if (trackKey(o) === key) continue;
    const p = trackPoint(o);
    if (!p) continue;
    const d = haversineDistanceNm(self.lat, self.lng, p.lat, p.lng);
    if (d <= FOCUS_RADIUS_NM) near.push({ d, p });
  }
  near.sort((a, b) => a.d - b.d);
  for (const n of near.slice(0, FOCUS_NEIGHBOURS)) points.push(n.p);
  const antenna = receiver != null && haversineDistanceNm(self.lat, self.lng, receiver.lat, receiver.lng) <= ANTENNA_MAX_NM;
  if (antenna) points.push({ lat: receiver.lat, lng: receiver.lng, altM: 0 });
  return { points, antenna };
}

/** True when a screen point is in the outer margin of the view, or off it. */
export function nearEdge(x: number, y: number, width: number, height: number, marginFrac = 0.15): boolean {
  const mx = width * marginFrac;
  const my = height * marginFrac;
  return !(x >= mx && x <= width - mx && y >= my && y <= height - my);
}

/** A bearing in MapLibre's range, [-180, 180). */
function wrap(deg: number): number {
  return ((((deg + 180) % 360) + 360) % 360) - 180;
}

/** The chase camera's bearing: the heading turned by the user's offset; the current one without a heading. */
export function chaseBearing(heading: number | null, offset: number, current: number): number {
  return heading == null ? current : wrap(heading + offset);
}

/** How far the user turned the chase camera off the heading, the short way round. */
export function bearingOffset(mapBearing: number, heading: number): number {
  return wrap(mapBearing - heading);
}

/**
 * Follow starts tilted, and wide enough to see the traffic around the
 * aircraft, not only the aircraft: at least CHASE_PITCH, never flatter than
 * the user had it; no closer than CHASE_ZOOM, never closer than they had it.
 * The user zooms in from there if they want it closer.
 */
export const CHASE_PITCH = 50;
/** App zoom (Leaflet units). */
export const CHASE_ZOOM = 9;

export function chaseStart(camera: { pitch: number; zoom: number }): { pitch: number; zoom: number } {
  return { pitch: Math.max(camera.pitch, CHASE_PITCH), zoom: Math.min(camera.zoom, CHASE_ZOOM) };
}
