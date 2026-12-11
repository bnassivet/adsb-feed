import { describe, expect, it } from "vitest";
import {
  isOpenSkyTrack,
  openSkyRowsToHistoryTracks,
  openSkyTrackRowsToRecords,
  receiverTimesByHex,
  recordedOpenSkyItems,
  splitOpenSkyTracks,
  withOpenSkyHistory,
  withoutOpenSkyHistory,
} from "../opensky-history-tracks";
import type { AircraftTrack, OpenSkyStateRow, OpenSkyTrackRow } from "../types";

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

/** A stored /tracks flight whose waypoints sit at `times` (epoch s), latitude 48 + i/10. */
function trackRow(icao: string, times: number[]): OpenSkyTrackRow {
  const path = times.map((time, i) => ({
    time, latitude: 48 + i / 10, longitude: -1, altitude_ft: 30000, track_deg: 90, on_ground: false,
  }));
  return {
    icao24: icao,
    callsign: "AFR123",
    start_time_s: times[0],
    end_time_s: times[times.length - 1],
    fetched_ms: times[times.length - 1] * 1000,
    waypoint_count: path.length,
    path_json: JSON.stringify(path),
  };
}

describe("openSkyTrackRowsToRecords", () => {
  it("turns a stored flight's waypoints into position records", () => {
    const recs = openSkyTrackRowsToRecords([trackRow("39de4f", [100, 200])], 0, 1_000_000);
    expect(recs).toEqual([
      expect.objectContaining({ hex_ident: "39DE4F", callsign: "AFR123", latitude: 48, longitude: -1, altitude: 30000, track: 90, ground_speed: null, is_on_ground: false, timestamp_ms: 100_000 }),
      expect.objectContaining({ latitude: 48.1, timestamp_ms: 200_000 }),
    ]);
  });

  it("keeps only the waypoints inside the window", () => {
    const recs = openSkyTrackRowsToRecords([trackRow("39de4f", [100, 200, 300])], 150_000, 250_000);
    expect(recs.map((r) => r.timestamp_ms)).toEqual([200_000]);
  });

  it("skips a flight whose stored path cannot be read", () => {
    const bad = { ...trackRow("39de4f", [100]), path_json: "not json" };
    expect(openSkyTrackRowsToRecords([bad, trackRow("3c6444", [100])], 0, 1_000_000).map((r) => r.hex_ident)).toEqual(["3C6444"]);
  });
});

describe("openSkyRowsToHistoryTracks with fetched flights", () => {
  it("makes a history track of a flight known only from /tracks", () => {
    const [t] = openSkyRowsToHistoryTracks([], undefined, openSkyTrackRowsToRecords([trackRow("39de4f", [100, 200])], 0, 1_000_000));
    expect(t.track_id).toBe("osky:39DE4F_0");
    expect(t.source).toBe("opensky");
    expect(t.position_times).toEqual([100_000, 200_000]);
  });

  it("merges a flight's waypoints and states into one track, in time order", () => {
    const tracks = openSkyRowsToHistoryTracks(
      [row("3c6444", 150), row("3c6444", 250)],
      undefined,
      openSkyTrackRowsToRecords([trackRow("3c6444", [100, 200, 300])], 0, 1_000_000),
    );
    expect(tracks).toHaveLength(1);
    expect(tracks[0].position_times).toEqual([100_000, 150_000, 200_000, 250_000, 300_000]);
  });

  it("keeps the state when a waypoint falls on the same second", () => {
    const [t] = openSkyRowsToHistoryTracks(
      [row("3c6444", 200)],
      undefined,
      openSkyTrackRowsToRecords([trackRow("3c6444", [100, 200])], 0, 1_000_000),
    );
    expect(t.position_times).toEqual([100_000, 200_000]);
    // The state's latitude (47), not the waypoint's (48.1).
    expect((t.positions as [number, number, number | null][])[1]).toEqual([47, -2, 35000]);
  });

  it("still splits waypoints far from the states into their own flight", () => {
    const tracks = openSkyRowsToHistoryTracks(
      [row("3c6444", 10_000)],
      3_600_000,
      openSkyTrackRowsToRecords([trackRow("3c6444", [0, 60])], 0, 100_000_000),
    );
    expect(tracks.map((t) => t.track_id)).toEqual(["osky:3C6444_0", "osky:3C6444_1"]);
  });
});

describe("which positions OpenSky polled and which it backfilled", () => {
  it("flags each position of a history track by where it came from", () => {
    const [t] = openSkyRowsToHistoryTracks(
      [row("3c6444", 150)],
      undefined,
      openSkyTrackRowsToRecords([trackRow("3c6444", [100, 200])], 0, 1_000_000),
    );
    expect(t.position_times).toEqual([100_000, 150_000, 200_000]);
    expect(t.opensky_backfilled).toEqual([true, false, true]);
  });

  it("flags nothing as backfilled for states alone", () => {
    const [t] = openSkyRowsToHistoryTracks([row("3c6444", 100), row("3c6444", 110)]);
    expect(t.opensky_backfilled).toEqual([false, false]);
  });
});

describe("splitOpenSkyTracks", () => {
  it("separates OpenSky tracks from the receiver's", () => {
    const [osky] = openSkyRowsToHistoryTracks([row("3c6444", 100), row("3c6444", 110)]);
    const own = receiverTrack("A1B2C3");
    const { own: o, opensky } = splitOpenSkyTracks([own, osky]);
    expect(o).toEqual([own]);
    expect(opensky).toEqual([osky]);
  });

  it("hands back the same array when there is no OpenSky track, so memos hold", () => {
    const tracks = [receiverTrack("A1B2C3")];
    expect(splitOpenSkyTracks(tracks).own).toBe(tracks);
  });
});

describe("recordedOpenSkyItems", () => {
  it("draws a history track as OpenSky points, each knowing its origin", () => {
    const tracks = openSkyRowsToHistoryTracks(
      [row("3c6444", 150)],
      undefined,
      openSkyTrackRowsToRecords([trackRow("3c6444", [100])], 0, 1_000_000),
    );
    expect(recordedOpenSkyItems(tracks)).toEqual([
      {
        key: "osky:3C6444_0",
        hex: "3C6444",
        callsign: "DLH9LF",
        points: [
          { lat: 48, lng: -1, time: 100, altitude: 30000 },
          { lat: 47, lng: -2, time: 150, altitude: 35000 },
        ],
        backfilled: [true, false],
      },
    ]);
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

describe("recorded OpenSky points follow the OpenSky mode", () => {
  /** A receiver history track of `hex` with positions at `secs` (epoch s). */
  const heard = (hex: string, secs: number[]): AircraftTrack => ({
    ...receiverTrack(hex),
    positions: secs.map(() => [46, -1, 10_000] as [number, number, number]),
    position_times: secs.map((s) => s * 1000),
  });
  // OpenSky states at 0, 30, 60, ..., 300 s.
  const osky = () => openSkyRowsToHistoryTracks(Array.from({ length: 11 }, (_, i) => row("3c6444", i * 30)), 3_600_000);
  const times = (items: ReturnType<typeof recordedOpenSkyItems>) => items.map((r) => r.points.map((p) => p.time));
  const dots = (items: ReturnType<typeof recordedOpenSkyItems>) => items.map((r) => r.dot);

  it("collects the receiver's position times by HEX, sorted", () => {
    const m = receiverTimesByHex([heard("3C6444", [20, 10]), heard("A1B2C3", [5]), heard("3C6444", [15])]);
    expect(Array.from(m.get("3C6444")!)).toEqual([10_000, 15_000, 20_000]);
    expect(Array.from(m.get("A1B2C3")!)).toEqual([5_000]);
  });

  it("in 'always', keeps every point", () => {
    const items = recordedOpenSkyItems(osky(), { mode: "always", receiverTimes: receiverTimesByHex([heard("3C6444", [0, 300])]) });
    expect(items).toHaveLength(1);
    expect(items[0].points).toHaveLength(11);
  });

  it("in 'gaps', keeps only the stretches the receiver lacks, joined to it by a line-only point", () => {
    // The receiver has 0-60 s and 240-300 s. 90 s is 30 s from its nearest
    // position, so 90-210 s is the gap; 60 and 240 join it to the receiver.
    const receiverTimes = receiverTimesByHex([heard("3C6444", [0, 30, 60, 240, 270, 300])]);
    const items = recordedOpenSkyItems(osky(), { mode: "gaps", receiverTimes });
    expect(times(items)).toEqual([[60, 90, 120, 150, 180, 210, 240]]);
    expect(dots(items)).toEqual([[false, true, true, true, true, true, false]]);
    expect(items[0].key).toBe("osky:3C6444_0");
  });

  it("a point within 20 s of a receiver position is covered; 21 s is not", () => {
    const covered = recordedOpenSkyItems(osky(), { mode: "gaps", receiverTimes: receiverTimesByHex([heard("3C6444", Array.from({ length: 11 }, (_, i) => i * 30 + 20))]) });
    expect(covered).toEqual([]);
    const open = recordedOpenSkyItems(osky(), { mode: "gaps", receiverTimes: receiverTimesByHex([heard("3C6444", [21])]) });
    // 0 s is 21 s away: uncovered. 30 s is 9 s away: covered.
    expect(times(open)[0].slice(0, 2)).toEqual([0, 30]);
    expect(dots(open)[0]?.slice(0, 2)).toEqual([true, false]);
  });

  it("two gaps make two runs under the same key", () => {
    const receiverTimes = receiverTimesByHex([heard("3C6444", [0, 150, 300])]);
    const items = recordedOpenSkyItems(osky(), { mode: "gaps", receiverTimes });
    expect(times(items)).toEqual([[0, 30, 60, 90, 120, 150], [150, 180, 210, 240, 270, 300]]);
    expect(items.map((r) => r.key)).toEqual(["osky:3C6444_0", "osky:3C6444_0"]);
    expect(items[0].backfilled).toHaveLength(6);
  });

  it("keeps an aircraft the receiver never heard whole", () => {
    const items = recordedOpenSkyItems(osky(), { mode: "gaps", receiverTimes: receiverTimesByHex([heard("A1B2C3", [0])]) });
    expect(items[0].points).toHaveLength(11);
    expect(items[0].dot).toBeUndefined();
  });
});

