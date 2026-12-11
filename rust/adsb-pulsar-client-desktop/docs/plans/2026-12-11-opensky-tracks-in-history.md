# OpenSky fetched tracks in track history and DB History

## Context
OpenSky data is recorded in two tables: `opensky_states` (polled state vectors) and
`opensky_tracks` (flights fetched from `/tracks` by the gap filler, `path_json` =
`Waypoint[]`). Both history paths load only the states:

- track history: `AircraftTrackingContext.tsx` (~L278-302) → `queryOpenSkyHistoryArrow`
- DB History: `DBHistoryContent.tsx` (~L185) → same command

`query_opensky_history_arrow` (`src-tauri/src/commands.rs:843`) reads only
`query_opensky_states_range_arrow`. Nothing reads `opensky_tracks` over a time range:
`find_opensky_track_sync` only serves one aircraft at one instant. So a
backfill that was fetched and stored never comes back in either view. Tracks also
survive retention (`retention_prunes_states_but_keeps_the_tracks_paid_for`), so
older flights are now track-only.

Outcome: the fetched waypoints join the OpenSky history tracks in both views.

## Approach: merge waypoints into the same OpenSky history flights
One OpenSky history flight per aircraft, as today (`osky:<HEX>_<n>`). The track's
waypoints are added to that aircraft's state records before
`recordsToFlightTracks` splits flights. There is no second layer of `osky` tracks for the same
flight. When a state and a waypoint fall on the same second, the state wins
because it is richer (speed, vertical rate). Waypoints are clipped to the
window, so the TTL sweep and the window stay consistent.

### 1. Engine: `adsb-data-engine/src/storage/opensky.rs`
- `query_opensky_tracks_range_sync(start_ms, end_ms, limit) -> Vec<OpenSkyTrackRecord>`:
  flights overlapping the window,
  `WHERE start_time_s*1000 <= ? AND end_time_s*1000 >= ? ORDER BY icao24, start_time_s LIMIT ?`,
  reusing `TRACK_COLUMNS` / `track_from_row`. Add an async wrapper (spawn_blocking)
  like the existing ones.
- Tests first: overlap (inside, straddling either edge, outside, other aircraft),
  limit. Remote mode needs no change: `opensky_tracks` is already a shared view
  (`share.rs:61`).

### 2. Tauri command: `src-tauri/src/commands.rs` + `lib.rs`
- `query_opensky_tracks_history(start_ms, end_ms, limit: Option<u32>) -> Vec<OpenSkyTrackRecord>`.
  JSON is enough here: there are few rows, and each one carries a path string. The default limit is 5,000.
  Register it in `lib.rs` next to `query_opensky_history_arrow`.
- Not unit-tested (commands.rs convention).

### 3. Frontend
- `src/lib/types.ts`: `OpenSkyTrackRow` (icao24, callsign, start_time_s, end_time_s,
  fetched_ms, waypoint_count, path_json).
- `src/lib/commands.ts`: `queryOpenSkyTracksHistory(startMs, endMs, limit?)`.
- `src/lib/opensky-history-tracks.ts`:
  - `openSkyTrackRowsToRecords(rows, startMs, endMs): PositionRecord[]`. It parses `path_json`
    (skips a row that does not parse), clips to the window, and maps each waypoint to a `PositionRecord`
    (hex upper-cased, altitude_ft, track_deg, on_ground, speed/vrate null).
  - `openSkyRowsToHistoryTracks(rows, gapMs?, trackRecords = [])`: merge, then dedupe on
    `(hex, timestamp_ms)` with the state preferred, then split as today. The extra parameter is optional,
    so existing callers and tests stay valid.
- `AircraftTrackingContext.tsx` and `DBHistoryContent.tsx`: fetch the tracks next to
  the states (`Promise.all`). Each fetch is optional on its own: a failed tracks fetch
  falls back to `[]` and states still load, and the other way round.
- Tests first in `src/lib/__tests__/opensky-history-tracks.test.ts`:
  - a track-only flight becomes an `osky:` history track
  - waypoints and states of the same flight make ONE track, in time order
  - same-second duplicates keep the state
  - clipping to the window
  - a bad `path_json` is skipped
  - waypoints far apart from the states in time split into separate flights (gap)

  Also extend `DBHistoryContent.test.tsx` (and the context test if one covers the
  OpenSky effect) so the mocked tracks command shows up in the flights.

### 4. Docs
- Plan copy in `adsb-pulsar-client-desktop/docs/plans/2026-12-11-opensky-tracks-in-history.md`.
- `DESIGN.md` → OpenSky Gap Filling → Storage: say that history reads both tables.

## Verification
- `cargo test -p adsb-data-engine opensky`, then the full gate from `adsb-feed/rust/`:
  `cargo test --workspace && cargo clippy --workspace -- -D warnings && cargo fmt --all --check`
- `npm test && npm run lint` in the desktop.
- Manual check: `make up-desktop` with `[opensky] enabled`. Follow an aircraft until the
  receiver loses it so that a backfill is fetched, then turn on "include OpenSky" in track
  history and in DB History. The backfilled segment shows up after a reload.
  Also check `SELECT count(*) FROM opensky_tracks` against what is drawn.
- Branch `fix/opensky-tracks-in-history`, commit only (no push).

## Follow-ups (same branch, after the user tried it)
1. **Drawn as a live gap fill** (f7fff7e). OpenSky history tracks went through the
   receiver's history layers and looked like the receiver's own. `MapGlInner` now
   hands them to the OpenSky layer (`OpenSkyMapData.recorded`): violet-ringed
   points, polled stretches dashed, `/tracks` backfills dotted violet
   (`opensky_backfilled` per position).
2. **Follow the Gaps only / Always switch** (d49e6fe). Area polls record the
   same moments the receiver heard, and the opaque OpenSky dots covered the
   receiver's. In Gaps only, only stretches with no receiver position within
   20 s are drawn, joined to the receiver's track by line-only points.
3. **Last known callsign** (91d6ce4). The receiver's flight was missing from
   history under a callsign search. Its last row had no callsign, so it failed
   the filter, Gaps only saw no receiver track, and everything looked like
   OpenSky. `recordsToFlightTracks` now takes the last non-empty callsign.

