import { describe, it, expect } from "vitest";
import { countMatching, matchesFilters } from "../useAircraftTracks";
import type { AircraftTrack, Filters } from "@/lib/types";
import { DEFAULT_FILTERS } from "@/lib/types";

function makeTrack(overrides: Partial<AircraftTrack> = {}): AircraftTrack {
  return {
    hex_ident: "A1B2C3",
    callsign: "AIR123",
    altitude: 35000,
    ground_speed: 450,
    track: 90,
    latitude: 45.5,
    longitude: -73.5,
    vertical_rate: 0,
    squawk: "1234",
    is_on_ground: false,
    timestamp: "2024-01-15 10:30:00",
    positions: [[45.5, -73.5, 35000]],
    first_seen: Date.now(),
    last_seen: Date.now(),
    message_count: 0,
    ...overrides,
  };
}

describe("matchesFilters", () => {
  it("passes all tracks with default filters", () => {
    const track = makeTrack();
    expect(matchesFilters(track, DEFAULT_FILTERS)).toBe(true);
  });

  it("filters by callsign substring", () => {
    const track = makeTrack({ callsign: "AIR123" });
    const filters: Filters = { ...DEFAULT_FILTERS, callsign: "AIR" };
    expect(matchesFilters(track, filters)).toBe(true);
  });

  it("matches hex_ident when callsign filter used", () => {
    const track = makeTrack({ hex_ident: "A1B2C3", callsign: null });
    const filters: Filters = { ...DEFAULT_FILTERS, callsign: "A1B2" };
    expect(matchesFilters(track, filters)).toBe(true);
  });

  it("callsign filter is case insensitive", () => {
    const track = makeTrack({ callsign: "AIR123" });
    const filters: Filters = { ...DEFAULT_FILTERS, callsign: "air" };
    expect(matchesFilters(track, filters)).toBe(true);
  });

  it("applies the callsign query as a regex when callsignRegex is set", () => {
    const filters: Filters = { ...DEFAULT_FILTERS, callsign: "^AIR\\d{3}$", callsignRegex: true };
    expect(matchesFilters(makeTrack({ callsign: "AIR123" }), filters)).toBe(true);
    expect(matchesFilters(makeTrack({ callsign: "AIR12X" }), filters)).toBe(false);
  });

  it("does not filter on an invalid regex", () => {
    const filters: Filters = { ...DEFAULT_FILTERS, callsign: "AIR(", callsignRegex: true };
    expect(matchesFilters(makeTrack({ callsign: "BAW1" }), filters)).toBe(true);
  });

  it("uses the resolved combined matcher, and still applies the other filters", () => {
    const filters: Filters = {
      ...DEFAULT_FILTERS,
      savedFilterId: "c",
      combinedMatcher: (cs) => cs === "AIR123",
      altitudeMax: 30000,
    };
    expect(matchesFilters(makeTrack({ callsign: "AIR123", altitude: 20000 }), filters)).toBe(true);
    expect(matchesFilters(makeTrack({ callsign: "BAW1", altitude: 20000 }), filters)).toBe(false);
    expect(matchesFilters(makeTrack({ callsign: "AIR123", altitude: 35000 }), filters)).toBe(false);
  });

  it("filters by altitude range", () => {
    const track = makeTrack({ altitude: 35000 });
    const pass: Filters = { ...DEFAULT_FILTERS, altitudeMin: 30000, altitudeMax: 40000 };
    const fail: Filters = { ...DEFAULT_FILTERS, altitudeMin: 36000, altitudeMax: 40000 };
    expect(matchesFilters(track, pass)).toBe(true);
    expect(matchesFilters(track, fail)).toBe(false);
  });

  it("null altitude passes altitude filter", () => {
    const track = makeTrack({ altitude: null });
    const filters: Filters = { ...DEFAULT_FILTERS, altitudeMin: 10000, altitudeMax: 40000 };
    expect(matchesFilters(track, filters)).toBe(true);
  });

  it("filters by speed range", () => {
    const track = makeTrack({ ground_speed: 350 });
    const pass: Filters = { ...DEFAULT_FILTERS, speedMin: 300, speedMax: 400 };
    const fail: Filters = { ...DEFAULT_FILTERS, speedMin: 400, speedMax: 500 };
    expect(matchesFilters(track, pass)).toBe(true);
    expect(matchesFilters(track, fail)).toBe(false);
  });

  it("speedMax at slider maximum (600) is treated as unlimited — passes aircraft above 600 kts", () => {
    const track = makeTrack({ ground_speed: 650 });
    const filters: Filters = { ...DEFAULT_FILTERS, speedMin: 0, speedMax: 600 };
    expect(matchesFilters(track, filters)).toBe(true);
  });

  it("speedMax below slider maximum still enforces the upper bound", () => {
    const track = makeTrack({ ground_speed: 650 });
    const filters: Filters = { ...DEFAULT_FILTERS, speedMin: 0, speedMax: 590 };
    expect(matchesFilters(track, filters)).toBe(false);
  });

  // --- Multi-token (comma-separated) filter ---

  it("passes when first of two comma-separated tokens matches callsign", () => {
    const track = makeTrack({ callsign: "AIR123", hex_ident: "AABBCC" });
    const filters: Filters = { ...DEFAULT_FILTERS, callsign: "AIR,BAW" };
    expect(matchesFilters(track, filters)).toBe(true);
  });

  it("passes when second of two comma-separated tokens matches callsign", () => {
    const track = makeTrack({ callsign: "BAW456", hex_ident: "AABBCC" });
    const filters: Filters = { ...DEFAULT_FILTERS, callsign: "AIR,BAW" };
    expect(matchesFilters(track, filters)).toBe(true);
  });

  it("fails when neither comma-separated token matches", () => {
    const track = makeTrack({ callsign: "DLH789", hex_ident: "AABBCC" });
    const filters: Filters = { ...DEFAULT_FILTERS, callsign: "AIR,BAW" };
    expect(matchesFilters(track, filters)).toBe(false);
  });

  it("partial token matches hex_ident (substring)", () => {
    const track = makeTrack({ callsign: null, hex_ident: "BAW456" });
    const filters: Filters = { ...DEFAULT_FILTERS, callsign: "BAW" };
    expect(matchesFilters(track, filters)).toBe(true);
  });

  it("whitespace-only tokens after split are ignored and pass all tracks", () => {
    const track = makeTrack({ callsign: "DLH789", hex_ident: "AABBCC" });
    const filters: Filters = { ...DEFAULT_FILTERS, callsign: "  ,  " };
    expect(matchesFilters(track, filters)).toBe(true);
  });

  it("tokens are trimmed so 'AIR , BAW' works like 'AIR,BAW'", () => {
    const track = makeTrack({ callsign: "BAW100", hex_ident: "AABBCC" });
    const filters: Filters = { ...DEFAULT_FILTERS, callsign: "AIR , BAW" };
    expect(matchesFilters(track, filters)).toBe(true);
  });
});

describe("matchesFilters — source and OpenSky", () => {
  const receiver = makeTrack();
  const opensky = makeTrack({ track_id: "osky:A1B2C3", source: "opensky", altitude: 5000 });

  it("All passes both sources", () => {
    expect(matchesFilters(receiver, { ...DEFAULT_FILTERS, source: "all" })).toBe(true);
    expect(matchesFilters(opensky, { ...DEFAULT_FILTERS, source: "all" })).toBe(true);
  });

  it("Receiver keeps only the receiver's tracks, OpenSky only OpenSky's", () => {
    expect(matchesFilters(receiver, { ...DEFAULT_FILTERS, source: "receiver" })).toBe(true);
    expect(matchesFilters(opensky, { ...DEFAULT_FILTERS, source: "receiver" })).toBe(false);
    expect(matchesFilters(receiver, { ...DEFAULT_FILTERS, source: "opensky" })).toBe(false);
    expect(matchesFilters(opensky, { ...DEFAULT_FILTERS, source: "opensky" })).toBe(true);
  });

  it("applies the other filters to OpenSky tracks by default", () => {
    expect(matchesFilters(opensky, { ...DEFAULT_FILTERS, altitudeMin: 10000 })).toBe(false);
  });

  it("lets every OpenSky track through the other filters when asked", () => {
    const f = { ...DEFAULT_FILTERS, altitudeMin: 10000, includeOpenSkyInFilter: false };
    expect(matchesFilters(opensky, f)).toBe(true);
    expect(matchesFilters(receiver, { ...f, altitudeMin: 40000 })).toBe(false);
    // The source filter still applies: it is what the checkbox is not about.
    expect(matchesFilters(opensky, { ...f, source: "receiver" })).toBe(false);
  });

  it("treats filters saved before the source existed as All", () => {
    const legacy = { ...DEFAULT_FILTERS } as Filters;
    delete legacy.source;
    delete legacy.includeOpenSkyInFilter;
    expect(matchesFilters(opensky, legacy)).toBe(true);
  });
});

describe("countMatching", () => {
  it("counts the tracks passing the filters", () => {
    const tracks = [makeTrack({ callsign: "AIR1" }), makeTrack({ callsign: "BAW2" }), makeTrack({ callsign: "AIR3" })];
    expect(countMatching(tracks, { ...DEFAULT_FILTERS, callsign: "AIR" })).toBe(2);
    expect(countMatching(tracks, DEFAULT_FILTERS)).toBe(3);
  });
});
