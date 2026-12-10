import type { LayerSpecification, SourceSpecification, StyleSpecification } from "maplibre-gl";
import type { TileConfig } from "../basemap";
import type { MapTheme } from "../colors";
import type { RadarView } from "../radar";
import { CLOUDS_ATTRIBUTION, CLOUDS_MAX_ZOOM, cloudTileUrl, type CloudProduct, type CloudTimes } from "../clouds";
import { WMS_TILE_SIZE, wmsTileUrl } from "../wms";
import {
  BUILDINGS_ATTRIBUTION,
  BUILDINGS_COLOR,
  BUILDINGS_DEFAULT_HEIGHT_M,
  BUILDINGS_MIN_ZOOM,
  BUILDINGS_SOURCE_LAYER,
  BUILDINGS_TILEJSON,
} from "../buildings";
import { RELIEF_DEM_ATTRIBUTION, RELIEF_DEM_MAX_ZOOM, RELIEF_DEM_URL } from "../relief";
import {
  depthLayers,
  DEPTH_ATTRIBUTION,
  EMODNET_WMS_URL,
  SEAMARK_ATTRIBUTION,
  SEAMARK_MAX_NATIVE_ZOOM,
  SEAMARK_MIN_ZOOM,
  SEAMARK_URL,
  type SeaSettings,
} from "../sea";
import { cachedTileUrl } from "../tile-cache/protocol";
import { fromAppZoom } from "./zoom";

/**
 * The ground, as one MapLibre style. MapLibre owns what drapes over terrain
 * (base map, relief, sea, clouds, radar); deck.gl owns every piece of app data
 * (`buildDeckLayers`). Pure: `MapGlInner` applies it with
 * `map.setStyle(style, { diff: true })`, so ids must stay stable across
 * settings or the diff rebuilds what it could have patched.
 *
 * Stacked as Leaflet's panes were: base map, relief (250), sea depth (320),
 * clouds, radar (340), seamarks (345), then buildings on top: extrusions
 * stand above every flat overlay. Clouds sit under the radar so rain stays
 * readable through them. Attributions travel with each source, so the
 * attribution control lists exactly what is shown.
 */
export interface GroundSettings {
  basemap: TileConfig;
  theme: MapTheme;
  relief?: { show: boolean; opacity: number };
  /** OSM buildings, extruded (OpenFreeMap vector tiles). */
  buildings?: { show: boolean; opacity: number };
  sea?: SeaSettings;
  /** The radar frames and the one shown; null or absent while the layer is off. */
  radar?: RadarView | null;
  radarOpacity?: number;
  /** EUMETSAT satellite clouds: the frame shown; null or absent while the layer is off. */
  clouds?: CloudsView | null;
  /** Credits for what deck.gl draws (airspaces, METARs, weather): not style sources otherwise. */
  attributions?: readonly string[];
}

export interface CloudsView {
  product: CloudProduct;
  /** Each layer's frame, as the server names it (`cloudTileUrl`). */
  times: CloudTimes;
  opacity: number;
}

export const BASEMAP_SOURCE = "basemap";

/** Shown until tiles arrive, and where a tile fails: the base map's own tone. */
const BACKGROUND: Record<MapTheme, string> = { light: "#f2efe9", dark: "#1f1f1f" };
/** Bright overlays a little less bright at night, as on the Leaflet map. */
const NIGHT_FACTOR = 0.85;

export function buildStyle({ basemap, theme, relief, buildings, sea, radar, radarOpacity = 0, clouds, attributions = [] }: GroundSettings): StyleSpecification {
  const night = theme === "dark" ? NIGHT_FACTOR : 1;
  const sources: Record<string, SourceSpecification> = {
    [BASEMAP_SOURCE]: {
      type: "raster",
      // Through the tile cache: the URL names the provider, never the real
      // URL, which for CARTO carries the API key.
      tiles: [cachedTileUrl(basemap.provider)],
      tileSize: 256,
      maxzoom: basemap.maxZoom,
      attribution: basemap.attribution,
    },
  };
  const layers: LayerSpecification[] = [
    { id: "background", type: "background", paint: { "background-color": BACKGROUND[theme] } },
    { id: "basemap", type: "raster", source: BASEMAP_SOURCE },
  ];

  // Relief: MapLibre cannot multiply a hillshade raster over the base map,
  // so it shades elevation itself. Shadows only, at the relief opacity:
  // like multiply, flat ground and lit slopes leave the map unchanged.
  if (relief?.show) {
    sources.relief = {
      type: "raster-dem",
      encoding: "terrarium",
      tiles: [RELIEF_DEM_URL],
      tileSize: 256,
      maxzoom: RELIEF_DEM_MAX_ZOOM,
      attribution: RELIEF_DEM_ATTRIBUTION,
    };
    layers.push({
      id: "relief",
      type: "hillshade",
      source: "relief",
      paint: {
        "hillshade-shadow-color": `rgba(0,0,0,${relief.opacity})`,
        "hillshade-highlight-color": "rgba(255,255,255,0)",
        "hillshade-accent-color": `rgba(0,0,0,${relief.opacity / 2})`,
      },
    });
  }

  const depth = sea ? depthLayers({ colours: sea.depthColours, contours: sea.depthContours }) : null;
  if (sea && depth) {
    sources["sea-depth"] = { type: "raster", tiles: [wmsTileUrl(EMODNET_WMS_URL, depth)], tileSize: WMS_TILE_SIZE, attribution: DEPTH_ATTRIBUTION };
    layers.push({ id: "sea-depth", type: "raster", source: "sea-depth", paint: { "raster-opacity": sea.depthOpacity * night } });
  }

  // One frame: a new one, or a theme switch, changes the tile URL, and the
  // diff reloads the source under the same id. Tiles are redrawn by the
  // clouds:// protocol (density, smoothed heights); linear resampling keeps
  // MapLibre's own scaling smooth too.
  if (clouds) {
    sources.clouds = {
      type: "raster",
      tiles: [cloudTileUrl(clouds.product, theme, clouds.times)],
      tileSize: WMS_TILE_SIZE,
      maxzoom: CLOUDS_MAX_ZOOM,
      attribution: CLOUDS_ATTRIBUTION,
    };
    layers.push({ id: "clouds", type: "raster", source: "clouds", paint: { "raster-opacity": clouds.opacity * night, "raster-resampling": "linear" } });
  }

  // Every frame loaded, one shown: changing frame changes paint only, so the
  // diff patches an opacity and the animation never flashes blank.
  if (radar) {
    const [s, w, n, e] = radar.bounds;
    for (const img of radar.images) {
      const id = `radar-${img.validTimeMs}`;
      sources[id] = {
        type: "image",
        url: img.url,
        coordinates: [
          [w, n],
          [e, n],
          [e, s],
          [w, s],
        ],
      };
      layers.push({
        id,
        type: "raster",
        source: id,
        paint: { "raster-opacity": img.validTimeMs === radar.shownMs ? radarOpacity * night : 0, "raster-fade-duration": 0 },
      });
    }
  }

  if (sea?.seamarks) {
    sources.seamarks = { type: "raster", tiles: [SEAMARK_URL], tileSize: 256, maxzoom: SEAMARK_MAX_NATIVE_ZOOM, attribution: SEAMARK_ATTRIBUTION };
    layers.push({ id: "seamarks", type: "raster", source: "seamarks", minzoom: fromAppZoom(SEAMARK_MIN_ZOOM), paint: { "raster-opacity": sea.seamarkOpacity * night } });
  }

  // Flat footprints at pitch 0, heights once tilted. Interleaved with
  // deck.gl, roofs hide the aircraft behind them.
  if (buildings?.show) {
    sources.buildings = { type: "vector", url: BUILDINGS_TILEJSON, attribution: BUILDINGS_ATTRIBUTION };
    layers.push({
      id: "buildings",
      type: "fill-extrusion",
      source: "buildings",
      "source-layer": BUILDINGS_SOURCE_LAYER,
      minzoom: fromAppZoom(BUILDINGS_MIN_ZOOM),
      // OpenMapTiles flags an outline whose building:part pieces are drawn too.
      filter: ["!=", ["get", "hide_3d"], true],
      paint: {
        "fill-extrusion-color": BUILDINGS_COLOR[theme],
        "fill-extrusion-height": ["coalesce", ["get", "render_height"], BUILDINGS_DEFAULT_HEIGHT_M],
        "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
        "fill-extrusion-opacity": buildings.opacity * night,
      },
    });
  }

  // MapLibre credits only sources a drawn layer uses: an empty source with a
  // layer that draws nothing carries each credit.
  attributions.forEach((attribution, i) => {
    const id = `credit-${i}`;
    sources[id] = { type: "geojson", data: { type: "FeatureCollection", features: [] }, attribution };
    layers.push({ id, type: "circle", source: id });
  });

  return { version: 8, sources, layers };
}
