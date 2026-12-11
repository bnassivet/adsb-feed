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
import { GAP_THRESHOLD_MS, OPENSKY_KEY_PREFIX, type OpenSkyMode, type OpenSkyWaypoint, type RecordedOpenSkyFlight } from "./opensky";
import { isColumnar, trackKey, type AircraftTrack, type OpenSkyStateRow, type OpenSkyTrackRow, type PositionRecord } from "./types";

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
  const at = (r: PositionRecord) => `${r.hex_ident}|${r.timestamp_ms}`;
  // The positions that came from a backfill, to flag them once split.
  const backfilled = new Set<string>();
  if (fetched.length > 0) {
    const seen = new Set(records.map(at));
    for (const r of fetched) {
      const key = at(r);
      if (seen.has(key)) continue;
      seen.add(key);
      backfilled.add(key);
      records.push(r);
    }
  }
  return recordsToFlightTracks(records, gapMs).map((t) => ({
    ...t,
    track_id: `${OPENSKY_KEY_PREFIX}${t.track_id ?? t.hex_ident}`,
    source: "opensky" as const,
    opensky_backfilled: Array.from(t.position_times ?? [], (ms) => backfilled.has(`${t.hex_ident}|${ms}`)),
  }));
}

/**
 * Tracks split by source, for the map: the receiver's go to the history
 * layers, OpenSky's to the OpenSky layer. `own` is the input array itself
 * when there is no OpenSky track, so memos keyed on it hold.
 */
export function splitOpenSkyTracks(tracks: AircraftTrack[]): { own: AircraftTrack[]; opensky: AircraftTrack[] } {
  if (!tracks.some(isOpenSkyTrack)) return { own: tracks, opensky: [] };
  const own: AircraftTrack[] = [];
  const opensky: AircraftTrack[] = [];
  for (const t of tracks) (isOpenSkyTrack(t) ? opensky : own).push(t);
  return { own, opensky };
}

/** The receiver's position times (epoch ms) per HEX, sorted, NaN left out. */
export function receiverTimesByHex(tracks: AircraftTrack[]): Map<string, Float64Array> {
  const lists = new Map<string, number[]>();
  for (const t of tracks) {
    if (!t.position_times) continue;
    let list = lists.get(t.hex_ident);
    if (!list) lists.set(t.hex_ident, (list = []));
    for (const ms of t.position_times) if (!Number.isNaN(ms)) list.push(ms);
  }
  const out = new Map<string, Float64Array>();
  for (const [hex, list] of lists) out.set(hex, Float64Array.from(list).sort());
  return out;
}

/** Whether a sorted time list has a time within `toleranceMs` of `ms`. */
function isCovered(times: Float64Array, ms: number, toleranceMs: number): boolean {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < ms) lo = mid + 1;
    else hi = mid;
  }
  // times[lo] is the first at or after ms; times[lo - 1] the last before.
  return (lo < times.length && times[lo] - ms <= toleranceMs) || (lo > 0 && ms - times[lo - 1] <= toleranceMs);
}

/**
 * In "gaps" mode, the stretches of a flight the receiver lacks: runs of
 * points with no receiver position within `GAP_THRESHOLD_MS`, each with its
 * bordering covered point at either end as a line-only point (`dot: false`),
 * so the gap joins the receiver's track. A flight the receiver never covers
 * is returned whole.
 */
function gapRuns(item: RecordedOpenSkyFlight, times: Float64Array | undefined): RecordedOpenSkyFlight[] {
  if (!times || times.length === 0) return [item];
  const covered = item.points.map((p) => isCovered(times, p.time * 1000, GAP_THRESHOLD_MS));
  if (!covered.some(Boolean)) return [item];
  const runs: RecordedOpenSkyFlight[] = [];
  const n = item.points.length;
  let i = 0;
  while (i < n) {
    if (covered[i]) {
      i++;
      continue;
    }
    let end = i;
    while (end < n && !covered[end]) end++;
    const from = i > 0 ? i - 1 : i;
    const to = end < n ? end : n - 1;
    runs.push({
      ...item,
      points: item.points.slice(from, to + 1),
      backfilled: item.backfilled.slice(from, to + 1),
      dot: covered.slice(from, to + 1).map((c) => !c),
    });
    i = end;
  }
  return runs;
}

/** How recorded OpenSky flights meet the receiver's, as live gap filling does. */
export interface RecordedOpenSkyOptions {
  /** "gaps": only where the receiver has no position. "always": everything. */
  mode: OpenSkyMode;
  /** The receiver's position times per HEX (`receiverTimesByHex`). */
  receiverTimes: Map<string, Float64Array>;
}

/**
 * Recorded OpenSky tracks as the OpenSky layer draws them: each position a
 * point (time in epoch s, like waypoints), flagged backfilled or polled. A
 * track without flags reads as all polled. In "gaps" mode only what the
 * receiver lacks is kept (`gapRuns`), so OpenSky never covers its points.
 */
export function recordedOpenSkyItems(tracks: AircraftTrack[], options?: RecordedOpenSkyOptions): RecordedOpenSkyFlight[] {
  const items = tracks.map((t): RecordedOpenSkyFlight => {
    const p = t.positions;
    const times = t.position_times;
    const points = Array.from({ length: p.length }, (_, i) => {
      const [lat, lng, alt] = isColumnar(p) ? [p.lat[i], p.lng[i], p.alt[i]] : p[i];
      return {
        lat,
        lng,
        time: times ? times[i] / 1000 : NaN,
        altitude: alt == null || Number.isNaN(alt) ? null : alt,
      };
    });
    return {
      key: trackKey(t),
      hex: t.hex_ident,
      callsign: t.callsign,
      points,
      backfilled: points.map((_, i) => t.opensky_backfilled?.[i] ?? false),
    };
  });
  if (options?.mode !== "gaps") return items;
  return items.flatMap((item) => gapRuns(item, options.receiverTimes.get(item.hex)));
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
