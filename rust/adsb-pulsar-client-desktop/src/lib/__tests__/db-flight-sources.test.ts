import { describe, it, expect } from "vitest";
import { countFlightSources, mergeFlightSources } from "../db-flight-sources";
import type { AircraftTrack, FlightSummary } from "../types";

const flight = (over: Partial<FlightSummary> = {}): FlightSummary => ({
  hex_ident: "A1B2C3",
  flight_num: 0,
  flight_id: "A1B2C3_0",
  callsign: "TEST123",
  position_count: 42,
  first_seen_ms: 1_000_000,
  last_seen_ms: 2_000_000,
  min_altitude: 30000,
  max_altitude: 35000,
  ...over,
});

const osky = (hex: string, n: number, firstMs: number, lastMs: number, alts: (number | null)[] = [10000, 12000]): AircraftTrack => ({
  hex_ident: hex,
  track_id: `osky:${hex}_${n}`,
  callsign: "OSK1",
  positions: alts.map((a, i) => [45 + i * 0.01, 2, a]),
  first_seen: firstMs,
  last_seen: lastMs,
  message_count: alts.length,
  source: "opensky",
} as AircraftTrack);

describe("mergeFlightSources", () => {
  it("marks a receiver flight with no OpenSky flight as Receiver", () => {
    const { rows, openSkyByFlight } = mergeFlightSources([flight()], []);
    expect(rows).toEqual([expect.objectContaining({ flight_id: "A1B2C3_0", source: "receiver" })]);
    expect(openSkyByFlight.size).toBe(0);
  });

  it("marks a receiver flight Mixed when an OpenSky flight of the same hex overlaps it, and attaches it", () => {
    const t = osky("A1B2C3", 0, 1_500_000, 2_500_000);
    const { rows, openSkyByFlight } = mergeFlightSources([flight()], [t]);
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("mixed");
    expect(openSkyByFlight.get("A1B2C3_0")).toEqual([t]);
  });

  it("matches the hex whatever its case", () => {
    const { rows } = mergeFlightSources([flight({ hex_ident: "a1b2c3" })], [osky("A1B2C3", 0, 1_500_000, 1_600_000)]);
    expect(rows.map(r => r.source)).toEqual(["mixed"]);
  });

  it("counts touching edges as overlap", () => {
    const { rows } = mergeFlightSources([flight()], [osky("A1B2C3", 0, 2_000_000, 3_000_000)]);
    expect(rows.map(r => r.source)).toEqual(["mixed"]);
  });

  it("lists an OpenSky flight that overlaps no receiver flight as an OpenSky row", () => {
    const t = osky("A1B2C3", 1, 5_000_000, 6_000_000, [8000, null, 9500]);
    const { rows, openSkyByFlight } = mergeFlightSources([flight()], [t]);
    expect(rows.map(r => [r.flight_id, r.source])).toEqual([
      ["A1B2C3_0", "receiver"],
      ["osky:A1B2C3_1", "opensky"],
    ]);
    expect(rows[1]).toMatchObject({
      hex_ident: "A1B2C3",
      flight_num: 1,
      callsign: "OSK1",
      position_count: 3,
      first_seen_ms: 5_000_000,
      last_seen_ms: 6_000_000,
      min_altitude: 8000,
      max_altitude: 9500,
    });
    expect(openSkyByFlight.get("osky:A1B2C3_1")).toEqual([t]);
  });

  it("does not match an OpenSky flight of another aircraft", () => {
    const { rows } = mergeFlightSources([flight()], [osky("D4E5F6", 0, 1_500_000, 1_600_000)]);
    expect(rows.map(r => [r.flight_id, r.source])).toEqual([
      ["A1B2C3_0", "receiver"],
      ["osky:D4E5F6_0", "opensky"],
    ]);
  });

  it("attaches one OpenSky flight to every receiver flight it overlaps, and lists it once at most", () => {
    const t = osky("A1B2C3", 0, 1_500_000, 3_500_000);
    const second = flight({ flight_num: 1, flight_id: "A1B2C3_1", first_seen_ms: 3_000_000, last_seen_ms: 4_000_000 });
    const { rows, openSkyByFlight } = mergeFlightSources([flight(), second], [t]);
    expect(rows.map(r => r.source)).toEqual(["mixed", "mixed"]);
    expect(openSkyByFlight.get("A1B2C3_0")).toEqual([t]);
    expect(openSkyByFlight.get("A1B2C3_1")).toEqual([t]);
  });

  it("gives an OpenSky row with no altitude null bounds", () => {
    const { rows } = mergeFlightSources([], [osky("D4E5F6", 0, 1, 2, [null])]);
    expect(rows[0]).toMatchObject({ min_altitude: null, max_altitude: null, callsign: "OSK1" });
  });
});

describe("countFlightSources", () => {
  it("counts the rows of each source", () => {
    const { rows } = mergeFlightSources(
      [flight(), flight({ hex_ident: "D4E5F6", flight_id: "D4E5F6_0" })],
      [osky("A1B2C3", 0, 1_500_000, 1_600_000), osky("3C6444", 0, 1, 2), osky("3C6444", 1, 9_000_000, 9_100_000)],
    );
    expect(countFlightSources(rows)).toEqual({ receiver: 1, mixed: 1, opensky: 2 });
  });

  it("is all zeros for no rows", () => {
    expect(countFlightSources([])).toEqual({ receiver: 0, mixed: 0, opensky: 0 });
  });
});
