import { describe, it, expect } from "vitest";
import type { IconLayer, PathLayer } from "@deck.gl/layers";
import { shipData, shipLayers, shipMmsiOfPick, shipZoomScale, SHIP_ICON_MAPPING, SHIP_STALE_MS, SHIP_SIZE, hullShape } from "../ships";
import { shipTrackData, shipTrackLayers, shipTrackPoints } from "../ship-tracks";
import { groupAisTracks } from "@/lib/ais-analysis";
import { shipColor } from "@/lib/ais";
import { cssToRgb } from "@/lib/deck-dots";
import { vessel } from "@/lib/__tests__/ais-fixtures";
import type { AisPositionRow } from "@/lib/ais";

const atlas = { width: 1, height: 1 } as unknown as HTMLCanvasElement;
const camera = { bearing: 0, pitch: 0 };

describe("shipData", () => {
  it("draws a hull along the heading, or a round marker at rest", () => {
    const d = shipData(
      [
        vessel({ mmsi: 1, heading_deg: 90 }),
        vessel({ mmsi: 2, nav_status: 1, sog_kn: 0 }),
        vessel({ mmsi: 3, heading_deg: null, cog_deg: null, sog_kn: 5 }),
        vessel({ mmsi: 4, latitude: null }),
      ],
      null,
      1_000,
    );
    expect(d.map((s) => [s.mmsi, s.icon])).toEqual([[1, "hull"], [2, "rest"], [3, "rest"]]);
    expect(d[0].heading).toBe(90);
    expect(d[0].position).toEqual([-2.7, 46.5, 0]);
  });

  it("fades a stale position, puts the selection last", () => {
    const d = shipData(
      [vessel({ mmsi: 1, last_position_ms: 0 }), vessel({ mmsi: 2, class: "B" }), vessel({ mmsi: 3 })],
      1,
      SHIP_STALE_MS + 1,
    );
    expect(d.map((s) => s.mmsi)).toEqual([2, 3, 1]);
    expect(d[2].color[3]).toBeLessThan(255);
    expect(d[2].selected).toBe(true);
    expect(d[0].size).toBeLessThan(d[1].size);
  });

  it("carries a tooltip with the name, type, status and speed", () => {
    const [d] = shipData([vessel({ nav_status: 5, sog_kn: 0.1 })], null, 1_000);
    expect(d.tooltip).toContain("SIM ATLANTIQUE");
    expect(d.tooltip).toContain("Cargo");
    expect(d.tooltip).toContain("Moored");
    expect(d.tooltip).toContain("0.1 kn");
    expect(d.tooltip).toContain("Class A");
  });

  it("escapes names", () => {
    const [d] = shipData([vessel({ name: "<b>X</b>" })], null, 0);
    expect(d.tooltip).not.toContain("<b>X</b>");
  });
});

describe("ship class and map theme", () => {
  const lum = ([r, g, b]: number[]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  it("sizes by AIS class alone, Class A clearly larger, whatever the ship type", () => {
    const d = shipData(
      [
        vessel({ mmsi: 1, class: "A", ship_type: null }),
        vessel({ mmsi: 2, class: "B", ship_type: null }),
        vessel({ mmsi: 3, class: "A", ship_type: 70 }),
        vessel({ mmsi: 4, class: "B", ship_type: 36, nav_status: 15, sog_kn: 0 }),
      ],
      null,
      0,
    );
    expect(d.map((s) => s.size)).toEqual([SHIP_SIZE.A, SHIP_SIZE.B, SHIP_SIZE.A, SHIP_SIZE.B]);
    expect(SHIP_SIZE.A / SHIP_SIZE.B).toBeGreaterThanOrEqual(1.5);
  });

  it("draws an unknown type dark on the light map and light on the dark one", () => {
    const [light] = shipData([vessel({ ship_type: null })], null, 0, "light");
    const [dark] = shipData([vessel({ ship_type: null })], null, 0, "dark");
    expect(lum(light.color)).toBeLessThan(90);
    expect(lum(dark.color)).toBeGreaterThan(170);
  });

  it("keeps every category readable on the light map", () => {
    for (const t of [null, 30, 36, 37, 40, 52, 60, 70, 80, 99]) {
      expect(lum(cssToRgb(shipColor(t, "light")))).toBeLessThan(140);
    }
    // Dark stays the default (tables and tooltips sit on dark panels).
    expect(shipColor(null)).toBe(shipColor(null, "dark"));
  });

  it("colours analysis tracks for the theme too", () => {
    const tracks = groupAisTracks([
      { timestamp_ms: 1, receiver_id: null, mmsi: 1, vessel_class: "A", msg_type: 1, latitude: 46, longitude: 0, sog_kn: 1, cog_deg: null, heading_deg: null, nav_status: 0, rot_deg_min: null },
      { timestamp_ms: 2, receiver_id: null, mmsi: 1, vessel_class: "A", msg_type: 1, latitude: 46, longitude: 0.1, sog_kn: 1, cog_deg: null, heading_deg: null, nav_status: 0, rot_deg_min: null },
    ]);
    expect(lum(shipTrackData(tracks, null, "light")[0].color)).toBeLessThan(90);
    expect(lum(shipTrackPoints(tracks, "light")[0].color)).toBeLessThan(90);
  });
});

describe("ship name labels", () => {
  const data = shipData(
    [vessel({ mmsi: 1, name: "SIM FARNIENTE" }), vessel({ mmsi: 2, name: null })],
    null,
    0,
  );
  const labelLayer = (opts: Parameters<typeof shipLayers>[4]) =>
    shipLayers(data, atlas, { bearing: 0, pitch: 0 }, { mppEquator: 1, zoom: 12 }, opts).find((l) => l.id === "ais-ships-labels");

  it("carries the name, or the MMSI until the name is known", () => {
    expect(data.map((d) => d.label)).toEqual(["SIM FARNIENTE", "MMSI 2"]);
  });

  it("is drawn only when switched on, on top, under the ship, never picked", () => {
    expect(labelLayer({})).toBeUndefined();
    const l = labelLayer({ labels: true })!;
    expect(l.constructor.name).toBe("TextLayer");
    expect(l.props.pickable).toBe(false);
    const props = l.props as unknown as {
      getText: (d: unknown) => string;
      getPixelOffset: (d: unknown) => [number, number];
      parameters: { depthCompare: string };
    };
    expect(props.getText(data[0])).toBe("SIM FARNIENTE");
    // Below the icon, clear of it: more than half the (zoom-scaled) icon size.
    expect(props.getPixelOffset(data[0])[1]).toBeGreaterThan((data[0].size * shipZoomScale(12)) / 2);
    expect(props.parameters.depthCompare).toBe("always");
  });

  it("is dark text on a light chip on the light map, the reverse on the dark one", () => {
    const lum = ([r, g, b]: number[]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const color = (theme: "light" | "dark") =>
      (labelLayer({ labels: true, theme })!.props as unknown as { getColor: (d: unknown) => number[] }).getColor(data[0]);
    expect(lum(color("light"))).toBeLessThan(90);
    expect(lum(color("dark"))).toBeGreaterThan(170);
  });
});

describe("shipLayers", () => {
  it("rotates hulls against the camera and rings the selection", () => {
    const data = shipData([vessel({ mmsi: 1, heading_deg: 90 })], 1, 1_000);
    const layers = shipLayers(data, atlas, { bearing: 30, pitch: 0 });
    expect(layers).toHaveLength(2);
    const icons = layers[0] as IconLayer;
    const getAngle = icons.props.getAngle as (d: unknown) => number;
    expect(getAngle(data[0])).toBeCloseTo(-60);
    expect(icons.props.pickable).toBe(true);
    expect(SHIP_ICON_MAPPING.hull.mask).toBe(true);
    expect(hullShape()[0]).toEqual([12, 2]);
  });

  it("draws nothing without ships", () => {
    expect(shipLayers([], atlas, camera)).toEqual([]);
  });

  it("names the MMSI of a picked ship, and nothing else", () => {
    const [layer] = shipLayers(shipData([vessel({ mmsi: 7 })], null, 0), atlas, camera);
    expect(shipMmsiOfPick(layer.id, { mmsi: 7 })).toBe(7);
    expect(shipMmsiOfPick("aircraft", { mmsi: 7 })).toBeNull();
    expect(shipMmsiOfPick(undefined, null)).toBeNull();
  });
});

describe("SAR aircraft", () => {
  const sar = vessel({ mmsi: 111232511, class: "SAR", name: null, ship_type: null, altitude_m: 303, heading_deg: null, cog_deg: 45, nav_status: null });

  it("draws an aircraft along its course, labelled with its altitude", () => {
    const [d] = shipData([sar], null, 1_000);
    expect(d.icon).toBe("sar");
    expect(d.heading).toBe(45);
    expect(d.label).toBe("SAR 111232511 · 303 m");
    expect(d.tooltip).toContain("SAR aircraft");
    expect(d.tooltip).toContain("303 m");
  });

  it("stays an icon on a tilted map, where ships become 3D models", () => {
    const view = { mppEquator: 10, zoom: 14 };
    const data = shipData([sar, vessel({ mmsi: 2 })], null, 1_000);
    const layers = shipLayers(data, atlas, { bearing: 0, pitch: 45 }, view);
    const icons = layers.find((l) => l.id.endsWith("-sar")) as IconLayer | undefined;
    expect(icons).toBeDefined();
    expect((icons!.props.data as { mmsi: number }[]).map((d) => d.mmsi)).toEqual([111232511]);
    expect(layers.find((l) => l.id.endsWith("-3d"))).toBeDefined();
    expect(SHIP_ICON_MAPPING.sar).toBeDefined();
  });
});

describe("ship tracks", () => {
  const row = (mmsi: number, t: number, lon: number): AisPositionRow => ({
    timestamp_ms: t, receiver_id: null, mmsi, vessel_class: "A", msg_type: 1,
    latitude: 46, longitude: lon, sog_kn: 8, cog_deg: null, heading_deg: null, nav_status: 0, rot_deg_min: null,
  });
  const tracks = groupAisTracks([row(1, 1, 0), row(1, 2, 0.1), row(2, 1, 1)]);

  it("draws lines for tracks of two reports or more, every report as a dot", () => {
    const lines = shipTrackData(tracks, 1);
    expect(lines.map((l) => l.mmsi)).toEqual([1]);
    expect(lines[0].width).toBeGreaterThan(2);
    expect(shipTrackPoints(tracks)).toHaveLength(3);
    expect(lines[0].tooltip).toContain("2 reports");
  });

  it("picks a track's vessel through the ships prefix", () => {
    const layers = shipTrackLayers(tracks, null);
    expect(layers).toHaveLength(2);
    expect((layers[0] as PathLayer).props.pickable).toBe(true);
    expect(shipMmsiOfPick(layers[0].id, { mmsi: 1 })).toBe(1);
    expect(shipTrackLayers([], null)).toEqual([]);
  });
});
