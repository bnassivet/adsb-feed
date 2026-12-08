import { describe, it, expect } from "vitest";
import type { ScatterplotLayer } from "@deck.gl/layers";
import { DotLayerBuilder, DOT_STYLE, SELECTED_EXTRA_RADIUS, dotSets } from "../deck-dot-layers";
import type { AircraftTrack, Positions } from "../types";
import { altitudeMatrix } from "../map-gl/altitude";

function track(hex: string, positions: Positions): AircraftTrack {
  return {
    hex_ident: hex, callsign: null, altitude: 30_000, ground_speed: null, track: null,
    latitude: null, longitude: null, vertical_rate: null, squawk: null, is_on_ground: null,
    timestamp: "", positions, first_seen: 0, last_seen: 0,
  } as AircraftTrack;
}

const A = track("A", [[45, -73, 10_000], [45.1, -73.1, 11_000], [45.2, -73.2, 12_000]]);
const B = track("B", [[46, -74, 5_000], [46.1, -74.1, 6_000]]);
const NONE = new Set<string>();

type Data = { length: number; attributes: { getPosition: { value: Float32Array; size: number } } };
const ids = (layers: unknown[]) => (layers as ScatterplotLayer[]).map((l) => l.id);
const dataOf = (layers: unknown[], id: string) => (layers as ScatterplotLayer[]).find((l) => l.id === id)!.props.data as unknown as Data;

describe("DotLayerBuilder", () => {
  it("draws each set as its chunks, bottom to top in the order given", () => {
    const b = new DotLayerBuilder();
    const layers = b.build(
      [
        { type: "history", tracks: [A], colorMode: "plot" },
        { type: "live", tracks: [B], colorMode: "track" },
      ],
      NONE,
      "dark",
    );
    expect(ids(layers)).toEqual(["history-hot", "live-hot"]);
  });

  it("adds a bigger layer of the selected tracks above their set", () => {
    const b = new DotLayerBuilder();
    const layers = b.build([{ type: "live", tracks: [A, B], colorMode: "track" }], new Set(["A"]), "dark") as ScatterplotLayer[];
    expect(ids(layers)).toEqual(["live-hot", "live-selected"]);
    expect(layers[1].props.getRadius).toBe(DOT_STYLE.live.radius + SELECTED_EXTRA_RADIUS);
    expect(dataOf(layers, "live-selected").length).toBe(3);
  });

  it("keeps the data identity of an unchanged set, so deck.gl uploads nothing", () => {
    const b = new DotLayerBuilder();
    const sets = [{ type: "history" as const, tracks: [A], colorMode: "plot" as const }];
    const first = b.build(sets, NONE, "dark");
    const again = b.build(sets, NONE, "dark");
    expect(dataOf(again, "history-hot")).toBe(dataOf(first, "history-hot"));
  });

  it("packs three floats a point with altitude, two without", () => {
    const sets = [{ type: "live" as const, tracks: [A], colorMode: "plot" as const }];
    expect(dataOf(new DotLayerBuilder({ withAltitude: true }).build(sets, NONE, "dark"), "live-hot").attributes.getPosition.size).toBe(3);
    expect(dataOf(new DotLayerBuilder().build(sets, NONE, "dark"), "live-hot").attributes.getPosition.size).toBe(2);
  });

  it("passes a model matrix through (the pitch-dependent altitude scale)", () => {
    const m = altitudeMatrix(0.5);
    const layers = new DotLayerBuilder({ withAltitude: true }).build(
      [{ type: "live", tracks: [A], colorMode: "plot" }],
      NONE,
      "dark",
      { modelMatrix: m },
    ) as ScatterplotLayer[];
    expect(layers[0].props.modelMatrix).toBe(m);
  });

  it("maps a picked layer and index back to the set and the point", () => {
    const b = new DotLayerBuilder();
    b.build(
      [
        { type: "history", tracks: [A], colorMode: "plot" },
        { type: "live", tracks: [B], colorMode: "plot" },
      ],
      NONE,
      "dark",
    );
    expect(b.pick("live-hot", 1)).toMatchObject({ type: "live", dot: { lat: 46.1, lng: -74.1, isLast: true } });
    expect(b.pick("history-hot", 0)?.dot.track).toBe(A);
    expect(b.pick("nope", 0)).toBeNull();
  });

  it("forgets a set that is no longer shown", () => {
    const b = new DotLayerBuilder();
    b.build([{ type: "live", tracks: [A], colorMode: "plot" }], NONE, "dark");
    expect(b.build([], NONE, "dark")).toEqual([]);
    expect(b.pick("live-hot", 0)).toBeNull();
  });
});

describe("dotSets", () => {
  const base = {
    trajectoryStyle: "dots" as const,
    historyTracks: [A],
    dbHistoryTracks: [B],
    importedTracks: [A],
    tracks: [B],
    showPositions: true,
    historyColorMode: "track" as const,
    liveColorMode: "plot" as const,
  };

  it("lists the four sets bottom to top; DB History and imported always colour by point", () => {
    expect(dotSets(base).map((s) => [s.type, s.colorMode])).toEqual([
      ["history", "track"],
      ["dbHistory", "plot"],
      ["imported", "plot"],
      ["live", "plot"],
    ]);
  });

  it("is empty in line style: tracks are drawn as lines then", () => {
    expect(dotSets({ ...base, trajectoryStyle: "line" })).toEqual([]);
  });

  it("leaves out live dots when positions are hidden, and empty sets", () => {
    expect(dotSets({ ...base, showPositions: false, dbHistoryTracks: [] }).map((s) => s.type)).toEqual(["history", "imported"]);
  });
});

describe("DotLayerBuilder in 3D (the MapLibre map)", () => {
  type LineData = {
    length: number;
    attributes: { getSourcePosition: { value: Float32Array; size: number }; getTargetPosition: { value: Float32Array; size: number } };
  };
  const lineData = (layers: unknown[], id: string) =>
    (layers as ScatterplotLayer[]).find((l) => l.id === id)!.props.data as unknown as LineData;

  it("draws dots facing the camera when asked, so a tilted map shows discs, not ellipses", () => {
    const sets = [{ type: "live" as const, tracks: [A], colorMode: "plot" as const }];
    const billboard = new DotLayerBuilder({ withAltitude: true, billboard: true }).build(sets, NONE, "dark") as ScatterplotLayer[];
    expect(billboard[0].props.billboard).toBe(true);
    const flat = new DotLayerBuilder().build(sets, NONE, "dark") as ScatterplotLayer[];
    expect(flat[0].props.billboard).toBe(false);
  });

  it("adds no drop lines unless asked (a flat map has nothing to drop)", () => {
    const layers = new DotLayerBuilder({ withAltitude: true }).build(
      [{ type: "live", tracks: [A, B], colorMode: "plot" }],
      new Set(["A"]),
      "dark",
    );
    expect(ids(layers).some((id) => id.includes("drop"))).toBe(false);
  });

  it("drops a line from each live aircraft's current position to the ground, below the dots", () => {
    const layers = new DotLayerBuilder({ withAltitude: true }).build(
      [{ type: "live", tracks: [A, B], colorMode: "plot" }],
      NONE,
      "dark",
      { dropLines: true },
    );
    expect(ids(layers)).toEqual(["live-drop-heads", "live-hot"]);
    const d = lineData(layers, "live-drop-heads");
    expect(d.length).toBe(2);
    const src = d.attributes.getSourcePosition.value;
    const dst = d.attributes.getTargetPosition.value;
    // A's last point: -73.2, 45.2 at 12,000 ft.
    expect(Array.from(src.slice(0, 3))).toEqual([expect.closeTo(-73.2), expect.closeTo(45.2), expect.closeTo(3657.6)]);
    expect(Array.from(dst.slice(0, 3))).toEqual([expect.closeTo(-73.2), expect.closeTo(45.2), 0]);
  });

  it("drops a curtain under every point of the selected tracks, in every set", () => {
    const layers = new DotLayerBuilder({ withAltitude: true }).build(
      [{ type: "history", tracks: [A, B], colorMode: "plot" }],
      new Set(["A"]),
      "dark",
      { dropLines: true },
    );
    expect(ids(layers)).toEqual(["history-drop-selected", "history-hot", "history-selected"]);
    expect(lineData(layers, "history-drop-selected").length).toBe(3);
  });

  it("lets drop lines follow the altitude scale like the dots", () => {
    const m = altitudeMatrix(2);
    const layers = new DotLayerBuilder({ withAltitude: true }).build(
      [{ type: "live", tracks: [A], colorMode: "plot" }],
      NONE,
      "dark",
      { dropLines: true, modelMatrix: m },
    ) as ScatterplotLayer[];
    expect(layers.every((l) => l.props.modelMatrix === m)).toBe(true);
  });

  it("does not pick drop lines: hovering a stem must not show a dot tooltip", () => {
    const b = new DotLayerBuilder({ withAltitude: true });
    b.build([{ type: "live", tracks: [A], colorMode: "plot" }], NONE, "dark", { dropLines: true });
    expect(b.pick("live-drop-heads", 0)).toBeNull();
  });
});
