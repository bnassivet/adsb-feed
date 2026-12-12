# ADS-B Feed - Rust Workspace

A Cargo workspace for real-time ADS-B aircraft data acquisition, storage, and visualization. It reads [dump1090](https://github.com/flightaware/dump1090) receivers, publishes the messages over MQTT (and optionally [Apache Pulsar](https://pulsar.apache.org/)), records them in [DuckDB](https://duckdb.org/), and shows them in an interactive desktop tracker. The desktop reads history either from its own database or from a recorder on a Raspberry Pi, over DuckDB's Quack protocol.

## Overview

<!-- Replace with actual screenshots -->
| Live Tracking | Geo Statistics | DB History & Analysis | AI Chat with AG-UI & Voice commands |
|:---:|:---:|:---:|:---:|
| ![Live tracking map](adsb-pulsar-client-desktop/docs/screenshots/adsb-tracker-flight-details-short-history.png) | ![Density](adsb-pulsar-client-desktop/docs/screenshots/adsb-tracker-h3-density-details.png) | ![DB History & Analysis](adsb-pulsar-client-desktop/docs/screenshots/adsb-tracker-dbhistory-analytics.png) | ![AI Chat with AG-UI & Voice commands](adsb-pulsar-client-desktop/docs/screenshots/adsb-feed_chat-ai_2026-06-07.png) |

## Workspace Components

```
adsb-feed/rust/
├── adsb-pulsar-client/          # Cargo: library + CLI: dump1090 → MQTT / Pulsar / file
├── adsb-data-engine/            # Cargo: shared library: SBS-1 parser, DuckDB storage, ingest, SQL workbook
├── adsb-data-server/            # Cargo: headless recorder: MQTT → DuckDB, shared over Quack
├── adsb-weather-server/         # Cargo: winds aloft + pressure from Open-Meteo, published over MQTT
├── adsb-opensky-server/         # Cargo: OpenSky gap filler for followed aircraft and areas, over MQTT
├── adsb-load-sim/               # Cargo: dump1090 stand-in serving thousands of simulated aircraft
├── ais-connector/               # Cargo: AIS decoder (AIS-catcher) → MQTT, raw NMEA lines
├── ais-sim/                     # Cargo: simulated AIS ships, stations, aids, SAR aircraft, NMEA over UDP/TCP
├── adsb-pulsar-client-desktop/  # Cargo: Tauri v2 desktop app (Rust backend + Next.js frontend)
│   └── src-tauri/               #   (workspace member)
├── adsb-agent/                  # Python: optional AI agent (AG-UI chat + voice), not a Cargo member
└── adsb-simulation-agent/       # Python: optional A2A trajectory simulation agent, not a Cargo member
```

The first seven are members of the Rust Cargo workspace. `adsb-agent` and
`adsb-simulation-agent` are standalone, optional **Python** components (built and run with
`uv`, not `cargo`). See their READMEs ([agent](adsb-agent/README.md),
[simulation agent](adsb-simulation-agent/README.md)).

The crate name `adsb-pulsar-client` predates the transport split: the live path is
MQTT, and Pulsar is an optional extra leg for the Spark/Delta pipeline.

Service ports (defaults): `1883` = MQTT broker, `9494` = recorder's Quack share,
`8000` = adsb-agent, `8300` = adsb-simulation-agent, `8787` = Tauri loopback tool
server, `8789` = weather control API. Each stack's own ports come from its
`adsb-stack.toml`.

| Component | Build | Purpose | README |
|-----------|-------|---------|--------|
| [**adsb-pulsar-client**](adsb-pulsar-client/) | Cargo | High-performance async client that reads SBS-1 messages from dump1090 and fans them out to pluggable backends (MQTT, Pulsar, file). Runs on any Raspberry Pi, 32-bit included, at ~50k msg/s and ~15 MB. | [README](adsb-pulsar-client/README.md) |
| [**adsb-data-engine**](adsb-data-engine/) | Cargo | Shared library: SBS-1 parsing, DuckDB storage and ingest, spatial and flight queries, analytics (detection range, heatmaps, message rates), Quack sharing, Arrow IPC, and the SQL workbook engine (guard, sessions, jobs, exports). | [README](adsb-data-engine/README.md) |
| [**adsb-data-server**](adsb-data-server/) | Cargo | Headless recorder for `aarch64` nodes: MQTT ingest to DuckDB, the database shared over Quack (with memory, connection and query-time limits), and a read-only HTTP tool API. | [README](adsb-data-server/README.md) |
| [**adsb-weather-server**](adsb-weather-server/) | Cargo | Optional. Fetches gridded winds aloft and MSL pressure from Open-Meteo around each active receiver and publishes them, retained, over MQTT. | |
| [**adsb-opensky-server**](adsb-opensky-server/) | Cargo | Optional. Polls OpenSky, within its daily credit budget, for aircraft the receiver has lost and areas a desktop asks for, and publishes the results over MQTT. | |
| [**adsb-load-sim**](adsb-load-sim/) | Cargo | Load generator: a dump1090 stand-in that serves thousands of simulated aircraft through the real path. See [docs/LOAD_TEST.md](../docs/LOAD_TEST.md). | |
| [**ais-connector**](ais-connector/) | Cargo | Optional. Forwards maritime AIS sentences from a decoder on a second RTL-SDR (UDP or TCP) to MQTT, checksum-checked and raw, optionally dropping configured message types. No Pulsar, Pi-friendly. See [docs/AIS.md](../docs/AIS.md). | [README](ais-connector/README.md) |
| [**ais-sim**](ais-sim/) | Cargo | AIS stand-in: Class A and Class B ships, base stations, aids to navigation and SAR aircraft from a TOML scenario, at the ITU-R reporting rates. | [README](ais-sim/README.md) |
| [**adsb-pulsar-client-desktop**](adsb-pulsar-client-desktop/) | Cargo | Tauri v2 desktop application: interactive map, historical analysis, SQL workbook, storage management, and GeoJSON export/import. | [README](adsb-pulsar-client-desktop/README.md) |
| [**adsb-agent**](adsb-agent/) | uv (Python) | Optional local AI agent (LangGraph + FastAPI): AG-UI chat and voice over the desktop app's live and historical data. It runs as a separate process, and the app works without it. | [README](adsb-agent/README.md) |
| [**adsb-simulation-agent**](adsb-simulation-agent/) | uv (Python) | Optional A2A agent (LangGraph) that turns a natural-language route request into kinematically plausible timed waypoints. `adsb-agent` calls it. The LLM only classifies; Python computes the geometry. | [README](adsb-simulation-agent/README.md) |

## Architecture

### System Overview

```
 [Raspberry Pi, any arch]       [aarch64 node]                     [Workstation]

 dump1090 ──► adsb-pulsar-client ──MQTT──► adsb-data-server ──► DuckDB
  :30003                │          :1883        (recorder)          │
                        │            │                          Quack :9494
                        │            ├──► adsb-weather-server       │
                        │            ├──► adsb-opensky-server       ▼
                        │            └───────────────────────► desktop app (Tauri)
                        │                 live aircraft,         history: embedded DuckDB
                        │                 weather, OpenSky       or remote over Quack
                        └──► Apache Pulsar (optional) ──► Spark / Delta Lake
```

The **MQTT leg** is self-contained: a broker, the feed client and the recorder, with
no Pulsar, JVM or Spark. It is what runs on a Raspberry Pi and feeds the desktop. The
**Pulsar leg** is optional and only reaches the Spark/Delta analytics path.

The desktop has two independently configured planes:

- **Live aircraft** (`source_kind`): straight from dump1090 over TCP, through the
  `adsb-pulsar-client` library, or from the MQTT broker.
- **History** (storage mode): **embedded**, where the desktop records into its own
  DuckDB file, or **remote**, where it attaches the recorder's database over Quack.
  In remote mode, a query that reads only remote tables is pushed down to the server
  (DuckDB 2.0), so only its result crosses the network.

`make` in `adsb-feed/` starts, verifies and stops these stacks. See
[QUICKSTART.md](../QUICKSTART.md) for the supported topologies and
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the Pi.

### Crate Dependencies

```
adsb-pulsar-client-desktop (Tauri app)
├── adsb-pulsar-client     (feed client library, default-features = false, mqtt)
├── adsb-data-engine       (parser, storage, ingest, SQL workbook)
├── adsb-data-server       (query surface shared with the recorder and the agent tool server)
├── adsb-weather-server    (weather wire types and control-API client, feature "client")
└── adsb-opensky-server    (OpenSky payload types and control-API client, feature "client")

adsb-data-server (recorder)
└── adsb-data-engine

ais-connector
└── adsb-pulsar-client     (default-features = false, mqtt + metrics: no Pulsar, no protoc)
```

- The desktop app uses **adsb-pulsar-client** as a library, with `default-features = false` to exclude the `clap` CLI dependency.
- **adsb-data-engine** holds everything both the desktop and the recorder do to the data: parsing, the ingest path, storage, queries and the SQL workbook. Sharing it means the two cannot drift.
- The desktop app's Rust backend bridges the feed to Tauri events and DuckDB writes.

### Design Principles

**Separation of concerns** - Parsing, storage, feed transport, and UI are in distinct crates. The data engine knows nothing about Pulsar or Tauri. The feed client knows nothing about DuckDB.

**Pluggable backends** - The feed client defines a `MessageForwarder` trait for outbound publishing. Built-in implementations: MQTT, Pulsar, file, noop. A new protocol (Kafka, ...) only requires implementing this trait. The Tauri app uses the client with noop forwarding and taps the message stream directly via `broadcast::channel`.

**Extensible ingestion** - The desktop app supports two live paths: direct dump1090 TCP (via the library) and MQTT. The architecture is designed so that adding new source protocols follows the same pattern without modifying existing code.

**Async with blocking storage** - All I/O is async (Tokio). DuckDB operations are synchronous (C FFI) and run on `spawn_blocking` to avoid starving the async executor.

**Graceful degradation** - The desktop app runs in real-time-only mode if DuckDB initialization fails. Storage is `Arc<RwLock<Option<StorageHandle>>>` - `None` means no persistence, but tracking continues.

**Incremental flight computation** - Flights are segmented on insert (O(1) per position via in-memory tracker), not on query. This keeps analytical queries fast regardless of data volume.

**One process owns the database** - DuckDB takes an exclusive file lock. The recorder owns the file and shares it over Quack, so the feed client stays a small binary that also runs on 32-bit nodes, where DuckDB cannot.

**Arrow IPC for large results** - DuckDB query results are serialized as Apache Arrow IPC (~4x smaller, ~5x faster to parse than JSON). The frontend decodes with zero-copy typed array views.

### Data Flow (Desktop App)

```
dump1090 TCP ──► ADSBFeedClient ──► broadcast::channel
                                         │
                            ┌────────────┴────────────┐
                            ▼                         ▼
                    Tauri bridge                  DuckDB writes
                    (500ms throttle)              (insert_batch)
                            │                         │
                            ▼                         ▼
                    adsb:micro-batch events           positions table
                    (→ frontend map)            flights table
                                               raw_messages table
```

The bridge throttles ~50k msg/s down to ~2 UI updates/sec while persisting every micro-batch to DuckDB.

## Desktop App Highlights

<!-- Replace with actual screenshots -->
| Live Tracking | DB History & Analysis | Aircraft Details |
|:---:|:---:|:---:|
| ![Live tracking map](adsb-pulsar-client-desktop/docs/screenshots/live-tracking.png) | ![DB History panel](adsb-pulsar-client-desktop/docs/screenshots/db-history.png) | ![Aircraft details](adsb-pulsar-client-desktop/docs/screenshots/aircraft-details.png) |

**Real-time tracking** on a MapLibre GL + deck.gl map that tilts and rotates, with aircraft at their altitude, altitude-based colors, heading-rotated aircraft, line trails, and H3 density overlays.

**Map layers** under one *Map Layers* section: weather, Météo-France rain radar (with a last-hour animation), EUMETSAT satellite clouds (density, or cloud-top height), METAR with QNH, openAIP airspaces, seamarks and sea depth, relief, plus *What's here?* (ground height, sea depth) and the selected aircraft's height above ground. See [the desktop README](adsb-pulsar-client-desktop/README.md#map-layers).

**Historical analysis** with DuckDB-backed flight browsing, trajectory reconstruction, detection range radar, hourly heatmaps, and a dedicated Analysis mode for comparing flights.

**SQL workbook** - free SQL over the history, in a panel docked on the right, floating, or as a tab beside Live and Analysis. Each tab is its own DuckDB session (TEMP tables and settings persist), and queries run as asynchronous jobs with live timing, Stop, a 10,000-row preview and export to CSV, Parquet, Avro or Arrow. A client-side guard refuses writes. In remote mode, queries run on the recorder. See [DESIGN.md → SQL Workbook](adsb-pulsar-client-desktop/docs/DESIGN.md#sql-workbook).

**Storage management** including release/reclaim for external tools, live export, import with deduplication, and zero-loss database swap.

**GeoJSON export/import**, events of interest, status timeline audit trail, a built-in demo-flight layer, and resizable panels with persistent layout.

**Flight simulation** — a Simulation Agent panel (and the chat) generate aircraft from a plain-language route request, proxied over A2A to [`adsb-simulation-agent`](adsb-simulation-agent/README.md), which returns timed waypoints built to real flight-dynamics limits. Each aircraft has its own transport controls and time scrubber, and trajectories can be saved as named **scenarios** that replay offline with no Python service running. Distinct from the demo-flight layer above, which is fixed and only toggled on or off.

**AI assistant (AG-UI)** — an optional, fully local natural-language chat panel for querying live and historical traffic and driving the UI by text or voice. A LangGraph ReAct agent runs read-only DuckDB queries in-loop via a loopback tool server and forwards UI actions back to the frontend; voice input is handled by Voxtral or LFM2.5-Audio. See [docs/DESIGN.md §18](adsb-pulsar-client-desktop/docs/DESIGN.md#ai-agent--ag-ui-integration) and the [agent README](adsb-agent/README.md).

See the full [Desktop App README](adsb-pulsar-client-desktop/README.md) for features, architecture details, and tech stack.

## Quick Start

### Prerequisites

- Rust 1.75+ ([rustup.rs](https://rustup.rs/))
- Protocol Buffers compiler (`protoc`)
- Node.js 18+ (for desktop app frontend)

```bash
# macOS
brew install protobuf node

# Linux (Debian/Ubuntu)
sudo apt-get install protobuf-compiler nodejs npm
```

### Build & Test

```bash
cd adsb-feed/rust

# Build all crates
cargo build --workspace

# Run all Rust tests
cargo test --workspace

# Lint and format check
cargo clippy --workspace -- -D warnings
cargo fmt --all --check
```

### Run the CLI Client standalone

```bash
# Forward dump1090 messages to Pulsar
cargo run -p adsb-pulsar-client -- \
  --source-id my-receiver \
  --socket-host 10.0.0.200 \
  --socket-port 30003 \
  --pulsar-broker pulsar://localhost:6650

# Test mode (no Pulsar needed)
cargo run -p adsb-pulsar-client -- \
  --socket-host localhost --socket-port 30003 --test-mode
```

### Run the Desktop App

```bash
cd adsb-pulsar-client-desktop
npm install
npm run tauri dev
```

The desktop app can take its live feed from the `adsb-pulsar-client` library (straight from dump1090) or from an MQTT broker, and its history from its own database or a remote recorder. To run the whole stack (broker, recorder, feed and desktop) instead, use `make up-desktop` from `adsb-feed/`.

### Run the recorder

```bash
cargo run -p adsb-data-server -- --config adsb-data-server/data-server.example.toml
```

On a Pi, see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): it covers the native `aarch64` build, systemd, and the share limits (`share_memory_limit`, `share_max_connections`, `share_max_query_seconds`).

### Run the optional Python agents

Both are separate processes; the desktop app runs without them.

```bash
# AI assistant (AG-UI chat + voice) — port 8000
cd adsb-agent && uv sync --all-extras && uv run python -m adsb_agent

# Flight simulation agent (A2A) — port 8300
cd adsb-simulation-agent && uv sync --all-extras && uv run python -m adsb_simulation_agent
```

Start the simulation agent *before* asking the assistant to generate aircraft — the chat
tool proxies to it over A2A. Each agent can point at any OpenAI-compatible LLM endpoint
(LM Studio by default); the simulation agent also works with no LLM at all, falling back
to seeded default route plans.

## Performance

Benchmarked on Raspberry Pi 4 (vs. the Python implementation):

| Metric | Python | Rust | Improvement |
|--------|--------|------|:-----------:|
| Throughput | ~10k msg/s | ~50k msg/s | 5x |
| Memory | ~75 MB | ~15 MB | 5x |
| CPU | ~52% | ~12% | 4x |
| Startup | ~500ms | ~50ms | 10x |
| Binary size | N/A | ~5 MB | - |

## Testing

All components follow **Test-Driven Development** (Red-Green-Refactor). CI gate:

```bash
# Rust (from rust/)
cargo test --workspace && cargo clippy --workspace -- -D warnings && cargo fmt --all --check

# TypeScript (from adsb-pulsar-client-desktop/)
npm test && npm run lint     # `next lint` was removed in Next.js 16 (flat ESLint config)

# Python (from adsb-agent/ and adsb-simulation-agent/)
uv run pytest
```

Check `cargo test`'s exit code, not only its summary. A DuckDB thread still alive when a test binary exits can crash it after every test has passed.

| Component | Coverage |
|-----------|----------|
| adsb-pulsar-client | Config, errors, metrics, buffer processing, MQTT/Pulsar forwarding, integration (MockDump1090), doc-tests |
| adsb-data-engine | SBS-1 parsing, storage, ingest, flight tracking, analytics, geodesic math, Quack sharing, SQL workbook (guard, sessions, cancellation, remote failures through a freezable relay), doc-tests |
| adsb-data-server | Config layering, MQTT ingest, share limits, HTTP tool API |
| adsb-weather-server | Grid geometry, Open-Meteo budget, receiver following, control API, MQTT topics |
| adsb-opensky-server | Watch leases, credit ledger, polling, track recording |
| adsb-load-sim | Simulated traffic, SBS-1 output |
| ais-connector | NMEA checks, type gate (drop_types), UDP/TCP input, reconnects, MQTT topics and identity, metrics |
| ais-sim | AIS encoders (round-tripped through the engine's decoder), scenarios, reporting rates, UDP/TCP output |
| adsb-pulsar-client-desktop (Rust) | AppState, commands' pure logic, serialization |
| adsb-pulsar-client-desktop (TS) | Utilities, hooks, components, playback state machines, SQL workbook (Vitest + testing-library) |
| adsb-agent (Python) | Graph, tools, A2A simulation client, AG-UI streaming, voice |
| adsb-simulation-agent (Python) | Geometry, kinematics, intent parsing, validation, A2A server, tracing spans |

## Documentation

| Document | Location | Description |
|----------|----------|-------------|
| CLI Client README | [adsb-pulsar-client/README.md](adsb-pulsar-client/README.md) | Usage, CLI options, deployment, systemd |
| Data Engine README | [adsb-data-engine/README.md](adsb-data-engine/README.md) | API, schema, query methods, design decisions |
| Data Engine Design Doc | [adsb-data-engine/docs/DESIGN.md](adsb-data-engine/docs/DESIGN.md) | Module map, ingest, sharing, SQL workbook invariants |
| Recorder README | [adsb-data-server/README.md](adsb-data-server/README.md) | Configuration, Quack share, HTTP tool API |
| Deployment | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Raspberry Pi builds, systemd, fleet configuration, limits |
| Quick start | [../QUICKSTART.md](../QUICKSTART.md) | `make` targets and the supported topologies |
| Load test | [../docs/LOAD_TEST.md](../docs/LOAD_TEST.md) | 2000 simulated aircraft through the real path |
| Desktop App README | [adsb-pulsar-client-desktop/README.md](adsb-pulsar-client-desktop/README.md) | Features, architecture, tech stack |
| Desktop Design Doc | [adsb-pulsar-client-desktop/docs/DESIGN.md](adsb-pulsar-client-desktop/docs/DESIGN.md) | IPC flow, track lifecycle, state management, MQTT, weather, OpenSky, SQL workbook |
| Desktop Dev Guide | [adsb-pulsar-client-desktop/docs/DOCUMENTATION.md](adsb-pulsar-client-desktop/docs/DOCUMENTATION.md) | Patterns, conventions, performance |
| AI Agent README | [adsb-agent/README.md](adsb-agent/README.md) | AG-UI chat, voice, tool server, MLflow tracing |
| Simulation Agent README | [adsb-simulation-agent/README.md](adsb-simulation-agent/README.md) | A2A protocol, route patterns, flight-dynamics model, tracing |
| Rust vs Python | [RUST_IMPLEMENTATION.md](RUST_IMPLEMENTATION.md) | Detailed performance comparison |

## Part of the ADS-B Project

This Rust workspace is the data acquisition layer of a larger pipeline. See the [project root](../../) for the full architecture including the optional Apache Pulsar leg, PySpark processing with Delta Lake (medallion architecture), and a Plotly Dash web visualization.
