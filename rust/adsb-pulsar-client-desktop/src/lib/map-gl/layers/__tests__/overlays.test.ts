import { describe, it, expect } from "vitest";
import type { IconLayer, PathLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers";
import { receiverData, receiverLayer, RECEIVER_ICON_MAPPING, antennaShape } from "../receivers";
import { rangeLineData, rangeLineLayers, RANGE_DASH } from "../range-lines";
import { flightPathLayers } from "../flight-path";
import { simRoutePaths, simRouteLayer, SIM_LEG_COLORS } from "../sim-routes";
import { track } from "./fixtures";
import { greatCirclePoints, rangeLineLabel } from "@/lib/range-line";
import type { AgentTrajectory } from "@/lib/simulation-data";
import type { FlightPath } from "@/lib/flight-info";

const atlas = { width: 1, height: 1 } as unknown as HTMLCanvasElement;
const byId = (layers: unknown[], id: string) => (layers as { id: string }[]).find((l) => l.id === id) as never;

describe("receivers", () => {
  it("draws ours magenta and full, the others grey and dimmer, with tooltips", () => {
    const data = receiverData({ lat: 47, lng: -1.5, alt: 120 }, [{ id: "pi2", lat: 47.2, lng: -1.4 }]);
    expect(data.map((d) => [d.position, d.color[3]])).toEqual([
      [[-1.4, 47.2, 0], Math.round(0.55 * 255)],
      [[-1.5, 47, 0], 255],
    ]);
    expect(data[0].tooltip).toContain("Receiver pi2");
    expect(data[1].tooltip).toContain("Receiver");
    expect(data[1].tooltip).toContain((120).toLocaleString() + " ft");
    expect(data[1].size).toBe(16);
    expect(data[0].size).toBe(14);
  });

  it("is empty without a receiver", () => {
    expect(receiverData(undefined, [])).toEqual([]);
  });

  it("stands the antenna up on its foot, facing the camera", () => {
    const layer = receiverLayer(receiverData({ lat: 47, lng: -1.5, alt: null }, []), atlas) as IconLayer;
    expect(layer.props.billboard).toBe(true);
    expect(layer.props.pickable).toBe(true);
    const m = RECEIVER_ICON_MAPPING.antenna;
    expect([m.anchorX, m.anchorY]).toEqual([m.width / 2, m.height]);
    expect(antennaShape()[0]).toEqual([[12, 2], [12, 22]]);
  });
});

describe("range lines", () => {
  const origin = { lat: 47, lng: -1.5, alt: null };
  const t = track("A", [], { latitude: 47.5, longitude: -1, altitude: 10_000 });

  it("follows the great circle from the ground at the receiver up to the aircraft", () => {
    const [d] = rangeLineData(origin, [t]);
    const gc = greatCirclePoints([47, -1.5], [47.5, -1]);
    expect(d.path.length).toBe(gc.length);
    expect(d.path[0]).toEqual([-1.5, 47, 0]);
    expect(d.path.at(-1)).toEqual([-1, 47.5, expect.closeTo(3048)]);
    expect(d.text).toBe(rangeLineLabel(t, origin));
  });

  it("puts the chip at the path's midpoint, at the altitude there", () => {
    const [d] = rangeLineData(origin, [t]);
    expect(d.chip).toEqual(d.path[Math.floor(d.path.length / 2)]);
  });

  it("skips an aircraft with no distance to show", () => {
    expect(rangeLineData(origin, [track("N", [])])).toEqual([]);
  });

  it("draws a dashed magenta line and a chip on top; nothing picks", () => {
    const layers = rangeLineLayers(rangeLineData(origin, [t]), atlas, "dark");
    const line = byId(layers, "range-lines") as PathLayer;
    expect((line.props as unknown as { getDashArray: unknown }).getDashArray).toEqual(RANGE_DASH);
    expect(line.props.billboard).toBe(true);
    const text = byId(layers, "range-line-chips") as TextLayer;
    expect((text.props.parameters as { depthCompare?: string }).depthCompare).toBe("always");
    for (const l of layers as { props: { pickable: boolean } }[]) expect(l.props.pickable).toBe(false);
  });
});

describe("flight path", () => {
  const path: FlightPath = {
    airports: [
      { airport: { icao: "LFRS", iata: "NTE", name: "Nantes Atlantique", city: "Nantes", country: "France" }, position: [47.15, -1.6] },
      { airport: { icao: "LFPG", iata: "CDG", name: "Charles de Gaulle", city: "Paris", country: "France" }, position: [49, 2.55] },
    ] as FlightPath["airports"],
    legs: [[[47.15, -1.6], [49, 2.55]]],
  };

  it("draws the legs dashed on the ground, and airports with their role in the tooltip", () => {
    const layers = flightPathLayers(path);
    const legs = byId(layers, "flight-path-legs") as PathLayer;
    expect((legs.props.data as { path: number[][] }[])[0].path).toEqual([[-1.6, 47.15], [2.55, 49]]);
    const airports = byId(layers, "flight-path-airports") as ScatterplotLayer;
    const data = airports.props.data as { radius: number; tooltip: string }[];
    expect(data.map((a) => a.radius)).toEqual([5, 5]);
    expect(data[0].tooltip).toContain("LFRS / NTE · origin");
    expect(data[1].tooltip).toContain("destination");
    expect(airports.props.pickable).toBe(true);
  });
});

describe("simulated routes", () => {
  const traj: AgentTrajectory = {
    hex_ident: "SIM1",
    callsign: "<x>",
    category: "helicopter",
    waypoints: [
      { lat: 47, lng: -1.5, alt_ft: 0, speed_kts: 0, heading_deg: 0, phase: "ground", t_offset_s: 0, leg_index: 0 },
      { lat: 47.1, lng: -1.5, alt_ft: 1000, speed_kts: 90, heading_deg: 0, phase: "cruise", t_offset_s: 60, leg_index: 0 },
      { lat: 47.2, lng: -1.4, alt_ft: 2000, speed_kts: 90, heading_deg: 0, phase: "cruise", t_offset_s: 120, leg_index: 1 },
    ] as AgentTrajectory["waypoints"],
  };

  it("draws each leg at its altitudes, joined to the last, in the leg colours", () => {
    const legs = simRoutePaths([traj]);
    expect(legs.map((l) => l.path)).toEqual([
      [[-1.5, 47, 0], [-1.5, 47.1, expect.closeTo(304.8)]],
      [[-1.5, 47.1, expect.closeTo(304.8)], [-1.4, 47.2, expect.closeTo(609.6)]],
    ]);
    expect(legs[1].color.slice(0, 3)).not.toEqual(legs[0].color.slice(0, 3));
    expect(SIM_LEG_COLORS[0]).toBe("#38bdf8");
  });

  it("describes the route, escaped, with the leg when there are several", () => {
    const [first] = simRoutePaths([traj]);
    expect(first.tooltip).toContain("&lt;x&gt;");
    expect(first.tooltip).toContain("Simulated route (helicopter)");
    expect(first.tooltip).toContain("Leg 1 of 2");
    expect(first.tooltip).toContain("3 waypoints");
  });

  it("draws them dashed, faint, pickable for the tooltip", () => {
    const layer = simRouteLayer(simRoutePaths([traj])) as PathLayer;
    expect(layer.props.pickable).toBe(true);
    expect(layer.props.extensions.length).toBe(1);
  });
});
