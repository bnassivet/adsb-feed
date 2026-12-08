import { describe, it, expect } from "vitest";
import type { PathLayer } from "@deck.gl/layers";
import { trackPaths, trackPathLayer, TRACK_LAYER_PREFIX } from "../tracks";
import { track } from "./fixtures";
import { cachedAltitudeToColor } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import { altitudeMatrix } from "../../altitude";
import { ColumnarPositions } from "@/lib/types";

const A = track("A", [[45, -73, 10_000], [45.1, -73.1, null]], { altitude: 12_000 });
const B = track("B", [[46, -74, 5_000], [46.1, -74.1, 6_000]]);
const SHORT = track("S", [[47, -75, 1_000]]);
const NONE = new Set<string>();

describe("trackPaths", () => {
  it("packs each drawable track as lng, lat, altitude in metres (unknown on the ground)", () => {
    const [p] = trackPaths("history", [A, SHORT], NONE, "dark");
    expect(Array.from(p.path)).toEqual([-73, 45, expect.closeTo(3048), -73.1, 45.1, 0]);
    expect(p.key).toBe("A");
    expect(p.track).toBe(A);
  });

  it("reads columnar positions too", () => {
    const c = track("C", new ColumnarPositions(Float64Array.of(1, 2), Float64Array.of(3, 4), Float64Array.of(NaN, 1000)));
    expect(Array.from(trackPaths("live", [c], NONE, "dark")[0].path)).toEqual([3, 1, 0, 4, 2, expect.closeTo(304.8)]);
  });

  it("styles history like Leaflet: the track's altitude colour, thin and faint, bolder when selected", () => {
    const [a, b] = trackPaths("history", [A, B], new Set(["B"]), "dark");
    expect(a.color).toEqual([...cssToRgb(cachedAltitudeToColor(12_000, "dark")), Math.round(0.25 * 255)]);
    expect(a.width).toBe(1);
    expect(b.width).toBe(3);
    expect(b.color[3]).toBe(Math.round(0.7 * 255));
  });

  it("draws selected history and live tracks last, so they sit on top", () => {
    expect(trackPaths("history", [A, B], new Set(["A"]), "dark").map((p) => p.key)).toEqual(["B", "A"]);
    expect(trackPaths("live", [A, B], new Set(["A"]), "dark").map((p) => p.key)).toEqual(["B", "A"]);
  });

  it("colours DB History cyan and imported indigo, dashing imported unless selected", () => {
    const [db] = trackPaths("dbHistory", [A], NONE, "dark");
    expect(db.color).toEqual([0x06, 0xb6, 0xd4, Math.round(0.5 * 255)]);
    expect(db.dash).toEqual([0, 0]);
    const [imp, impSel] = trackPaths("imported", [A, B], new Set(["B"]), "dark");
    expect(imp.color.slice(0, 3)).toEqual([0x81, 0x8c, 0xf8]);
    expect(imp.dash).toEqual([3, 2]);
    expect(impSel.dash).toEqual([0, 0]);
  });

  it("styles live tracks by their altitude colour, 2 px, 4 px when selected", () => {
    const [a, b] = trackPaths("live", [A, B], new Set(["B"]), "dark");
    expect([a.width, a.color[3]]).toEqual([2, Math.round(0.6 * 255)]);
    expect([b.width, b.color[3]]).toEqual([4, Math.round(0.9 * 255)]);
  });
});

describe("trackPathLayer", () => {
  it("draws one pickable, pixel-wide PathLayer per kind, with its id prefix", () => {
    const layer = trackPathLayer("history", trackPaths("history", [A], NONE, "dark")) as PathLayer;
    expect(layer.id).toBe(`${TRACK_LAYER_PREFIX}history`);
    expect(layer.props.pickable).toBe(true);
    expect(layer.props.widthUnits).toBe("pixels");
    expect(layer.props.positionFormat).toBe("XYZ");
  });

  it("keeps its width on screen when the map is tilted, rather than lying flat", () => {
    expect((trackPathLayer("live", []) as PathLayer).props.billboard).toBe(true);
  });

  it("dashes imported tracks only", () => {
    const imp = trackPathLayer("imported", []) as PathLayer;
    const hist = trackPathLayer("history", []) as PathLayer;
    expect(imp.props.extensions.length).toBe(1);
    expect(hist.props.extensions.length).toBe(0);
  });

  it("applies the altitude model matrix", () => {
    const m = altitudeMatrix(3);
    expect((trackPathLayer("live", [], { modelMatrix: m }) as PathLayer).props.modelMatrix).toBe(m);
  });
});
