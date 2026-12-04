# Load scenario: 2000 simulated aircraft through the real pipeline

## Context
We want to know how the desktop UI behaves under heavy traffic (2000 aircraft) and where it breaks. Today nothing can produce that:
- `skills/run-adsb-desktop/mock_dump1090.py` is the only generator on the real path (TCP SBS → feed → MQTT → bridge/recorder → DuckDB → UI). It has 6 hardcoded aircraft at 3 lines/s each and writes into the dev history DB.
- Demo flights (`useSimulatedTracks`, 20 flights) and agent scenarios (`useAgentSimulatedTracks`, 1–20 per request) inject straight into React state. They never touch ingest, the flush loop, the event payload or DuckDB.
- The Playwright map bench (`src/bench/harness.ts`) uses 500 aircraft, an empty history and an outdated 100-point trail cap (the real cap is `MAX_POSITIONS = 100_000`).
- The app has no FPS or frame-time measurement, no flush timing and no count of lagged/dropped lines. "Ingest lagged" is only logged (`adsb-data-engine/src/ingest.rs:221`).

Decisions taken: inject as **SBS over TCP**, isolate in a **named stack `STACK=load`**, and scope this work to **harness + instrumentation**. Fixes are listed at the end, to be approved one by one.

Branch: `feature/load_scenario` (currently even with main). Strict TDD; one red-green-refactor cycle per commit; no Co-Authored-By trailer.

---

## 1. Load generator: new crate `rust/adsb-load-sim`
A standalone binary that behaves like dump1090 on :30003. It is a separate workspace member so the edge binary stays small. Add it to `members` in `rust/Cargo.toml`. Dependencies: tokio, clap, rand (seeded); `adsb-data-engine` as a dev-dependency only, for round-trip tests.

Why Rust and not an extended `mock_dump1090.py`: about 12k lines/s with precise pacing, deterministic seeds, and tests that parse the output with the real `sbs_parser`.

Pure core, each part testable without sockets:
- **`sbs.rs`**: a 22-field formatter, a port of `msg()` from mock_dump1090.py. Same `\r\n` line ending and date/time fields.
- **`fleet.rs`**: `Fleet::new(seed, n, center, radius_nm)`. Each aircraft has a unique hex in a fixed block (`F0xxxx`, never `000000`) and a callsign `LD0001…`. Each gets a mix of category profiles (airliner cruise, climbers, descenders, GA, ground) and moves on a flat-earth heading with gentle turns. Aircraft bounce at `radius_nm`, so the count stays constant and they spread across the receiver's coverage.
- **Edge-case share**, about 5% of the fleet: no callsign, Mode-S only with no position (MSG5/7 only), squawk 7700, on ground, altitude extremes. These exercise table and label paths that uniform traffic never hits.
- **`schedule.rs`**: per-aircraft message rates driven by an injected clock: MSG3 2 Hz, MSG4 1 Hz, MSG5/7 0.5 Hz, MSG1 and MSG6 every 10 s. Phases are staggered so traffic doesn't arrive in bursts. That gives about 6 lines/s per aircraft, about 12k lines/s at N=2000. `--rate-scale` changes it.
- **Profiles** (`--profile`):
  - `steady`: N aircraft.
  - `ramp`: 250 → 500 → 1000 → 2000 → 4000, one step per `--step-secs`, to find the knee.
  - `churn`: x% of aircraft replaced per minute with new hexes. This drives the 5-minute TTL, the move to history and table add/remove.
  - `cluster`: 30% of aircraft in a 10 NM hotspot, to stress label collision.
- **`main.rs`**: CLI with `--aircraft --profile --seed --lat --lon --radius-nm --host --port --rate-scale --duration`, plus `MOCK_*` environment fallbacks matching the Python mock.
  - Writes go through a `BufWriter`, flushed every 50 ms tick.
  - Once a second it logs lines/s sent and **time blocked on write**. Backpressure there means the feed can't keep up.

Tests (written first):
- Every emitted line parses with `adsb_data_engine::sbs_parser` and yields the expected fields.
- The same seed produces the same fleet.
- Aircraft stay within the radius over 1 hour of simulated time.
- Hexes are unique, including across churn.
- The scheduler's counts over 10 s of simulated time match the rates.
- Integration: a `TcpStream` client receives about N×6 lines in 1 s at N=200.

## 2. Stack wiring (`STACK=load`)
- **`adsb-stack-template.toml`**: add `[dump1090] mock_kind = "basic" | "load"` (default `basic`, so nothing changes for existing stacks). Add a `[load]` section with `aircraft = 2000`, `profile = "steady"`, `seed = 1`, `radius_nm = 150`, `rate_scale = 1.0`. CLAUDE.md requires new settings to go in the template.
- **`scripts/stack.sh`** (around line 786): when `mock_kind = load`, start `$BIN/adsb-load-sim` with the `[load]` values instead of `python3 $MOCK`. Same `start mock` name, so `down` and logs keep working.
- **`scripts/render-config.py`**: pass the `[load]` values through if `stack.sh` reads them from the rendered config. Otherwise read them with `cfg`, the same way the mock reads its port.
- **Makefile**:
  - `make load-config`: creates `adsb-stack-load.toml` from the template with its own ports, `mock_kind = "load"`, and weather, OpenSky and Pulsar off. Never overwrites, like `make config`.
  - `make up-load` = `up-desktop STACK=load`; `make down-load`.
  - `LOAD_AIRCRAFT=`, `LOAD_PROFILE=` overrides.
  - `make load-report STACK=load` (see section 4).
- Isolation follows from the named stack: `.run/load/`, its own DuckDB file, its own desktop app-data `<app-data>/load/`, and its own compose project. `make doctor STACK=load` already reports port collisions with dev.
- Docs:
  - Short `docs/LOAD_TEST.md` covering the protocol in section 5.
  - QUICKSTART pointer.
  - The skill update is in section 2b.

## 2b. `run-adsb-stack` skill: launch and drive the load stack
Path: `skills/run-adsb-stack/SKILL.md`. It is symlinked into `.claude/skills/`, so there is nothing to re-link.

- **Frontmatter `description`**: add triggers so a request like "load test", "stress test", "run 2000 aircraft", "test the UI under load" or "start the load stack" loads this skill.
- **New section "Load testing (`STACK=load`)"**, placed after "Running two stacks at once". It covers:
  - **First run**: `make build` (it now builds `adsb-load-sim`), then `make load-config` (creates `adsb-stack-load.toml`, never overwrites), then `make doctor STACK=load`.
  - **Launch**:
    - `make up-load` (broker → recorder → load generator → feed → desktop, with the perf overlay enabled).
    - Overrides `LOAD_AIRCRAFT=4000 LOAD_PROFILE=ramp|churn|cluster LOAD_SEED=`.
    - Changing `[load]` in `adsb-stack-load.toml` means `make restart-load`. That target restarts only the generator, the same way `restart-weather` restarts only weather.
  - **Verify it is really loaded, not just running**:
    - `make verify STACK=load` (rows grow).
    - `make logs N=mock STACK=load` shows about 12k lines/s sent and blocked-ms ≈ 0.
    - `lines_lagged_total` = 0 in the desktop metrics.
    - `make status STACK=load`.
  - **Measure**: `make load-report STACK=load [SINCE=10m]` → `docs/load-results/…md`, with how to read each column and the pass criteria from section 5.
  - **Stop**: `make down-load`. Also warn that it may run in parallel with dev, but both compete for the CPU, so close dev for meaningful numbers.
  - **The scenario table** L1–L7 (short form, linking `docs/LOAD_TEST.md`), so the agent can run one by name: "run L3" maps to its `LOAD_PROFILE`, its duration and the matching report call.
- **Gotchas to add**:
  - Load hexes are `F0xxxx` and callsigns `LD…`. Selecting one may trigger a flight-info lookup that returns nothing. That is expected, not a fault.
  - `make verify`'s 6 s window is reliable here, unlike with real dump1090 (see memory `verify_sparse_traffic_false_alarm`).
  - Never point the load stack at the dev DB or broker. Check with `make paths STACK=load`.
  - A blocked-ms value that keeps rising in the generator log means the *feed* is the bottleneck, not the UI.
  - Memory: watch the desktop process (`ps -o rss`) during L5. WebKit exposes no JS heap figure.
- **Makefile targets needed for the skill** (added in section 2): `up-load`, `down-load`, `restart-load`, `load-config`, `load-report`. They are thin wrappers over `STACK=load`, so the skill stays short and does not reimplement any logic.
- **Check the skill** by running it once from a fresh session ("start a 2000-aircraft load test and report"). Confirm the agent finds the targets without help, then fix any wording it trips on.

## 3. Instrumentation
### Backend (shared `IngestPipeline`, so both the recorder and the desktop get it)
`adsb-data-engine/src/ingest.rs`. New counters in the metrics snapshot:
- `lines_lagged_total`: lines lost on `RecvError::Lagged`. Today they are only logged.
- `last_flush_persist_ms`, `last_flush_emit_ms`, and a max per metrics window. `persist_batch` (`:305`) runs before the emit (`:307`), so the split tells us whether the DuckDB stall is what delays the UI.
- `last_flush_batch_size`.
- Desktop only: `last_emit_payload_bytes`, measured in `EmitSink::on_positions` (`src-tauri/src/bridge.rs:404`) from the serialized size.

`DesktopMetrics` (`bridge.rs:453`) carries them on the existing 1 s `adsb:metrics` event. No new event.

Tests: unit tests on the counter and timing struct, plus a pipeline test with a tiny channel that forces `Lagged` and checks the count.

### Frontend
- **`src/lib/perf/` (pure, unit-tested):**
  - `FrameMonitor`: an rAF loop that gives FPS, frame-time p50/p95/max and the count of frames over 50 ms.
    - It doesn't use `PerformanceObserver('longtask')` because WKWebView, the Tauri webview on macOS, doesn't support it. Long gaps between rAF frames stand in for long tasks.
  - `RollingStats`: a windowed percentile helper, or reuse `src/bench/stats.ts` `summarizeFrames`/`median` if it can be imported outside bench.
- **Probes:**
  - `performance.now()` around `handleBatch` in `AircraftTrackingContext.tsx:163` gives merge cost per batch.
  - **Event-to-paint latency**: when a batch arrives, record its arrival time. The next rAF after the commit closes the measurement. Its p95 is the number a user actually feels.
  - React `<Profiler>` around `MapInner`, `AircraftTable` and the details panel gives commit duration per flush.
  - Gauges: live tracks, history tracks and **total positions held**. Most costs grow with points, not with aircraft.
- **`PerfOverlay` component**: a small corner panel, toggled through `useLocalStorage('adsb-perf-overlay')` and a menu or keyboard toggle. It shows the above next to the backend counters from `useMetrics`. Component test with the Tauri mock.
- **Recording**: every 5 s the overlay sends a snapshot to a new Tauri command, `record_perf_sample`. The command appends JSONL to `<app-data>/<stack>/perf.jsonl`. Remember to add the command to `capabilities/default.json`.
  - This makes a run reportable without driving the webview.
  - It's on only while the overlay is enabled.

## 4. `make load-report STACK=load`
A script (`scripts/load-report.py`, stdlib only) that combines over a run window:
- the desktop `perf.jsonl` (FPS, frame p95, event-to-paint p95, commit ms, positions held);
- feed metrics from the feed's `:8790` endpoint (`adsb_feed_messages_received_total`);
- generator log lines (sent/s, blocked-ms);
- the recorder's DuckDB row growth (`positions` count).

Output is a Markdown table per profile step: aircraft, lines/s in, lines lagged, flush persist/emit p95, payload KB, FPS p50/p5, event-to-paint p95, positions held. It is written to `docs/load-results/<date>-<profile>.md`, like the existing `docs/MAP_BENCH.md`.

## 5. The load scenarios (in `docs/LOAD_TEST.md`)
| ID | Profile | Duration | What it answers |
|---|---|---|---|
| L1 | steady 2000, dots, labels on, zoom 8 | 10 min | Baseline at target load |
| L2 | L1 with `trajectoryStyle=line` | 10 min | Cost of one Polyline per track |
| L3 | ramp 250 → 4000, 2 min/step | ~10 min | Knee: first step with FPS p5 < 30, lagged > 0 or event-to-paint p95 > 1 s |
| L4 | steady 2000 + scripted manual checklist | 10 min | Interactions under load: pan/zoom, select + details panel, table sort/filter/scroll, H3 density on, labels toggle |
| L5 | churn 2000, 10%/min | 60 min | Soak: history growth, positions held, memory (Activity Monitor/`ps` on the app), per-flush cost drift |
| L6 | restart the desktop after L5 | — | Startup with the 24 h history preload (`queryBbox` limit 1M) |
| L7 | cluster 2000 | 10 min | Label layout and overlap at worst density |

Proposed pass criteria (starting values, to tune after the first L1):
- Idle view: FPS p50 ≥ 50 and p5 ≥ 30.
- Event-to-paint p95 < 1 s.
- Flush persist p95 < 250 ms.
- 0 lagged lines.
- Table sort/filter visible in < 200 ms.
- Positions held and memory level off in L5.

## 6. Suspected bottlenecks to confirm with L1–L7 (NOT fixed here; each needs approval)
1. `MapInner.tsx:1789-1833`: a DOM `<Marker>` + `<Tooltip>` per live aircraft, and `aircraftIcon()` (`:87`) builds a new `L.divIcon` on every render. That is about 4000 icon rebuilds/s at N=2000.
2. `useAircraftTracks.ts:79-83`: the `history` array identity changes every flush, so `DeckDotsOverlay` rebuilds and re-uploads the whole history buffer every 500 ms.
3. `page.tsx:1488` + `h3-density.ts:48`: H3 density recomputes `latLngToCell` over every position on every flush.
4. `storage.rs:993-1014`: one `UPDATE flights` per aircraft per flush, awaited before the emit (`ingest.rs:305-307`). This stalls the UI and the receive loop.
5. `AircraftTrackingContext.tsx:62`: `shift()` at the 100k cap is O(n); `AircraftDetailsPanel.tsx:229` scans the full positions array every render.
6. `MapInner.tsx:1221` `toLatLngs`: its WeakMap is keyed on a positions array that is mutated in place, so live line trails may never extend. Possibly a correctness bug; L2 will show it.
7. `matchesFilters` recompiles the callsign query for every track (`useAircraftTracks.ts:20`).

## Critical files
- New: `rust/adsb-load-sim/` (`Cargo.toml`, `src/{main,sbs,fleet,schedule,profile}.rs`, `tests/`), `scripts/load-report.py`, `docs/LOAD_TEST.md`, `src/lib/perf/*`, `src/components/PerfOverlay.tsx`
- Modified: `rust/Cargo.toml`, `adsb-stack-template.toml`, `scripts/stack.sh`, `Makefile`, `rust/adsb-data-engine/src/ingest.rs`, `src-tauri/src/bridge.rs`, `src-tauri/src/commands.rs` + `lib.rs` + `capabilities/default.json`, `src/contexts/AircraftTrackingContext.tsx`, `src/app/page.tsx` (mount overlay + Profilers), `src/lib/types.ts` (metrics fields), `skills/run-adsb-stack/SKILL.md` (description triggers + new "Load testing" section + gotchas)
- Reuse: `mock_dump1090.py` `msg()` layout, `adsb_data_engine::sbs_parser` (tests), `src/bench/stats.ts`, `useMetrics`, `useLocalStorage`, `start`/`cfg` helpers in `stack.sh`

## Verification
1. From `rust/`: `cargo test --workspace && cargo clippy --workspace -- -D warnings && cargo fmt --all --check`.
2. From the desktop dir: `npm test && npm run lint`.
3. `make load-config && make doctor STACK=load`: no port collision with dev.
4. `make up-load`. The generator logs about 12k lines/s. `make verify STACK=load` shows rows growing. The overlay shows about 2000 live tracks and live FPS and latency.
5. Confirm isolation: the dev DuckDB row count is unchanged, and `make paths STACK=load` points to separate files.
6. Run L1, then `make load-report STACK=load`, and check the Markdown table is populated. `make down-load`.
7. Skill check: in a fresh session, ask "start a 2000-aircraft load test, run L1 and report". The `run-adsb-stack` skill must trigger and carry the agent through `load-config` → `up-load` → verify → `load-report` → `down-load` without extra help.
8. `graphify update .` after code changes.
