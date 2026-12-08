/**
 * Whether the map asks for @2x tiles. Leaflet's own test, kept for MapLibre:
 * tiles fetched for prefetch must match what the map will ask for, or a
 * downloaded area is stored under keys the map never reads.
 */
export function isRetina(): boolean {
  return typeof window !== "undefined" && (window.devicePixelRatio ?? 1) > 1;
}
