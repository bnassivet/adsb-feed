import { describe, it, expect } from "vitest";
import type { IconLayer, TextLayer } from "@deck.gl/layers";
import {
  stationData,
  stationLayers,
  stationMmsiOfPick,
  STATION_ICON_MAPPING,
  STATION_LAYER_PREFIX,
  OFF_POSITION_COLOR,
} from "../ais-stations";
import { station } from "@/lib/__tests__/ais-fixtures";

const atlas = { width: 1, height: 1 } as unknown as HTMLCanvasElement;

describe("stationData", () => {
  it("draws a base station as a square and an aid as a diamond, hollow when virtual", () => {
    const d = stationData(
      [
        station({ mmsi: 1, kind: "base", name: null, aid_type: null }),
        station({ mmsi: 2 }),
        station({ mmsi: 3, virtual_aid: true }),
        station({ mmsi: 4, latitude: null }),
      ],
      { bases: true, atons: true },
    );
    expect(d.map((x) => [x.mmsi, x.icon])).toEqual([
      [1, "base"],
      [2, "aton"],
      [3, "aton-virtual"],
    ]);
    expect(d[0].label).toBe("Base 1");
    expect(d[1].label).toBe("SIM CARDINAL N");
  });

  it("colours an aid by what it marks, red when off position", () => {
    const [cardinal, port, off] = stationData(
      [station({ mmsi: 1 }), station({ mmsi: 2, aid_type: 24 }), station({ mmsi: 3, off_position: true })],
      { bases: true, atons: true },
    );
    expect(cardinal.color).not.toEqual(port.color);
    expect(off.color).toEqual(OFF_POSITION_COLOR);
  });

  it("each kind has its own switch", () => {
    const all = [station({ mmsi: 1, kind: "base" }), station({ mmsi: 2 })];
    expect(stationData(all, { bases: false, atons: true }).map((d) => d.mmsi)).toEqual([2]);
    expect(stationData(all, { bases: true, atons: false }).map((d) => d.mmsi)).toEqual([1]);
  });

  it("tooltips say what the station is, escaped", () => {
    const [d] = stationData([station({ name: "<b>X</b>", off_position: true, virtual_aid: true })], {
      bases: true,
      atons: true,
    });
    expect(d.tooltip).toContain("Cardinal mark N");
    expect(d.tooltip).toContain("Virtual");
    expect(d.tooltip).toContain("Off position");
    expect(d.tooltip).not.toContain("<b>X</b>");
  });
});

describe("stationLayers", () => {
  it("draws icons, pickable, and labels only when asked", () => {
    const data = stationData([station()], { bases: true, atons: true });
    const plain = stationLayers(data, atlas);
    expect(plain).toHaveLength(1);
    const icons = plain[0] as IconLayer;
    expect(icons.props.pickable).toBe(true);
    expect(icons.props.iconMapping).toBe(STATION_ICON_MAPPING);
    const labelled = stationLayers(data, atlas, { labels: true });
    expect((labelled[1] as TextLayer).props.pickable).toBe(false);
    expect(stationLayers([], atlas)).toEqual([]);
  });

  it("names the MMSI of a picked station, and nothing else", () => {
    expect(stationMmsiOfPick(`${STATION_LAYER_PREFIX}-icons`, { mmsi: 7 })).toBe(7);
    expect(stationMmsiOfPick("ais-ships-icons", { mmsi: 7 })).toBeNull();
  });
});
