import { describe, it, expect } from "vitest";
import type { IconLayer, ScatterplotLayer } from "@deck.gl/layers";
import { aircraftData, aircraftLayers, AIRCRAFT_ICON_MAPPING, AIRCRAFT_LAYER_ID, aircraftAtlasShape } from "../aircraft";
import { track } from "./fixtures";
import { cachedAltitudeToColor } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import { screenHeading } from "../../screen-heading";

const A = track("A", [], { latitude: 45, longitude: -73, altitude: 10_000, track: 90 });
const B = track("B", [], { latitude: 46, longitude: -74, altitude: null, track: null });
const NOWHERE = track("N", [], { latitude: null, longitude: null });
const NONE = new Set<string>();

describe("aircraftData", () => {
  it("places each located aircraft at its altitude in metres, unknown on the ground", () => {
    const [a, b] = aircraftData([A, B, NOWHERE], NONE, "dark");
    expect(a.position).toEqual([-73, 45, expect.closeTo(3048)]);
    expect(b.position).toEqual([-74, 46, 0]);
  });

  it("keeps the heading, unknown as north", () => {
    const [a, b] = aircraftData([A, B], NONE, "dark");
    expect(a.heading).toBe(90);
    expect(b.heading).toBe(0);
  });

  it("colours by altitude, 24 px, 36 px when selected, selected drawn last", () => {
    const data = aircraftData([A, B], new Set(["A"]), "dark");
    expect(data.map((d) => d.key)).toEqual(["B", "A"]);
    const [b, a] = data;
    expect(a.color).toEqual([...cssToRgb(cachedAltitudeToColor(10_000, "dark")), Math.round(0.9 * 255)]);
    expect([b.size, a.size]).toEqual([24, 36]);
    expect([b.selected, a.selected]).toEqual([false, true]);
  });
});

describe("aircraftLayers", () => {
  const atlas = { width: 1, height: 1 } as unknown as HTMLCanvasElement;

  it("draws outline, fill and a ring around the selected ones; only the fill is picked", () => {
    const layers = aircraftLayers(aircraftData([A, B], new Set(["A"]), "dark"), atlas);
    expect(layers.map((l) => l.id)).toEqual([`${AIRCRAFT_LAYER_ID}-outline`, AIRCRAFT_LAYER_ID, `${AIRCRAFT_LAYER_ID}-ring`]);
    const [outline, fill, ring] = layers as [IconLayer, IconLayer, ScatterplotLayer];
    expect(fill.props.pickable).toBe(true);
    expect(outline.props.pickable).toBe(false);
    expect(ring.props.pickable).toBe(false);
    expect((ring.props.data as unknown[]).length).toBe(1);
  });

  it("faces the camera, so a tilted map does not shrink the icons", () => {
    const [outline, fill] = aircraftLayers(aircraftData([A], NONE, "dark"), atlas) as IconLayer[];
    expect(fill.props.billboard).toBe(true);
    expect(outline.props.billboard).toBe(true);
    expect(fill.props.sizeUnits).toBe("pixels");
    expect(fill.props.iconMapping).toBe(AIRCRAFT_ICON_MAPPING);
  });

  it("points each icon along its heading as seen on screen (deck.gl angles are counter-clockwise)", () => {
    const camera = { bearing: 30, pitch: 60 };
    const [, fill] = aircraftLayers(aircraftData([A], NONE, "dark"), atlas, { camera }) as IconLayer[];
    const getAngle = fill.props.getAngle as (d: unknown) => number;
    expect(getAngle(aircraftData([A], NONE, "dark")[0])).toBeCloseTo(-screenHeading(90, 30, 60));
    expect(fill.props.updateTriggers.getAngle).toEqual([30, 60]);
  });

  it("leaves out the ring when nothing is selected", () => {
    expect(aircraftLayers(aircraftData([A], NONE, "dark"), atlas).map((l) => l.id)).not.toContain(`${AIRCRAFT_LAYER_ID}-ring`);
  });
});

describe("the icon atlas", () => {
  it("maps a fill, an outline and OpenSky's dashed hollow icon, all masks, centred, apart", () => {
    const xs = new Set<number>();
    for (const name of ["fill", "outline", "hollow"] as const) {
      xs.add(AIRCRAFT_ICON_MAPPING[name].x);
      const m = AIRCRAFT_ICON_MAPPING[name];
      expect(m.mask).toBe(true);
      expect([m.anchorX, m.anchorY]).toEqual([m.width / 2, m.height / 2]);
    }
    expect(xs.size).toBe(3);
  });

  it("is the aircraft arrow, nose up", () => {
    const pts = aircraftAtlasShape(24);
    expect(pts[0]).toEqual([12, 2]);
    expect(pts).toHaveLength(4);
  });
});
