import type { MapTheme } from "./colors";

/**
 * Buildings: OpenStreetMap footprints and heights from OpenFreeMap's hosted
 * vector tiles (OpenMapTiles schema, keyless), extruded by MapLibre. Online
 * only, like relief and sea depth: offline buildings are PMTiles, phase 4
 * (`docs/MAP_ENGINES.md` -> Cache policy). Plan: `docs/plans/2026-12-09-map-buildings.md`.
 */

export const BUILDINGS_HOST = "https://tiles.openfreemap.org";
/** TileJSON, not a tile template: the tile paths carry the release date. */
export const BUILDINGS_TILEJSON = `${BUILDINGS_HOST}/planet`;
/** OpenMapTiles layer: `render_height`, `render_min_height`, `hide_3d`; z13-14. */
export const BUILDINGS_SOURCE_LAYER = "building";
/** App zoom (Leaflet scale): the tiles carry buildings from MapLibre zoom 13. */
export const BUILDINGS_MIN_ZOOM = 14;
export const DEFAULT_BUILDINGS_OPACITY = 0.8;
/** Two thirds of OSM buildings carry no height: give them a storey or two. */
export const BUILDINGS_DEFAULT_HEIGHT_M = 6;
export const BUILDINGS_ATTRIBUTION =
  '<a href="https://openfreemap.org">OpenFreeMap</a> <a href="https://www.openmaptiles.org/">© OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
/** Neutral, so aircraft colours stay the loudest thing on the map. */
export const BUILDINGS_COLOR: Record<MapTheme, string> = { light: "#c9c0b4", dark: "#4a4f5a" };
