import { describe, it, expect } from "vitest";
import type { SolidPolygonLayer } from "@deck.gl/layers";
import {
  hullOutline,
  superstructureOutline,
  modelDimensions,
  toLonLat,
  shipModelParts,
  metresPerPixelAtEquator,
  sailTriangles,
  sailYaw,
  shipSailData,
  MAST_HEIGHT,
} from "../ship-models";
import { shipData, shipLayers, shipMmsiOfPick, shipZoomScale, SHIP_SIZE } from "../ships";
import { vessel } from "@/lib/__tests__/ais-fixtures";

const atlas = { width: 1, height: 1 } as unknown as HTMLCanvasElement;
const maxY = (pts: [number, number][]) => Math.max(...pts.map((p) => p[1]));
const minY = (pts: [number, number][]) => Math.min(...pts.map((p) => p[1]));
const maxX = (pts: [number, number][]) => Math.max(...pts.map((p) => p[0]));

describe("hull and superstructure (local metres, y forward, x starboard)", () => {
  it("is a hull of the given length and beam with a pointed bow", () => {
    const h = hullOutline(100, 20);
    expect(maxY(h)).toBe(50);
    expect(minY(h)).toBe(-50);
    expect(maxX(h)).toBe(10);
    // Only one point at the very front: the stem.
    expect(h.filter((p) => p[1] === 50)).toEqual([[0, 50]]);
  });

  it("puts the bridge aft on cargo ships and tankers, amidships on small craft", () => {
    const cargo = superstructureOutline(100, 20, "cargo");
    expect(maxY(cargo)).toBeLessThan(-10);
    const yacht = superstructureOutline(12, 4, "sailing");
    expect(minY(yacht)).toBeGreaterThan(-6);
    expect(maxY(yacht)).toBeLessThan(6);
    // Passenger ships: a long deckhouse.
    const ferry = superstructureOutline(100, 20, "passenger");
    expect(maxY(ferry) - minY(ferry)).toBeGreaterThan(40);
    // Inside the hull's beam.
    for (const s of [cargo, yacht, ferry]) expect(maxX(s)).toBeLessThan(10.01);
  });
});

describe("toLonLat", () => {
  it("turns the bow to the heading", () => {
    const centre: [number, number] = [0, 0];
    const [lonE, latE] = toLonLat(centre, 90, [0, 1000]);
    expect(lonE).toBeGreaterThan(0.008);
    expect(Math.abs(latE)).toBeLessThan(1e-9);
    const [lonN, latN] = toLonLat(centre, 0, [0, 1000]);
    expect(latN).toBeCloseTo(1000 / 111_320, 6);
    expect(Math.abs(lonN)).toBeLessThan(1e-9);
    // Starboard of a ship heading north is east.
    expect(toLonLat(centre, 0, [1000, 0])[0]).toBeGreaterThan(0);
  });
});

describe("modelDimensions", () => {
  const mpp = 10; // metres per pixel at the ship

  it("never draws smaller than the class's icon size", () => {
    const a = modelDimensions(vessel({ class: "A", length_m: 50, beam_m: 10 }), mpp);
    const b = modelDimensions(vessel({ class: "B", length_m: null, beam_m: null }), mpp);
    expect(a.lengthM).toBeCloseTo(SHIP_SIZE.A * mpp);
    expect(b.lengthM).toBeCloseTo(SHIP_SIZE.B * mpp);
    expect(a.lengthM).toBeGreaterThan(b.lengthM);
    // The real proportions survive the scaling.
    expect(a.beamM / a.lengthM).toBeCloseTo(10 / 50);
  });

  it("uses the real size once zoomed in past it", () => {
    const d = modelDimensions(vessel({ class: "A", length_m: 180, beam_m: 28 }), 0.5);
    expect([d.lengthM, d.beamM]).toEqual([180, 28]);
  });

  it("keeps the class difference before the size is known", () => {
    const a = modelDimensions(vessel({ class: "A", length_m: null, beam_m: null, ship_type: null }), 0.1);
    const b = modelDimensions(vessel({ class: "B", length_m: null, beam_m: null, ship_type: null }), 0.1);
    expect(a.lengthM).toBeGreaterThan(2 * b.lengthM);
  });

  it("converts zoom to metres per pixel (MapLibre's 512 px tiles)", () => {
    expect(metresPerPixelAtEquator(0)).toBeCloseTo(40_075_016.686 / 512);
    expect(metresPerPixelAtEquator(1)).toBeCloseTo(metresPerPixelAtEquator(0) / 2);
  });
});

describe("shipModelParts", () => {
  it("is a hull and a taller, lighter superstructure for a ship with a heading", () => {
    const [d] = shipData([vessel({ heading_deg: 45 })], null, 0);
    const parts = shipModelParts([d], 1);
    expect(parts.map((p) => p.part)).toEqual(["hull", "superstructure"]);
    const [hull, top] = parts;
    expect(top.elevation).toBeGreaterThan(hull.elevation);
    expect(top.color[0] + top.color[1] + top.color[2]).toBeGreaterThan(hull.color[0] + hull.color[1] + hull.color[2]);
    expect(hull.mmsi).toBe(d.mmsi);
    expect(hull.tooltip).toBe(d.tooltip);
    // The polygon is in lon/lat around the ship.
    expect(Math.abs(hull.polygon[0][0] - d.position[0])).toBeLessThan(0.1);
  });

  it("keeps an anchored ship's hull along its heading", () => {
    const [d] = shipData([vessel({ nav_status: 1, sog_kn: 0, heading_deg: 210 })], null, 0);
    expect(shipModelParts([d], 1).map((p) => p.part)).toEqual(["hull", "superstructure"]);
  });

  it("is a low round puck for a ship with no direction at all", () => {
    const [d] = shipData([vessel({ heading_deg: null, cog_deg: null })], null, 0);
    const parts = shipModelParts([d], 1);
    expect(parts.map((p) => p.part)).toEqual(["puck"]);
    expect(parts[0].polygon.length).toBeGreaterThanOrEqual(8);
  });
});

describe("shipLayers on a tilted map", () => {
  const data = shipData([vessel({ mmsi: 9, heading_deg: 90 })], 9, 0);

  it("draws extruded, lit, pickable models instead of icons, and still rings the selection", () => {
    const layers = shipLayers(data, atlas, { bearing: 0, pitch: 50 }, { mppEquator: 2, zoom: 14 });
    const model = layers[0] as SolidPolygonLayer;
    expect(model.constructor.name).toBe("SolidPolygonLayer");
    expect(model.props.extruded).toBe(true);
    expect(model.props.pickable).toBe(true);
    expect(shipMmsiOfPick(model.id, { mmsi: 9 })).toBe(9);
    expect(layers.map((l) => l.id)).toContain("ais-ships-ring");
  });

  it("keeps the flat icons on an untilted map", () => {
    const layers = shipLayers(data, atlas, { bearing: 0, pitch: 0 }, { mppEquator: 2, zoom: 14 });
    expect(layers[0].constructor.name).toBe("IconLayer");
  });
});

describe("ships grow as the map zooms in", () => {
  it("scales the size floor up past zoom 10, capped", () => {
    expect(shipZoomScale(8)).toBe(1);
    expect(shipZoomScale(10)).toBe(1);
    expect(shipZoomScale(12)).toBeCloseTo(2);
    expect(shipZoomScale(11)).toBeGreaterThan(shipZoomScale(10.5));
    expect(shipZoomScale(18)).toBe(3);
  });

  it("never gets smaller on screen as the map zooms in (3D model), known size or not", () => {
    for (const dims of [{ length_m: 180, beam_m: 28 }, { length_m: null, beam_m: null }]) {
      let last = 0;
      for (let z = 8; z <= 18; z += 0.25) {
        const mpp = metresPerPixelAtEquator(z) * Math.cos((46.5 * Math.PI) / 180);
        const lenPx = modelDimensions({ class: "A", ...dims }, mpp, shipZoomScale(z)).lengthM / mpp;
        expect(lenPx).toBeGreaterThanOrEqual(last - 1e-6);
        last = lenPx;
      }
    }
  });

  it("grows the flat icons and the 3D models with the zoom", () => {
    const data = shipData([vessel({ mmsi: 1, heading_deg: 0 })], null, 0);
    const icon = (z: number) =>
      (shipLayers(data, atlas, { bearing: 0, pitch: 0 }, { mppEquator: metresPerPixelAtEquator(z), zoom: z })[0].props as unknown as {
        getSize: (d: unknown) => number;
      }).getSize(data[0]);
    expect(icon(12)).toBeCloseTo(2 * icon(10));
    const modelLenPx = (z: number) => {
      const layer = shipLayers(data, atlas, { bearing: 0, pitch: 45 }, { mppEquator: metresPerPixelAtEquator(z), zoom: z })[0];
      const hull = (layer.props.data as { part: string; polygon: [number, number][] }[]).find((p) => p.part === "hull")!;
      const lats = hull.polygon.map((p) => p[1]);
      const mpp = metresPerPixelAtEquator(z) * Math.cos(46.5 * Math.PI / 180);
      return ((Math.max(...lats) - Math.min(...lats)) * 111_320) / mpp;
    };
    expect(modelLenPx(12)).toBeGreaterThan(1.9 * modelLenPx(10));
  });
});

describe("sails on sailing ships (3D)", () => {
  const sailing = (over: Parameters<typeof vessel>[0] = {}) =>
    shipData([vessel({ mmsi: 7, class: "B", ship_type: 36, length_m: 32, beam_m: 7, heading_deg: 90, ...over })], null, 0);

  it("are two triangles standing on the deck, along the keel, under the masthead", () => {
    const tris = sailTriangles();
    expect(tris).toHaveLength(2);
    for (const t of tris) {
      expect(t).toHaveLength(3);
      for (const [x, y, z] of t) {
        expect(Math.abs(x)).toBeLessThan(0.15); // close to the centreline
        expect(Math.abs(y)).toBeLessThanOrEqual(0.5); // within the hull's length
        expect(z).toBeGreaterThanOrEqual(0.05); // from the deck up
        expect(z).toBeLessThan(MAST_HEIGHT);
      }
    }
    // A tall rig: well above the hull's length.
    expect(Math.max(...tris.flat().map((p) => p[2]))).toBeGreaterThan(0.9);
  });

  it("turns the mesh to the heading (deck.gl yaw is counter-clockwise from east)", () => {
    expect(sailYaw(0)).toBe(0);
    expect(sailYaw(90)).toBe(-90);
    // The jib's tack, at the bow (+y), ends up on the heading: east for 90.
    const yaw = (sailYaw(90) * Math.PI) / 180;
    const [x, y] = [0, 0.46];
    expect(x * Math.cos(yaw) - y * Math.sin(yaw)).toBeGreaterThan(0.4);
  });

  it("is sized like the hull and only for sailing ships with a heading", () => {
    const mpp = 0.5;
    const [s] = shipSailData(sailing(), mpp, 1);
    expect(s.mmsi).toBe(7);
    expect(s.size).toBeCloseTo(modelDimensions({ class: "B", length_m: 32, beam_m: 7 }, mpp).lengthM);
    expect(s.yaw).toBe(-90);
    expect(shipSailData(shipData([vessel({ ship_type: 70, heading_deg: 90 })], null, 0), mpp, 1)).toEqual([]);
    expect(shipSailData(sailing({ heading_deg: null, cog_deg: null }), mpp, 1)).toEqual([]);
  });

  it("gives a sailing ship a mast as tall as the rig", () => {
    const parts = shipModelParts(sailing(), 0.5);
    const mast = parts.find((p) => p.part === "mast")!;
    const hull = parts.find((p) => p.part === "hull")!;
    expect(mast.elevation / hull.elevation).toBeCloseTo(MAST_HEIGHT / 0.05);
    expect(shipModelParts(shipData([vessel({ ship_type: 70, heading_deg: 0 })], null, 0), 0.5).some((p) => p.part === "mast")).toBe(false);
  });

  it("adds a pickable sails layer on a tilted map, none when flat", () => {
    const view = { mppEquator: 1, zoom: 14 };
    const tilted = shipLayers(sailing(), atlas, { bearing: 0, pitch: 50 }, view);
    const sails = tilted.find((l) => l.id === "ais-sails" || l.id === "ais-ships-sails")!;
    expect(sails.constructor.name).toBe("SimpleMeshLayer");
    expect(sails.props.pickable).toBe(true);
    expect(shipMmsiOfPick(sails.id, { mmsi: 7 })).toBe(7);
    const flat = shipLayers(sailing(), atlas, { bearing: 0, pitch: 0 }, view);
    expect(flat.some((l) => l.id.endsWith("-sails"))).toBe(false);
  });
});

describe("sails switched off", () => {
  const data = shipData([vessel({ mmsi: 7, class: "B", ship_type: 36, length_m: 32, beam_m: 7, heading_deg: 90 })], null, 0);
  const view = { mppEquator: 1, zoom: 14 };

  it("draws a bare hull: no sails layer and no mast", () => {
    const layers = shipLayers(data, atlas, { bearing: 0, pitch: 50 }, view, { sails: false });
    expect(layers.some((l) => l.id.endsWith("-sails"))).toBe(false);
    const parts = layers[0].props.data as { part: string }[];
    expect(parts.map((p) => p.part)).toEqual(["hull", "superstructure"]);
  });

  it("keeps them by default", () => {
    const layers = shipLayers(data, atlas, { bearing: 0, pitch: 50 }, view);
    expect(layers.some((l) => l.id.endsWith("-sails"))).toBe(true);
    expect((layers[0].props.data as { part: string }[]).some((p) => p.part === "mast")).toBe(true);
  });
});
