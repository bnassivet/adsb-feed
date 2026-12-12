# DB History: Browse previews, Load computes

## Context

In the DB History panel, **Browse** (and every preset click) runs `doBrowse` in
`src/components/DBHistoryContent.tsx`. That fires 8–10 queries at once: aircraft
summary (a `GROUP BY` over `positions`), the full flight list, time distribution,
detection radar, heatmap, message-type distribution and counts, plus OpenSky
flight building when that option is on. On a 3-month range of a 10 GB database
that is a lot of work just to find out what the range holds. Changing the
histogram granularity or metric re-runs all of it.

Target behaviour, as decided with the user:
- **Browse** (and preset clicks) shows a **preview**: plain counts and metadata
  for the range, with no business computation.
- **Load** runs today's full browse: flight list, analytics and charts.
- Once data is loaded, changing granularity or metric re-queries **only** the
  time distribution and message-type buckets.
- The preview is counts only: no histogram.

## Backend: one cheap preview query

**Engine** (`adsb-data-engine`)
- `types.rs`: add `RangePreview { aircraft_count, flight_count, position_count,
  raw_message_count, opensky_state_count, opensky_track_count,
  first_ms: Option<i64>, last_ms: Option<i64> }` (Serialize/Deserialize; OpenSky
  fields `#[serde(default)]` like `StorageStats`).
- `storage.rs`: `get_range_preview_sync(start_ms, end_ms)` plus an async wrapper
  (`spawn_blocking`, same shape as `get_raw_message_count`). Run them as
  **separate statements, one table each**, never as one SQL with several
  subqueries. In remote mode those tables are shadowing views over Quack, and a
  query with more than one remote scan fails with *"Multiple streaming scans"*.
  - `flights`: `COUNT(*)`, `COUNT(DISTINCT hex_ident)` using the overlap rule
    `get_flight_summary_sync` already uses (`last_seen_ms >= ? AND first_seen_ms <= ?`),
    so the preview's flight count equals the loaded list's.
  - `positions`: `COUNT(*), MIN(timestamp_ms), MAX(timestamp_ms)` on
    `idx_positions_ts`.
  - `raw_messages`: reuse the `get_raw_message_count_sync` SQL.
  - OpenSky: reuse `get_opensky_state_count_sync` (it takes `opensky_lock`). Add a
    count over `opensky_tracks` in `storage/opensky.rs`, using the range rule of
    `query_opensky_tracks_range_sync`. OpenSky failures give 0, as the panel
    already handles them.
- Expose it through `adsb_data_server::tool_service`, like `get_hourly_heatmap`,
  so desktop and daemon answer the same way.

**Tauri**: a `get_range_preview` command in `src-tauri/src/commands.rs`,
registered in `lib.rs`. **TS**: `getRangePreview(startMs, endMs)` in
`src/lib/commands.ts`, and the `RangePreview` type in `src/lib/types.ts`.

## Frontend

**`src/lib/browse-reducer.ts`**: the state becomes a phase.
- Add `phase: "idle" | "previewing" | "previewed" | "loading" | "loaded"` and
  `preview: RangePreview | null`. Keep `browsing`/`loading` derived, or replace
  their uses.
- New actions: `START_PREVIEW`, `PREVIEW_RESULTS`, `PREVIEW_FAILED`. Rename the
  load actions to `START_LOAD` and `LOAD_RESULTS` (the current `BROWSE_RESULTS`
  payload). Add `TIME_BUCKETS` (timeBuckets + messageTypeBuckets only).
- A new preview clears the loaded results, so the counts shown and the charts
  shown always describe the same range.

**`src/components/DBHistoryContent.tsx`**: split `doBrowse` into three.
1. `doPreview(start, end)`: one `getRangePreview` call. Used by Browse, preset
   clicks and refresh before a load.
2. `doLoad(start, end)`: today's `doBrowse` body (calls `onBrowse`,
   `onSummariesLoaded`). Used by the new **Load** button, by refresh when loaded,
   by the include-OpenSky toggle when loaded, and by `handleZoom`. A zoom
   narrows a range that is already loaded, so it loads directly.
3. `doTimeBuckets(gran, metric)`: `getTimeDistribution` +
   `getMessageTypeDistribution` only. Used by `handleGranularityChange` and
   `handleTimeMetricChange` when loaded.
- UI: the Browse button stays inside the Custom inputs. A new preview block
  sits under the time-range controls: a KPI row in the same style as the
  Analytics KPI tiles (Aircraft, Flights, Positions, Raw msgs, OpenSky states and
  tracks when > 0, first and last record via `formatTime`), with a **Load**
  button (`data-testid="dbhist-load-btn"`, "Loading…" while it runs). Once
  loaded, the Flights list and Analytics render as they do today.
- Small component: `src/components/db-history/RangePreview.tsx`, pure props in
  and `onLoad` out, so it can be tested alone.

`granularityToNumBuckets` (`src/lib/db-history-analytics.ts`) and the existing
command wrappers are reused unchanged.

## Tests (TDD, red first)

- Engine (`storage.rs` tests): `get_range_preview` on a seeded DB. Counts match
  `get_flight_summary` length, the distinct hexes, positions in range,
  `get_raw_message_count`, and min/max. An empty range gives zeros and `None`.
- Data-server: tool_service test, if that module has a test pattern for the
  others.
- `browse-reducer.test.ts`: phase transitions; a preview clears loaded results;
  `TIME_BUCKETS` changes only the buckets and keeps the selection.
- `DBHistoryContent.test.tsx`:
  - A preset click calls `get_range_preview` and **not**
    `get_aircraft_summary_arrow` or `get_flight_summary_arrow`.
  - Load calls the full set.
  - A granularity change after load calls only `get_time_distribution` and
    `get_message_type_distribution`.
  - A zoom loads.
  - Update existing tests that expect a preset click to load.
- `RangePreview.test.tsx`: renders the counts, hides OpenSky at 0, and calls
  `onLoad`.

## Docs

- Plan copy: `adsb-pulsar-client-desktop/docs/plans/2026-12-12-db-history-preview-before-load.md`.
- `docs/DESIGN.md` → DB History: Browse vs Load, the preview query, and the
  one-scan-per-statement rule for remote mode.
- Update the DB History item in the desktop `CLAUDE.md` if any wording changes.

## Verification

- `cargo test --workspace && cargo clippy --workspace -- -D warnings && cargo fmt --all --check`
  (from `rust/`).
- `npm test && npm run lint && npx tsc --noEmit` (compare the tsc error count with
  the baseline).
- Manual (`make up-desktop`): click 3m and check that only counts appear,
  quickly. Load, then check that the Flights total matches the preview's flight
  count. Change the granularity and check that the charts update without a
  full reload. Repeat in remote mode against the data server, for the Quack
  view path.
- `graphify update .` after the code changes.
