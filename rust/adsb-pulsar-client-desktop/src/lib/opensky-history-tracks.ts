/**
 * OpenSky in track history: stored `opensky_states` rows turned into history
 * tracks of their own, never merged into the receiver's.
 *
 * Keys carry the `osky:` prefix of live OpenSky tracks, so an aircraft both
 * heard and fetched has two history rows, one per source.
 *
 * The flights fetched from `/tracks` (`opensky_tracks`, the gap filler's
 * backfills) join the same tracks: their waypoints are merged with the states
 * before flights are split, so one flight is one track whichever way it was
 * fetched.
 */
import { recordsToFlightTracks } from "./history-convert";
import { OPENSKY_KEY_PREFIX, type OpenSkyWaypoint } from "./opensky";
import { trackKey, type AircraftTrack, type OpenSkyStateRow, type OpenSkyTrackRow, type PositionRecord } from "./types";

/** Whether a track came from OpenSky, live or history. */
export function isOpenSkyTrack(t: AircraftTrack): boolean {
  return t.source === "opensky";
}

function toRecord(r: OpenSkyStateRow): PositionRecord {
  return {
    hex_ident: r.icao24.trim().toUpperCase(),
    callsign: r.callsign?.trim() || null,
    latitude: r.latitude,
    longitude: r.longitude,
    altitude: r.altitude_ft,
    ground_speed: r.ground_speed_kt,
    track: r.track_deg,
    vertical_rate: r.vertical_rate_fpm,
    squawk: null,
    is_on_ground: r.on_ground,
    timestamp_ms: r.time_position_s * 1000,
  };
}

/**
 * Stored `/tracks` flights → their waypoints inside `[startMs, endMs]` as
 * position records. A flight whose stored path cannot be read is skipped.
 */
export function openSkyTrackRowsToRecords(rows: OpenSkyTrackRow[], startMs: number, endMs: number): PositionRecord[] {
  const out: PositionRecord[] = [];
  for (const r of rows) {
    let path: OpenSkyWaypoint[];
    try {
      path = JSON.parse(r.path_json);
    } catch {
      continue;
    }
    if (!Array.isArray(path)) continue;
    const hex = r.icao24.trim().toUpperCase();
    const callsign = r.callsign?.trim() || null;
    for (const w of path) {
      const ms = w.time * 1000;
      if (ms < startMs || ms > endMs) continue;
      out.push({
        hex_ident: hex,
        callsign,
        latitude: w.latitude,
        longitude: w.longitude,
        altitude: w.altitude_ft ?? null,
        ground_speed: null,
        track: w.track_deg ?? null,
        vertical_rate: null,
        squawk: null,
        is_on_ground: w.on_ground,
        timestamp_ms: ms,
      });
    }
  }
  return out;
}

/**
 * Stored OpenSky states, plus any `/tracks` waypoints (`fetched`, from
 * `openSkyTrackRowsToRecords`) → one history track per flight (split at
 * `gapMs`, as the receiver's history is), keyed `osky:<HEX>_<n>`. A waypoint
 * on the same second as a state is dropped: the state says more.
 */
export function openSkyRowsToHistoryTracks(
  rows: OpenSkyStateRow[],
  gapMs?: number,
  fetched: PositionRecord[] = [],
): AircraftTrack[] {
  const records = rows.map(toRecord);
  if (fetched.length > 0) {
    const seen = new Set(records.map((r) => `${r.hex_ident}|${r.timestamp_ms}`));
    for (const r of fetched) {
      const key = `${r.hex_ident}|${r.timestamp_ms}`;
      if (seen.has(key)) continue;
      seen.add(key);
      records.push(r);
    }
  }
  return recordsToFlightTracks(records, gapMs).map((t) => ({
    ...t,
    track_id: `${OPENSKY_KEY_PREFIX}${t.track_id ?? t.hex_ident}`,
    source: "opensky" as const,
  }));
}

/** Adds OpenSky history tracks to the history map, in place. */
export function withOpenSkyHistory(history: Map<string, AircraftTrack>, tracks: AircraftTrack[]): void {
  for (const t of tracks) history.set(trackKey(t), t);
}

/** Drops every OpenSky track from the history map, in place. Returns whether any was dropped. */
export function withoutOpenSkyHistory(history: Map<string, AircraftTrack>): boolean {
  let dropped = false;
  for (const [key, t] of history) {
    if (isOpenSkyTrack(t)) {
      history.delete(key);
      dropped = true;
    }
  }
  return dropped;
}
