import { describe, it, expect } from "vitest";
import type { PathLayer, PolygonLayer, ScatterplotLayer, IconLayer } from "@deck.gl/layers";
import { OPENSKY_LAYER_PREFIX, openSkyLayers, openSkyLines, openSkyAreaData, openSkyPoints, openSkyAircraft } from "../opensky";
import { EMPTY_OPENSKY_MAP, type ExternalTrack, type OpenSkyMapData } from "@/lib/opensky";
import { cachedAltitudeToColor } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import { openSkyWaypointTooltipHtml } from "@/lib/dot-tooltip";
import { trackKeyOfPick } from "../../pointer";
import { track } from "./fixtures";

const M = 0.3048;
const VIOLET = cssToRgb("#a78bfa");

const ext = (hex: string, extra: Partial<ExternalTrack> = {}): ExternalTrack =>
  ({
    ...track(hex, [[47, -2, 30_000], [47.1, -2, 31_000]], { latitude: 47.1, longitude: -2, altitude: 31_000, track: 90, callsign: "<AFR1>", last_seen: 1_000 }),
    track_id: `osky:${hex}`,
    source: "opensky",
    matched: [],
    times: [0, 10_000],
    last_update_ms: 0,
    position_ms: 0,
    origin_country: null,
    ...extra,
  }) as ExternalTrack;

const point = (lat: number, alt: number | null, time = 100) => ({ lat, lng: -1, time, altitude: alt });

const data: OpenSkyMapData = {
  ...EMPTY_OPENSKY_MAP,
  tracks: [ext("3C6444")],
  areas: [
    { id: "a", north: 48, south: 47, east: -1, west: -2 },
    { id: "b", north: 46, south: 45, east: -1, west: -3, pin: true, description: "<b>port</b>" },
  ],
  connectors: [{ hex: "3C6444", from: [46.9, -2.1], to: [47, -2] }],
  backfills: [{ hex: "AAAAAA", selectKey: "AAAAAA", callsign: null, path: [[46, -1], [46.5, -1]], points: [point(46, 10_000), point(46.5, null)] }],
  history: [
    {
      key: "db:B",
      selectKey: "db:B",
      hex: "BBBBBB",
      callsign: "BAW1",
      path: [[45, -1], [45.5, -1], [46, -1]],
      gaps: [[[45.5, -1], [46, -1]]],
      waypoints: [point(45, 5_000), point(45.5, 6_000), point(46, 7_000)],
    },
  ],
};

describe("openSkyLines", () => {
  const lines = openSkyLines(data, new Set(["db:B"]), "dark");
  const byKind = (k: string) => lines.filter((l) => l.kind === k);

  it("backfills and histories: violet, dotted, at their waypoints' altitudes", () => {
    const [b] = byKind("backfill");
    expect(b.key).toBe("AAAAAA");
    expect(b.path).toEqual([[-1, 46, 10_000 * M], [-1, 46.5, 0]]);
    expect(b.color).toEqual([...VIOLET, Math.round(0.7 * 255)]);
    expect(b.width).toBe(2);
    expect(b.dash).toEqual([1, 3]);
    const [h] = byKind("history");
    expect(h.width).toBe(3);
  });

  it("the stretches OpenSky fills: solid and wider, lifted to their waypoints", () => {
    const [g] = byKind("gap");
    expect(g.key).toBe("db:B");
    expect(g.path).toEqual([[-1, 45.5, 6_000 * M], [-1, 46, 7_000 * M]]);
    expect(g.dash).toEqual([0, 0]);
    expect(g.width).toBe(4);
  });

  it("a live trail: dashed in its altitude colour, at its altitudes", () => {
    const [t] = byKind("trail");
    expect(t.key).toBe("osky:3C6444");
    expect(t.path).toEqual([[-2, 47, 30_000 * M], [-2, 47.1, 31_000 * M]]);
    expect(t.color).toEqual([...cssToRgb(cachedAltitudeToColor(31_000, "dark")), Math.round(0.75 * 255)]);
    expect(t.width).toBe(1.5);
    expect(t.dash).toEqual([5 / 1.5, 5 / 1.5]);
  });

  it("a gap connector selects nothing, and rides at the height OpenSky picks the aircraft up", () => {
    const [c] = byKind("connector");
    expect(c.key).toBeNull();
    expect(c.path).toEqual([[-2.1, 46.9, 30_000 * M], [-2, 47, 30_000 * M]]);
  });
});

describe("openSkyAreaData", () => {
  const [plain, pinned] = openSkyAreaData(data.areas);

  it("draws each area's symbology on the ground, its dashes in line widths", () => {
    expect(plain.polygon).toEqual([[-2, 47], [-1, 47], [-1, 48], [-2, 48], [-2, 47]]);
    expect(plain.width).toBe(1.5);
    expect(plain.dash).toEqual([4, 8 / 3]);
    expect(plain.fill).toEqual([...VIOLET, Math.round(0.04 * 255)]);
    expect(pinned.dash).toEqual([0, 0]);
  });

  it("carries the tooltip, the user's description escaped, and the pin badge", () => {
    expect(pinned.tooltip).toContain("pinned");
    expect(pinned.tooltip).toContain("&lt;b&gt;port");
    expect(pinned.badge).toEqual({ position: [-3, 46], text: "📌" });
    expect(plain.badge).toBeNull();
  });
});

describe("openSkyPoints", () => {
  it("one dot per filled-in position, by altitude, ringed violet, selecting its flight", () => {
    const pts = openSkyPoints(data, new Set(), "dark");
    expect(pts.map((p) => p.key)).toEqual(["AAAAAA", "AAAAAA", "db:B", "db:B", "db:B", "osky:3C6444", "osky:3C6444"]);
    const p = pts[0];
    expect(p.position).toEqual([-1, 46, 10_000 * M]);
    expect(p.fill).toEqual([...cssToRgb(cachedAltitudeToColor(10_000, "dark")), Math.round(0.9 * 255)]);
    expect(p.radius).toBe(3);
    expect(p.tooltip).toBe(openSkyWaypointTooltipHtml({ hex: "AAAAAA", callsign: null }, 10_000, 100));
    expect(openSkyPoints(data, new Set(["db:B"]), "dark")[2].radius).toBe(4);
  });
});

describe("openSkyAircraft", () => {
  it("the hollow aircraft at its altitude, with its age and an escaped callsign", () => {
    const [a] = openSkyAircraft(data.tracks, new Set(["3C6444"]), "dark", 31_000);
    expect(a.key).toBe("osky:3C6444");
    expect(a.position).toEqual([-2, 47.1, 31_000 * M]);
    expect(a.heading).toBe(90);
    expect(a.selected).toBe(true);
    expect(a.tooltip).toContain("&lt;AFR1&gt; · OpenSky");
    expect(a.tooltip).toContain("Position 30 s old");
  });
});

describe("openSkyLayers", () => {
  const layers = openSkyLayers(data, new Set(), "dark", 0, { atlas: null, badgeAtlas: null, camera: { bearing: 0, pitch: 0 } });
  const byId = (id: string) => layers.find((l) => l.id === `${OPENSKY_LAYER_PREFIX}${id}`)!;

  it("draws areas, lines, points and aircraft, in that order", () => {
    // No pin badge without its canvas atlas (browser only), no ring with nothing selected.
    expect(layers.map((l) => l.id)).toEqual(["opensky-areas", "opensky-lines", "opensky-points", "opensky-aircraft"]);
  });

  it("areas lie on the ground and only describe themselves", () => {
    const a = byId("areas") as PolygonLayer;
    expect((a.props.parameters as { depthCompare?: string }).depthCompare).toBe("always");
    expect(a.props.pickable).toBe(true);
  });

  it("a click on a line, a dot or an aircraft selects its flight", () => {
    const lines = byId("lines") as PathLayer;
    const pts = byId("points") as ScatterplotLayer;
    const ac = byId("aircraft") as IconLayer;
    expect(trackKeyOfPick(lines.id, { key: "db:B" })).toBe("db:B");
    expect(trackKeyOfPick(pts.id, { key: "AAAAAA" })).toBe("AAAAAA");
    expect(trackKeyOfPick(ac.id, { key: "osky:3C6444" })).toBe("osky:3C6444");
    expect(trackKeyOfPick("opensky-areas", { tooltip: "x" })).toBeNull();
    expect(trackKeyOfPick(lines.id, { key: null })).toBeNull();
  });

  it("draws nothing without data", () => {
    expect(openSkyLayers(EMPTY_OPENSKY_MAP, new Set(), "dark", 0, { atlas: null, badgeAtlas: null, camera: { bearing: 0, pitch: 0 } })).toEqual([]);
  });
});

describe("recorded OpenSky flights (track history, DB History)", () => {
  // Polled, polled, backfilled, backfilled, polled.
  const recorded: OpenSkyMapData = {
    ...EMPTY_OPENSKY_MAP,
    recorded: [{
      key: "osky:CCCCCC_0",
      hex: "CCCCCC",
      callsign: "RYR1",
      points: [point(44, 20_000, 1), point(44.1, 21_000, 2), point(44.2, 22_000, 3), point(44.3, 23_000, 4), point(44.4, 24_000, 5)],
      backfilled: [false, false, true, true, false],
    }],
  };

  it("draws polled stretches as a live trail and backfilled ones as a backfill, joined", () => {
    const lines = openSkyLines(recorded, new Set(), "dark");
    expect(lines.map((l) => [l.kind, l.key, l.path.map((p) => p[1])])).toEqual([
      ["trail", "osky:CCCCCC_0", [44, 44.1]],
      ["backfill", "osky:CCCCCC_0", [44.1, 44.2, 44.3, 44.4]],
    ]);
    const [trail, backfill] = lines;
    expect(trail.color).toEqual([...cssToRgb(cachedAltitudeToColor(24_000, "dark")), Math.round(0.75 * 255)]);
    expect(trail.dash).toEqual([5 / 1.5, 5 / 1.5]);
    expect(backfill.color).toEqual([...VIOLET, Math.round(0.7 * 255)]);
    expect(backfill.dash).toEqual([1, 3]);
  });

  it("is wider when selected", () => {
    const lines = openSkyLines(recorded, new Set(["osky:CCCCCC_0"]), "dark");
    expect(lines.map((l) => l.width)).toEqual([3, 3]);
  });

  it("draws every position as a violet-ringed OpenSky dot selecting the flight", () => {
    const pts = openSkyPoints(recorded, new Set(), "dark");
    expect(pts.map((p) => p.key)).toEqual(Array(5).fill("osky:CCCCCC_0"));
    expect(pts[0].tooltip).toBe(openSkyWaypointTooltipHtml({ hex: "CCCCCC", callsign: "RYR1" }, 20_000, 1));
  });

  it("a flight of one position is a dot and no line", () => {
    const one: OpenSkyMapData = { ...EMPTY_OPENSKY_MAP, recorded: [{ key: "k", hex: "C", callsign: null, points: [point(44, 1)], backfilled: [false] }] };
    expect(openSkyLines(one, new Set(), "dark")).toEqual([]);
    expect(openSkyPoints(one, new Set(), "dark")).toHaveLength(1);
  });

  it("a line-only point stays in the line but draws no dot", () => {
    const joined: OpenSkyMapData = {
      ...EMPTY_OPENSKY_MAP,
      recorded: [{ key: "k", hex: "C", callsign: null, points: [point(44, 1), point(44.1, 1), point(44.2, 1)], backfilled: [false, false, false], dot: [false, true, false] }],
    };
    expect(openSkyLines(joined, new Set(), "dark")[0].path).toHaveLength(3);
    expect(openSkyPoints(joined, new Set(), "dark").map((p) => p.position[1])).toEqual([44.1]);
  });
});
