/**
 * OpenSky in track history: stored `opensky_states` rows turned into history
 * tracks of their own, never merged into the receiver's.
 *
 * Keys carry the `osky:` prefix of live OpenSky tracks, so an aircraft both
 * heard and fetched has two history rows, one per source.
 */
import { recordsToFlightTracks } from "./history-convert";
import { OPENSKY_KEY_PREFIX } from "./opensky";
import { trackKey, type AircraftTrack, type OpenSkyStateRow, type PositionRecord } from "./types";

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
 * Stored OpenSky states → one history track per flight (split at `gapMs`, as
 * the receiver's history is), keyed `osky:<HEX>_<n>`.
 */
export function openSkyRowsToHistoryTracks(rows: OpenSkyStateRow[], gapMs?: number): AircraftTrack[] {
  return recordsToFlightTracks(rows.map(toRecord), gapMs).map((t) => ({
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
