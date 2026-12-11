import { describe, it, expect } from "vitest";
import type { Layer } from "@deck.gl/core";
import { LineLayer, PathLayer, ScatterplotLayer } from "@deck.gl/layers";
import { LEG_SHADE, LegLayerBuilder, legSetsOf, openSkyLegSets, type LegBuildOptions } from "../legs";
import type { MapTheme } from "@/lib/colors";
import { EMPTY_OPENSKY_MAP, type ExternalTrack, type OpenSkyMapData } from "@/lib/opensky";
import { GROUND_PARAMETERS } from "../ground";
import { altitudeMatrix } from "../../altitude";
import { track } from "./fixtures";
import type { DotSet } from "@/lib/deck-dot-layers";

const A = track("A", [[45, -73, 10_000], [45.1, -73.1, 11_000], [45.2, -73.2, 12_000]]);
const B = track("B", [[46, -74, 5_000], [46.1, -74.1, 6_000]]);
const NONE = new Set<string>();
const LINES: LegBuildOptions = { style: "lines", opacity: 0.3 };
const MARKERS: LegBuildOptions = { style: "markers", opacity: 0.3 };

type Attr = { value: Float32Array; size: number };
type LegData = { length: number; attributes: Record<string, Attr> };
const ids = (layers: Layer[]) => layers.map((l) => l.id);
const byId = (layers: Layer[], id: string) => layers.find((l) => l.id === id)!;
const dataOf = (layers: Layer[], id: string) => byId(layers, id).props.data as unknown as LegData;
const xyz = (a: Float32Array, i: number) => Array.from(a.slice(i * 3, i * 3 + 3));

/** The map's path: dot sets to leg sets, then layers. */
const buildLegs = (b: LegLayerBuilder, sets: DotSet[], selected: ReadonlySet<string>, theme: MapTheme, opts: LegBuildOptions) =>
  b.build(legSetsOf(sets, selected), theme, opts);

const live = (tracks = [A, B]): DotSet[] => [{ type: "live", tracks, colorMode: "plot" }];

describe("LegLayerBuilder, lines to the ground", () => {
  it("drops a line from each live aircraft's current position to the ground", () => {
    const layers = buildLegs(new LegLayerBuilder(), live(), NONE, "dark", LINES);
    expect(ids(layers)).toEqual(["live-leg-heads"]);
    expect(byId(layers, "live-leg-heads")).toBeInstanceOf(LineLayer);
    const d = dataOf(layers, "live-leg-heads");
    expect(d.length).toBe(2);
    // A's last point: -73.2, 45.2 at 12,000 ft.
    expect(xyz(d.attributes.getSourcePosition.value, 0)).toEqual([expect.closeTo(-73.2), expect.closeTo(45.2), expect.closeTo(3657.6)]);
    expect(xyz(d.attributes.getTargetPosition.value, 0)).toEqual([expect.closeTo(-73.2), expect.closeTo(45.2), 0]);
  });

  it("hangs a leg under an aircraft seen once: one point is no trail, but it is a position", () => {
    const once = track("O", [[45, -73, 10_000]]);
    const layers = buildLegs(new LegLayerBuilder(), live([once]), NONE, "dark", LINES);
    expect(dataOf(layers, "live-leg-heads").length).toBe(1);
  });

  it("drops a curtain under every point of the selected tracks, in every set, heads only for live", () => {
    const layers = buildLegs(new LegLayerBuilder(), [{ type: "history", tracks: [A, B], colorMode: "plot" }], new Set(["A"]), "dark", LINES);
    expect(ids(layers)).toEqual(["history-leg-selected"]);
    expect(dataOf(layers, "history-leg-selected").length).toBe(3);
  });

  it("draws nothing for a set with no selection and no heads", () => {
    expect(buildLegs(new LegLayerBuilder(), [{ type: "imported", tracks: [A], colorMode: "plot" }], NONE, "dark", LINES)).toEqual([]);
  });

  it("follows the altitude scale like the dots, and is never pickable", () => {
    const m = altitudeMatrix(2);
    const layers = buildLegs(new LegLayerBuilder(), live(), new Set(["A"]), "dark", { ...LINES, modelMatrix: m });
    expect(layers.length).toBe(2);
    expect(layers.every((l) => l.props.modelMatrix === m && l.props.pickable === false)).toBe(true);
  });
});

describe("LegLayerBuilder, markers on the ground", () => {
  it("lays a flat disc on the ground under each point instead of a line", () => {
    const layers = buildLegs(new LegLayerBuilder(), live(), new Set(["A"]), "dark", MARKERS);
    expect(ids(layers)).toEqual(["live-leg-marker-selected", "live-leg-marker-heads"]);
    expect(layers.every((l) => l instanceof ScatterplotLayer)).toBe(true);
    const heads = byId(layers, "live-leg-marker-heads") as ScatterplotLayer;
    expect(heads.props.getRadius).toBe(3);
    expect(heads.props.billboard).toBe(false);
    expect(heads.props.pickable).toBe(false);
    expect(heads.props.parameters).toBe(GROUND_PARAMETERS);
    const pos = dataOf(layers, "live-leg-marker-heads").attributes.getPosition.value;
    expect(xyz(pos, 0)).toEqual([expect.closeTo(-73.2), expect.closeTo(45.2), 0]);
    expect(dataOf(layers, "live-leg-marker-selected").length).toBe(3);
  });
});

describe("LegLayerBuilder opacity", () => {
  it("applies the opacity to the layer, not to the colours", () => {
    for (const opts of [LINES, MARKERS]) {
      const layers = buildLegs(new LegLayerBuilder(), live(), NONE, "dark", { ...opts, opacity: 0.45 });
      expect(layers[0].props.opacity).toBe(0.45);
    }
  });

  it("reuses the same buffers when only the opacity moves, so a slider drag uploads nothing", () => {
    const b = new LegLayerBuilder();
    const sets = live();
    const sel = new Set(["A"]);
    // As the map memoizes it: the leg sets change only with tracks or selection.
    const legSets = legSetsOf(sets, sel);
    const first = b.build(legSets, "dark", LINES);
    const second = b.build(legSets, "dark", { ...LINES, opacity: 0.8 });
    for (const id of ids(first)) expect(byId(second, id).props.data).toBe(byId(first, id).props.data);
  });

  it("rebuilds when the tracks change", () => {
    const b = new LegLayerBuilder();
    const first = buildLegs(b, live([A]), NONE, "dark", LINES);
    const second = buildLegs(b, live([A, B]), NONE, "dark", LINES);
    expect(dataOf(second, "live-leg-heads").length).toBe(2);
    expect(byId(second, "live-leg-heads").props.data).not.toBe(byId(first, "live-leg-heads").props.data);
  });
});


describe("LegLayerBuilder ground track", () => {
  type PathData = { length: number; startIndices: Uint32Array; attributes: Record<string, Attr> };

  it("draws no ground track unless asked", () => {
    const layers = buildLegs(new LegLayerBuilder(), live(), new Set(["A"]), "dark", MARKERS);
    expect(layers.some((l) => l instanceof PathLayer)).toBe(false);
  });

  it("links each selected track's ground points, under its legs, in either style", () => {
    for (const opts of [LINES, MARKERS]) {
      const layers = buildLegs(new LegLayerBuilder(), 
        [{ type: "history", tracks: [A, B], colorMode: "plot" }],
        new Set(["A", "B"]),
        "dark",
        { ...opts, groundTrack: true },
      );
      expect(ids(layers)[0]).toBe("history-leg-ground-track");
      const path = byId(layers, "history-leg-ground-track") as PathLayer;
      expect(path.props.opacity).toBe(0.3);
      expect(path.props.pickable).toBe(false);
      expect(path.props.parameters).toBe(GROUND_PARAMETERS);
      const d = path.props.data as unknown as PathData;
      expect(d.length).toBe(2);
      expect(Array.from(d.startIndices.slice(0, 2))).toEqual([0, 3]);
      const pos = d.attributes.getPath.value;
      expect(pos.length).toBe(15);
      for (let i = 2; i < pos.length; i += 3) expect(pos[i]).toBe(0);
    }
  });

  it("never links the live heads: different aircraft share no track", () => {
    const layers = buildLegs(new LegLayerBuilder(), live(), NONE, "dark", { ...MARKERS, groundTrack: true });
    expect(ids(layers)).toEqual(["live-leg-marker-heads"]);
  });
});

describe("openSkyLegSets", () => {
  const osky = (hex: string, positions: [number, number, number | null][]): ExternalTrack =>
    ({
      ...track(hex, positions),
      track_id: `osky:${hex}`,
      source: "opensky",
      matched: [],
      times: positions.map((_, i) => i * 1000),
      last_update_ms: 0,
      position_ms: 0,
      origin_country: null,
      latitude: positions.at(-1)?.[0] ?? null,
      longitude: positions.at(-1)?.[1] ?? null,
    }) as ExternalTrack;
  const X = osky("X", [[47, -1, 20_000], [47.1, -1.1, 21_000]]);
  const Y = osky("Y", [[48, -2, 30_000]]);
  const wp = (lat: number, lng: number, altitude: number | null) => ({ lat, lng, time: 0, altitude });
  const data: OpenSkyMapData = {
    ...EMPTY_OPENSKY_MAP,
    tracks: [X, Y],
    backfills: [{ hex: "B1", selectKey: "B1", callsign: null, path: [], points: [wp(1, 1, 1_000), wp(2, 2, 2_000)] }],
    history: [{ key: "H1", selectKey: "H1", hex: "H1", callsign: null, path: [], gaps: [], waypoints: [wp(3, 3, 3_000), wp(4, 4, 4_000), wp(5, 5, null)] }],
  };

  it("hangs heads under every OpenSky aircraft, nothing else when nothing is selected", () => {
    const [set] = openSkyLegSets(data, NONE);
    expect(set.type).toBe("opensky");
    expect(set.heads).toEqual([X, Y]);
    expect(set.curtain).toEqual([]);
  });

  it("puts a selected OpenSky flight's points in the curtain, by key or by hex", () => {
    expect(openSkyLegSets(data, new Set(["osky:X"]))[0].curtain).toEqual([X]);
    expect(openSkyLegSets(data, new Set(["Y"]))[0].curtain).toEqual([Y]);
  });

  it("takes selected backfills and history flights as tracks of their waypoints", () => {
    const { curtain } = openSkyLegSets(data, new Set(["B1", "H1"]))[0];
    expect(curtain.map((t) => t.positions)).toEqual([
      [[1, 1, 1_000], [2, 2, 2_000]],
      [[3, 3, 3_000], [4, 4, 4_000], [5, 5, null]],
    ]);
    // Distinct keys, so the buffers keep them apart.
    expect(new Set(curtain.map((t) => t.track_id)).size).toBe(2);
  });

  it("gives OpenSky legs and their ground track, like the receiver's", () => {
    const layers = new LegLayerBuilder().build(openSkyLegSets(data, new Set(["osky:X"])), "dark", { ...MARKERS, groundTrack: true });
    expect(ids(layers)).toEqual(["opensky-leg-ground-track", "opensky-leg-marker-selected", "opensky-leg-marker-heads"]);
    expect(dataOf(layers, "opensky-leg-marker-selected").length).toBe(2);
    expect(dataOf(layers, "opensky-leg-marker-heads").length).toBe(2);
  });

  it("is empty for no OpenSky data", () => {
    expect(openSkyLegSets(null, NONE)).toEqual([]);
    expect(openSkyLegSets(EMPTY_OPENSKY_MAP, NONE)).toEqual([]);
  });
});

describe("LegLayerBuilder colour", () => {
  const all = (opts: LegBuildOptions, theme: MapTheme = "dark") =>
    buildLegs(new LegLayerBuilder(), live(), new Set(["A"]), theme, { ...opts, groundTrack: true });
  const colorAttr = (l: Layer) => (l.props.data as unknown as LegData).attributes;

  it("colours legs by altitude by default, from the points' own colours", () => {
    for (const l of [...all(LINES), ...all(MARKERS)]) {
      const a = colorAttr(l);
      expect(a.getColor ?? a.getFillColor).toBeDefined();
    }
  });

  it("paints every leg, marker and ground track one grey matching the theme", () => {
    for (const theme of ["dark", "light"] as const) {
      for (const opts of [LINES, MARKERS]) {
        const layers = all({ ...opts, color: "shade" }, theme);
        expect(layers.length).toBe(3);
        for (const l of layers) {
          const a = colorAttr(l);
          expect(a.getColor ?? a.getFillColor).toBeUndefined();
          const p = l.props as unknown as { getColor?: unknown; getFillColor?: unknown };
          expect(p.getColor ?? p.getFillColor).toEqual(LEG_SHADE[theme]);
        }
      }
    }
    // Light grey on the dark map, dark grey on the light one.
    expect(LEG_SHADE.dark[0]).toBeGreaterThan(LEG_SHADE.light[0]);
  });

  it("switches colour without repacking the points", () => {
    const b = new LegLayerBuilder();
    const sets = legSetsOf(live(), new Set(["A"]));
    const alt = b.build(sets, "dark", LINES);
    const shade = b.build(sets, "dark", { ...LINES, color: "shade" });
    const pos = (ls: Layer[]) => (ls[0].props.data as unknown as LegData).attributes.getSourcePosition.value;
    expect(pos(shade)).toBe(pos(alt));
  });
});

describe("openSkyLegSets with recorded OpenSky flights", () => {
  it("hangs a curtain under a selected recorded flight", () => {
    const data: OpenSkyMapData = {
      ...EMPTY_OPENSKY_MAP,
      recorded: [{ key: "osky:C_0", hex: "C", callsign: null, points: [{ lat: 44, lng: -1, time: 1, altitude: 1_000 }], backfilled: [true] }],
    };
    expect(openSkyLegSets(data, NONE)).toEqual([]);
    const [set] = openSkyLegSets(data, new Set(["osky:C_0"]));
    expect(set.curtain.map((t) => t.positions)).toEqual([[[44, -1, 1_000]]]);
  });

  it("hangs no curtain under a line-only point", () => {
    const data: OpenSkyMapData = {
      ...EMPTY_OPENSKY_MAP,
      recorded: [{
        key: "osky:C_0", hex: "C", callsign: null, backfilled: [false, false], dot: [false, true],
        points: [{ lat: 44, lng: -1, time: 1, altitude: 1_000 }, { lat: 45, lng: -1, time: 2, altitude: 2_000 }],
      }],
    };
    const [set] = openSkyLegSets(data, new Set(["osky:C_0"]));
    expect(set.curtain.map((t) => t.positions)).toEqual([[[45, -1, 2_000]]]);
  });
});
