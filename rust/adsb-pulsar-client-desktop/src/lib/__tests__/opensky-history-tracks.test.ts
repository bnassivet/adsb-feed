import { describe, expect, it } from "vitest";
import {
  isOpenSkyTrack,
  openSkyRowsToHistoryTracks,
  withOpenSkyHistory,
  withoutOpenSkyHistory,
} from "../opensky-history-tracks";
import type { AircraftTrack, OpenSkyStateRow } from "../types";

function row(icao: string, t: number, over: Partial<OpenSkyStateRow> = {}): OpenSkyStateRow {
  return {
    icao24: icao,
    time_position_s: t,
    fetched_ms: t * 1000 + 500,
    data_time_s: t,
    callsign: "DLH9LF  ",
    latitude: 47,
    longitude: -2,
    altitude_ft: 35000,
    ground_speed_kt: 450,
    track_deg: 270,
    vertical_rate_fpm: null,
    on_ground: false,
    matched: "icao24",
    ...over,
  };
}

const receiverTrack = (hex: string): AircraftTrack => ({
  hex_ident: hex, callsign: null, altitude: null, ground_speed: null, track: null,
  latitude: null, longitude: null, vertical_rate: null, squawk: null, is_on_ground: null,
  timestamp: "", positions: [], first_seen: 0, last_seen: 0, message_count: 0,
  track_id: `${hex}_0`,
});

describe("openSkyRowsToHistoryTracks", () => {
  it("builds one OpenSky track per aircraft, apart from the receiver's keys", () => {
    const [t] = openSkyRowsToHistoryTracks([row("3c6444", 100), row("3c6444", 110, { latitude: 47.1 })]);
    expect(t.hex_ident).toBe("3C6444");
    expect(t.track_id).toBe("osky:3C6444_0");
    expect(t.source).toBe("opensky");
    expect(t.callsign).toBe("DLH9LF");
    expect(t.positions).toEqual([[47, -2, 35000], [47.1, -2, 35000]]);
    expect(t.position_times).toEqual([100_000, 110_000]);
    expect(t.message_count).toBe(2);
    expect([t.first_seen, t.last_seen]).toEqual([100_000, 110_000]);
  });

  it("splits an aircraft's states into flights at a gap", () => {
    const tracks = openSkyRowsToHistoryTracks([row("3c6444", 0), row("3c6444", 10), row("3c6444", 7200)], 3_600_000);
    expect(tracks.map((t) => t.track_id)).toEqual(["osky:3C6444_0", "osky:3C6444_1"]);
  });
});

describe("withOpenSkyHistory / withoutOpenSkyHistory", () => {
  it("adds OpenSky tracks beside the receiver's and takes only them away", () => {
    const map = new Map<string, AircraftTrack>([["3C6444_0", receiverTrack("3C6444")]]);
    const tracks = openSkyRowsToHistoryTracks([row("3c6444", 100)]);
    withOpenSkyHistory(map, tracks);
    expect([...map.keys()].sort()).toEqual(["3C6444_0", "osky:3C6444_0"]);
    expect(isOpenSkyTrack(map.get("osky:3C6444_0")!)).toBe(true);
    expect(withoutOpenSkyHistory(map)).toBe(true);
    expect([...map.keys()]).toEqual(["3C6444_0"]);
    expect(withoutOpenSkyHistory(map)).toBe(false);
  });
});
