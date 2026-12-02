# OpenSky message stats: table Msg#, bottom-bar rate, DB History

## Context
OpenSky gap-filling data never reaches the counters the ADS-B feed uses:
- **Table Msg#** is hard-coded `message_count: 0` in `mergeStates` (`src/lib/opensky.ts:343`).
- **Bottom bar** rates (`useMetrics`) come from the Rust bridge; OpenSky polls arrive as the
  `adsb:opensky` Tauri event, never pass through it. The bar only shows credits.
- **DB History** stats/charts query `positions`/`raw_messages` only; `opensky_states` /
  `opensky_tracks` are recorded but never counted.

Decisions (user): an OpenSky "message" = **a distinct report** (a state whose `last_contact`
is new for that icao24; a poll repeating an unchanged state adds nothing). DB History gets
**its own rows and its own histogram metric**; SBS message-type charts stay SBS-only.

Branch: current `feature/opensky_stats`. TDD, one red-green cycle per commit, no Co-Authored-By.
Plan copy saved to `adsb-pulsar-client-desktop/docs/plans/2026-11-29-opensky-message-stats.md`
before implementation (rust/CLAUDE.md rule).

## 1. Table Msg# (frontend, pure)
`src/lib/opensky.ts` `mergeStates`: `message_count = (prev?.message_count ?? 0) + (isNewReport ? 1 : 0)`,
where `isNewReport = !prev || contactMs > prev.last_seen` (`last_seen` already holds `contactMs`).
- Tests in `src/lib/__tests__/opensky.test.ts`: first poll → 1; same poll replayed → still 1;
  newer `last_contact` → 2; unplaced followed aircraft with new contact still counts.
- `getOpenSkyStates()` seeding on layer-on goes through the same function — no extra work.

## 2. Bottom bar: OpenSky msgs/s
Polls come every ~20–60 s, so a 1 s rate would read 0 most of the time: use a sliding window.
- New pure module `src/lib/opensky-rate.ts`:
  - `countNewReports(lastContact: Map<string, number>, message: StatesMessage): { count, next }`
    — same distinct rule as §1, but independent of the layer (held tracks are cleared when the
    layer is off; the rate must not depend on that).
  - `openSkyRate(samples: {ms, count}[], now, windowMs): { perSec, inWindow }` and
    `rateWindowMs(intervalSeconds) = max(60_000, 2 * interval * 1000)`; prune samples outside window.
- `src/hooks/useOpenSky.ts`: in the existing `adsb:opensky` handler (before the `activeRef`
  early-return), update a `lastContact` ref + samples ref; expose `messageRate: { perSec, total }`
  as state, recomputed on each poll and by a 5 s timer so it decays to 0 when polls stop.
  Read the interval via a ref (useTauriEvent stale-closure memory). Total = distinct reports
  since app start.
- `src/components/MetricsBar.tsx`: new optional prop `openSkyRate?: { perSec: number; total: number } | null`.
  Inside the OpenSky block (shown when `openSky` status present), render
  `OpenSky msgs/s: 0.4` (violet, `data-testid="opensky-msg-rate"`), tooltip with window length
  and total distinct reports. Absent prop → hidden.
- `src/app/page.tsx`: pass `openSkyRate={openSky.messageRate}`.
- Tests: `opensky-rate.test.ts` (dedupe, window prune, decay), `useOpenSky` hook test emitting
  two polls via the tauri mock (`src/test/mocks/tauri.ts`), `MetricsBar.test.tsx` (renders /
  hidden).

## 3. DB History (Rust engine + frontend)
### Engine — `adsb-data-engine`
- `types.rs` `StorageStats`: add `opensky_state_count: u64`, `opensky_track_count: u64`
  (`#[serde(default)]` for older daemons over HTTP).
- `storage.rs` `get_stats_sync`: two `COUNT(*)`s, **tolerant** (`.unwrap_or(0)`) exactly like
  `weather_count` — remote mode against an older daemon must not take stats down.
- `types.rs` `TimeDistributionMetric`: add `OpenskyStates` (serde `opensky_states`).
  `get_time_distribution_sync`: `SELECT (time_position_s * 1000 // ?) * ? AS bucket_ms, COUNT(*)
  FROM opensky_states WHERE time_position_s * 1000 BETWEEN ? AND ? …` (same param shape as
  Positions, so the existing non-Flights `query_map` branch serves it).
- New `get_opensky_state_count_sync(start_ms, end_ms)` in `storage/opensky.rs` + async wrapper,
  mirroring `get_raw_message_count_sync` (range filter on `time_position_s * 1000`).
- Tests (in-memory storage, existing `state()` helper in `storage/opensky.rs` tests): stats
  counts 0 then N; histogram buckets; range count; duplicates (same icao24/time) counted once
  because insert already dedupes.
- `adsb-data-server/src/metrics_export.rs`: export the two new counts as gauges beside
  `weather_snapshot_count`; update its test fixture.

### Tauri + desktop
- `src-tauri/src/commands.rs` + `lib.rs`: `get_opensky_state_count(start_ms, end_ms)` command,
  same shape as `get_raw_message_count`. Check whether `src-tauri/capabilities/default.json`
  needs anything (custom commands normally don't; verify).
- `src/lib/types.ts`: mirror `StorageStats` fields and add `"opensky_states"` to
  `TimeDistributionMetric`. `src/lib/commands.ts`: `getOpenSkyStateCount` (+ test in
  `commands.test.ts`).
- `src/components/DBHistoryContent.tsx`:
  - DB Stats: rows "OpenSky states" / "OpenSky tracks" (`data-testid="dbhist-opensky-states"` /
    `-tracks`), shown only when > 0 so a non-OpenSky install is unchanged.
  - Browse load (beside `getRawMessageCount(start, end)` at ~l.145): fetch the range count, carry
    it through `browse-reducer.ts` (`openSkyStateCount`) to `DBHistoryAnalytics`.
- `src/lib/db-history-analytics.ts` `computeDbHistorySummary`: add `totalOpenSkyStates`;
  `DBHistoryAnalytics.tsx` summary shows it when > 0; add `{ value: "opensky_states", label:
  "OpenSky" }` to both metric option lists (l.305, l.940 — confirm the second is the heatmap and
  only add there if the heatmap query supports it; otherwise histogram only).
- Tests: `DBHistoryContent` stats rows, reducer, summary, metric option.

### Agent schema check
`grep` showed no metric enum in `adsb-agent/server_tools.py`; re-check that `getTimeDistribution`'s
schema doesn't enumerate metrics before finishing (serde rejects unknown values, but adding one
can't break an existing caller).

## 4. Docs
`docs/DESIGN.md` → OpenSky Gap Filling: a "Message stats" paragraph (distinct-report rule,
window rate, DB stats/histogram metric). Update the test counts nowhere (they drift anyway).

## Verification
```bash
# adsb-feed/rust/
cargo test --workspace && cargo clippy --workspace -- -D warnings && cargo fmt --all --check
# adsb-pulsar-client-desktop/
npm test && npm run lint && npx tsc --noEmit   # tsc: compare error count to baseline (~55 in tests)
```
End to end: `make up-opensky` + `make up-desktop` (run-adsb-stack skill), follow an aircraft /
draw an area, then check: OpenSky rows' Msg# grows only when OpenSky reports anew; bottom bar
shows OpenSky msgs/s that decays to 0 after disabling; DB History → DB Stats shows OpenSky
states/tracks, the histogram "OpenSky" metric draws bars over the loaded range. Run
`graphify update .` after code changes.
