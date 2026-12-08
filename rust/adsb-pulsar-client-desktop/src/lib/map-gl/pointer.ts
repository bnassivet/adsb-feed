/**
 * What a pointer event on the MapLibre map means. Pure: the map's listeners
 * pick with deck.gl, then ask these.
 */
import { AIRCRAFT_LAYER_ID } from "./layers/aircraft";
import { TRACK_LAYER_PREFIX } from "./layers/tracks";
import { OPENSKY_LAYER_PREFIX } from "./layers/opensky";

/**
 * The track a pick hit, if it is one that selects on click: a track's line,
 * a live aircraft, or anything OpenSky drew for a flight (line, dot,
 * aircraft). The receiver's dots don't, as on the Leaflet map.
 */
export function trackKeyOfPick(layerId: string | undefined, object: unknown): string | null {
  const selecting = layerId === AIRCRAFT_LAYER_ID || layerId?.startsWith(TRACK_LAYER_PREFIX) || layerId?.startsWith(OPENSKY_LAYER_PREFIX);
  if (!layerId || !selecting) return null;
  const key = (object as { key?: unknown } | null | undefined)?.key;
  return typeof key === "string" ? key : null;
}

/** Further than this between press and release, it was a drag (pan, or rotate with the right button). */
export const CLICK_TOLERANCE_PX = 4;

type Pt = { x: number; y: number };

export function isClick(down: Pt | null, up: Pt): boolean {
  if (!down) return false;
  return Math.hypot(up.x - down.x, up.y - down.y) <= CLICK_TOLERANCE_PX;
}

/** The tooltip HTML a picked datum carries (receivers, airports, routes), or null. */
export function tooltipOfPick(object: unknown): string | null {
  const t = (object as { tooltip?: unknown } | null | undefined)?.tooltip;
  return typeof t === "string" ? t : null;
}

/** A press that opens a menu when released in place: the right button, or Ctrl + click on a Mac. */
export function isSecondaryPress(e: { button: number; ctrlKey: boolean }, mac: boolean): boolean {
  return e.button === 2 || (mac && e.button === 0 && e.ctrlKey);
}
