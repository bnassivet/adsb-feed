import { describe, it, expect } from "vitest";
import { addAisTracks, filterAisTracks, groupAisTracks } from "@/lib/ais-analysis";
import type { AisPositionRow, AisVesselRow } from "@/lib/ais";

function row(mmsi: number, t: number, lon: number, sog: number | null = 10): AisPositionRow {
  return {
    timestamp_ms: t,
    receiver_id: "rx",
    mmsi,
    vessel_class: mmsi > 2 ? "B" : "A",
    msg_type: 1,
    latitude: 46,
    longitude: lon,
    sog_kn: sog,
    cog_deg: 90,
    heading_deg: null,
    nav_status: 0,
    rot_deg_min: null,
  };
}

const vessels: AisVesselRow[] = [
  {
    mmsi: 1,
    vessel_class: "A",
    name: "SIM ATLANTIQUE",
    callsign: "FSIM1",
    imo: null,
    ship_type: 70,
    length_m: 180,
    beam_m: 28,
    draught_m: null,
    destination: "SIM PORT",
    eta: null,
    first_seen_ms: 0,
    last_seen_ms: 10,
  },
];

describe("groupAisTracks", () => {
  it("groups by vessel, oldest first, joined with vessel data", () => {
    const tracks = groupAisTracks(
      [row(3, 5, -3.1), row(1, 20, -2.2, 14), row(1, 10, -2.1, null), row(1, 30, -2.3, 12)],
      vessels,
    );
    expect(tracks.map((t) => t.mmsi)).toEqual([1, 3]);
    const t = tracks[0];
    expect(t.path).toEqual([[-2.1, 46], [-2.2, 46], [-2.3, 46]]);
    expect(t.times).toEqual([10, 20, 30]);
    expect([t.firstMs, t.lastMs]).toEqual([10, 30]);
    expect(t.maxSogKn).toBe(14);
    expect(t.name).toBe("SIM ATLANTIQUE");
    expect(t.shipType).toBe(70);
    expect(tracks[1].name).toBeNull();
    expect(tracks[1].vesselClass).toBe("B");
  });

  it("is empty for no rows", () => {
    expect(groupAisTracks([])).toEqual([]);
  });
});

describe("addAisTracks / filterAisTracks", () => {
  const [a, b] = groupAisTracks([row(1, 1, 0), row(3, 1, 0)], vessels);

  it("adds and replaces by MMSI", () => {
    const again = { ...a, lastMs: 99 };
    const out = addAisTracks([a], [again, b]);
    expect(out.map((t) => [t.mmsi, t.lastMs])).toEqual([[1, 99], [3, 1]]);
  });

  it("filters by name, call sign or MMSI", () => {
    expect(filterAisTracks([a, b], "atlan").map((t) => t.mmsi)).toEqual([1]);
    expect(filterAisTracks([a, b], "fsim1").map((t) => t.mmsi)).toEqual([1]);
    expect(filterAisTracks([a, b], "3").map((t) => t.mmsi)).toEqual([3]);
    expect(filterAisTracks([a, b], " ")).toHaveLength(2);
  });
});

describe("long-range reports in a track", () => {
  it("a type 27 row (no class) does not erase the class known from earlier rows", () => {
    const rows = [row(3, 1, -2.0), { ...row(3, 2, -2.1), vessel_class: null, msg_type: 27 }];
    expect(groupAisTracks(rows)[0].vesselClass).toBe("B");
  });

  it("falls back to the vessel's recorded class, then to unknown", () => {
    const only27 = [{ ...row(1, 1, -2.0), vessel_class: null, msg_type: 27 }];
    expect(groupAisTracks(only27, vessels)[0].vesselClass).toBe("A");
    expect(groupAisTracks(only27)[0].vesselClass).toBe("?");
  });
});
