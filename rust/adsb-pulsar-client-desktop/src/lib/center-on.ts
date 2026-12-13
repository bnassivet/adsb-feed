/**
 * "Center on": bring an object of interest back into view.
 *
 * The map moves to whatever the user is following. That can be one track,
 * several (their barycentre at the moment of the action), a ship or an antenna.
 * Every kind of entity reaches the map the same way:
 *
 *   EntityRef ──locator──▶ GeoPoint[] ──geoBarycenter / symmetricBounds──▶ camera
 *
 * A new kind of entity (event of interest, AIS station, ...) needs one variant
 * in `EntityRef` and one locator, nothing more. The map only ever sees points.
 *
 * Camera policy (DESIGN.md → Center on): the zoom, pitch and bearing are the
 * user's. The map zooms OUT just enough to show every target around their
 * barycentre, and never zooms in.
 */
import { trackKey, type AircraftTrack } from "./types";

export const FT_TO_M = 0.3048;

/** A position on the map; `altM` is the height it is drawn at (metres MSL, before exaggeration). */
export interface GeoPoint {
  lat: number;
  lng: number;
  altM?: number | null;
}

/** Anything the map can center on. */
export type EntityRef =
  /** By `trackKey()`: live, history, DB history, imported or OpenSky. */
  | { kind: "track"; key: string }
  | { kind: "vessel"; mmsi: number }
  /** By source_id; omitted = the receiver the app is showing. */
  | { kind: "receiver"; id?: string };

export type Locator = (ref: EntityRef) => GeoPoint | null;

/** What a Center on did, as the agent's tool reports it. */
export type CenterResult =
  | { centered: true; count: number; latitude: number; longitude: number; zoom: number | null }
  | { centered: false; reason: string };

/** One function per kind; a kind without one locates nothing. */
export interface Locators {
  track?: (key: string) => GeoPoint | null;
  vessel?: (mmsi: number) => GeoPoint | null;
  receiver?: (id: string | undefined) => GeoPoint | null;
}

export function makeLocator(l: Locators): Locator {
  return (ref) => {
    switch (ref.kind) {
      case "track":
        return l.track?.(ref.key) ?? null;
      case "vessel":
        return l.vessel?.(ref.mmsi) ?? null;
      case "receiver":
        return l.receiver?.(ref.id) ?? null;
    }
  };
}

/** The positions of the refs that have one, in order. */
export function resolveTargets(refs: readonly EntityRef[], locate: Locator): GeoPoint[] {
  const out: GeoPoint[] = [];
  for (const ref of refs) {
    const p = locate(ref);
    if (p) out.push(p);
  }
  return out;
}

const RAD = Math.PI / 180;

/**
 * The barycentre of points on the sphere: the mean of their unit vectors,
 * projected back. Unlike a mean of degrees it does not land on the far side of
 * the globe for two aircraft either side of ±180°. Altitude is the mean of the
 * known ones, null when none is known.
 */
export function geoBarycenter(points: readonly GeoPoint[]): GeoPoint | null {
  if (points.length === 0) return null;
  if (points.length === 1) {
    const p = points[0];
    return { lat: p.lat, lng: p.lng, altM: p.altM ?? null };
  }
  let x = 0;
  let y = 0;
  let z = 0;
  let altSum = 0;
  let altN = 0;
  for (const p of points) {
    const phi = p.lat * RAD;
    const lam = p.lng * RAD;
    x += Math.cos(phi) * Math.cos(lam);
    y += Math.cos(phi) * Math.sin(lam);
    z += Math.sin(phi);
    if (p.altM != null && Number.isFinite(p.altM)) {
      altSum += p.altM;
      altN += 1;
    }
  }
  const lng = Math.atan2(y, x) / RAD;
  const lat = Math.atan2(z, Math.hypot(x, y)) / RAD;
  return { lat, lng, altM: altN > 0 ? altSum / altN : null };
}

/** Web Mercator's latitude limit. */
const MAX_LAT = 85.051129;
const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * RAD) / 2));
const invMercY = (y: number) => (2 * Math.atan(Math.exp(y)) - Math.PI / 2) / RAD;

/**
 * The smallest box centred on `center` (in Web Mercator, as the screen is) that
 * holds every point, as `[[west, south], [east, north]]`. Fitting this box, not
 * the points' own bounding box, keeps the barycentre at the centre of the
 * screen. Longitudes are unwrapped around the centre, so east may exceed 180
 * (or west go below -180) across the antimeridian. MapLibre accepts that.
 */
export function symmetricBounds(
  center: GeoPoint,
  points: readonly GeoPoint[],
): [[number, number], [number, number]] {
  const yc = mercY(center.lat);
  let dx = 0;
  let dy = 0;
  for (const p of points) {
    const d = ((((p.lng - center.lng + 180) % 360) + 360) % 360) - 180;
    dx = Math.max(dx, Math.abs(d));
    dy = Math.max(dy, Math.abs(mercY(p.lat) - yc));
  }
  return [
    [center.lng - dx, invMercY(yc - dy)],
    [center.lng + dx, invMercY(yc + dy)],
  ];
}

/** Where the camera goes: the centre, at the current zoom unless the targets need it lower. */
export function centerPlan(
  center: GeoPoint,
  currentZoom: number,
  fitZoom: number | null,
): { center: GeoPoint; zoom: number } {
  const zoom = fitZoom != null && Number.isFinite(fitZoom) ? Math.min(currentZoom, fitZoom) : currentZoom;
  return { center, zoom };
}

/** A track where the map draws it now; null without a position. */
export function trackPoint(t: AircraftTrack): GeoPoint | null {
  if (t.latitude == null || t.longitude == null) return null;
  return { lat: t.latitude, lng: t.longitude, altM: t.altitude != null ? t.altitude * FT_TO_M : null };
}

/**
 * A ship: its live position, else the end of its loaded track (`[lon, lat]`,
 * deck.gl's order). Ships are drawn at sea level.
 */
export function vesselPoint(
  vessel: { latitude: number | null; longitude: number | null } | undefined,
  path: readonly (readonly [number, number])[] | undefined,
): GeoPoint | null {
  if (vessel && vessel.latitude != null && vessel.longitude != null) {
    return { lat: vessel.latitude, lng: vessel.longitude, altM: 0 };
  }
  const end = path?.at(-1);
  return end ? { lat: end[1], lng: end[0], altM: 0 } : null;
}

/** Whether a key press belongs to a field being typed in, not to the map. */
export function isTypingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  if (el instanceof HTMLInputElement) {
    return !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "image"].includes(el.type);
  }
  const ce = el.getAttribute("contenteditable");
  return el.isContentEditable || (ce !== null && ce !== "false");
}

/**
 * The track an id names, as the agent may give it: a track key, a hex ident or
 * a callsign (trimmed, any case). The key comes back, since it is what the map
 * knows the track by (a DB history flight's key is not its hex).
 */
export function trackRefById(tracks: readonly AircraftTrack[], id: string): EntityRef | null {
  const want = id.trim().toUpperCase();
  if (!want) return null;
  const hit =
    tracks.find((t) => trackKey(t).toUpperCase() === want) ??
    tracks.find((t) => t.hex_ident.toUpperCase() === want) ??
    tracks.find((t) => t.callsign?.trim().toUpperCase() === want);
  return hit ? { kind: "track", key: trackKey(hit) } : null;
}
