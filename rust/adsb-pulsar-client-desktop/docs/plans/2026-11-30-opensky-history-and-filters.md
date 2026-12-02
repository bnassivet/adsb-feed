# OpenSky in track history, source filter, filters applied to OpenSky

## Context
- Track history (the History section, preloaded from DuckDB over `trackHistoryHours`)
  reads `positions` only; recorded `opensky_states` never appear there.
- OpenSky tracks bypass `matchesFilters` (callsign, altitude, speed, saved filters);
  only the eye hides them. There is no way to show only OpenSky, or only the receiver.

Decisions (user, 2026-11-30):
- OpenSky history appears as **separate OpenSky tracks** in the History section,
  never merged into the receiver's tracks. Optional: off by default.
- A **Source filter**: All / Receiver / OpenSky, acting on live, history and OpenSky
  tracks (table, map, counts, density). Imported and DB History are untouched.
- **"Apply filters to OpenSky"** checkbox, on by default (like "Include Imported").

## Steps (one TDD cycle each)
1. **Engine range query.** `query_opensky_states_range_sync(start_ms, end_ms, limit)`
   in `adsb-data-engine/src/storage/opensky.rs`, ordered by icao24, time. Tauri command
   `query_opensky_history`; TS `queryOpenSkyHistory`.
2. **Conversion.** `openSkyRowsToHistoryTracks(rows, gapMs)` (`src/lib/opensky-history-tracks.ts`):
   rows → `PositionRecord` → `recordsToFlightTracks`, then `track_id = osky:<HEX>_<n>`,
   `source: "opensky"`, uppercase hex.
3. **History loading.** Setting `includeOpenSkyHistory` (localStorage, default off) in
   `AircraftTrackingContext`: on → load the window into the history map; off → drop
   `source === "opensky"` entries. Pure helpers `withOpenSkyHistory` / `withoutOpenSkyHistory`.
   Checkbox "Include OpenSky" under "Show history" in Filters.
4. **Filters.** `Filters.source: "all" | "receiver" | "opensky"` (a filter: reset by
   `clearedFilters`) and `includeOpenSkyInFilter: boolean` (a preference: kept).
   `matchesFilters`: source first; OpenSky tracks skip the other criteria when the
   checkbox is off. `page.tsx` runs `openSkyTracks` through `matchesFilters`.
5. **Table.** History rows with `source === "opensky"` carry the OpenSky badge.
6. **Docs.** DESIGN.md → OpenSky Gap Filling.

Not in scope: map styling of OpenSky history (drawn with the history style); live
OpenSky tracks are not moved into history when they age out (the DB holds them).
