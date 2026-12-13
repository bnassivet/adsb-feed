# ADS-B Aircraft Tracker

A desktop application for real-time aircraft tracking and historical analysis, built with **Tauri v2**, **Next.js 16**, and **DuckDB**.

Connects to a [dump1090](https://github.com/flightaware/dump1090) receiver — directly over TCP, or over an [MQTT](https://mosquitto.org/) broker when the receiver lives on another machine — displays live aircraft positions on an interactive map, and keeps every data point for later exploration: in its own DuckDB database (**embedded**), or in a recorder (`adsb-data-server`) that it reads over DuckDB's Quack protocol (**remote**).

## Overview

| Flight Details & Short History | DB History & Analytics | AI Chat |
|:---:|:---:|:---:|
| ![Flight details with short track history](docs/screenshots/adsb-tracker-flight-details-short-history.png) | ![DB History panel with analytics](docs/screenshots/adsb-tracker-dbhistory-analytics.png) | ![AI chat assistant](docs/screenshots/adsb-feed_chat-ai_2026-06-07.png) |

| H3 Density Details | H3 Density Statistics |
|:---:|:---:|
| ![H3 hexagonal density details](docs/screenshots/adsb-tracker-h3-density-details.png) | ![H3 hexagonal density statistics](docs/screenshots/adsb-tracker-h3-density-statistics.png) |

## Features

### Real-Time Tracking
- Live aircraft positions on a MapLibre GL + deck.gl map with altitude-based color coding
- Tilt and rotate the map: aircraft, trails and labels are drawn at their altitude (exaggeration adjustable; ground legs as lines or markers, with adjustable opacity)
- Heading-rotated aircraft, line trails, and GPU dot rendering for hundreds of thousands of points
- **Center on**: bring the selected aircraft back into view (the barycentre of several, zooming out only if they do not fit) from the map button, the `C` key, a track's right-click menu, the details panel or the chat; the aircraft as drawn at altitude lands mid-screen on a tilted map
- **Focus on track / Follow with camera**: keep one aircraft framed with its trail, nearby traffic and the antenna while the rest of the traffic is dimmed (`F`), with up to 4 more added (`A`, their right-click menu, the details panel or the chat), or chase it from behind and above on a tilted map (`Shift+F`); both run until stopped (`Esc`, the status pill or the chat); the Focus band drops down the list of the aircraft in focus, to select them (one, several or all) or remove one; a drag of the map also ends Follow, while Focus keeps running. Display Layers → *Track intensity* sets, per mode, how strongly selected and not-selected tracks, and tracks on and out of focus, are drawn
- Configurable filters: callsign search, altitude range, ground speed range
- Metrics dashboard: messages/sec, throughput, queue depth, error rate, uptime

### Historical Analysis
- Every position recorded, by the app itself (embedded) or by a recorder on another machine (remote, read over Quack); the panels work the same in both modes
- Browse a date range: plain counts first (aircraft, flights, positions, raw messages), then **Load** for the flight list (virtualized) and analytics, so a large range costs nothing until you ask for it
- Batch-load flights into a dedicated **Analysis mode** for side-by-side comparison
- Spatial queries (bounding box), trajectory reconstruction, flight summaries
- Detection range radar, hourly heatmap, and time distribution charts

### SQL Workbook
Free SQL over the recorded history, for what the panels don't ask.

- **Where**: docked on the right, floating, or as a **SQL** tab beside Live and Analysis to use the full width
- **Sessions**: one DuckDB session per editor tab (4 at most), so `CREATE TEMP TABLE` and `SET` carry over from one query to the next
- **Jobs**: each query runs in the background, with queue and run time, **Stop**, and a 5-minute timeout
- **Results**: a 10,000-row preview with horizontal scroll; double-click a cell (or ⤢) to read a long value whole
- **Export**: the full result to CSV, Parquet, Avro or Arrow, written by the Rust side
- **History and saved queries**, kept in the local database
- **Guard**: only read statements and `CREATE TEMP` pass; writes, `ATTACH`, `COPY`, `INSTALL` and the like are refused. It prevents mistakes; it is not a security boundary
- **Remote mode**: queries that read only the recorder's tables run on the recorder (Quack pushdown), and only the result crosses the network. A per-query switch runs them locally instead. Quitting the app, closing a tab or losing the recorder cancels what is running; a tab whose connection was lost reopens its session and says so

See [docs/DESIGN.md → SQL Workbook](docs/DESIGN.md#sql-workbook).

### OpenSky Gap Filling
Optional. When a **followed** aircraft drops out of local reception, or over an area you draw on a blind sector, the app asks the OpenSky Network through `adsb-opensky-server` and draws the answer beside the local tracks, within OpenSky's daily credit budget. See [docs/DESIGN.md → OpenSky Gap Filling](docs/DESIGN.md#opensky-gap-filling).

### AIS Ships
Optional. Ships heard by a second RTL-SDR reach the app over MQTT through `ais-connector`. **Live AIS** lists them and draws them on the map, pointing along their heading, with base stations, aids to navigation and SAR aircraft; its views also list text, binary and link-management messages and count messages per type. **Analysis AIS** loads recorded ship tracks, or recorded messages, for a time window. Both tabs sit beside Live / Analysis and leave the aircraft views unchanged. No radio? `ais-sim` plays a demo fleet. See [docs/DESIGN.md → AIS Ships](docs/DESIGN.md#ais-ships) and [docs/AIS.md](../../docs/AIS.md).

### Storage Management
- **Release / Reclaim** the database connection for external tool access
- **Export** a live copy without stopping recording
- **Import** external `.db` files with automatic deduplication
- **Swap** to archive the current database and start fresh with zero data loss

### GeoJSON Export & Import
- Export active and historical tracks as standard GeoJSON
- Re-import for visualization with distinct styling (dashed trails, indigo accent)

### AI Assistant (AG-UI)
- **Natural-language chat** to query live and historical traffic and drive the UI
  ("show AFR123's trajectory", "pan to LFPG", "center on the selected aircraft", "follow AFR123 with the camera", "filter above 30,000 ft")
- Backed by a local **LangGraph ReAct agent** (CopilotKit / AG-UI) with a server/client
  tool-plane split: read-only DuckDB queries run server-side in-loop, UI actions stay
  user-in-the-loop on the frontend
- **Voice input** via two local backends — Voxtral (streaming STT) and LFM2.5-Audio
  (end-to-end speech understanding) — with optional auto-send
- Fully optional and fully local; see [`agent/README.md`](../adsb-agent/README.md)

### Events of Interest
- Mark and annotate notable occurrences (unusual altitudes, rare callsigns)
- Status timeline with color-coded audit trail of feed and storage events

### Flight Simulation
Put aircraft on the map with no receiver, no feed, and no live traffic — for demos,
UI work, and reproducing a situation on demand. Three levels, cheapest first:

- **Demo flights** — one toggle at the top of the Simulation panel animates 20
  predefined Montreal-area routes. Zero setup; nothing to generate or save.
- **Generated trajectories** — describe a flight in plain language ("orbit the port,
  then land downtown") and the simulation agent returns real waypoint geometry:
  multi-leg routes, climb/cruise/descent phases, and per-waypoint timing. Generate
  from the panel form, or just ask in chat — chat-generated aircraft start flying
  immediately.
- **Scenarios** — name a collection of trajectories, each with its own
  `start_offset_s` saying when it enters the timeline, and persist it to DuckDB.
  Scenarios **replay offline**: the waypoints are stored verbatim, so a saved
  scenario survives a restart and needs no Python agent to play back. Each carries a
  prose description you can write yourself or have the LLM draft from the tracks it
  contains.

Playback is a proper transport: **Start / Pause / Resume / Stop** plus a scrub
timeline, available per trajectory *and* for the scenario as a whole via its master
clock. Visibility is an independent axis — the **eye** hides a trajectory's marker
and route without touching its clock, per trajectory or all at once, so you can
isolate one aircraft and un-hide the rest exactly where they should be by now. A
shown trajectory draws its dashed **planned route** whether or not it is playing,
which is what makes a freshly generated scenario inspectable before you press Start.

> Generation needs `adsb-agent` (:8000) and `adsb-simulation-agent` (:8300). Without
> them the panel shows a readable error, and demo flights plus saved scenarios still
> work — the rest of the app is unaffected.

### Map Layers
Data layers over the map, all in **Filters → Map Layers** and off by default. Each has an
opacity slider; hover information can be switched off where there is any.

| Layer | What it shows | Source | Needs |
|---|---|---|---|
| Weather | Winds aloft as barbs, particles or a colour speed field, MSL pressure | Open-Meteo, through the optional weather service | MQTT source |
| Rain radar | Latest 5-minute rainfall over France; *Animate last hour* with a time bar on the map | Météo-France (Données Publiques Radar) | free API key |
| Clouds | Observed cloud cover with its density (Meteosat infrared), or smoothed cloud-top height in the aircraft's altitude colours; new frames every 10-15 min | EUMETSAT (EUMETView WMS) | — |
| METAR | Stations coloured by flight category; QNH gives the selected aircraft its altitude MSL | AviationWeather.gov | — |
| Airspaces | Controlled and special-use airspace, filter by type; the ones above the selected aircraft, with inside / below / above | openAIP | free API key |
| Sea | Seamarks with a description on hover; depth colours and contours | OpenSeaMap, OpenStreetMap (Overpass), EMODnet | — |
| Relief | Hillshade shading the base map | AWS Terrain Tiles (Terrarium elevation) | — |
| Buildings | OSM buildings extruded to their height from zoom 14; tilt the map to see them | OpenFreeMap (OpenStreetMap) | — |

Right-click the map → **What's here?** gives the ground height (Terrarium) and the sea depth
(EMODnet) at that point. The aircraft details panel shows **Height AGL**, the altitude
(QNH-corrected when a station is near) minus the ground under the aircraft.

Keys and downloads stay on the Rust side, cached on disk where that helps (airspaces per
AIRAC cycle, the last hour of radar, seamark text for a week, terrain for good). Keyless
tiles (base map, sea, relief, buildings, clouds) are fetched by the map itself. Every
endpoint: [docs/map-layers-external-endpoints.svg](../../docs/map-layers-external-endpoints.svg).

### Additional
- **Receiver location** marker on the map with altitude tooltip
- **Dark / Light** map tile themes
- **Resizable panels** with state persisted across sessions

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                     Tauri v2 Desktop App                     │
│                                                             │
│  ┌──────────────────────┐    ┌────────────────────────────┐ │
│  │     Rust Backend      │    │    Next.js 16 Frontend     │ │
│  │                       │    │                            │ │
│  │  dump1090 TCP ──────────── Tauri Events ──► MapLibre Map│ │
│  │   or MQTT     bridge  │    │              ──► Data Table │ │
│  │       │               │    │              ──► Charts     │ │
│  │       ▼               │    │                            │ │
│  │  DuckDB  ◄──────────────── Tauri Commands (IPC)        │ │
│  │  (adsb_history.db,    │    │  (queries, storage mgmt,   │ │
│  │   or remote: Quack)   │    │   SQL workbook jobs)       │ │
│  └──────────────────────┘    └────────────────────────────┘ │
└─────────────────────────────────────────────────────────────┘
```

- The **Rust backend** ingests ~50k messages/sec, throttles to ~2 UI updates/sec, and persists every batch to DuckDB
- The **frontend** renders tracks on the map and queries historical data via Tauri IPC commands
- **Arrow IPC** wire format for large query results (~4x smaller, ~5x faster than JSON)
- **Graceful degradation**: app runs in real-time-only mode if DuckDB is unavailable
- **Storage mode**: embedded (the app records) or remote (a recorder records, the app attaches it over Quack). It is set separately from the message source below

### Message source: socket or MQTT

```
[Raspberry Pi]                          [Desktop]
dump1090 --> adsb-pulsar-client --MQTT--> this app          (source_kind = mqtt)
                    |                     :1883
                    +--MQTT--> adsb-data-server --Quack :9494--> this app
                                (records continuously)      (storage_mode = remote)
```

`source_kind` selects between a direct TCP read (`socket`, the default) and an MQTT
subscription (`mqtt`). The broker exists so the receiver does not have to be on the same
machine as the UI, and so `adsb-data-server` can keep recording when the app is closed.
Apache Pulsar remains available as an *additional* fan-out leg for the Spark/Delta
pipeline — it is not an alternative to MQTT.

Set it from the Settings panel, or via `ADSB_SOURCE_KIND` / `ADSB_MQTT_BROKER` /
`ADSB_MQTT_PORT` / `ADSB_MQTT_TOPIC` (environment beats the stored config). The simplest
path is `make up-desktop` from `adsb-feed/`, which starts the broker, feed and recorder in
the right order. See [docs/DESIGN.md §27](docs/DESIGN.md#message-sources--the-mqtt-broker)
and [`QUICKSTART.md`](../../QUICKSTART.md).

### Optional AI Assistant

```
  CopilotChat (frontend) ──AG-UI SSE──► Agent (FastAPI, :8000)
                                          └ LangGraph ReAct loop ──► LLM (:1234)
                                                  │ server tools (read-only)
                                                  ▼
                              Tauri tool server (127.0.0.1:8787) ──► DuckDB
```

An optional local AI agent adds a natural-language chat panel. Read-only data tools run
in-loop against DuckDB via a loopback tool server (`:8787`); UI-action tools are
forwarded back to the frontend. The agent runs as a **separate process** — if it isn't
started, the rest of the app is unaffected. See [docs/DESIGN.md §18](docs/DESIGN.md#ai-agent--ag-ui-integration)
and [`agent/README.md`](../adsb-agent/README.md).

## Quick Start

**Prerequisites:** Rust 1.75+, Node.js 18+, `protoc`

```bash
cd adsb-feed/rust/adsb-pulsar-client-desktop
npm install
npm run tauri dev
```

See [QUICKSTART.md](QUICKSTART.md) for full setup instructions including `protoc` installation and build options.

### Frontend settings (`.env.local`)

```bash
cp .env.local.template .env.local   # git-ignored; restart the app after editing
```

| Variable | Default | `adsb-stack.toml` | Purpose |
|---|---|---|---|
| `NEXT_PUBLIC_AGENT_URL` | `http://localhost:8000` | from `[agents] agent_port`, always set | AI agent base URL (AG-UI runtime at `/ag-ui`) |
| `NEXT_PUBLIC_CARTO_API_KEY` | unset (Esri tiles) | `[desktop] carto_api_key`, set when not empty | CARTO basemap key, needed for CARTO raster tiles since 2026-09-25 |
| `NEXT_PUBLIC_COPILOTKIT_DISABLE_INSPECTOR` | unset (inspector available) | `[desktop] copilotkit_inspector = false`, set only then | `true` turns off CopilotKit's dev inspector, the app's only third-party traffic in dev |

### Map layer keys (`adsb-stack.toml [desktop]`)

Read by the Rust side at start-up; `make up-desktop` exports them. The keys are never printed by
`make desktop-env` and never reach the webview.

| Setting | Exported as | Purpose |
|---|---|---|
| `openaip_api_key` | `ADSB_OPENAIP_API_KEY` | Airspaces. Free from your openaip.net profile (API clients) |
| `openaip_countries` | `ADSB_OPENAIP_COUNTRIES` | Countries to download, default `FR` |
| `meteofrance_api_key` | `ADSB_METEOFRANCE_API_KEY` | Rain radar. Subscribe to *Données Publiques Radar* on portail-api.meteofrance.fr and give the key validity **-1**: the portal counts validity in seconds |
| `radar_cleanup_on_start` | `ADSB_RADAR_CLEANUP_ON_START=false` when false | Delete radar frames from a session over an hour old at start (default true) |

Without a key the layer says so in its section; nothing else is affected.

These are compiled in when the app starts, so a change needs a restart. A variable set in
the environment wins over `.env.local`, and `make up-desktop` / `make client` set them from
`adsb-stack.toml` as shown, so with the stack, change them there. `make desktop-env` prints
what the stack passes, except the CARTO key.

**Privacy.** CopilotKit (MIT) sends no telemetry from this app: its Segment telemetry is in
`@copilotkit/runtime`, a Node server this app doesn't use, and it never calls CopilotKit Cloud
without a key. Chat messages go only to the agent above. The dev inspector, which exists only in
dev builds on localhost, downloads news feeds from `cdn.copilotkit.ai`, fonts from Google, and
promo videos. Set `NEXT_PUBLIC_COPILOTKIT_DISABLE_INSPECTOR=true` to stop those requests. In a
release build the inspector doesn't exist, and the CSP in `src-tauri/tauri.conf.json` blocks
those hosts anyway.

## Documentation

| Document | Description |
|----------|-------------|
| [QUICKSTART.md](QUICKSTART.md) | Prerequisites, installation, and first run |
| [docs/DESIGN.md](docs/DESIGN.md) | Architecture deep-dive: IPC flow, track lifecycle, state management, feature design decisions |
| [docs/DOCUMENTATION.md](docs/DOCUMENTATION.md) | Developer guide: patterns, conventions, performance guidelines |
| [docs/DESIGN.md → SQL Workbook](docs/DESIGN.md#sql-workbook) | Sessions, guard, jobs and cancellation, exports, what happens when the app or the recorder dies |
| [docs/DESIGN.md → Map Layers](docs/DESIGN.md#map-layers-overview) | The map layers together: panel, drawing order, endpoints, caches; one section per layer after it |
| [docs/MAP_ENGINES.md](docs/MAP_ENGINES.md) | Leaflet, OpenLayers, Cesium and MapLibre measured; the phased way forward |
| [docs/MAP_BENCH.md](docs/MAP_BENCH.md) | The map rendering benchmark and how to run it |
| [map-layers-external-endpoints.svg](../../docs/map-layers-external-endpoints.svg) | Every external endpoint the map layers use, and which side calls it |
| [agent/README.md](../adsb-agent/README.md) | AI agent backend: setup, configuration, voice-model install |

## Tech Stack

| Layer | Technology |
|-------|------------|
| Desktop framework | [Tauri v2](https://v2.tauri.app/) (Rust) |
| Frontend | [Next.js 16](https://nextjs.org/) + [React 19](https://react.dev/) |
| Styling | [Tailwind CSS v4](https://tailwindcss.com/) |
| Map | [MapLibre GL](https://maplibre.org/) + [deck.gl](https://deck.gl/), interleaved |
| Database | [DuckDB](https://duckdb.org/) 2.0.1, embedded or remote over Quack, via the `adsb-data-engine` crate |
| SQL editor | [CodeMirror 6](https://codemirror.net/) (`@codemirror/lang-sql`) |
| Serialization | [Apache Arrow IPC](https://arrow.apache.org/) for query results |
| Charts | [Recharts](https://recharts.org/) |
| Geospatial | [H3](https://h3geo.org/) hexagonal density overlay |
| Virtualization | [@tanstack/react-virtual](https://tanstack.com/virtual) |
| AI chat (AG-UI) | [CopilotKit](https://copilotkit.ai/) + [ag-ui-protocol](https://github.com/ag-ui-protocol) |
| Agent runtime | [LangGraph](https://langchain-ai.github.io/langgraph/) + [LangChain](https://www.langchain.com/) (Python / [FastAPI](https://fastapi.tiangolo.com/)) |
| Voice input | Voxtral (STT) / [LFM2.5-Audio](https://www.liquid.ai/) (local speech understanding) |

## Testing

```bash
# Rust (from adsb-feed/rust/)
cargo test --workspace

# TypeScript (from this directory)
npm test

# Full CI gate
cargo test --workspace && cargo clippy --workspace -- -D warnings && cargo fmt --all --check
npm test && npm run lint
```

## Part of the ADS-B Project

This desktop app is one component of a larger ADS-B data pipeline. See the [project root](../../../) for the full architecture including the optional Apache Pulsar leg, Spark processing with Delta Lake, and the Dash web visualization.
