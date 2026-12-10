import type { SeaSettings } from "@/lib/sea";
import { DEPTH_ATTRIBUTION, EMODNET_WMS_URL, SEAMARK_ATTRIBUTION, SEAMARK_MAX_NATIVE_ZOOM, SEAMARK_MIN_ZOOM, SEAMARK_URL } from "@/lib/sea";
import type { RadarView } from "@/lib/radar";
import { RELIEF_DEM_ATTRIBUTION, RELIEF_DEM_MAX_ZOOM, RELIEF_DEM_URL } from "@/lib/relief";
import { BUILDINGS_ATTRIBUTION, BUILDINGS_COLOR, BUILDINGS_MIN_ZOOM, BUILDINGS_SOURCE_LAYER, BUILDINGS_TILEJSON } from "@/lib/buildings";
import { CLOUDS_ATTRIBUTION, CLOUDS_MAX_ZOOM, cloudTileUrl } from "@/lib/clouds";
import { describe, it, expect } from "vitest";
import { tileConfig } from "../../basemap";
import { buildStyle, BASEMAP_SOURCE } from "../style";

describe("buildStyle: the ground, as one MapLibre style", () => {
  it("is a version 8 style with a themed background under the base map", () => {
    const s = buildStyle({ basemap: tileConfig("dark"), theme: "dark" });
    expect(s.version).toBe(8);
    expect(s.layers.map((l) => l.id)).toEqual(["background", "basemap"]);
    const bg = s.layers[0];
    expect(bg.type).toBe("background");
    expect(buildStyle({ basemap: tileConfig("light"), theme: "light" }).layers[0]).not.toEqual(bg);
  });

  it("reads the base map through the tile cache, keyed by provider", () => {
    const s = buildStyle({ basemap: tileConfig("dark"), theme: "dark" });
    expect(s.sources[BASEMAP_SOURCE]).toEqual({
      type: "raster",
      tiles: ["cached://esri-dark/{z}/{x}/{y}"],
      tileSize: 256,
      maxzoom: 16,
      attribution: tileConfig("dark").attribution,
    });
  });

  it("never puts the provider's real URL (CARTO's carries the key) in the style", () => {
    const s = buildStyle({ basemap: tileConfig("dark", "secret"), theme: "dark" });
    expect(JSON.stringify(s)).not.toContain("secret");
    expect(s.sources[BASEMAP_SOURCE]).toMatchObject({ tiles: ["cached://carto-dark/{z}/{x}/{y}"], maxzoom: 20 });
  });

  it("keeps the same source and layer ids across themes, so setStyle's diff swaps tiles only", () => {
    const a = buildStyle({ basemap: tileConfig("dark"), theme: "dark" });
    const b = buildStyle({ basemap: tileConfig("light"), theme: "light" });
    expect(Object.keys(a.sources)).toEqual(Object.keys(b.sources));
    expect(a.layers.map((l) => l.id)).toEqual(b.layers.map((l) => l.id));
  });
});


describe("buildStyle: the ground under the data", () => {
  const sea: SeaSettings = { seamarks: true, seamarkOpacity: 0.9, depthColours: true, depthContours: false, depthOpacity: 0.4 };
  const radar: RadarView = {
    bounds: [44, -2, 48, 3],
    images: [
      { validTimeMs: 1, url: "data:image/png;base64,AA" },
      { validTimeMs: 2, url: "data:image/png;base64,BB" },
    ],
    shownMs: 2,
  };
  const clouds = { product: "top" as const, times: { cth: "2026-12-10T20:15:00Z" }, opacity: 0.6 };
  const full = (theme: "light" | "dark" = "light") =>
    buildStyle({ basemap: tileConfig(theme), theme, relief: { show: true, opacity: 0.6 }, sea, radar, radarOpacity: 0.7, clouds, buildings: { show: true, opacity: 0.8 } });
  type AnyLayer = { type: string; minzoom?: number; filter?: unknown; "source-layer"?: string; paint: Record<string, unknown> };
  const layer = (s: ReturnType<typeof buildStyle>, id: string) => s.layers.find((l) => l.id === id) as unknown as AnyLayer;

  it("stacks base map, relief, depth, clouds, radar, seamarks, then buildings on top", () => {
    // Clouds under the radar: rain, where there is any, stays readable through them.
    expect(full().layers.map((l) => l.id)).toEqual(["background", "basemap", "relief", "sea-depth", "clouds", "radar-1", "radar-2", "seamarks", "buildings"]);
  });

  it("draws EUMETSAT clouds through the clouds protocol, at the map's theme, credited", () => {
    const s = full();
    expect(s.sources.clouds).toEqual({
      type: "raster",
      tiles: [cloudTileUrl("top", "light", clouds.times)],
      tileSize: 512,
      maxzoom: CLOUDS_MAX_ZOOM,
      attribution: CLOUDS_ATTRIBUTION,
    });
    expect((full("dark").sources.clouds as { tiles: string[] }).tiles[0]).toBe(cloudTileUrl("top", "dark", clouds.times));
    expect(layer(s, "clouds").paint["raster-opacity"]).toBeCloseTo(0.6);
    expect(layer(full("dark"), "clouds").paint["raster-opacity"]).toBeCloseTo(0.6 * 0.85);
  });

  it("scales cloud tiles smoothly (linear), never as blocks", () => {
    expect(layer(full(), "clouds").paint["raster-resampling"]).toBe("linear");
  });

  it("asks cloud cover for both its frames", () => {
    const times = { clm: "2026-12-10T20:15:00Z", ir: "2026-12-10T20:20:00Z" };
    const s = buildStyle({ basemap: tileConfig("light"), theme: "light", clouds: { product: "mask", times, opacity: 0.6 } });
    expect((s.sources.clouds as { tiles: string[] }).tiles[0]).toBe(cloudTileUrl("mask", "light", times));
  });

  it("keeps the clouds' ids across frames, so a new frame patches the source", () => {
    const next = buildStyle({ basemap: tileConfig("light"), theme: "light", clouds: { ...clouds, times: { cth: "2026-12-10T20:30:00Z" } } });
    expect(Object.keys(next.sources)).toContain("clouds");
    expect((next.sources.clouds as { tiles: string[] }).tiles[0]).toContain("2026-12-10T20%3A30%3A00Z");
  });

  it("extrudes OpenFreeMap's OSM buildings from their own TileJSON", () => {
    const s = full();
    expect(s.sources.buildings).toEqual({ type: "vector", url: BUILDINGS_TILEJSON, attribution: BUILDINGS_ATTRIBUTION });
    const b = layer(s, "buildings");
    expect(b.type).toBe("fill-extrusion");
    expect(b["source-layer"]).toBe(BUILDINGS_SOURCE_LAYER);
    expect(b.minzoom).toBe(BUILDINGS_MIN_ZOOM - 1);
    expect(b.paint["fill-extrusion-height"]).toEqual(["coalesce", ["get", "render_height"], 6]);
    expect(b.paint["fill-extrusion-base"]).toEqual(["coalesce", ["get", "render_min_height"], 0]);
    expect(b.paint["fill-extrusion-opacity"]).toBeCloseTo(0.8);
  });

  it("skips outlines whose building parts are drawn instead (hide_3d)", () => {
    expect(layer(full(), "buildings").filter).toEqual(["!=", ["get", "hide_3d"], true]);
  });

  it("colours buildings per theme and dims them at night", () => {
    expect(layer(full("light"), "buildings").paint["fill-extrusion-color"]).toBe(BUILDINGS_COLOR.light);
    expect(layer(full("dark"), "buildings").paint["fill-extrusion-color"]).toBe(BUILDINGS_COLOR.dark);
    expect(layer(full("dark"), "buildings").paint["fill-extrusion-opacity"]).toBeCloseTo(0.8 * 0.85);
  });

  it("leaves out what is switched off", () => {
    const s = buildStyle({ basemap: tileConfig("light"), theme: "light" });
    expect(s.layers.map((l) => l.id)).toEqual(["background", "basemap"]);
    expect(Object.keys(s.sources)).toEqual([BASEMAP_SOURCE]);
  });

  it("shades relief from Terrarium elevation, darkening only, by the relief opacity", () => {
    const s = full();
    expect(s.sources.relief).toMatchObject({ type: "raster-dem", encoding: "terrarium", tiles: [RELIEF_DEM_URL], maxzoom: RELIEF_DEM_MAX_ZOOM, attribution: RELIEF_DEM_ATTRIBUTION });
    const paint = layer(s, "relief").paint;
    expect(layer(s, "relief").type).toBe("hillshade");
    expect(paint["hillshade-shadow-color"]).toBe("rgba(0,0,0,0.6)");
    expect(paint["hillshade-highlight-color"]).toBe("rgba(255,255,255,0)");
  });

  it("asks EMODnet for 512 px Web Mercator WMS tiles of the chosen depth layers", () => {
    const s = full();
    const src = s.sources["sea-depth"] as { tiles: string[]; tileSize: number; attribution: string };
    expect(src.tileSize).toBe(512);
    expect(src.attribution).toBe(DEPTH_ATTRIBUTION);
    const url = new URL(src.tiles[0].replace("{bbox-epsg-3857}", "BBOX"));
    expect(url.origin + url.pathname).toBe(EMODNET_WMS_URL);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      service: "WMS",
      request: "GetMap",
      version: "1.3.0",
      layers: "emodnet:mean_multicolour",
      crs: "EPSG:3857",
      bbox: "BBOX",
      width: "512",
      height: "512",
      transparent: "true",
      format: "image/png",
    });
  });

  it("dims the sea overlays and the radar at night, as Leaflet did", () => {
    expect(layer(full("light"), "sea-depth").paint["raster-opacity"]).toBeCloseTo(0.4);
    expect(layer(full("dark"), "sea-depth").paint["raster-opacity"]).toBeCloseTo(0.4 * 0.85);
    expect(layer(full("dark"), "seamarks").paint["raster-opacity"]).toBeCloseTo(0.9 * 0.85);
    expect(layer(full("dark"), "radar-2").paint["raster-opacity"]).toBeCloseTo(0.7 * 0.85);
  });

  it("shows seamarks from app zoom SEAMARK_MIN_ZOOM (one less in MapLibre's zoom)", () => {
    expect(layer(full(), "seamarks").minzoom).toBe(SEAMARK_MIN_ZOOM - 1);
    expect(full().sources.seamarks).toMatchObject({ tiles: [SEAMARK_URL], tileSize: 256, maxzoom: SEAMARK_MAX_NATIVE_ZOOM, attribution: SEAMARK_ATTRIBUTION });
  });

  it("loads every radar frame and shows one: a frame change is an opacity change only", () => {
    const s = full();
    expect(s.sources["radar-1"]).toEqual({
      type: "image",
      url: "data:image/png;base64,AA",
      // [south, west, north, east] -> corners clockwise from top-left.
      coordinates: [[-2, 48], [3, 48], [3, 44], [-2, 44]],
    });
    expect(layer(s, "radar-1").paint["raster-opacity"]).toBe(0);
    expect(layer(s, "radar-2").paint["raster-opacity"]).toBeCloseTo(0.7);
    const next = buildStyle({ basemap: tileConfig("light"), theme: "light", radar: { ...radar, shownMs: 1 }, radarOpacity: 0.7 });
    expect(next.sources["radar-1"]).toEqual(s.sources["radar-1"]);
    expect(layer(next, "radar-1").paint["raster-opacity"]).toBeCloseTo(0.7);
  });

  it("puts no data layer into the style: those are deck.gl's", () => {
    for (const l of full().layers) expect(["background", "raster", "hillshade", "fill-extrusion"]).toContain(l.type);
  });
});

// deck.gl layers are not style sources, so MapLibre's attribution control
// would not credit them: each credit rides on an empty source of its own.
describe("buildStyle: credits for data drawn by deck.gl", () => {
  it("adds an empty, drawn source per credit, after the ground", () => {
    const s = buildStyle({ basemap: tileConfig("light"), theme: "light", attributions: ["OpenAIP", "AWC"] });
    expect(s.sources["credit-0"]).toEqual({ type: "geojson", data: { type: "FeatureCollection", features: [] }, attribution: "OpenAIP" });
    expect((s.sources["credit-1"] as { attribution: string }).attribution).toBe("AWC");
    expect(s.layers.slice(-2).map((l) => [l.id, l.type])).toEqual([
      ["credit-0", "circle"],
      ["credit-1", "circle"],
    ]);
  });

  it("adds none without credits", () => {
    expect(Object.keys(buildStyle({ basemap: tileConfig("light"), theme: "light" }).sources)).toEqual([BASEMAP_SOURCE]);
  });
});
