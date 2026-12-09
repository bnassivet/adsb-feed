import { describe, expect, it } from "vitest";
import { BUILDINGS_ATTRIBUTION, BUILDINGS_COLOR, BUILDINGS_HOST, BUILDINGS_MIN_ZOOM, BUILDINGS_SOURCE_LAYER, BUILDINGS_TILEJSON, DEFAULT_BUILDINGS_OPACITY } from "../buildings";

describe("buildings: OpenFreeMap's OSM buildings", () => {
  it("reads tiles through the TileJSON, whose tile paths carry the release date", () => {
    expect(BUILDINGS_TILEJSON.startsWith(`${BUILDINGS_HOST}/`)).toBe(true);
    expect(BUILDINGS_TILEJSON).not.toContain("{z}");
  });

  it("uses the OpenMapTiles building layer, which starts at zoom 13 (app zoom 14)", () => {
    expect(BUILDINGS_SOURCE_LAYER).toBe("building");
    expect(BUILDINGS_MIN_ZOOM).toBe(14);
  });

  it("credits OpenFreeMap, OpenMapTiles and OpenStreetMap (ODbL)", () => {
    for (const name of ["OpenFreeMap", "OpenMapTiles", "OpenStreetMap"]) expect(BUILDINGS_ATTRIBUTION).toContain(name);
  });

  it("has a colour per theme and a default opacity in range", () => {
    expect(BUILDINGS_COLOR.light).not.toBe(BUILDINGS_COLOR.dark);
    expect(DEFAULT_BUILDINGS_OPACITY).toBeGreaterThan(0);
    expect(DEFAULT_BUILDINGS_OPACITY).toBeLessThanOrEqual(1);
  });
});
