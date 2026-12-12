import { describe, it, expect } from "vitest";
import {
  aidTypeFamily,
  aidTypeLabel,
  appendMessages,
  AIS_MESSAGES_KEPT,
  epfdLabel,
  isSar,
  mergeStations,
  messageSummary,
  msgTypeLabel,
  positionedStations,
  pruneStations,
  isAtRest,
  mergeVessels,
  navStatusLabel,
  positionedVessels,
  pruneVessels,
  shipCategory,
  shipCategoryLabel,
  shipColor,
  vesselHeading,
  vesselLabel,
} from "@/lib/ais";
import { aisMessage, station, vessel } from "./ais-fixtures";


describe("mergeVessels", () => {
  it("replaces the vessels a batch names and keeps the others", () => {
    const a = vessel({ mmsi: 1, sog_kn: 1 });
    const b = vessel({ mmsi: 2 });
    const start = new Map([[1, a], [2, b]]);
    const next = mergeVessels(start, [vessel({ mmsi: 1, sog_kn: 9 }), vessel({ mmsi: 3 })]);
    expect(next.get(1)?.sog_kn).toBe(9);
    expect(next.get(2)).toBe(b);
    expect(next.size).toBe(3);
    expect(start.size).toBe(2); // not mutated
  });
});

describe("pruneVessels", () => {
  it("drops vessels unheard for longer than the TTL", () => {
    const m = new Map([
      [1, vessel({ mmsi: 1, last_seen_ms: 0 })],
      [2, vessel({ mmsi: 2, last_seen_ms: 50_000 })],
    ]);
    const next = pruneVessels(m, 60_000, 30_000);
    expect([...next.keys()]).toEqual([2]);
  });

  it("returns the same map when nothing goes, so React skips a render", () => {
    const m = new Map([[1, vessel({ last_seen_ms: 59_000 })]]);
    expect(pruneVessels(m, 60_000, 30_000)).toBe(m);
  });
});

describe("labels and categories", () => {
  it("names navigational statuses and hides 'undefined'", () => {
    expect(navStatusLabel(0)).toBe("Under way using engine");
    expect(navStatusLabel(1)).toBe("At anchor");
    expect(navStatusLabel(5)).toBe("Moored");
    expect(navStatusLabel(15)).toBe("—");
    expect(navStatusLabel(null)).toBe("—");
    expect(navStatusLabel(12)).toBe("Status 12");
  });

  it("maps ship types to categories with a colour each", () => {
    expect(shipCategory(70)).toBe("cargo");
    expect(shipCategory(84)).toBe("tanker");
    expect(shipCategory(60)).toBe("passenger");
    expect(shipCategory(30)).toBe("fishing");
    expect(shipCategory(36)).toBe("sailing");
    expect(shipCategory(52)).toBe("service");
    expect(shipCategory(null)).toBe("unknown");
    expect(shipCategory(99)).toBe("other");
    expect(shipCategoryLabel(80)).toBe("Tanker");
    expect(shipColor(70)).not.toBe(shipColor(80));
  });

  it("points by heading, else course; labels by name, else MMSI", () => {
    expect(vesselHeading({ heading_deg: 10, cog_deg: 20 })).toBe(10);
    expect(vesselHeading({ heading_deg: null, cog_deg: 20 })).toBe(20);
    expect(vesselHeading({ heading_deg: null, cog_deg: null })).toBeNull();
    expect(vesselLabel({ name: null, mmsi: 42 })).toBe("MMSI 42");
    expect(vesselLabel({ name: "X", mmsi: 42 })).toBe("X");
  });

  it("treats anchored, moored and stopped ships as at rest", () => {
    expect(isAtRest({ nav_status: 1, sog_kn: 0 })).toBe(true);
    expect(isAtRest({ nav_status: 5, sog_kn: null })).toBe(true);
    expect(isAtRest({ nav_status: null, sog_kn: 0.1 })).toBe(true);
    expect(isAtRest({ nav_status: 0, sog_kn: 12 })).toBe(false);
  });

  it("positionedVessels keeps only vessels with a fix, by MMSI", () => {
    const out = positionedVessels([
      vessel({ mmsi: 3 }),
      vessel({ mmsi: 1 }),
      vessel({ mmsi: 2, latitude: null }),
    ]);
    expect(out.map((v) => v.mmsi)).toEqual([1, 3]);
  });
});

describe("AIS stations, messages and labels", () => {
  it("names every message type the way the backend does", () => {
    expect(msgTypeLabel(1)).toBe("Position report (Class A)");
    expect(msgTypeLabel(3)).toBe("Position report (Class A)");
    expect(msgTypeLabel(21)).toBe("Aid to navigation");
    expect(msgTypeLabel(27)).toBe("Long-range position");
    expect(msgTypeLabel(0)).toBe("Reserved");
    expect(msgTypeLabel(40)).toBe("Reserved");
  });

  it("names aid types, fix devices and groups aids by what they mark", () => {
    expect(aidTypeLabel(20)).toBe("Cardinal mark N");
    expect(aidTypeLabel(null)).toBe("—");
    expect(aidTypeLabel(0)).toBe("Not specified");
    expect(epfdLabel(1)).toBe("GPS");
    expect(epfdLabel(7)).toBe("Surveyed");
    expect(epfdLabel(null)).toBe("—");
    expect([9, 20, 23].map(aidTypeFamily)).toEqual(["cardinal", "cardinal", "cardinal"]);
    expect([13, 24].map(aidTypeFamily)).toEqual(["port", "port"]);
    expect([14, 25].map(aidTypeFamily)).toEqual(["starboard", "starboard"]);
    expect([17, 28].map(aidTypeFamily)).toEqual(["danger", "danger"]);
    expect([18, 29].map(aidTypeFamily)).toEqual(["safe", "safe"]);
    expect([5, 31, 1, null].map(aidTypeFamily)).toEqual(["light", "light", "other", "other"]);
  });

  it("a SAR aircraft is a vessel of class SAR", () => {
    expect(isSar(vessel({ class: "SAR" }))).toBe(true);
    expect(isSar(vessel())).toBe(false);
  });

  it("stations merge, prune and are drawn only with a position", () => {
    const merged = mergeStations(new Map(), [station({ mmsi: 2 }), station({ mmsi: 1, latitude: null })]);
    expect([...merged.keys()].sort()).toEqual([1, 2]);
    expect(positionedStations(merged.values()).map((s) => s.mmsi)).toEqual([2]);
    expect(pruneStations(merged, 1_000 + 31 * 60_000).size).toBe(0);
    expect(pruneStations(merged, 2_000)).toBe(merged);
  });

  it("messages append newest last, capped like the backend's ring", () => {
    const first = appendMessages([], [aisMessage({ received_ms: 1 })]);
    expect(first).toHaveLength(1);
    const many = Array.from({ length: AIS_MESSAGES_KEPT + 5 }, (_, i) => aisMessage({ received_ms: i + 2 }));
    const out = appendMessages(first, many);
    expect(out).toHaveLength(AIS_MESSAGES_KEPT);
    expect(out[out.length - 1].received_ms).toBe(AIS_MESSAGES_KEPT + 6);
    expect(out[0].received_ms).toBe(7);
  });

  it("summarises a message by what it carries", () => {
    expect(messageSummary(aisMessage())).toBe("SECURITE TEST");
    expect(messageSummary(aisMessage({ msg_type: 8, text: null, dac: 1, fi: 31, payload_hex: "abcd" }))).toBe(
      "DAC 1 · FI 31 · 2 bytes",
    );
    expect(messageSummary(aisMessage({ msg_type: 7, text: null, details: { kind: "ack", dests: [] } }))).toBe("ack");
    expect(messageSummary(aisMessage({ msg_type: 12, dest_mmsi: 5, text: "HI" }))).toBe("→ 5 · HI");
  });
});
