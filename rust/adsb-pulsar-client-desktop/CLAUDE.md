# CLAUDE.md - ADS-B Desktop App (Tauri + Next.js)

This file provides guidance to Claude Code when working with the Tauri desktop application.

## Project Overview

Desktop aircraft tracker built with Tauri v2 (Rust backend) + Next.js 16 + React 19. Connects to dump1090 via the `adsb-pulsar-client` library and displays real-time aircraft positions on a MapLibre GL + deck.gl map that can be tilted and rotated, with aircraft drawn at their altitude.

## Architecture

### Stack

- **Backend**: Tauri v2 Rust (`src-tauri/src/`)
- **Shared library**: `adsb-data-engine` (workspace crate) — SBS-1 parser + DuckDB persistent storage
- **Message source**: dump1090 TCP, or MQTT (`source_kind`) — `MessageSource` in `adsb-pulsar-client`
- **Frontend**: Next.js 16 App Router + React 19 (`src/`)
- **Styling**: Tailwind CSS v4
- **Map**: MapLibre GL 6 + deck.gl 9 interleaved (`src/components/map-gl/MapGlInner.tsx`, dynamic import, SSR disabled). MapLibre owns the ground (`buildStyle`), deck.gl every piece of app data (one pure builder per feature in `src/lib/map-gl/layers/`)
- **Build**: Next.js `output: 'export'` for Tauri static file serving

### Source Layout

```
../adsb-data-engine/src/      # Workspace crate (shared library)
├── lib.rs          # Re-exports: parse_sbs_message, AircraftPosition, StorageHandle, query types
├── sbs_parser.rs   # SBS-1 CSV parser (22-field MSG messages) — moved from src-tauri
├── storage.rs      # DuckDB StorageHandle: insert_batch, query_bbox, get_trajectory, etc.
├── types.rs        # Domain types: PositionRecord, BboxQuery, TrajectoryQuery, AircraftSummary, StorageStats
└── error.rs        # StorageError types

src-tauri/src/
├── lib.rs          # Tauri app builder, command/plugin registration, init_storage()
├── main.rs         # Entry point (calls lib::run)
├── bridge.rs       # Feed bridge: ADSBFeedClient → Tauri events (throttled) + DuckDB writes
├── commands.rs     # Tauri IPC commands: feed control + DuckDB historical queries + storage management (release/reclaim/export)
├── quarantine.rs   # Embedded mode only: periodic sweep moving decode glitches to rejected_positions (QuarantineCursor)
└── state.rs        # AppState (SharedStorage, StorageAvailability, StorageConfig), ConnectionStatus, StatusResponse

src/
├── app/            # Next.js App Router pages
├── components/     # React components (Map, AircraftTable, AircraftDetailsPanel, Filters, etc.)
├── hooks/          # Custom hooks (useAircraftTracks, useLocalStorage, etc.)
├── lib/            # Pure utilities (colors, types, h3-density, format, aircraft-details, commands)
└── test/           # Test setup and mocks
```

### Key Patterns

- **Tauri bridge** throttles ~50k msg/s down to ~2 updates/sec via HashMap buffer flushed every 500ms; tracks per-aircraft message counts pre-throttle
- **DuckDB writes on every flush**: each 500ms batch is persisted to `adsb_history.db` via `StorageHandle::insert_batch()` — non-fatal if storage is unavailable
- **Graceful DuckDB degradation**: `AppState.storage: SharedStorage` (`Arc<RwLock<Option<StorageHandle>>>`) — `None` if DuckDB init fails or connection is released; app runs in real-time-only mode; all historical query commands return `"Storage not available"`
- **Sharing the DB over Quack**: `StorageHandle::start_sharing()` calls `quack_serve()` on the
  instance the engine already owns, so other DuckDB clients (`webapp`, spark, a `duckdb` CLI)
  can `ATTACH` while the app keeps recording — the alternative to releasing the file lock.
  Opt-in via the metrics-bar toggle (token generated on the spot, shown and copied as a
  ready-to-paste `ATTACH`), or via environment variables read in `init_storage`:
  `ADSB_SHARE_AUTO_START`, `ADSB_SHARE_URI`, `ADSB_SHARE_TOKEN`,
  `ADSB_SHARE_ALLOW_OTHER_HOSTNAME`. Setting only `ADSB_SHARE_TOKEN` pre-seeds the token so
  it can be known in advance while still requiring a deliberate click. `share_status` on the
  engine is the single authority for live state. Three things to know:
  1. The `quack` extension is **not statically linked** — it is autoinstalled from
     `extensions.duckdb.org` on first use, so enabling it offline yields
     `ShareStatus::Unavailable { reason }` and storage keeps working (never fatal).
  2. **A token grants full read AND write on every table.** Quack's authorization hook is a SQL
     macro and macros cannot execute DML, so table-level rules are impossible without shipping a
     custom DuckDB extension. Bind stays localhost unless `allow_other_hostname`; no TLS.
  3. `ShareStatus` is serde-tagged with **`state`**, not `type` — the TS union must match or
     every status silently renders as "off".
- **Storage mode is a setting, not just an env var**: Settings → History Storage switches between *This computer* (embedded) and *A data server* (remote). `set_storage_mode` applies it **immediately** — the modes open different files, so the history views change on the spot — persists it under the `storage_mode` key in `config.json`, and reopens DuckDB. A **stored choice always wins** over the environment; `ADSB_REMOTE_URI` only seeds the mode when nothing is stored, otherwise a leftover env var would override the UI and the toggle would appear dead. On failure storage is left **unavailable rather than silently reverted** — mode is explicit configuration, and quietly falling back would hide an unreachable daemon. `AppState.storage_config` and `storage_mode` are behind `Mutex` for this reason.
- **Remote mode (env)**: set `ADSB_REMOTE_URI` (plus `ADSB_REMOTE_TOKEN`, `ADSB_REMOTE_DISABLE_SSL`) to read observed data from an `adsb-data-server` over Quack instead of recording it locally. Scenarios and events of interest stay in a **separate local file** (`adsb_local.db`); `adsb_history.db` is untouched, because remote mode replaces the observed table names with views and creating those over real tables would mean dropping them. Mode is explicit configuration, never a runtime fallback — a client that fell back to opening the shared file while a daemon held it would be a second exclusive-lock owner
- **Storage management**: Release/reclaim DuckDB connection at runtime (for external tool access); live export via DuckDB `ATTACH`+`CREATE TABLE AS` without stopping recording; import/merge from external `.db` files with deduplication; `StorageConfig` retained in AppState for reopening after release
- `broadcast::channel` as message tap — fire-and-forget (`let _ = tx.send()`)
- `watch::channel` for shutdown signal
- Tauri v2 capability-based permissions in `src-tauri/capabilities/default.json`

## Build and Development

```bash
# Install frontend dependencies
npm install

# Development (hot reload)
npm run tauri dev

# Build frontend only
npx next build

# Build full Tauri app
npm run tauri build
```

## Testing

### TDD Workflow

All changes follow Test-Driven Development:
1. **Red**: Write a failing test first
2. **Green**: Minimum code to make it pass
3. **Refactor**: Clean up while tests stay green

**No code lands without a test.**

### Rust Tests

**adsb-data-engine** crate (~180 tests, in `adsb-data-engine/src/`):

| Module | Tests | What's Covered |
|--------|-------|----------------|
| `sbs_parser.rs` | 15 | MSG subtypes 1/3/4/5, empty hex_ident, whitespace trimming, is_on_ground values, negative altitude, extra fields, non-numeric fields, parse_bool edge cases, message_count default |

**Tauri crate** tests (~5 tests, inline in `src-tauri/src/`):

| Module | Tests | What's Covered |
|--------|-------|----------------|
| `state.rs` | 5 | AppState defaults, feed_handle starts None, initial status, ConnectionStatus/StatusResponse JSON serialization |

```bash
# From adsb-feed/rust/
cargo test -p adsb-data-engine                        # Data engine: parser + storage
cargo test -p adsb-pulsar-client-desktop-lib          # Tauri: state tests
cargo test -p adsb-data-engine sbs_parser             # Parser only
```

**Not tested (and why):**
- `commands.rs` / `bridge.rs` — tightly coupled to `tauri::AppHandle`
- Tested via Tauri integration testing, not unit tests

### TypeScript Tests (src/)

Test stack: **Vitest** + jsdom + @testing-library/react + @testing-library/user-event

| Directory | Tests | What's Covered |
|-----------|-------|----------------|
| `src/lib/__tests__/` | ~476 | `altitudeToColor`, `zoomToH3Resolution`, `computeH3Density`, `formatBytes`/`timeAgo`, `track-ordering`, `verticalTendency`/`formatVerticalRate`/`altitudeHistory`/`altitudeSparklinePoints`/`altitudeRange`/`formatTrackTime`, **DuckDB command wrappers** (`commands.test.ts` — incl. import), **scenario playback/convert/commands** (`scenario-*.test.ts`, incl. `scenario-describe-api`) |
| `src/contexts/__tests__/` | ~23 | `appendPosition`, `mergePositionInto` message_count accumulation |
| `src/hooks/__tests__/` | ~278 | `useLocalStorage`, `useAircraftTracks` filter logic, `useSimulatedTracks` heading/interpolation, **`useAgentSimulatedTracks`** time-based sampling + hold-then-despawn, **`useScenarios`** CRUD + hex-collision guard, **`useScenarioPlayback`** master clock (under StrictMode), **scenario chat tools** |
| `src/components/__tests__/` | ~426 | `ConnectionStatus` states, `MetricsBar` formatting + import button, `Filters` interactions, `AircraftTable` selection/RxTS/Msg#, `AltitudeLegend`, `AircraftDetailsPanel` fold/unfold/identity/tendency/sparkline/axes, **`SimulationPanel`** form/error/clear + scenario add/remove/offset, **`ScenarioBar`** picker/transport/delete-confirm |

```bash
npm test                          # All tests once (CI mode)
npm run test:watch                # Interactive watch mode (TDD)
npx vitest run src/lib/__tests__  # Single directory
npx vitest run --reporter=verbose # Verbose with test names
```

**Test infrastructure:**
- `src/test/setup.ts` — imports @testing-library/jest-dom matchers
- `src/test/mocks/tauri.ts` — mocks `@tauri-apps/api/core` (invoke) and `@tauri-apps/api/event` (listen)
- `vitest.config.ts` — jsdom environment, `@/` path alias, setup files

**Not tested (and why):**
- `MapGlInner.tsx` — WebGL glue, and jsdom has no WebGL. Its decisions live in pure modules under `src/lib/map-gl/` (style, altitude, pointer, picker, zoom, layer builders), which are tested; keep it that way when adding to the map

### CI Gate

```bash
# Rust (both data engine and Tauri crate)
cargo test -p adsb-data-engine && cargo test -p adsb-pulsar-client-desktop-lib && cargo clippy --workspace -- -D warnings

# TypeScript
npm test && npm run lint
```

> **Build note**: `next build` is pinned to `--webpack` in `package.json`. Next.js 16's default
> Turbopack bundler currently fails the static export while prerendering the internal
> `/_global-error` route (upstream bug vercel/next.js#87719); `dev` still uses Turbopack.
> ESLint runs via flat config (`eslint.config.mjs`); the legacy `.eslintrc.json` was removed and
> `next lint` no longer exists in Next 16.
>
> **React Compiler**: enabled via `reactCompiler: true` in `next.config.ts` (needs the
> `babel-plugin-react-compiler` devDep). It auto-memoizes components; builds are slower (Babel).
> `react-hooks/refs` and `react-hooks/immutability` are enforced at **error** (all violations
> fixed). `react-hooks/set-state-in-effect`, `purity`, and `incompatible-library` stay at **warn**
> — their remaining occurrences are legitimate (data-fetch/async/UUID/animation effects, intentional
> render reads, CopilotKit integration). The compiler bails out per-component on those, so they
> don't affect correctness. Vitest runs against source (not compiled output), so verify compiler
> behavior at runtime via `npm run tauri dev`, or render the compiled component in a test
> (`TimeAgo.compiled.test.tsx` shows how: TypeScript strips types, Babel applies the compiler).
> **The compiler memoizes on what a render reads**, and a `Date.now()` inside a helper is not a
> read it can see. `TimeAgo` subscribed to a tick it ignored and computed `timeAgo(ms)`; compiled,
> the text was cached on `ms` alone and every RxTS cell froze at "0s ago" while its plain test
> passed. A store's snapshot must be the value the render uses (here, the time itself).

## Code Conventions

### Rust (adsb-data-engine + src-tauri/)
- SBS-1 parsing lives in `adsb-data-engine/src/sbs_parser.rs` (shared crate), not in the Tauri crate
- SBS-1 parsing: 22 comma-separated fields; MSG types 1-8 each populate different subsets
- Use `Option<T>` for all SBS fields except `hex_ident`, `timestamp`, and `message_count`
- `AircraftPosition` derives `Serialize` for Tauri event emission
- `message_count: u64` defaults to 0 in parser; actual count set by bridge before emission
- DuckDB queries use `tokio::task::spawn_blocking` because `duckdb-rs` is synchronous (blocking FFI)

### TypeScript (src/)
- Pure utility functions go in `src/lib/` — fully testable without React
- Hooks that contain pure logic should export the pure function separately for direct testing
- Components use `"use client"` directive (Next.js App Router)
- Map components use `dynamic()` with `{ ssr: false }`: MapLibre needs `window`, `document` and WebGL

### AircraftTrack type (src/lib/types.ts)
- `first_seen: number` — ms epoch of first detection; set once in `AircraftTrackingContext`, never updated by `mergePositionInto`
- `last_seen: number` — ms epoch of most recent update
- `positions: [lat, lng, altitude | null][]` — capped at 100 entries; times live beside it, not in the tuple
- `position_times?: number[] | Float64Array` — ms epoch per position, index-aligned with `positions`: the SBS-1 *generated* time of the message that carried the fix (`AircraftPosition.position_time_ms`, NaN if absent — never the flush time) for live tracks, `timestamp_ms` for history and DB History, the file's `coordTimes` for imported GeoJSON, production time for demo flights, route start + `t_offset_s` for agent trajectories (`trailTimesUpTo`, aligned with `trailUpTo`); absent for a GeoJSON file without `coordTimes`. `appendPosition` writes it only while it is in step, so it is never started on a track that already has positions
- GeoJSON export/import (`src/lib/geojson.ts`) serialises both `first_seen` and `last_seen` in feature properties; `first_seen` falls back to `last_seen` for legacy files
- Per-position times travel as `properties.coordTimes` (ISO 8601 with ms, `null` when unknown; import also takes epoch ms), the @tmcw/togeojson convention — never as a 4th coordinate, which RFC 7946 discourages. Written only when `position_times` is in step with `positions`; imported only when it has one entry per coordinate

### AircraftDetailsPanel (src/components/AircraftDetailsPanel.tsx)
- Collapsible right panel rendered beside the map when an aircraft is selected (`selectedTrack !== null`)
- Three states: hidden (track=null), collapsed 32px strip (`>>` button), expanded (user-resizable, 200–720px)
- Width and open state persisted via `useLocalStorage` keys `adsb-details-panel-open` / `adsb-details-panel-width`
- Left edge is a draggable `col-resize` strip (mirrors `ResizeHandle` but horizontal, width delta owned internally)
- Sparkline: last ≤100 altitude positions rendered as SVG `<polyline>`; y-axis shows min/max ft labels; x-axis shows `HH:MM:SS` of `first_seen` and `last_seen`
- Below the identity, everything is a foldable `DetailsSection` (Flight infos, OpenSky, Location & movement, Squawk, Messages). Fold state is one map under `adsb-details-sections` (`useDetailsSections`). Everything starts open except Messages. A folded body is **not rendered**.
- **A track's `message_count` is not a message count for recorded tracks**: `arrowToTracks` sets it to the flight's stored position rows. Live, it is MSG1–7 lines merged this session. Label it by kind; never compare it with raw-line counts.
- **OpenSky rows in Messages come from every poll that named the aircraft**: followed, gap filling or an area, from any desktop or stack (the recorder stores every poll on the bus). A followed-polls-only filter was tried and removed at the user's request: the table is the flight's information, whatever triggered the poll.
- **Messages** lists the aircraft's raw SBS-1 lines and its OpenSky state vectors (`AircraftMessagesTable`, a `DataGrid`, with a Source column): the recorded ones, then, for a live selection (`isLive`), `adsb:raw-messages` on every flush and `adsb:opensky` polls. The backend streams **one** aircraft, named by `set_raw_watch`, and the list holds that watch only while it is mounted, i.e. while the section is open. Keep `useAircraftMessages` inside the section body. Hoisting it into the panel would stream for every selection. The tap (`BatchSink::on_raw`) reads the buffer before the REC raw switch clears it, so streaming does not depend on recording. DESIGN.md → AircraftDetailsPanel.

### Simulated tracks — two independent sources

| Source | Data | Playback | Lifetime |
|--------|------|----------|----------|
| `useSimulatedTracks` | `SIMULATED_FLIGHTS` (20 hardcoded routes in `simulation-data.ts`) | Fixed progress-per-tick; `ground_speed` is a display field only | Loops forever |
| `useAgentSimulatedTracks` | `AgentTrajectory[]` from the simulation agent | Sampled from each trajectory's own playback clock against its waypoints' `t_offset_s`, so speed is real | User-driven: start / pause / resume / stop, per aircraft |

The second source now has **two feeds of its own**, both ending up in the single
`agentTrajectories` array that `page.tsx` derives:

| Feed | Where it comes from | Persisted? |
|------|---------------------|------------|
| **Scenario tracks** | The active scenario's rows in DuckDB, via `useScenarios().tracksAsTrajectories` | Yes — survive restart, replay with no Python agent running |
| **Staged trajectories** | The last generation (panel form *or* chat), held in `stagedTrajectories` | No — until "+ Add to scenario" commits them |

**Generation stages, it does not replace.** `onTrajectories` is wired to
`setStagedTrajectories`, so Generate and Clear only affect the unsaved set and
aircraft already saved into the scenario survive both. Before scenarios existed
this was a plain `setAgentTrajectories`, and each generation destroyed the last.

### Simulation scenarios

A *scenario* is a named, persisted collection of tracks, each with a
`start_offset_s`. Design doc:
`docs/plans/2026-08-18-simulation-scenario-builder-design.md`.

| Piece | Role |
|-------|------|
| `scenarios` / `scenario_tracks` tables | `SCHEMA_SQL` in `adsb-data-engine/src/storage.rs`; `waypoints_json` is stored **verbatim and never parsed** by the engine, `request_json` keeps the generating `SimulateRequest` so a track can be regenerated |
| `lib/scenario-playback.ts` | Pure master clock: `ScenarioClock`, `projectScenario`, `mergeScenarioPlayback`, `tick/seek/start/pause/stop` |
| `lib/scenario-convert.ts` | `trackToTrajectory`, `trajectoryToCreateTrack`, `uniqueHexIdent`, `trackDigest` |
| `lib/scenario-describe-api.ts` | `POST /scenario/describe` on adsb-agent — the AI description button |
| `hooks/useScenarios.ts` | Scenario list, active scenario + tracks, all CRUD |
| `hooks/useScenarioPlayback.ts` | Owns the master clock and its timer |
| `components/ScenarioBar.tsx` | Picker, new/rename/delete, master transport + scrubber |
| `components/ScenarioDescription.tsx` | Description editor + "Generate from trajectories" |

**The master clock is a projection, not a second playback engine.** Because
`useAgentSimulatedTracks` is a stateless renderer over a `PlaybackMap`,
`projectScenario` maps scenario time onto that same map — `T < offset` →
stopped, within the span → the master state at `T - offset`, past the end →
paused at the final waypoint. Sampling, trails, route polylines and `isVisible`
needed no changes at all. `mergeScenarioPlayback` returns the per-track map
untouched while the scenario clock is stopped, so per-track Start/Pause/Stop
still works for authoring one aircraft at a time.

**`useScenarioPlayback` is deliberately separate from `useTrajectoryPlayback`.**
The latter owns the StrictMode-sensitive `requestAutoStart` path documented
below; folding a master clock into it risked reintroducing that bug for no gain.

**`hex_ident` must be unique *across both feeds*, not just within the scenario.**
This bit twice, in two different ways:

1. Within a scenario, `PlaybackMap` is keyed by hex, so two tracks sharing one
   share a clock and an aircraft silently becomes unreachable.
   `useScenarios.addTrajectory` calls `uniqueHexIdent` to prevent it.
2. Across the saved/staged split, React keys map markers by hex and threw
   *"Encountered two children with the same key"* from the map (then Leaflet, with one React marker per aircraft). Committing a
   trajectory refetches the scenario **before** the staged set is filtered, so
   for one render the same aircraft is in both feeds. A fresh generation can
   also return a hex the scenario already holds.

Two guards, both needed and both pure:

| Function | Role |
|----------|------|
| `stageTrajectories(incoming, existingHexes)` | Reassigns colliding hexes **as trajectories are staged**, so a generated aircraft is never hidden behind a saved one |
| `dedupeTrajectoriesByHex(list)` | Safety net where the feeds are concatenated in `page.tsx`; scenario tracks are first, so the saved aircraft wins |

Dedupe alone is not enough — it would drop the newcomer and the user would
press Generate and see nothing appear. Staging alone is not enough either,
because it cannot close the async window during a commit.

#### Scenario descriptions

A scenario carries a prose `description`, written by hand or drafted by the LLM
from the tracks it contains.

**`update_scenario_sync` must stay a partial update.** It used to overwrite
every column, with `description.unwrap_or_default()` turning an omitted
description into `""`. The rename path sends only `{ id, name }` — so renaming a
scenario silently destroyed its description, origin and tags. It now uses
`COALESCE(?, column)` like `update_scenario_track_sync`: `None` preserves,
`Some("")` is a deliberate clear. Pinned from both sides
(`test_update_scenario_rename_preserves_description_and_origin` in Rust, *"does
not send a description when renaming"* in `useScenarios.test.ts`). Any new
setter on a scenario must send **only** the fields it means to change.

**The AI button uses a REST endpoint, not the chat.** It lives in the left panel,
outside `AIChatContent`'s tree, and must work with the chat closed — the same
reason `/simulate/trajectory` exists. `POST /scenario/describe` makes a
single-shot LLM call in `adsb-agent/describe.py` with **no graph and no tools**,
so the model cannot wander off calling DuckDB tools instead of writing two
sentences. Chat gets `setScenarioDescription` as a tool instead.

**Reasoning is off by default (`ADSB_AGENT_REASONING_EFFORT`).** Reasoning tokens
are charged against the *same* `max_tokens` budget as the answer, so a model that
deliberates hits `finish_reason='length'` with **empty content** — which the user
experiences as the button hanging, not as an error. `reasoning.py` maps every
plain word for "off" onto `reasoning_effort="none"`, the one value a toggle-style
model like `gemma-4-12b-qat` actually honours (4 s / 162 tokens with it, 23 s /
1083 without). Set it to `on` to restore the model's default, or a graded level
for providers with a real dial. Ported from `adsb_simulation_agent.server`, which
hit this first; `graph.py` does not use it yet and could.

**`max_retries=0` on the describe model.** The OpenAI client retries twice by
default, so one call is three attempts and `describe_timeout` is silently tripled
— a 60 s budget becomes 180 s, long after the user gave up. A description is not
worth a transport-level retry.

**Only digests are sent, never waypoints.** `trackDigest` summarises each track
(phases, altitude/speed envelope, extent, offset) into the shape of the Python
`TrackDigest` model. Keeps the prompt small and points the model at what a
description needs.

**The route hint beats derived kinematics.** `request_json` stores the
`SimulateRequest` an aircraft was generated from, and `trackDigest` lifts its
`routeHint` into `route`. When present, `_describe_track` emits *only* identity,
timing and the route — "orbit the port then land downtown" says what the aircraft
is doing, where "altitude 0–2500 ft, speed 0–110 kts" only says it is a
helicopter. Identity and timing always survive: neither is derivable from a hint.

`request_json` was dead until this landed — nothing populated it.
`SimulationPanel` now keeps its last successful request and hands it to
"+ Add to scenario". It is scoped **by callsign, not `hex_ident`**, because
`page.tsx` runs incoming aircraft through `stageTrajectories`, which reassigns a
colliding hex — the ids coming back as props need not be the ones sent up.
Scoping it at all is the point: chat-generated aircraft share the list, and
attaching the panel's route hint to one would describe it as something it is not.

**Generated text is a draft, never auto-saved.** It lands in the textarea; the
user edits and saves deliberately. One save path serves both authoring modes.

**Cancel is not an error.** `describeScenario` rethrows `AbortError` untouched,
duck-typed on `.name` — a `DOMException` is *not* `instanceof Error` under jsdom
(nor in every browser), so an instanceof guard silently misses it and every
deliberate cancel surfaces as "agent unreachable". `simulate-api.ts` still has
this latent bug; it is invisible only because that path never aborts.

**`agentTrajectories` is a derived list, and chat tools must not treat it as
"things not yet saved".** `addTrajectoryToScenario` searched it for a match, but
it is *scenario tracks + staged* — so aircraft already in the scenario matched
just as readily, `addTrajectory` called `uniqueHexIdent`, the colliding hex was
renamed to `AAA111-2`, and a **second row** was inserted. Asking chat to add one
aircraft recreated the ones already saved.

The tool now refuses anything `scenarios.tracks` already holds, matching on
callsign as well as hex — callsign is the load-bearing half, because a duplicate
created before the fix carries a renamed hex but the original callsign. It
returns `{ added: false, alreadyInScenario: true }`, not an error.

Consequence, accepted deliberately: a freshly generated aircraft that reuses a
saved callsign is refused from chat. That is correct — `removeTrackFromScenario`
and `setTrackStartOffset` both address tracks *by callsign*, so two tracks
sharing one would make them ambiguous. The panel's "+ Add" button still allows it.

Every test missed this because the harness only put the staged trajectory in
`agentTrajectories`, which never happens in the running app. **When a fixture
stands in for derived state, build it from both sources.**

**Scenario writes never reach the agent tool server.** `tool_server.rs` exposes
only `listScenarios` / `getScenario`; every mutation goes through a CopilotKit
frontend tool (as `createEventOfInterest` does) so it passes through a UI layer
that can confirm it. `scenario_writes_are_not_reachable_from_the_tool_server`
pins that boundary.

### Weather chat tools

`setWeatherLayer` and `getWindAloft` are **client tools**, not server tools: the
snapshot lives in the frontend (`useWeatherSnapshot`) and the Tauri tool server
has no weather. Levels travel as **text** (`"SFC"`, `"250 hPa"`, `"FL340"`) and
are resolved by `resolveWeatherLevel` — a `"surface" | number` union becomes an
`anyOf` schema that local models fill badly. `setLayerVisibility` deliberately
says weather is not one of its layers, so one tool owns each verb (the
toggleDemoFlights lesson again). The weather readable in `useCopilotContext`
takes the page's `weatherClockMs` rather than calling `Date.now()` in render,
which the React Compiler flags as impure. Design: `docs/DESIGN.md` → Weather
Layer → Chat control.

### Agent trajectory playback

Three pieces, deliberately separated so the logic is testable without React:

| Piece | Role |
|-------|------|
| `lib/trajectory-playback.ts` | Pure state machine: `stopped \| playing \| paused` + `elapsedS` per trajectory, plus `tickPlayback`/`startPlayback`/`seekPlayback`/… |
| `hooks/useTrajectoryPlayback.ts` | Owns the `PlaybackMap` and drives the clocks (`PLAYBACK_TICK_MS = 500`) |
| `hooks/useAgentSimulatedTracks.ts` | **Stateless** renderer — given trajectories + playback it returns tracks |

Each aircraft has **its own clock**, so they start and stop independently. Generated trajectories arrive **stopped**; nothing moves until the user presses Start. Reaching the end **pauses at the final waypoint** rather than despawning, so the scrubber can be dragged back.

`trailUpTo()` derives the trail from the route rather than accumulating it over time — that is what makes scrubbing backwards shorten the trail instead of leaving the earlier path drawn.

**The panel is laid out in three zones.** The "Demo flights" shortcut and the scenario bar stay visible; **generation** sits in a `<details>` that folds away; the **trajectory list** comes last, bounded by `max-h-[40vh] overflow-y-auto` so the transport row below it never scrolls out of reach.

The fold's open state is `useLocalStorage<boolean | null>("adsb-sim-generate-open", null)`. The `null` third value is load-bearing: while the user has expressed no preference the fold is *derived* — open while `trajectories` is empty, closed once it fills — and a deliberate toggle is remembered and wins from then on. Deriving it during render (`genOpenPref ?? trajectories.length === 0`) keeps it out of an effect that would fight the user under StrictMode. Two-valued state cannot tell "closed by default" from "the user closed it".

The `SimulationPanel` lists each trajectory (waypoints, duration, altitude range, leg count when >1, phases), supports multi-select, and exposes Start/Pause/Resume/Stop plus a per-trajectory `<input type="range">` timeline. The map draws the **planned route** of every visible trajectory as a dashed line (`simulatedRoutes` prop, `lib/map-gl/layers/sim-routes.ts`) so the generated geometry is visible in full.

**Multi-leg routes are drawn per leg.** A generated route can now be a sequence of legs — "come from here, work this area, then head over there" — and each waypoint carries an optional `leg_index`. `routeLegs()` splits the route at those boundaries and the map draws one line per leg, cycling `SIM_LEG_COLORS`; a single-leg route keeps the original blue, so nothing changes for simple results. Each leg repeats the previous leg's last point as its own first, otherwise there is a visible gap at every boundary. Playback needs no changes at all: `t_offset_s` stays monotonic across legs, so `sampleTrajectory`/`trailUpTo` are unaffected.

**Show/hide is a third axis, independent of transport.** `isVisible(entry)` is
just `state !== "stopped"`, so before this existed the only way to take an
aircraft off the map was to Stop it — which rewinds `elapsedS` to 0. Hiding
leaves the clock alone: un-hiding reveals the aircraft where it should be by now.

**Marker and route take different rules, because they answer different
questions.** The *marker* is "where is it now" and genuinely needs a clock —
`isVisible`, applied per entry in `useAgentSimulatedTracks`. The *route overlay*
is "where will it go": static geometry, worth seeing before anything has been
played. So `visibleRouteTrajectories(trajectories, hidden?)` consults **only the
eye**, never playback. A shown trajectory draws its planned route with the
scenario stopped; that is the point of being able to inspect a scenario you have
not run yet. Tying the route to playback (as the first cut did) made a freshly
generated scenario invisible until Start was pressed.

**The eyes reuse `hiddenSections`, they do not add a second hidden set.**
Simulated aircraft are ordinary members of `allTracks`, so their *markers* were
already filtered by `filterBySection("live", …)` — the panel's eye and the
aircraft table's eye are the same switch for the same aircraft. Their **route
overlays** were not filtered at all, so a hidden simulated aircraft kept drawing
its dashed route; `visibleRoutes` now applies the hidden set (and nothing else). Session state
only — nothing is persisted, everything is visible again on restart.

**A subset toggle must not replace the section's set.** `handleToggleGroupVisibility`
does `set(section, new Set(hexIdents))`, which is right for the table (its hexes
*are* the whole section) and wrong for the panel, whose trajectories are a subset
— it would silently reveal every other hidden live aircraft.
`toggleScopedVisibility` (`lib/track-visibility.ts`) unions/subtracts only the
hexes it is given and is pinned by its own tests; `handleToggleTrajectoriesVisibility`
is its only caller. The shared `EyeIcon` lives in `components/EyeIcon.tsx`.

**The two sources are independent.** `showSimulation` gates **only** the 20 hardcoded demo flights. Its checkbox now lives at the top of `SimulationPanel` (it moved out of `Filters` — it is the cheapest way to put aircraft on the map, so it belongs beside the other simulation controls), but *proximity is not coupling*: it must stay wired to `useSimulatedTracks` alone. Agent trajectories render purely from their own playback state — Stop or Clear removes them. Coupling the two meant pressing Start in the Simulation Agent panel also launched all 20 demo flights; don't reintroduce it (there are regression tests in `useCopilotTools.test.ts` and `useTrajectoryPlayback.test.ts`).

**The tool descriptions also have to keep them apart.** Both tools once described
themselves in terms of "simulated flights", so "start simulated flights" made the
model call `toggleDemoFlights` — 20 canned routes started and nothing was
generated. `generateSimulatedTrajectory` now claims the start/run/create verbs and
`toggleDemoFlights` reads as a fixed built-in layer that "creates no aircraft"
(plus a guideline in `prompt_sections.yaml`). Each description has **one**
home: `generateSimulatedTrajectory` is a backend tool, defined in the agent's
`server_tools.py`, and `toggleDemoFlights` is a client tool in
`useCopilotTools.ts` (mirrored in `tools.py` for frontend-less runs).
Descriptions are the interface the model programs against; there are prose
assertions in `useCopilotTools.test.ts` and
`test_simulation_tool_disambiguation.py` because this regressed silently once.

**Trajectories arrive selected.** Every transport button acts on the panel's
`selected` set alone, so an unselected trajectory is inert. The form used to
select its own results while chat results — which arrive as props — were selected
by nobody, leaving Start/Pause/Stop dead for them. One render-phase rule in
`SimulationPanel` now adopts *new* ids (new, so a deliberate deselection sticks),
covering both paths.

**Never read-and-clear a ref inside a `setState` updater.** React double-invokes
updaters under StrictMode — which Next.js enables by default — and keeps the
**second** result. `useTrajectoryPlayback`'s auto-start did exactly this: the
first pass consumed the request and returned "playing", the second saw an empty
request and returned "stopped", so chat-generated aircraft arrived frozen in the
real app while every non-Strict test passed. Consume the ref in the effect body,
before calling `setPlayback`. Tests that assert hand-off behaviour should render
under `StrictMode` (`chatTrajectoryFlow.test.ts` reproduces the page wiring and
was what finally caught it — the hook-only StrictMode test did not).

Chat-generated trajectories auto-start via `requestAutoStart` — asking the agent to "simulate a helicopter" should show it flying. Panel-generated ones stay stopped until the user presses Start. `requestAutoStart` exists because playback entries only appear after the sync effect, so calling `start()` immediately after handing over trajectories would find nothing. Agent coordinates are **absolute** — the agent already generated around the receiver, so no `SIMULATION_ORIGIN` offset is applied (applying it would double-shift the route).

**Agent trajectories reach the app two ways**, both ending at `setAgentTrajectories`:
- **Chat**: the Python agent proxies `generateSimulatedTrajectory` over A2A, then synthesizes an `applySimulatedTrajectory` client-tool call carrying the payload. Only `applySimulatedTrajectory` is registered in `useCopilotTools.ts`. `generateSimulatedTrajectory` is a **backend tool**: the agent defines it in `server_tools.py`, always binds it, and advertises it in `/info` capabilities. The same applies to the data tools (`getStorageStats`, `getTrajectory`, …). **Never register a backend tool name as a frontend tool.** AG-UI reserves `RunAgentInput.tools` for client tools, and `useCopilotTools.test.ts` pins the boundary. These names used to be declared here because `partition_tool_names` intersected with the frontend list, and that silently hid `getTimeDistribution` and `getHourlyHeatmap`.
- **Panel**: `SimulationPanel.tsx` → `simulate-api.ts` → `POST /simulate/trajectory` on adsb-agent, bypassing chat.

Requires `adsb-agent` (:8000) and `adsb-simulation-agent` (:8300) running; without them the panel shows a readable error and the rest of the app is unaffected.

## Gotchas

- Editing docs under `adsb-data-engine/` used to restart the dev app: it is a path
  dependency, so `tauri dev` watches its whole directory. `adsb-data-engine/.taurignore`
  excludes `docs/`, notebooks and markdown. **That file is read once, at `tauri dev`
  startup** — changing it does nothing until you restart the dev session.

- **The stage badge** (`src/lib/stage.ts`) comes from `source_id`'s suffix, not
  from `ADSB_STACK`: the *stack* of the unnamed config is "default" while its
  *stage* is whatever its id says, usually `dev`. Shown in the header and
  pushed to the OS window title, which needs `core:window:allow-set-title` --
  the `core:window:default` set grants `allow-title` (read) but not the write,
  so without it `setTitle` is denied silently.
- **The stage badge** (`src/lib/stage.ts`) is read from `source_id`'s suffix,
  not from `ADSB_STACK`: the *stack* of the unnamed config is "default" while
  its *stage* is whatever the id says, usually `dev`. It lives in the top bar
  only. Setting the OS window title was tried and did not take effect even with
  `core:window:allow-set-title` granted -- do not re-add that permission
  without evidence it now works.
- **`ADSB_STACK=default` means the DEFAULT stack**, not a stack called
  "default". `stack.sh` labels the unnamed stack "default" internally; passing
  that through put an existing install's history in a `default/` subdirectory.
  Both ends now special-case it.
- **Two instances can run at once**, one per stack, and four things keep them
  apart. Three are set by `scripts/stack.sh`; the fourth lives here:
  - `ADSB_STACK=<name>` → the app's DuckDB and settings move to
    `<app-data>/<name>/`. Unset keeps the historical paths. The name is
    validated (`[A-Za-z0-9_-]+`) because it is a path component, and
    `init_storage` must `create_dir_all` it — DuckDB will not create a missing
    parent, and the failure is swallowed as "Storage init failed".
  - `NEXT_DIST_DIR=.next-<name>` → Next 16 permits **one dev server per dist
    dir** (it flocks `<distDir>/dev/lock`), not one per port.
  - `tauri dev -c` overrides `devUrl` and the **CSP**, which pins the agent's
    port — a second stack's agent is blocked outright without it.
  - `NEXT_PUBLIC_AGENT_URL` → `src/lib/agent-url.ts`. Never hardcode
    `localhost:8000` again; two call sites did, and a second window then
    queried the first stack's data.
- `bridge.rs` names `MqttSource` with no `#[cfg]`, so `src-tauri/Cargo.toml` must keep
  `features = ["mqtt"]` on the `adsb-pulsar-client` dep. It compiled without it only via
  feature unification through `adsb-data-server` — a build that worked by accident.
- MQTT reconnects are paced by `adsb-pulsar-client/src/backoff.rs`, not by `rumqttc`:
  `EventLoop::poll` returns its error immediately and applies no backoff of its own.
  The attempt counter resets after **30 s connected**, never on `ConnAck` — duplicate
  client ids evict each other while connecting successfully every time.
- **CARTO raster tiles need `?key=` since 2026-09-25** — keyless requests render an "API KEY REQUIRED"
  tile, not an error. `src/lib/basemap.ts::tileConfig` uses CARTO only when `NEXT_PUBLIC_CARTO_API_KEY`
  is set (`[desktop] carto_api_key`), otherwise Esri's keyless Dark Gray Canvas. A new tile host goes in
  the CSP `img-src` **and `connect-src`** of **both** `tauri.conf.json` and `scripts/tauri-dev-config.py`
  — the tile cache `fetch`es tiles, so a host only in `img-src` silently loads uncached via the
  fallback. `src/lib/__tests__/csp.test.ts` pins both files against `basemap.ts`.
- **Map tile cache** (`src/lib/tile-cache/`, DESIGN.md → Map Tile Cache) is client-side IndexedDB, one
  database per stack (`adsb-tile-cache-<stack>`). OSM is **never** bulk-prefetched (its tile policy
  forbids it); only read-through. The layer reads settings through a ref — do not make it rebuild on a
  settings change, that reloads every visible tile. Tests need `import "fake-indexeddb/auto"`. Its files
  live under the **webview's** data dir, keyed by origin (`~/Library/WebKit/adsb-pulsar-client-desktop/…`
  under `tauri dev`), not in `<app-data>`; `locate_tile_cache` finds them for the Settings display.
- **Map render benchmark** (`npm run bench`, findings in `docs/MAP_BENCH.md`). Bench pages exist only when `BENCH=1` (`pageExtensions` includes `bench.tsx`). MapLibre and `@deck.gl/*` ship (the map); OpenLayers, Cesium and Leaflet stay devDependencies, for the bench's comparison variants (Leaflet's `deckgl` variant is the ratio baseline). Engine comparison (OL second test, Cesium, runtime engine choice): `docs/MAP_ENGINES.md`. Cesium cannot go through webpack (the minifier corrupts its ESM build); the bench loads the prebuilt `Cesium.js` from `/vendor/cesium/`. Two lessons from the first run:
  - Frame-time metrics measure the **display** as much as the code. On this machine the display sleeps after 10 min, and the 4K monitor runs at 30 Hz. Halfway through, every variant dropped together from 432 to 35 frames per gesture. A shift that hits all variants at once is the environment. Trust frame numbers only when each result's `idleHz` is ≥ 45. The driver logs a `⚠` below that and holds `caffeinate` for the whole run.
  - **Phase 1 tooling** (MAP_ENGINES.md → Phase 1 results). `npm run bench -- --net dsl|mobile` throttles fixture tiles; `--gpu software` (SwiftShader), `--dpr 2` and `--cpu-throttle N` stand in for a weaker machine; `npm run bench:checks` is the pass/fail occlusion and deck.gl/MapLibre-shim probe; `npm run bench:summary` prints every metric. Shared build/server/context setup lives in `bench/server.mjs`. Lessons: Node imports `src/bench/*.ts` with **type stripping only**, so no parameter properties or enums there; MapLibre's default `maxPitch` (60) silently clamps `calculateCameraOptionsFromTo`; and a SwiftShader gesture can outlast the 60 s timeout because input queues behind multi-second frames (DNF = "timeout: gesture", not a hang).
  - **p95 hides freeze-type costs.** The old `DotsLayer` rebuilt every marker on `moveend`, which showed up as one 2.4 s frame at 1M points while p95 stays at 10 ms. Read the worst frame and the settle time too.
- **The big dot set on the map is *history*, not DB History.** At startup, `AircraftTrackingContext` preloads `trackHistoryHours` (default 24 h, about 200k points on real data) through `preloadHistory` (`lib/history-preload.ts`: Arrow, one shared request for StrictMode's two mounts) into `historyTracks`. Never move it back to the JSON `queryBbox`: at its 1M-row limit that built 1M records plus 218 MB of JSON in the Rust process. Only the DB History panel's *Load* fills `dbHistoryTracks`. Any map-rendering change must therefore cover all four dot sets, or it misses the main case. Measure real view sizes over Quack (`ATTACH 'quack:localhost:9494' (TYPE quack, TOKEN …, READ_ONLY)`). Since DuckDB 2.0 a query that names *only* the attached catalog (`edge.positions JOIN edge.flights`, or after `USE edge`) is pushed to the server whole and may join; one that goes through the local shadowing views, or mixes in local tables beyond one remote scan, still fails with *"Multiple streaming scans … not supported"*, so copy each slice locally first (`adsb-data-engine/tests/quack_pushdown.rs`).
- **SQL workbook** (DESIGN.md → SQL Workbook): free-form sessions in `adsb-data-engine/src/workbook/`.
  - **Sessions live in the Rust process, which outlives a webview reload.** `useSqlWorkbook`
    closes every existing session once per page load. The promise is kept on `globalThis`, not in a
    module variable, which Fast Refresh would reset, killing the live page's own sessions.
  - **Embedded sessions hold clones of the storage connection.** Anything that closes the database
    shuts the workbook down first, under the storage write lock: `WorkbookSlot::shutdown`, already
    in `release_storage`, `swap_database`, `set_storage_mode` and `RunEvent::Exit`. A new path that
    closes storage must do the same.
  - **The guard is not a security boundary.** The Quack token is read-write.
- **The track table is a `DataGrid`** (`src/components/data-grid/`, DESIGN.md → Track Table).
  Three things to keep: rows are memoized on `getRowVersion`, because live tracks are mutated
  in place, so column definitions must not depend on the data (anything that does goes through
  context, like `SectionKeysContext`); TanStack Table gets `data: []` and is the column model
  only (its row models cost ~4 µs/row/flush); rows have a fixed height, because measured rows
  (`measureElement`) made the virtualizer move `scrollTop` and pull a 20k-row view back.
  Perf tests (`AircraftTable.perf.test.tsx`) assert ratios against the old table kept in
  `src/test/reference/`; real-browser numbers come from `npm run bench:table` (docs/TABLE_BENCH.md).
- **A history flight's callsign is its last *known* one, not its last row's.** The receiver writes a callsign only on MSG,1, so most stored rows have none. Named after the last row, the receiver's flight failed a callsign search, its OpenSky copy passed, and the map looked all-OpenSky (`recordsToFlightTracks`; `recordsToTrack` stays last-row, see DESIGN.md → Filters Applied to History). Any "latest row wins" rule over stored SBS rows has this trap.
- **Recorded OpenSky in history is drawn by the OpenSky layer, not the history layers**, and follows Gaps only / Always (`splitOpenSkyTracks`, `recordedOpenSkyItems` in `MapGlInner`). Coverage is judged against the receiver tracks *on the map*: a receiver track that is filtered or hidden covers nothing, so a filter that drops the receiver's flight makes OpenSky draw everything.
- **DB History: Browse counts, Load computes** (DESIGN.md → DB History Panel → Browse, then Load). A preset or *Browse* runs `get_range_preview` alone, and only *Load* runs the flight list and analytics. Don't add a query to `doPreview`: it must stay plain counts, one table per statement, because several remote scans in one statement fail over Quack. A granularity or metric change re-queries only the histogram (`doTimeBuckets`). Message Rates and Rejected Positions query only once loaded, over the loaded range (`BrowseState.range`), never the Start/End inputs. Analytics shows only computed figures (durations per source, OpenSky detail); the counts live in the preview alone, refreshed by the Load. Every reducer answer carries a sequence number, so a late answer for an old range is dropped. Load applies each query as it answers (`LOAD_PART`) and is `loaded` only at `LOAD_DONE`: gate anything that must wait for the whole load on `loaded`, not on a field being non-empty. Tests reach loaded data through `loadPreset` (Browse, then Load).
- **The DB History flight list has two sources** (DESIGN.md → DB History Flight Sources). With *Include OpenSky flights* on, OpenSky-only flights are listed beside the receiver's and receiver flights OpenSky overlaps are Mixed. In the browse reducer, `flightSummaries` stays the receiver's flights (analytics, select-all fast path) and `flightRows` is what the grid shows. Don't feed `flightRows` to anything that queries `positions`: an `osky:` row has no positions there.
- **DataGrid `follow` and keyboard** (DESIGN.md → Track Table → Follow mode, Keyboard navigation). `follow` restores `scrollTop` in a layout effect keyed on the rows; `scrollToKey` is keyed on the key alone. They both move the view, so don't give one grid both. The active cell is kept by row key, not by index. Keep row geometry on demand (scroll, key press, held refresh): a per-refresh O(n) pass failed the track table's perf ratio.
- **A scroll-into-view effect must key on the selection, not on the list.** The old table's
  effect depended on its row array, rebuilt every 500 ms flush, so a selected row snapped the
  view back twice a second.
- **The MapLibre map** (DESIGN.md → MapGlInner). Things that cost time once:
  - MapLibre's zoom is the old Leaflet zoom **minus 1** (512 px tiles). Everything handed to the app goes through `toAppZoom` / `fromAppZoom` (`lib/map-gl/zoom.ts`); no threshold in the app changed.
  - **deck.gl skips uploading an array it already holds and applies props at its next render.** Data rewritten every frame must be a *new exact-length view* each frame (`subarray`); reused or alternating buffers drew stray lines whenever frames dropped.
  - deck.gl 9.4.1 reads `map.transform`, gone in MapLibre 6: `exposeTransform` restores it, and `deck-compat-canary.test.ts` fails when it is no longer needed.
  - On a Mac, Ctrl + click is a *left* press with `ctrlKey`, which MapLibre also uses to rotate: menus open on a secondary press released in place (`isSecondaryPress`, `isClick`).
  - `maxPitch: 85` is set explicitly; MapLibre's default 60 silently clamps camera placement.
  - **A faded layer must stop writing depth** (`depthWriteEnabled: false`, keep its depth test). In 3D a nearly invisible faded dot nearer the camera still masked the full-strength dots drawn after it; 2D showed nothing wrong (`dimTrafficLayers`).
  - deck.gl draws a layer's `opacity` as `opacity^(1/2.2)`: raw 0.05 looks like 26%. Convert a user-facing value with `toLayerOpacity` (`lib/track-intensity.ts`).
  - The old map's layer code is gone; the bench's `deckgl` and `canvas` variants still use Leaflet (devDependency), with `src/lib/deck-leaflet/` and `canvas-dots-layer.ts`.
- **Import `@/test/mocks/tauri` before the component under test.** Its `vi.mock("@tauri-apps/api/core")` is registered when that module is imported, not hoisted like a `vi.mock` written in the test file. If the component's module graph loads first, the real `invoke` runs and fails with *"Cannot read properties of undefined (reading 'invoke')"*. A hook usually swallows that as an ordinary error, so the test sees empty data rather than a crash.
- Root `.gitignore` has `lib/` which silently ignores `src/lib/`. Negated with `!**/src/lib/`
- Tauri v2 commands silently fail without proper permissions in `capabilities/default.json`
- `create-next-app` fails if `src-tauri/` exists — scaffold manually or use temp dir
- Workspace dep names use hyphens (`adsb-pulsar-client`), Rust `use` statements use underscores (`adsb_pulsar_client`)
- DuckDB historical query commands return `"Storage not available"` if init failed — callers must handle this gracefully
- `sbs_parser.rs` is in `adsb-data-engine` crate, NOT in `src-tauri/src/` (was moved as part of shared library refactor)
- A hook whose effect depends on an **array prop** must key that effect on a value-derived signature, not array identity. `useAgentSimulatedTracks` calls `setTracks` inside its effect, so an inline-array caller would otherwise loop forever (caught by its own tests)
- **`tsc --noEmit` is not in the documented CI gate, and Vitest cannot substitute for it.** Vitest runs through esbuild, which *strips* types without checking them, so a type error fails nothing. Two real bugs in the historical-weather work were caught only by running `tsc` deliberately: a TDZ ordering error in `page.tsx` (hook calls referencing `const`s declared further down — a runtime throw, not a style nit) and a props mismatch. `page.tsx` has **no tests at all**, so type-checking is the only verification its wiring ever gets. Run `npx tsc --noEmit` before committing anything that touches it. There are ~55 pre-existing errors, all in five *test* files (props added after the tests were written), so read the count as a delta rather than expecting zero.
- **Moving a hook call can turn React Compiler warnings into errors.** Relocating the two CopilotKit calls in `page.tsx` produced three `react-hooks/preserve-manual-memoization` **errors** (a gate — unlike `set-state-in-effect`/`purity`/`incompatible-library`, which stay at *warn* legitimately) on `useCallback`s that had not been edited: the compiler got further through the component than before and began inferring `setHiddenSections` as a dependency the source `[]` omitted. The fix is to name it — a `useState` setter has a stable identity, so adding it to the array costs nothing. Verify a suspected pre-existing lint failure by stashing just that file and re-running, rather than assuming.
- **When a selector's value depends on *mode*, feed consumers the value the mode selects — but check what each consumer actually needs.** The weather layer's drawn snapshot goes null when the layer is switched off; the chat tools must keep answering wind questions with it hidden. `page.tsx` therefore derives `viewWeatherSnapshot` (what the view is *about*) separately from `mapWeather.snapshot` (what is *drawn*). Passing the drawn one to the agent would have broken a working feature silently.
