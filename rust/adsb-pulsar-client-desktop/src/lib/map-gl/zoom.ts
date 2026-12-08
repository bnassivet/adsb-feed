/**
 * Zoom units. MapLibre counts 512 px tiles, Leaflet 256 px ones, so the same
 * view is one level lower in MapLibre. Every zoom the map hands to the rest of
 * the app (H3 resolution, seamark cells, the agent's panMapTo, "Center on
 * antenna" at 8) stays in Leaflet's unit, so no threshold had to change in the
 * port. Convert only at the MapLibre boundary.
 */
const OFFSET = 1;

/** MapLibre zoom -> the app's (Leaflet) zoom. */
export function toAppZoom(maplibreZoom: number): number {
  return maplibreZoom + OFFSET;
}

/** The app's (Leaflet) zoom -> MapLibre zoom. */
export function fromAppZoom(appZoom: number): number {
  return appZoom - OFFSET;
}
