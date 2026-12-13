import { describe, it, expect, vi } from "vitest";
import {
  geoBarycenter,
  symmetricBounds,
  centerPlan,
  resolveTargets,
  makeLocator,
  trackPoint,
  vesselPoint,
  isTypingTarget,
  trackRefById,
  FT_TO_M,
  type GeoPoint,
  type EntityRef,
} from "../center-on";
import type { AircraftTrack } from "../types";

function track(over: Partial<AircraftTrack> = {}): AircraftTrack {
  return {
    hex_ident: "ABC123",
    callsign: null,
    altitude: null,
    ground_speed: null,
    track: null,
    latitude: 47,
    longitude: -2,
    vertical_rate: null,
    squawk: null,
    is_on_ground: null,
    timestamp: "",
    positions: [],
    first_seen: 0,
    last_seen: 0,
    message_count: 0,
    ...over,
  };
}

describe("geoBarycenter", () => {
  it("is null for no points", () => {
    expect(geoBarycenter([])).toBeNull();
  });

  it("is the point itself for one point", () => {
    const c = geoBarycenter([{ lat: 47.2, lng: -1.5, altM: 3000 }])!;
    expect(c.lat).toBeCloseTo(47.2, 9);
    expect(c.lng).toBeCloseTo(-1.5, 9);
    expect(c.altM).toBeCloseTo(3000, 9);
  });

  it("is the midpoint of two nearby points", () => {
    const c = geoBarycenter([
      { lat: 47, lng: -2 },
      { lat: 48, lng: -1 },
    ])!;
    expect(c.lat).toBeCloseTo(47.5, 1);
    expect(c.lng).toBeCloseTo(-1.5, 1);
  });

  it("stays near the antimeridian for points either side of it", () => {
    const c = geoBarycenter([
      { lat: 10, lng: 179 },
      { lat: 10, lng: -179 },
    ])!;
    expect(Math.abs(c.lng)).toBeCloseTo(180, 5);
    expect(c.lat).toBeCloseTo(10, 1);
  });

  it("averages only the known altitudes", () => {
    const c = geoBarycenter([
      { lat: 47, lng: -2, altM: 1000 },
      { lat: 47, lng: -2, altM: null },
      { lat: 47, lng: -2, altM: 3000 },
    ])!;
    expect(c.altM).toBe(2000);
  });

  it("has no altitude when none is known", () => {
    expect(geoBarycenter([{ lat: 47, lng: -2 }])!.altM).toBeNull();
  });
});

describe("symmetricBounds", () => {
  const points: GeoPoint[] = [
    { lat: 47, lng: -2 },
    { lat: 48, lng: -1.8 },
    { lat: 47.1, lng: 0 },
  ];

  it("contains every point and is centred on the given centre", () => {
    const center = geoBarycenter(points)!;
    const [[w, s], [e, n]] = symmetricBounds(center, points);
    for (const p of points) {
      expect(p.lng).toBeGreaterThanOrEqual(w - 1e-9);
      expect(p.lng).toBeLessThanOrEqual(e + 1e-9);
      expect(p.lat).toBeGreaterThanOrEqual(s - 1e-9);
      expect(p.lat).toBeLessThanOrEqual(n + 1e-9);
    }
    expect((w + e) / 2).toBeCloseTo(center.lng, 9);
  });

  it("is centred in Mercator, not in degrees, for latitude", () => {
    const center = { lat: 60, lng: 0 };
    const [[, s], [, n]] = symmetricBounds(center, [{ lat: 70, lng: 0 }]);
    const merc = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
    expect((merc(s) + merc(n)) / 2).toBeCloseTo(merc(60), 9);
    expect(n).toBeCloseTo(70, 9);
  });

  it("works across the antimeridian (east may exceed 180)", () => {
    const center = { lat: 10, lng: 180 };
    const [[w], [e]] = symmetricBounds(center, [
      { lat: 10, lng: 179 },
      { lat: 10, lng: -179 },
    ]);
    expect(w).toBeCloseTo(179, 9);
    expect(e).toBeCloseTo(181, 9);
  });
});

describe("centerPlan", () => {
  const center = { lat: 47, lng: -2 };
  it("keeps the zoom when the targets fit", () => {
    expect(centerPlan(center, 9, 12).zoom).toBe(9);
  });
  it("zooms out to fit", () => {
    expect(centerPlan(center, 12, 8.5).zoom).toBe(8.5);
  });
  it("keeps the zoom with no fit zoom (one point)", () => {
    expect(centerPlan(center, 10, null).zoom).toBe(10);
  });
  it("returns the centre", () => {
    expect(centerPlan(center, 10, null).center).toBe(center);
  });
});

describe("trackPoint", () => {
  it("is null without a position", () => {
    expect(trackPoint(track({ latitude: null }))).toBeNull();
    expect(trackPoint(track({ longitude: null }))).toBeNull();
  });
  it("converts the altitude to metres", () => {
    expect(trackPoint(track({ altitude: 10000 }))!.altM).toBeCloseTo(10000 * FT_TO_M, 9);
  });
  it("has no altitude when unknown", () => {
    expect(trackPoint(track())!.altM).toBeNull();
  });
});

describe("vesselPoint", () => {
  it("prefers the live position", () => {
    expect(vesselPoint({ latitude: 47, longitude: -2 }, [[-3, 46]])).toEqual({ lat: 47, lng: -2, altM: 0 });
  });
  it("falls back to the end of the loaded track ([lon, lat])", () => {
    expect(vesselPoint(undefined, [[-3, 46], [-2.5, 46.5]])).toEqual({ lat: 46.5, lng: -2.5, altM: 0 });
    expect(vesselPoint({ latitude: null, longitude: null }, [[-3, 46]])).toEqual({ lat: 46, lng: -3, altM: 0 });
  });
  it("is null with neither", () => {
    expect(vesselPoint(undefined, undefined)).toBeNull();
    expect(vesselPoint(undefined, [])).toBeNull();
  });
});

describe("makeLocator / resolveTargets", () => {
  const locate = makeLocator({
    track: (key) => (key === "A" ? { lat: 1, lng: 2 } : null),
    vessel: (mmsi) => (mmsi === 1 ? { lat: 3, lng: 4 } : null),
    receiver: (id) => (id === "rx" ? { lat: 5, lng: 6 } : null),
  });

  it("dispatches on the kind", () => {
    expect(locate({ kind: "track", key: "A" })).toEqual({ lat: 1, lng: 2 });
    expect(locate({ kind: "vessel", mmsi: 1 })).toEqual({ lat: 3, lng: 4 });
    expect(locate({ kind: "receiver", id: "rx" })).toEqual({ lat: 5, lng: 6 });
  });

  it("drops refs with no position", () => {
    const refs: EntityRef[] = [
      { kind: "track", key: "A" },
      { kind: "track", key: "missing" },
      { kind: "receiver", id: "rx" },
    ];
    expect(resolveTargets(refs, locate)).toEqual([
      { lat: 1, lng: 2 },
      { lat: 5, lng: 6 },
    ]);
  });

  it("drops a kind it has no locator for", () => {
    expect(makeLocator({})({ kind: "vessel", mmsi: 1 })).toBeNull();
  });
});

describe("isTypingTarget", () => {
  it("is true in text fields and editable content", () => {
    expect(isTypingTarget(document.createElement("input"))).toBe(true);
    expect(isTypingTarget(document.createElement("textarea"))).toBe(true);
    expect(isTypingTarget(document.createElement("select"))).toBe(true);
    const div = document.createElement("div");
    div.setAttribute("contenteditable", "true");
    expect(isTypingTarget(div)).toBe(true);
  });
  it("is false elsewhere", () => {
    expect(isTypingTarget(document.createElement("div"))).toBe(false);
    expect(isTypingTarget(document.body)).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
  it("is false for a checkbox or a button input", () => {
    const cb = document.createElement("input");
    cb.type = "checkbox";
    expect(isTypingTarget(cb)).toBe(false);
  });
});

describe("trackRefById", () => {
  const tracks = [
    track({ hex_ident: "3C6444", callsign: "DLH9LF " }),
    track({ hex_ident: "4CA7B2", callsign: null, track_id: "4CA7B2-17" }),
  ];
  it("matches a hex, case-insensitively", () => {
    expect(trackRefById(tracks, "3c6444")).toEqual({ kind: "track", key: "3C6444" });
  });
  it("matches a callsign, trimmed and case-insensitively", () => {
    expect(trackRefById(tracks, " dlh9lf")).toEqual({ kind: "track", key: "3C6444" });
  });
  it("matches a track key and returns the key, not the hex", () => {
    expect(trackRefById(tracks, "4CA7B2-17")).toEqual({ kind: "track", key: "4CA7B2-17" });
    expect(trackRefById(tracks, "4CA7B2")).toEqual({ kind: "track", key: "4CA7B2-17" });
  });
  it("is null for an unknown or empty id", () => {
    expect(trackRefById(tracks, "FFFFFF")).toBeNull();
    expect(trackRefById(tracks, "  ")).toBeNull();
  });
});

describe("makeLocator receiver", () => {
  it("passes an omitted receiver id through as undefined (the receiver shown)", () => {
    const receiver = vi.fn(() => ({ lat: 1, lng: 2 }));
    makeLocator({ receiver })({ kind: "receiver" });
    expect(receiver).toHaveBeenCalledWith(undefined);
  });
});
