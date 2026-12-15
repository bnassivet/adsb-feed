# ADS-B Aircraft Tracker Desktop Application - Design Document

## Table of Contents
1. [High-Level Application Design](#high-level-application-design)
2. [Frontend Architecture](#frontend-architecture)
3. [Component Hierarchy](#component-hierarchy)
4. [Backend Architecture (Tauri Rust)](#backend-architecture-tauri-rust)
5. [Data Flow](#data-flow)
6. [State Management](#state-management)
7. [Global Context Manager Pattern](#global-context-manager-pattern)
8. [Performance Considerations](#performance-considerations)
9. [Security Considerations](#security-considerations)
10. [Build and Deployment](#build-and-deployment)
11. [Testing](#testing)
12. [Future Enhancements](#future-enhancements)
13. [In-Memory Aircraft History](#in-memory-aircraft-history)
14. [DuckDB Persistent History](#duckdb-persistent-history)
15. [Storage Management (Release/Reclaim/Export)](#storage-management-releasereclaimexport)
16. [DB History Panel](#db-history-panel)
17. [Status Event Audit Trail](#status-event-audit-trail)
18. [Bidirectional Track Selection](#bidirectional-track-selection)
19. [GeoJSON Export/Import](#geojson-exportimport)
20. [Imported Tracks Selection](#imported-tracks-selection)
21. [Simulated Flights (Demo Mode)](#simulated-flights-demo-mode)
22. [Config Persistence & Receiver Location](#config-persistence--receiver-location)
23. [Analysis Mode](#analysis-mode)
24. [Section-Aware Track Visibility](#section-aware-track-visibility)
25. [Arrow IPC Query Pipeline](#arrow-ipc-query-pipeline)
26. [AI Agent & AG-UI Integration](#ai-agent--ag-ui-integration)
27. [Message Sources & the MQTT Broker](#message-sources--the-mqtt-broker)
28. [Weather Layer](#weather-layer)
29. [Map Tile Cache](#map-tile-cache)
30. [Map Layers (overview)](#map-layers-overview)
31. [Airspaces (OpenAIP)](#airspaces-openaip)
32. [METAR stations](#metar-stations)
33. [Rain radar (Météo-France)](#rain-radar-météo-france)
34. [Clouds (EUMETSAT satellite)](#clouds-eumetsat-satellite)
35. [Sea overlays (OpenSeaMap, EMODnet)](#sea-overlays-openseamap-emodnet)
36. [Relief (hillshade)](#relief-hillshade)
37. [Buildings (3D)](#buildings-3d)
38. [What's here? and height above ground](#whats-here-and-height-above-ground)
38b. [Center on (bring an object back into view)](#center-on-bring-an-object-back-into-view)
38c. [Focus and Follow (camera modes)](#focus-and-follow-camera-modes)
39. [Observability (Prometheus)](#observability-prometheus)
40. [Track Table (DataGrid)](#track-table-datagrid)
41. [Message Rate History & Statistics](#message-rate-history--statistics)
42. [SQL Workbook](#sql-workbook)

---

## High-Level Application Design

### Overview

The ADS-B Aircraft Tracker is a **cross-platform desktop application** built with **Tauri v2**, combining:
- **Backend**: Rust (performance-critical data ingestion and processing)
- **Frontend**: Next.js 16 + React 19 + TypeScript (modern, reactive UI)
- **Styling**: Tailwind CSS 4 (utility-first styling)
- **Mapping**: MapLibre GL 6 + deck.gl 9, interleaved (pitch, rotation, data at altitude)

### System Architecture (C4 Model)

The architecture is documented with the [C4 model](https://c4model.com/) at three levels
of zoom. Each answers a different question, and the level boundaries are what keep any one
diagram readable: **Context** says who uses the system and what it talks to, **Container**
says what runs as a separate process or store, and **Component** says how the Rust side is
built internally.

Everything outside the Tauri binary is **optional**. The app degrades to real-time-only
tracking rather than failing — no DuckDB, no agent, no LLM, no broker required.

> **Notation.** These are Mermaid `flowchart` diagrams drawn to C4 conventions rather than
> Mermaid's experimental `C4Context` syntax, which lays out poorly at this size. Every node
> carries its C4 element type and technology in brackets; edges are labelled with intent
> and protocol. Colours follow the standard C4 palette — dark blue people, mid blue
> containers, light blue components, grey external systems — and **dashed edges mark
> optional dependencies** the app runs without.

#### Level 1 — System Context

Who uses the tracker, and which external systems it depends on.

```mermaid
flowchart TB
    operator["<b>Operator / Analyst</b><br/><i>[Person]</i><br/>Watches live traffic, replays history,<br/>authors scenarios, asks in natural language"]

    tracker["<b>ADS-B Aircraft Tracker</b><br/><i>[Software System]</i><br/>Tauri desktop app. Ingests SBS-1, renders live<br/>and historical traffic, persists to an embedded<br/>OLAP store, hosts an optional AI assistant"]

    dump["<b>dump1090 Receiver</b><br/><i>[External System]</i><br/>SDR decoder exposing SBS-1 on TCP 30003"]
    mqtt["<b>MQTT Broker</b><br/><i>[External System]</i><br/>Mosquitto on TCP 1883. LAN bus carrying raw<br/>SBS-1 from a remote feed client"]
    pulsar["<b>Apache Pulsar</b><br/><i>[External System]</i><br/>Optional broker feeding the wider<br/>ads-b-project pipeline: Spark, Delta Lake"]
    llm["<b>Local LLM Endpoint</b><br/><i>[External System]</i><br/>OpenAI-compatible server on :1234<br/>LM Studio or Ollama"]
    mlflow["<b>MLflow</b><br/><i>[External System]</i><br/>Optional tracing backend on :5010"]

    operator -->|"Tracks aircraft, queries history,<br/>speaks or types requests"| tracker
    tracker -->|"Reads SBS-1 stream<br/><i>[TCP 30003]</i>"| dump
    tracker -.->|"Subscribes to the raw topic<br/><i>[MQTT 1883]</i>"| mqtt
    dump -.->|"Relayed by a remote feed client<br/><i>[MQTT publish]</i>"| mqtt
    tracker -.->|"Publishes raw messages<br/><i>[Pulsar protocol]</i>"| pulsar
    tracker -.->|"Reasoning, hint classification<br/><i>[HTTP / OpenAI API]</i>"| llm
    tracker -.->|"Emits linked traces<br/><i>[HTTP]</i>"| mlflow

    classDef person fill:#08427B,stroke:#052E56,color:#fff
    classDef system fill:#1168BD,stroke:#0B4884,color:#fff
    classDef external fill:#999999,stroke:#6B6B6B,color:#fff
    class operator person
    class tracker system
    class dump,mqtt,pulsar,llm,mlflow external
```

The two edges into the tracker are **alternatives, not layers**: `source_kind` selects
either the direct TCP read or the MQTT subscription. See
[Message Sources & the MQTT Broker](#message-sources--the-mqtt-broker).

#### Level 2 — Container

The separately runnable pieces. The tracker itself ships as **one Tauri binary**, but the
frontend and the Rust backend are distinct runtimes with a real contract between them, so
C4 treats them as two containers. The AI services are separate OS processes entirely.

```mermaid
flowchart TB
    operator["<b>Operator / Analyst</b><br/><i>[Person]</i>"]

    subgraph tracker["ADS-B Aircraft Tracker — one Tauri binary"]
        frontend["<b>Frontend UI</b><br/><i>[Container: Next.js 16, React 19, MapLibre + deck.gl]</i><br/>Map, panels, five track categories, chat.<br/>Static export served from the webview"]
        backend["<b>Tauri Backend</b><br/><i>[Container: Rust, Tokio, Tauri v2]</i><br/>Ingest lifecycle, IPC commands, throttling,<br/>batch persistence, loopback tool server"]
        duckdb[("<b>History Store</b><br/><i>[Container: DuckDB 2.0.1 embedded]</i><br/>positions, raw_messages, status_events,<br/>scenarios, scenario_tracks")]
    end

    subgraph agents["Optional Local AI Services — separate processes"]
        agent["<b>adsb-agent</b><br/><i>[Container: Python, FastAPI, LangGraph — :8000]</i><br/>ReAct chat agent, voice endpoints,<br/>simulate and describe proxies"]
        simagent["<b>adsb-simulation-agent</b><br/><i>[Container: Python, A2A — :8300]</i><br/>Kinematically plausible trajectories<br/>from route hints"]
        voice["<b>llama-liquid-audio</b><br/><i>[Container: llama.cpp — :2026]</i><br/>LFM2.5-Audio speech-to-text,<br/>auto-spawned on first voice request"]
    end

    subgraph edge["Optional Edge Node — typically a Raspberry Pi"]
        feed["<b>adsb-pulsar-client</b><br/><i>[Container: Rust CLI]</i><br/>Reads dump1090, fans the raw lines out<br/>to MQTT and optionally Pulsar"]
        server["<b>adsb-data-server</b><br/><i>[Container: Rust daemon]</i><br/>Subscribes to MQTT, records to its own<br/>DuckDB, serves it over Quack :9494"]
    end

    dump["<b>dump1090</b><br/><i>[External System]</i><br/>SBS-1 over TCP 30003"]
    mqtt["<b>MQTT Broker</b><br/><i>[External System: Mosquitto — :1883]</i><br/>LAN bus for raw SBS-1.<br/>QoS 0, persistence off"]
    pulsar["<b>Apache Pulsar</b><br/><i>[External System]</i><br/>Optional downstream broker"]
    llm["<b>Local LLM</b><br/><i>[External System]</i><br/>OpenAI-compatible, :1234"]
    mlflow["<b>MLflow</b><br/><i>[External System]</i><br/>Optional tracing, :5010"]

    operator -->|"Uses<br/><i>[Tauri webview]</i>"| frontend
    frontend -->|"invoke commands<br/><i>[Tauri IPC]</i>"| backend
    backend -->|"adsb:message, adsb:status<br/><i>[Tauri events]</i>"| frontend
    backend -->|"source_kind = socket:<br/>reads message stream<br/><i>[TCP]</i>"| dump
    backend -.->|"source_kind = mqtt:<br/>subscribes to the raw topic<br/><i>[MQTT 1883]</i>"| mqtt
    backend -.->|"Forwards raw messages<br/><i>[Pulsar protocol]</i>"| pulsar
    backend -.->|"storage_mode = remote:<br/>ATTACH, then views over the catalog<br/><i>[Quack over HTTP 9494]</i>"| server

    feed -->|"Reads SBS-1<br/><i>[TCP 30003]</i>"| dump
    feed -->|"Publishes raw lines<br/><i>[MQTT publish, QoS 0]</i>"| mqtt
    feed -.->|"Optional second leg<br/><i>[Pulsar protocol]</i>"| pulsar
    mqtt -->|"Delivers raw lines<br/><i>[MQTT subscribe]</i>"| server
    backend -->|"Batch insert every 500ms, queries<br/><i>[duckdb-rs on spawn_blocking]</i>"| duckdb

    frontend -.->|"Chat, context, client-tool results;<br/>direct simulate and describe calls<br/><i>[AG-UI SSE + HTTP]</i>"| agent
    agent -.->|"Read-only data tools<br/><i>[HTTP loopback 127.0.0.1:8787]</i>"| backend
    agent -.->|"Generate trajectory<br/><i>[A2A]</i>"| simagent
    agent -.->|"Transcribe<br/><i>[HTTP]</i>"| voice
    agent -.->|"Reasoning<br/><i>[OpenAI API]</i>"| llm
    simagent -.->|"Hint classification only<br/><i>[OpenAI API]</i>"| llm
    agent -.->|"Traces"| mlflow
    simagent -.->|"Linked child traces"| mlflow

    classDef person fill:#08427B,stroke:#052E56,color:#fff
    classDef container fill:#438DD5,stroke:#2E6295,color:#fff
    classDef db fill:#438DD5,stroke:#2E6295,color:#fff
    classDef external fill:#999999,stroke:#6B6B6B,color:#fff
    classDef boundary fill:none,stroke:#666,stroke-dasharray: 6 4,color:#333
    class operator person
    class frontend,backend,agent,simagent,voice,feed,server container
    class duckdb db
    class dump,mqtt,pulsar,llm,mlflow external
    class tracker,agents,edge boundary
```

The edge node is the reason the broker exists. When the receiver is not on the same
machine as the desktop, `adsb-pulsar-client` runs beside dump1090 and the desktop reads
the feed **from the broker instead of from the socket** — same raw SBS-1 lines, same
downstream code, one configuration flag apart. `adsb-data-server` is an *independent*
subscriber on the same topic: it records continuously whether or not the desktop is
running, which is what makes the Pi useful unattended.

Note the asymmetry between the two arrows into the backend: the frontend calls it over
Tauri IPC with full read/write access, while `adsb-agent` reaches it only over the
**loopback tool server**, which exposes a strictly read-only surface.

#### Level 3 — Component

Inside the Tauri backend and the two Rust workspace crates it builds on. The dump1090,
MQTT and Pulsar edges are omitted here — they belong to Level 2; `source/` and
`forwarder/` are the components that own them.

```mermaid
flowchart TB
    frontend["<b>Frontend UI</b><br/><i>[Container: Next.js, React]</i>"]
    agent["<b>adsb-agent</b><br/><i>[Container: Python, :8000]</i>"]

    subgraph backend["Tauri Backend — src-tauri/src"]
        lib["<b>lib.rs</b><br/><i>[Component: Rust]</i><br/>Tauri builder, init_storage,<br/>spawns the tool server"]
        commands["<b>commands.rs</b><br/><i>[Component: Rust]</i><br/>IPC handlers: feed control, queries,<br/>scenario CRUD, Arrow variants"]
        state["<b>state.rs</b><br/><i>[Component: Rust]</i><br/>AppState: Mutex Config, FeedHandle,<br/>SharedStorage, StorageAvailability"]
        bridge["<b>bridge.rs</b><br/><i>[Component: Rust]</i><br/>Throttles 50k msg/s to ~2 updates/s,<br/>batch persist, StatusEventRecorder"]
        toolserver["<b>tool_server.rs</b><br/><i>[Component: Rust, axum]</i><br/>POST /tools/name on 127.0.0.1:8787<br/>Loopback only, non-fatal bind failure"]
        toolservice["<b>tool_service.rs</b><br/><i>[Component: Rust]</i><br/>Tool name to storage query<br/>Read-only surface"]
    end

    subgraph core["adsb-pulsar-client — core library and CLI"]
        client["<b>client.rs</b><br/><i>[Component: Rust, Tokio]</i><br/>TCP ingest loop from dump1090,<br/>broadcast message tap"]
        config["<b>config.rs</b><br/><i>[Component: Rust]</i><br/>Config with dual clap<br/>and serde derives"]
        monitor["<b>connection_monitor.rs</b><br/><i>[Component: Rust]</i><br/>Heartbeat watchdog<br/>and reconnection policy"]
        metrics["<b>metrics.rs</b><br/><i>[Component: Rust]</i><br/>Thread-safe throughput counters"]
        forwarder["<b>forwarder/</b><br/><i>[Component: Rust trait]</i><br/>MessageForwarder fan-out:<br/>pulsar_forwarder.rs, mqtt_forwarder.rs, file.rs"]
        source["<b>source/</b><br/><i>[Component: Rust trait]</i><br/>MessageSource input side:<br/>socket_source.rs, mqtt_source.rs"]
        backoff["<b>backoff.rs</b><br/><i>[Component: Rust]</i><br/>Reconnect pacing and the<br/>duplicate-client-id heuristic"]
    end

    subgraph engine["adsb-data-engine — parser and storage"]
        parser["<b>sbs_parser.rs</b><br/><i>[Component: Rust]</i><br/>22-field SBS-1 CSV parser,<br/>MSG types 1-8"]
        storage["<b>storage.rs</b><br/><i>[Component: Rust, duckdb-rs]</i><br/>StorageHandle: inserts, bbox and<br/>trajectory queries, export, reclaim"]
        geo["<b>geo.rs</b><br/><i>[Component: Rust]</i><br/>Pure geodesic math: haversine,<br/>bearing, sector mapping"]
        types["<b>types.rs, error.rs</b><br/><i>[Component: Rust, serde]</i><br/>Wire types shared with<br/>TypeScript, StorageError"]
    end

    duckdb[("<b>adsb_history.db</b><br/><i>[DuckDB 2.0.1]</i>")]

    frontend -->|"invoke<br/><i>[Tauri IPC]</i>"| commands
    bridge -->|"adsb:message, adsb:status<br/><i>[Tauri events]</i>"| frontend
    agent -.->|"Tool calls<br/><i>[HTTP loopback]</i>"| toolserver

    lib --> commands
    lib -->|"Initializes"| state
    lib -->|"Spawns"| toolserver
    commands -->|"Reads, mutates"| state
    commands -->|"Start, stop feed"| bridge
    commands -->|"Queries"| storage
    toolserver -->|"Dispatches by name"| toolservice
    toolservice -->|"Read-only queries"| storage

    bridge -->|"Resolves per source_kind,<br/>subscribes to the tap"| source
    source -->|"socket: wraps"| client
    source -->|"mqtt: paces reconnects"| backoff
    forwarder -->|"mqtt: paces reconnects"| backoff
    bridge -->|"Parses each line"| parser
    bridge -->|"persist_batch every 500ms"| storage
    client --> forwarder
    client --> monitor
    client --> metrics
    config -->|"Configures"| client

    storage --> geo
    storage --> types
    storage -->|"Reads, writes"| duckdb

    classDef container fill:#438DD5,stroke:#2E6295,color:#fff
    classDef component fill:#85BBF0,stroke:#5D82A8,color:#000
    classDef boundary fill:none,stroke:#666,stroke-dasharray: 6 4,color:#333
    class frontend,agent container
    class lib,commands,state,bridge,toolserver,toolservice,client,config,monitor,metrics,forwarder,source,backoff,parser,storage,geo,types component
    class duckdb container
    class backend,core,engine boundary
```

#### Component inventory

| Component | Location | Role | Optional? |
|-----------|----------|------|-----------|
| **dump1090** | External, TCP `:30003` | SBS-1 message source | Required for live data |
| **adsb-pulsar-client** | `rust/adsb-pulsar-client/` | Core ingest library + standalone CLI. Owns the TCP loop, heartbeat watchdog, metrics, and the `MessageForwarder` fan-out | Compiled in |
| ├ `forwarder/pulsar_forwarder.rs` | same | Publishes to Pulsar; behind the `pulsar` cargo feature | Yes — feature-gated |
| ├ `forwarder/mqtt_forwarder.rs` | same | Publishes raw lines to MQTT; behind the `mqtt` cargo feature. The producer half of the no-Pulsar path | Yes — feature-gated |
| ├ `source/socket_source.rs` | same | `MessageSource` over a direct dump1090 TCP connection — wraps `ADSBFeedClient` | Compiled in |
| ├ `source/mqtt_source.rs` | same | `MessageSource` subscribing to the MQTT topic. What the desktop uses when `source_kind = mqtt` | Yes — feature-gated |
| ├ `backoff.rs` | same | Shared reconnect pacing for both MQTT ends, plus the duplicate-client-id diagnostic | Compiled in |
| └ `forwarder/file.rs` | same | Writes raw messages to disk for later replay | Yes |
| **adsb-data-engine** | `rust/adsb-data-engine/` | SBS-1 parser, DuckDB `StorageHandle`, geodesic math. Deliberately Tauri-free so it is testable standalone | Compiled in |
| **Tauri backend** | `src-tauri/src/` | `lib.rs` builder, `commands.rs` IPC, `state.rs` shared state, `bridge.rs` Tauri emit sink + watchdog (ingest itself lives in `adsb-data-engine::ingest`), `tool_server.rs`/`tool_service.rs` agent data plane | Compiled in |
| **DuckDB file** | `adsb_history.db` | Persistent positions, raw messages, status events, scenarios | Yes — real-time-only mode if init fails |
| **Next.js frontend** | `src/` | React 19 UI: MapLibre + deck.gl map, panels, five track categories in `AircraftTrackingContext` | Compiled in |
| **MQTT broker** | External, TCP `:1883` (Mosquitto; `infrastructure/mqtt/`) | LAN bus carrying raw SBS-1 from a remote feed client to the desktop and to `adsb-data-server`. Required only when `source_kind = mqtt` | Yes |
| **adsb-pulsar-client (CLI)** | `rust/adsb-pulsar-client/` | Standalone edge process: reads dump1090, publishes to MQTT and optionally Pulsar. Runs on the Pi, not in the app | Yes |
| **adsb-data-server** | `rust/adsb-data-server/` | Headless recorder: MQTT → DuckDB, served back over Quack on `:9494`. What the desktop attaches to in remote storage mode | Yes |
| **Apache Pulsar** | External broker | Fan-out to the wider `ads-b-project` pipeline (Spark, Delta Lake) | Yes |
| **adsb-agent** | `rust/adsb-agent/` (Python) | LangGraph ReAct chat agent on `:8000`; AG-UI SSE to the frontend, loopback HTTP to `:8787`, voice endpoints, `/simulate/trajectory` and `/scenario/describe` | Yes |
| **adsb-simulation-agent** | `rust/adsb-simulation-agent/` (Python) | A2A service on `:8300` turning route hints into kinematically plausible waypoints | Yes |
| **LLM endpoint** | External `:1234` | OpenAI-compatible model for both agents | Yes |
| **llama-liquid-audio** | `127.0.0.1:2026` | LFM2.5-Audio batch STT, auto-spawned on first voice request | Yes |
| **MLflow** | `:5010` | Shared tracing experiment across both agents | Yes |

#### Trust and process boundaries

Three boundaries matter, and they are not the same line:

1. **Process boundary (Tauri IPC)** — frontend ↔ Rust backend. Crossed by `invoke` in one
   direction and Tauri events in the other. Both sides ship in the same binary, so this is
   a boundary of *concern*, not of trust.
2. **Loopback boundary (`:8787`)** — the tool server binds `127.0.0.1` only and exposes a
   strictly **read-only** surface. It is what lets an external agent process read the
   DuckDB store without being handed the app's write path.
3. **Service boundary (`:8000`, `:8300`)** — the Python agents. Every call across it is
   failure-tolerant by construction: an unreachable agent disables chat and LLM-assisted
   generation, and nothing else.

The asymmetry is deliberate. The agent may *read* everything through `:8787`, but every
action that **mutates** UI or app state is a client tool routed back through AG-UI to the
frontend — so a model can never silently change what the user sees. See
[AI Agent & AG-UI Integration](#ai-agent--ag-ui-integration).

### Architecture Pattern: Event-Driven IPC (Inter-Process Communication)

```mermaid
graph TB
    subgraph "Tauri Application"
        subgraph "Frontend (Next.js + React)"
            UI[UI Components<br/>TypeScript/React]
            Hooks[Custom Hooks<br/>State Management]
            Events[Tauri Event Listeners<br/>IPC Receiver]
        end

        subgraph "Backend (Rust)"
            Commands[Tauri Commands<br/>IPC Handlers]
            State[AppState<br/>Shared State]
            Bridge[Bridge Layer<br/>Message Relay]
            Client[ADSBFeedClient<br/>Core Library]
            Storage[adsb-data-engine<br/>DuckDB StorageHandle]
        end

        subgraph "External Systems"
            Socket[dump1090<br/>TCP Socket]
            Pulsar[Apache Pulsar<br/>Message Broker]
            DB[(adsb_history.db<br/>DuckDB file)]
        end
    end

    UI -->|invoke| Commands
    Commands -->|Mutex Config| State
    Commands -->|start/stop| Bridge
    Commands -->|query_bbox / get_trajectory| Storage
    Bridge -->|Tauri Events| Events
    Events -->|Update State| Hooks
    Hooks -->|Re-render| UI
    Bridge -->|insert_batch every 500ms| Storage

    Client -->|TCP| Socket
    Client -->|pulsar-client| Pulsar
    Bridge -->|spawn| Client
    Storage -->|read/write| DB

    style UI fill:#81C784
    style Commands fill:#64B5F6
    style Bridge fill:#FFD54F
    style Client fill:#E57373
    style Storage fill:#CE93D8
```

### Dual History System

The application maintains **two complementary history layers**:

| Layer | Scope | Implementation | Query API |
|-------|-------|---------------|-----------|
| **In-Memory** | Current session (6h TTL) | React `useRef` Maps in `AircraftTrackingContext` | Filter toggle in UI |
| **DuckDB** | Persistent (across restarts) | `adsb-data-engine` StorageHandle | Tauri commands: `query_bbox`, `get_trajectory`, `get_time_distribution`, etc. |

### Five Track Categories

The application maintains five independent track categories in `AircraftTrackingContext`:

| Category | Source | Color | Filtered by Filters? |
|----------|--------|-------|---------------------|
| **tracks** (live) | Real-time SBS-1 via Tauri events | Altitude colour scale (Jet in dark theme, tar1090's in light) | Yes |
| **history** | TTL-expired live tracks | Altitude-based (configurable mode) | Yes |
| **imported** | GeoJSON file import | Indigo | Optional (`includeImportedInFilter`) |
| **dbHistory** | DuckDB queries via DB History panel | Cyan | No (controlled by panel) |
| **analysis** | DuckDB queries loaded to Analysis mode | Cyan (via dbHistory styling) | Yes (independent filter state) |

### Simulation Scenarios

Simulated aircraft come from the `adsb-simulation-agent` and are held outside the five
track categories above, in `page.tsx`'s `agentTrajectories`. That array is **derived from
two feeds**:

| Feed | Source | Persisted |
|------|--------|-----------|
| **Scenario tracks** | The active scenario's rows in DuckDB (`useScenarios`) | Yes — replay survives restart and needs no Python agent |
| **Staged trajectories** | The most recent generation, from the panel form or from chat | No — until committed with "+ Add to scenario" |

A **scenario** is a named collection of tracks, each carrying a `start_offset_s` that says
when it enters the scenario's timeline. Two DuckDB tables back it (`scenarios`,
`scenario_tracks`); a track stores its waypoints verbatim as JSON *and* the
`SimulateRequest` that produced them, so replay is deterministic and offline while
regeneration remains possible.

Playback composes rather than replaces: `projectScenario` maps the scenario master clock
onto the same per-trajectory `PlaybackMap` the renderer already consumes, and
`mergeScenarioPlayback` leaves that map untouched while the master clock is stopped — so
per-track transport still works while authoring. Full design:
`docs/plans/2026-08-18-simulation-scenario-builder-design.md`.

#### Scenario descriptions

A scenario also carries a prose `description` — what makes it legible a week later, when
a name and a track count no longer say what the situation was for. It can be typed, or
drafted by the LLM from the scenario's own tracks via an explicit
**"Generate from trajectories"** button.

That button calls `POST /scenario/describe` on `adsb-agent` directly rather than going
through chat, for the same reason `/simulate/trajectory` exists: the control lives in the
left panel, outside the chat component tree, and has to work with the chat closed. The
endpoint makes a single-shot LLM call with no graph and no tools — describing a payload
that is already in hand needs no reasoning hops, and routing it through the ReAct graph
would only give the model room to wander into data tools.

Only a **digest** of each track is sent (`trackDigest`), never the raw waypoints — a
smaller prompt aimed at what a description actually needs. Where a track records the route
hint it was generated from, that hint replaces the derived kinematics entirely: "orbit the
port then land downtown" says what an aircraft is *doing*, where an altitude and speed
envelope only says it is a helicopter. Identity and timing are always kept, since neither
is recoverable from a hint. The description itself is capped at four sentences and
explicitly forbidden from reciting altitudes, speeds, coordinates or waypoint counts —
those are already on screen.

Reasoning is requested **off** by default (`ADSB_AGENT_REASONING_EFFORT`, configurable).
Reasoning tokens are charged against the same budget as the answer, so a deliberating
model can spend the entire budget thinking and return empty content — which presents as
the button hanging rather than as any error.

The result is a **draft**: it lands in the editor for the user to review and save
deliberately, so the model never writes to the database on its own.
The same field is readable and writable from chat via `getScenario` and
`setScenarioDescription`.

Because storage now applies partial updates (`COALESCE(?, column)`), each setter sends only
the field it changes — a rename cannot clobber a description, and vice versa.

#### Panel layout

`SimulationPanel` is laid out in **three zones**, ordered by how often each is touched:

| Zone | Contents | Behaviour |
|------|----------|-----------|
| Top | "Demo flights" shortcut, `ScenarioBar` | Always visible |
| Middle | Generation form | `<details>` — folds away once it has been used |
| Bottom | Trajectory list + transport | `max-h-[40vh] overflow-y-auto` on the list only |

The list gets its **own** scroll area so the transport row beneath it cannot scroll out
of reach — with a dozen trajectories the panel would otherwise push Start/Pause/Stop
below the fold, which is exactly when they are wanted.

The fold state is `useLocalStorage<boolean | null>("adsb-sim-generate-open", null)`, and
the `null` is load-bearing. Two-valued state cannot distinguish "closed by default" from
"the user closed it", so a smart default would silently overwrite a real preference.
With three values the default is *derived during render* —
`genOpenPref ?? trajectories.length === 0`, open while there is nothing to show, closed
once the list fills — and the first deliberate toggle wins permanently. Deriving it in
render rather than in an effect also keeps it StrictMode-safe.

#### Trajectory visibility

Show/hide is a **third axis, independent of transport**. `isVisible(entry)` is only
`state !== "stopped"`, so before this existed the sole way to take an aircraft off the
map was to Stop it — which rewinds `elapsedS` to 0. Hiding leaves the clock running: an
un-hidden aircraft reappears where it should be by now, which is what makes it usable
for isolating one aircraft in a busy scenario.

**Marker and route deliberately take different rules, because they answer different
questions:**

| Overlay | Question | Rule |
|---------|----------|------|
| Aircraft marker | "where is it *now*?" | `isVisible(entry)` — genuinely needs a clock |
| Planned route (dashed) | "where will it *go*?" | `visibleRouteTrajectories(trajectories, hidden?)` — the eye alone |

A route is static geometry, so it is worth seeing before anything has been played —
that is the whole point of inspecting a scenario you have not run yet. The first cut
tied the route to playback and a freshly generated scenario was invisible until Start
was pressed.

State reuses `hiddenSections` under section `"live"` rather than adding a parallel
hidden set (see *Section-Aware Track Visibility* below). Simulated aircraft are ordinary
members of `allTracks`, so the panel's eye and the aircraft table's eye are already the
same switch for the same aircraft; a second set would mean two things to keep in
agreement. Session-only — nothing is persisted, everything is visible again on restart.

### Key Design Principles

1. **Separation of Concerns**: Frontend handles UI/UX, backend handles I/O, parsing, and persistence
2. **Event-Driven Communication**: Backend emits Tauri events, frontend listens reactively
3. **Type Safety**: Shared types between Rust (serde) and TypeScript (interfaces)
4. **Non-Blocking UI**: All data operations run on Tokio async runtime in background tasks
5. **Reusability**: Core `adsb-pulsar-client` library shared across CLI and desktop; `adsb-data-engine` shared parser + DuckDB storage crate
6. **Graceful Degradation**: DuckDB storage is optional — app runs in real-time-only mode if initialization fails

### Technology Stack

| Layer | Technology | Version | Purpose |
|-------|-----------|---------|---------|
| **Desktop Framework** | Tauri | 2.x | Native app wrapper, IPC bridge |
| **Frontend Framework** | Next.js | 16.x | React framework with SSG/SSR |
| **UI Library** | React | 19.x | Component-based UI |
| **Language** | TypeScript | 5.x | Type-safe frontend code |
| **Styling** | Tailwind CSS | 4.x | Utility-first CSS framework |
| **Mapping** | MapLibre GL | 6.x | Map, camera, ground layers (style) |
| **Map data** | deck.gl (`@deck.gl/mapbox`, `layers`, `extensions`) | 9.4.x | App data drawn interleaved, at altitude |
| **Backend Language** | Rust | 1.75+ | High-performance backend |
| **Async Runtime** | Tokio | 1.x | Asynchronous task execution |
| **Core Library** | adsb-pulsar-client | (workspace) | Shared ADSB client logic |
| **Data Engine** | adsb-data-engine | (workspace) | SBS-1 parser + DuckDB persistent storage |
| **Embedded Database** | DuckDB | 1.2 | OLAP embedded DB for historical aircraft queries |
| **MQTT Client** | rumqttc | 0.25 | Broker transport for `source_kind = mqtt`; `default-features = false` (no rustls) |
| **MQTT Broker** | Eclipse Mosquitto | 2.x | External LAN bus; `infrastructure/mqtt/docker-compose.yml` |

### Application Window Configuration

**File**: `src-tauri/tauri.conf.json`

```json
{
  "identifier": "com.adsb.aircraft-tracker",
  "productName": "ADS-B Aircraft Tracker",
  "version": "0.1.0",
  "app": {
    "windows": [{
      "title": "ADS-B Aircraft Tracker",
      "width": 1400,
      "height": 900,
      "minWidth": 800,
      "minHeight": 600,
      "resizable": true
    }]
  }
}
```

**Content Security Policy (CSP)**:
- Allows the basemap tile servers (OpenStreetMap, CARTO, Esri) for map rendering —
  in `img-src` **and** `connect-src`, since the tile cache fetches tiles — plus
  `blob:` images, which is how cached tiles are displayed
- Permits IPC communication between frontend and backend
- Restricts external scripts for security

---

## Frontend Architecture

### Framework: Next.js 16 (App Router)

The frontend uses **Next.js App Router** with:
- **Static Site Generation (SSG)**: Output to `out/` directory for Tauri
- **Client-Side Rendering (CSR)**: All interactivity happens in the Tauri webview
- **No Server-Side Rendering**: App runs entirely offline
- **`trailingSlash: true`**: Required for Tauri static file serving — generates `settings/index.html` instead of `settings.html`, allowing Tauri's webview to resolve `/settings/` correctly for both client-side navigation and hard reloads

### Directory Structure

```
src/
├── app/                      # Next.js App Router pages
│   ├── layout.tsx           # Root layout (wraps children in AircraftTrackingProvider)
│   ├── page.tsx             # Main dashboard page
│   ├── settings/
│   │   └── page.tsx         # Settings page
│   └── globals.css          # Global Tailwind CSS
├── components/              # React UI components
│   ├── AircraftDetailsPanel.tsx # Collapsible right panel for selected aircraft details
│   ├── AircraftTable.tsx    # Tabular data display
│   ├── AltitudeLegend.tsx   # Floating altitude-to-color gradient bar on map
│   ├── ConnectionStatus.tsx # Connection indicator badges
│   ├── DBHistoryAnalytics.tsx # recharts-based analytics (time distribution, altitude histogram)
│   ├── DBHistoryContent.tsx # DB History panel inner content (stats, browse preview, load, analytics)
│   ├── DBHistoryPanel.tsx   # Dockable/floating DB History panel shell
│   ├── Filters.tsx          # Filter controls (callsign, altitude, speed, toggles)
│   ├── LeftPanel.tsx        # Collapsible resizable left panel wrapping Filters
│   ├── Map.tsx              # Map props + loader (SSR bypass)
│   ├── map-gl/MapGlInner.tsx # The map: MapLibre + deck.gl glue; map-gl/MapTooltip.tsx
│   ├── MapTileToggle.tsx    # Dark/light map theme toggle
│   ├── MetricsBar.tsx       # Footer metrics display
│   ├── ResizeHandle.tsx     # Resizable panel divider
│   │   # Map layers (phase 0): Filters → Map Layers sections and map overlays
│   ├── AirspaceControls.tsx / AirspaceInfo.tsx
│   ├── MetarControls.tsx / MetarInfo.tsx
│   ├── RadarControls.tsx / RadarTimeline.tsx # Radar section; time bar over the map
│   ├── SeaControls.tsx      # Seamarks, depth colours and contours
│   ├── ReliefControls.tsx   # Hillshade
│   ├── ChecklistCombo.tsx   # Multi-select used by airspace types and METAR categories
│   └── WhatIsHere.tsx       # Right-click → ground height and sea depth
├── contexts/                # React Context providers
│   └── AircraftTrackingContext.tsx # Global aircraft tracking provider
├── hooks/                   # Custom React hooks
│   ├── useAircraftTracks.ts # Filtered track consumer (reads from context)
│   ├── useConnectionStatus.ts # Status polling
│   ├── useDisplayTz.ts      # Display timezone preference (localStorage-backed: local/utc/source)
│   ├── useLocalStorage.ts   # Persistent UI preferences
│   ├── useMetrics.ts        # Metrics polling
│   ├── useSimulatedTracks.ts # Simulated demo flight tracks
│   ├── useTauriEvent.ts     # Event listener abstraction
│   │   # Map layers (phase 0): load when switched on, poll while on
│   ├── useAirspaces.ts / useMetars.ts / useRadar.ts
│   ├── useRadarFrames.ts    # Radar frames for the animation; useFrameAnimation
│   ├── useSeamarks.ts       # Seamark text for the 2° cells under the view
│   └── useGroundElevation.ts # Ground under the selected aircraft, per ~200 m cell
├── lib/                     # Utilities and types
│   ├── aircraft-details.ts  # Pure utilities: vertical tendency, sparkline, altitude range, formatTrackTime(ms, tzName?)
│   ├── map-gl/              # Map logic, pure: style, altitude, pointer, picker, zoom, layers/ (one deck.gl builder per feature)
│   ├── arrow-utils.ts       # Arrow IPC converters (arrowToTracks, arrowToFlightSummaries, etc.)
│   ├── colors.ts            # Altitude-based color mapping + ALTITUDE_SCALE_STOPS
│   ├── commands.ts          # Tauri command wrappers (incl. Arrow IPC variants)
│   ├── db-history-analytics.ts # Pure analytics utilities (altitude bins, summary stats, time chart data)
│   ├── file-io.ts           # Tauri native dialog integration for export/import
│   ├── format.ts            # Pure format helpers (timeAgo, formatBytes, formatWithTz)
│   ├── geojson.ts           # Bidirectional AircraftTrack ↔ GeoJSON conversion
│   ├── h3-density.ts        # H3 hexagonal density computation
│   ├── simulation-data.ts   # 20 Montreal-area simulated flight definitions
│   ├── track-ordering.ts    # Render-order utility for selected track
│   ├── types.ts             # TypeScript type definitions
│   │   # Map layers (phase 0): pure, tested
│   ├── airspace.ts / metar.ts / qnh.ts # Airspace styling and limits, METAR, QNH altitude
│   ├── radar.ts             # Radar snapshot, frames, animation timing
│   ├── sea.ts / seamark.ts  # Sea overlay sources; seamark cells and descriptions
│   ├── relief.ts            # Hillshade source and blend
│   └── terrain.ts           # Height above ground, What's here? text
```

### Build Pipeline

```mermaid
graph LR
    A[Next.js Source<br/>src/] --> B[next build]
    B --> C[Static Export<br/>out/]
    C --> D[Tauri Build<br/>src-tauri/]
    D --> E[Platform Binary<br/>.app, .exe, .deb]

    style A fill:#E1BEE7
    style C fill:#C5E1A5
    style E fill:#FFE082
```

**Commands**:
- `npm run dev`: Next.js dev server on port 3000 (hot reload)
- `npm run build`: Static export to `out/` directory
- `npm run tauri dev`: Run Tauri in dev mode with Next.js dev server
- `npm run tauri build`: Build production desktop app

---

## Component Hierarchy

### Visual Component Tree

```mermaid
graph TD
    Root[RootLayout<br/>app/layout.tsx] --> Dashboard[Dashboard<br/>app/page.tsx]
    Root --> Settings[Settings<br/>app/settings/page.tsx]

    Dashboard --> Header[Header Bar]
    Dashboard --> MainContent[Main Content]
    Dashboard --> Footer[MetricsBar]
    Dashboard --> FloatingDBHistory[DBHistoryPanel<br/>floating mode]

    Header --> StatusIndicators[ConnectionStatusIndicator x2]
    Header --> Controls[Export/Import/Start/Stop/Settings]
    Header --> DBHistoryToggle[DB History toggle]

    MainContent --> LeftPanel[LeftPanel<br/>Collapsible]
    LeftPanel --> FiltersPanel[FiltersPanel]
    MainContent --> MapRow[Map Row]
    MainContent --> ResizeHandle
    MainContent --> ModeTabs[ModeTabs<br/>Live / Analysis]
    MainContent --> Table[AircraftTable]

    MapRow --> Map[Map]
    MapRow --> DetailsPanel[AircraftDetailsPanel]
    MapRow --> DockedDBHistory[DBHistoryPanel<br/>docked mode]

    DockedDBHistory --> DBHistoryContent
    FloatingDBHistory --> DBHistoryContent2[DBHistoryContent]
    DBHistoryContent --> DBHistoryAnalytics

    Map --> MapGlInner[MapGlInner]
    MapGlInner --> MapTileToggle
    MapGlInner --> AltitudeLegend
    MapGlInner --> DeckLayers[deck.gl layers<br/>aircraft, tracks, dots, labels]

    style Dashboard fill:#81C784
    style Map fill:#64B5F6
    style Table fill:#FFD54F
    style LeftPanel fill:#E57373
    style Footer fill:#BA68C8
    style DetailsPanel fill:#CE93D8
    style DockedDBHistory fill:#06b6d4
    style FloatingDBHistory fill:#06b6d4
```

### Component Details

#### 1. **RootLayout** (`src/app/layout.tsx`)

**Purpose**: Root HTML structure, global metadata, and global providers

**Responsibilities**:
- Set application title and description
- Apply global dark theme (`bg-slate-950 text-slate-100`)
- Include Tailwind CSS globals
- Wrap all pages in `AircraftTrackingProvider` for persistent state

**Props**: `children: React.ReactNode`

**Rendering**: Wraps all pages in `<html>` and `<body>` tags, with `AircraftTrackingProvider`

**Implementation**:
```typescript
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-slate-950 text-slate-100 antialiased">
        <AircraftTrackingProvider>
          {children}
        </AircraftTrackingProvider>
      </body>
    </html>
  );
}
```

**Design Note**: The provider at this level ensures it stays mounted during all client-side
navigation (Next.js App Router preserves layouts). This enables continuous aircraft data
accumulation even when users navigate to Settings or other pages.

**See Also**: [Global Context Manager Pattern](#global-context-manager-pattern), [DuckDB Persistent History](#duckdb-persistent-history)

---

#### 2. **Dashboard** (`src/app/page.tsx`)

**Purpose**: Main application page (aircraft tracking dashboard)

**Responsibilities**:
- Orchestrate all UI components (header, left panel, map, table, details panel, footer)
- Manage top-level state (filters, running status, errors, selection)
- Handle start/stop commands via Tauri IPC
- Handle GeoJSON export/import via `file-io.ts`
- Persist UI preferences to localStorage

**Custom Hooks Used**:
- `useAircraftTracks(activeFilters)`: Track state with filtering (returns `{ tracks, history, imported, dbHistory, analysis, importTracks, clearImported, loadDbHistoryTracks, clearDbHistory, addAnalysisTracks, removeAnalysisTrack, clearAnalysis }`)
- `useSimulatedTracks(enabled)`: Self-animating demo flight tracks
- `useMetrics()`: Performance metrics polling
- `useConnectionStatus()`: Connection status polling
- `useLocalStorage(...)`: Persist map theme, table height, panel states, toggles, color modes

**State Management**:
- `activeMode: ActiveMode`: `"live" | "analysis"` — which view mode is active (persisted)
- `liveFilters: Filters`: Altitude/speed/callsign filters for Live mode
- `analysisFilters: Filters`: Independent filters for Analysis mode
- `activeFilters`: Derived — `liveFilters` or `analysisFilters` based on `activeMode`
- `error: string | null`: Error messages
- `mapTheme: "light" | "dark"`: Map tile style
- `tableHeight: number`: Resizable table height in pixels
- `sidebarOpen: boolean`: Left panel expanded/collapsed (persisted)
- `sidebarWidth: number`: Left panel width in px, 180–400 (persisted)
- `trajectoryStyle: "line" | "dots"`: Trajectory rendering mode (persisted)
- `showPositions: boolean`: Draw the trail of past positions (dots or line, per `trajectoryStyle`) behind **live** aircraft; icons always render. History/DB history/imported keep their own toggles. Chat: `setLayerVisibility({ positions })` (persisted as `adsb-show-positions`)
- `showLabels: boolean`: Draw `HEX/CALLSIGN` labels (`-` when no callsign) beside **live** aircraft, auto-placed so they never overlap — see *Track labels*. Chat: `setLayerVisibility({ labels })` (persisted as `adsb-show-labels`, default off)
- `showRangeLines: boolean`: Range-line **mode**. While on, every selected aircraft on the map gets a receiver → aircraft line labelled distance / bearing / elevation. See *Range lines*. Toggled from the map control under *Center on antenna*, from the details panel's Distance row, or from chat via `setLayerVisibility({ rangeLines })` (persisted as `adsb-show-range-lines`, default off)
- `showHistory: boolean`: Whether to display expired aircraft (persisted)
- `historySliderMin` / `historySliderMax`: The history layer's time window, as positions on a `0..trackHistoryHours` slider (position `v` = `trackHistoryHours − v` hours ago). Session-only. Chat: `setHistoryWindow({ depthHours, endHoursAgo? })` converts "last N hours" into slider positions via `historyWindowToSlider` (`lib/history-time-filter.ts`), turns the layer on, and **clamps** to retention rather than raising it — the startup DuckDB preload runs once, so a raised retention would show nothing new until restart. The current window and retention are exposed to the agent as a context readable
- `showDensity: boolean`: H3 density overlay toggle (persisted)
- `densityMetric: DensityMetric`: Which metric to display in H3 hexagons (persisted)
- `showSimulation: boolean`: Demo flight toggle (persisted as `adsb-show-simulation`; surfaced in `SimulationPanel`, not `FiltersPanel`)
- `liveColorMode: AltitudeColorMode`: Color mode for live tracks (persisted)
- `historyColorMode: AltitudeColorMode`: Color mode for history tracks (persisted)
- `showImported: boolean`: Visibility of imported GeoJSON tracks (persisted)
- `includeImportedInDensity: boolean`: Include imported tracks in H3 density (persisted)
- `includeOpenSkyInDensity: boolean`: Include OpenSky tracks in H3 density (persisted, off by default)
- `densityResolutions: number[]`: H3 resolution per app zoom level (persisted, normalised on read; see *H3 resolution per zoom*)
- `selectedHexIdents: Set<string>`: Currently selected aircraft hex_idents (multi-select via Ctrl/Cmd click, Shift range)
- `lastSelectedHexIdent: string | null`: Anchor for shift-range selection and auto-scroll target
- `hiddenSections: Map<TrackSection, Set<string>>`: Per-section track visibility — maps each `TrackSection` to a set of hidden hex_idents. Group visibility is derived (not stored separately)
- `detailsPanelOpen: boolean`: Whether the details panel is expanded or collapsed (persisted)
- `detailsPanelWidth: number`: Width of the expanded details panel in px, clamped 200–720 (persisted)
- `dbHistoryOpen: boolean`: DB History panel visible (persisted)
- `dbHistoryDockedExpanded: boolean`: Docked panel expanded vs collapsed strip (persisted)
- `dbHistoryWidth: number`: Docked panel width in px, 240–560 (persisted)
- `dbHistoryFloating: boolean`: Floating mode vs docked mode (persisted)
- `dbHistoryFloatX/Y/W/H: number`: Floating panel position and size (persisted)
- `showDbHistory: boolean`: Visibility of DB History tracks on map/table (persisted)

**Derived State**:
- `isLive`: `activeMode === "live"`
- `allTracks`: Merge of live `tracks` + `simulatedTracks`
- `visibleHistory`: `showHistory ? history : []`
- `visibleImported`: `showImported ? imported : []`
- `visibleDbHistory`: `showDbHistory ? dbHistory : []`
- `mapTracks / mapHistory / mapImported / mapDbHistory`: Mode-conditional arrays filtered through `filterBySection` — in Live mode, removes hidden hex_idents per section; in Analysis mode, only `analysis` tracks (passed as `mapDbHistory` for cyan styling)
- `tableTracks / tableHistory / tableImported / tableDbHistory`: Mode-conditional arrays for table sections (unfiltered — visibility dimming shown via eye icons)
- `selectedTrack`: Resolved from `lastSelectedHexIdent` against mode-conditional map arrays (`mapTracks` → `mapHistory` → `mapDbHistory` → `mapImported`); `null` when no aircraft is selected
- `flatVisibleOrder`: Flat hex_ident array mirroring table section order — used for shift-range selection
- `isImportedSelection`: Whether the selected track came from the imported collection (drives `IMPORTED` badge in details panel)
- `isDbHistorySelection`: Whether the selected track came from DB History or Analysis (drives `DB HISTORY` badge in details panel)
- `densityTracks`: In Live mode, computed from unfiltered `allTracks + history + (imported if includeImportedInDensity)`; in Analysis mode, uses unfiltered `analysis` tracks. **Not affected by per-track or per-group visibility toggles** — density is controlled exclusively by the left panel

**Layout Structure**:
```tsx
<div className="h-screen flex flex-col">
  <header> {/* Header bar: status, sidebar toggle, DB History toggle, export/import/clear, start/stop, settings */} </header>
  <div className="flex flex-1 overflow-hidden">
    <LeftPanel isOpen={sidebarOpen} width={sidebarWidth} ... />
    <main className="flex-1 flex flex-col overflow-hidden">
      <div className="flex flex-1 min-h-0 overflow-hidden">
        <div className="flex-1 min-w-0"> {/* Map */} </div>
        {selectedTrack && (
          <AircraftDetailsPanel
            track={selectedTrack}
            isImported={isImportedSelection}
            isDbHistory={isDbHistorySelection}
            ...
          />
        )}
        {/* DB History panel — docked mode (flex sibling of map) */}
        {dbHistoryOpen && !dbHistoryFloating && (
          <DBHistoryPanel floating={false} ...>
            <DBHistoryContent onLoadTracks={loadDbHistoryTracks} onClearTracks={clearDbHistory} ... />
          </DBHistoryPanel>
        )}
      </div>
      <ResizeHandle />
      <ModeTabs activeMode={activeMode} onModeChange={setActiveMode} ... />
      <div> {/* AircraftTable with mode-conditional tracks + onRemoveTrack in analysis mode */} </div>
    </main>
  </div>
  <MetricsBar />
  {/* DB History panel — floating mode (fixed overlay) */}
  {dbHistoryOpen && dbHistoryFloating && (
    <DBHistoryPanel floating={true} ...>
      <DBHistoryContent ... />
    </DBHistoryPanel>
  )}
</div>
```

---

#### 3. **Settings** (`src/app/settings/page.tsx`)

**Purpose**: Configuration page for connection settings

**Responsibilities**:
- Load current configuration via `get_config` command
- Provide form inputs for all config fields
- Validate configuration before saving
- Save configuration via `save_config` command

**Configuration Fields** (Connection section):
- `source_id`: Unique identifier for this client
- `socket_host`, `socket_port`: dump1090 TCP connection
- `dump1090_tz`: Timezone for SBS-1 timestamps — `"Local"` (machine), `"UTC"`, or IANA name (e.g. `"Europe/Paris"`); persisted in `Config` via `save_config`
- `pulsar_broker`, `pulsar_topic`: Pulsar connection
- Buffer sizes, timeouts, retry policies
- `test_mode`: Run without Pulsar (socket-only)
- `log_level`: Debug, info, warn, error

**Display Section**:
- `Time Display`: three-button toggle — `Local` / `UTC` / `Source`; stored in `localStorage` under key `adsb-display-tz` via `useDisplayTz` hook (independent of Config) — also selectable in DB History beside **Time Range** (`dbhist-tz`), the same setting. The custom Start/End fields are read and written on that clock (`toZonedInput` / `fromZonedInput`); they used to be machine-local whatever the setting. `Source` is offered there only when `dump1090_tz` names a zone, since otherwise it equals `Local`.
- **Every `useLocalStorage` hook on a key shares its value.** Each call used to hold its own copy, so a setting changed in one place (Settings) did not reach a panel already on screen: the time zone choice appeared to do nothing. A write now fires `adsb-local-storage` on `window` (one microtask later: the write happens inside a state updater, where another component's state cannot be set), and the browser's `storage` event covers other windows.

---

#### 4. **AircraftTable** (`src/components/AircraftTable.tsx`)

**Purpose**: Tabular display of active, historical, imported, DB History and OpenSky aircraft data.
Since 2026-12 it is a thin wrapper over the reusable `DataGrid`: sorting, search, column filters,
column visibility and widths belong to the grid. See [Track Table (DataGrid)](#track-table-datagrid).

**Props**:
- `tracks: AircraftTrack[]`: Active aircraft tracks (or analysis tracks in Analysis mode)
- `historyTracks?: AircraftTrack[]`: Optional expired aircraft tracks (defaults to `[]`)
- `dbHistoryTracks?: AircraftTrack[]`: Optional DB History tracks (defaults to `[]`)
- `importedTracks?: AircraftTrack[]`: Optional imported GeoJSON tracks (defaults to `[]`)
- `selectedHexIdents?: Set<string>`: Currently selected aircraft hex_idents (multi-select)
- `lastSelectedHexIdent?: string | null`: Last-clicked hex for auto-scroll
- `onSelectTrack?: (hex: string, event: SelectEvent) => void`: Callback when a row is clicked (with modifier keys)
- `onRemoveTrack?: (hexIdent: string) => void`: Optional callback for per-row remove button (used in Analysis mode)
- `onToggleMapVisibility?: (hexIdent: string, section: TrackSection) => void`: Per-track map visibility toggle
- `hiddenSections?: Map<TrackSection, Set<string>>`: Per-section hidden hex_idents (drives eye icon state + row dimming)
- `onToggleGroupVisibility?: (section: TrackSection, hexIdents: string[]) => void`: Group visibility toggle — receives the section and the full list of hex_idents in that section
- `liveSectionKey?: TrackSection`: Section key for live rows — `"live"` in Live mode, `"analysis"` in Analysis mode
- No sort props: tracks arrive unsorted and the grid sorts them (the old `sortKey`/`sortAsc`/`onSort` and `src/lib/sort-tracks.ts` are gone). `SelectEvent.order` carries the rows shown, in display order, for shift-click ranges.

**Responsibilities**:
- Render scrollable table with fixed header; a toolbar above it holds the search box, *Filters*, *Clear*, *Columns* and the row count
- Display columns: Callsign, Hex, Alt, Spd, Hdg, V/S, Squawk, Lat, Lon, RxTS, Msg#
- **RxTS**: Relative time since last received message (e.g., "3s ago") via `timeAgo(last_seen)`
- **Msg#**: Total SBS-1 messages received for this aircraft (pre-throttle cumulative count)
- Handle null values gracefully (display "—")
- Render four row sections: active/analysis, history, DB History, imported — each separated by a collapsible divider
- History rows display with `opacity-40` for visual distinction (full opacity when selected)
- History rows show relative "last seen" time (e.g., "23m ago") in place of heading/vertical rate
- Imported rows display with `opacity-60` and indigo text tint for visual identity
- DB History rows display with `opacity-60` and cyan text tint
- When `onRemoveTrack` is provided, render a × button at the end of each Live/Analysis row (used in Analysis mode to remove individual tracks)
- Highlight selected rows and scroll the last-selected one into view **once per selection change** (never on a data refresh)
- Sort on any column (header click; missing values last in both directions), search callsign/hex/squawk, filter per column (text contains, numeric min–max). These narrow the table only, never the map
- **Per-track eye toggle**: When `onToggleMapVisibility` provided, render eye icon per row. Hidden tracks show closed-eye + `opacity-40` dimming
- **Group eye toggle**: When `onToggleGroupVisibility` provided, render eye icon on section headers. Icon state is **derived**: all hex_idents in section hidden → eye-closed, otherwise → eye-open
- **Selection-aware eye toggle**: Clicking eye on a multi-selected track toggles all selected tracks within that section. Single-selected or unselected tracks toggle individually

**Row Sections**:
1. **Active/Analysis rows** — standard rendering, selected highlight: `bg-blue-900/40`; × remove button when `onRemoveTrack` provided
2. **History divider** — uppercase label with count (e.g., "HISTORY (12)"), collapsible, group eye toggle
3. **History rows** — dimmed via `opacity-40`, selected highlight: `bg-blue-900/40`
4. **DB History divider** — uppercase label with count (e.g., "DB HISTORY (3)"), collapsible, group eye toggle
5. **DB History rows** — dimmed via `opacity-60`, cyan text tint, selected highlight: `bg-cyan-900/40`
6. **Imported divider** — uppercase label with count (e.g., "IMPORTED (5)"), collapsible, group eye toggle
7. **Imported rows** — dimmed via `opacity-60`, indigo text tint, selected highlight: `bg-indigo-900/40`

**Styling**:
- Dark background (`bg-slate-900`)
- Fixed header with `sticky top-0`
- Overflow scrolling for table body
- Selected row: `bg-blue-900/40` (active/history) or `bg-cyan-900/40` (DB History) or `bg-indigo-900/40` (imported) + `cursor-pointer` when clickable
- Hidden-from-map row: `opacity-40` with closed-eye icon

**File**: `src/components/AircraftTable.tsx`

---

#### 5. **ConnectionStatus** (`src/components/ConnectionStatus.tsx`)

**Purpose**: Connection status indicator badges

**Props**:
- `label: string`: Display label ("Socket", "Pulsar")
- `status: ConnectionStatus`: Current status enum

**Responsibilities**:
- Render color-coded badge based on status
- Display status text and error messages

**Status Colors**:
- `Disconnected`: Gray (`bg-gray-500`) — not running / intentionally off
- `Connecting`: Yellow pulsing (`bg-yellow-500 animate-pulse`) — establishing connection
- `Connected`: Green (`bg-green-500`) — receiving messages normally
- `Degraded`: Orange pulsing (`bg-orange-500 animate-pulse`) — no messages for `read_timeout + 10s`
- `ConnectionLost`: Red (`bg-red-500`) — no messages for `read_timeout + 30s`
- `Error`: Red (`bg-red-500`) — unexpected error

**File**: `src/components/ConnectionStatus.tsx`

---

#### 6. **Filters** (`src/components/Filters.tsx`)

**Purpose**: Filter panel in left sidebar

**Props**:
- `filters: Filters`: Current filter state
- `onChange: (filters: Filters) => void`: Update callback
- `trackCount: number`: Number of active tracks matching filters
- `showHistory: boolean`: Whether history display is enabled
- `onToggleHistory: () => void`: Toggle history visibility
- `historyCount: number`: Total number of history tracks matching filters

**Responsibilities**:
- Callsign search input, with a `.*` toggle for regex mode (`Filters.callsignRegex`)
- Altitude range sliders (0-50,000 ft)
- Speed range sliders (0-600 kts)
- Active track count display
- History toggle checkbox with count (e.g., "Show history (12 past)")

**Callsign search modes** (`src/lib/callsign-match.ts`, shared with the
`searchLiveFlights` and `setFilters` chat tools):

| Mode | Input | Matches when |
|------|-------|--------------|
| Substring (default) | `AFR, 3c6` — comma-separated tokens | any token is a case-insensitive substring of the callsign or hex ident |
| Regex (`.*` pressed) | `^(AFR\|BAW)\d{3,4}$` — ONE pattern | the case-insensitive `RegExp` matches the (trimmed) callsign or the hex ident |

- In regex mode the comma is part of the pattern (`{3,4}`). Use `|` for alternatives.
- An **invalid pattern does not filter**. The input turns red and the error is shown,
  but the map keeps every aircraft. A half-typed `AFR(` would otherwise blank the map
  on every keystroke. The chat tools do the opposite and return
  `{ error: "Invalid regular expression…" }`, and `setFilters` then leaves the
  filters unchanged, so the model can correct itself instead of silently applying
  a filter that does nothing.
- The compiled matcher is cached for the last query. `matchesFilters` runs per
  track on every ~500 ms batch, so the pattern is not recompiled per aircraft.
- No `g`/`y` flags: they make `RegExp.test` stateful through `lastIndex`.

**Saved regex filters** (`src/lib/saved-filters.ts`, `src/components/SavedFilters.tsx`):
a *Saved filters…* picker under the input. Each entry has a name, a regex and an
optional description.

- Choosing an entry sets `callsign = pattern` and `callsignRegex = true`. Choosing
  the placeholder clears the query.
- **Save…** stores the current regex. It needs regex mode and a valid, non-empty
  pattern. Saving under an existing name updates that entry.
- **Delete** removes one of your filters. It takes two clicks; there is no
  `window.confirm` in the webview.
- **The selection is derived, not stored**: the picker shows the entry whose pattern
  equals the query. Editing the text drops the selection instead of leaving a stale one.
- **Built-ins live in code**, not in storage. They cannot be deleted or edited, a fix
  to one reaches every install, and their names are reserved. Two ship by default:
  - *Military — hex ranges (NATO/EU)*: ICAO address blocks (FR 3AA–3BF, UK 43C,
    DE 3F, NL 480, BE 44F, CH 4B7, US AD8–AF3, CA C2…). Spain and Italy cannot be
    isolated, because their military codes are scattered inside civil ranges.
  - *Military — callsigns (NATO/EU)*: callsign prefixes (CTM, FAF, RCH, NATO,
    ASCOT, GAF, MMF…).
- **Combined filters** — a saved filter can be a combination of other saved filters
  instead of a regex. It is built with **Combine…**, and **Edit…** modifies one of yours.
  - Operators: `OR` (any term), `AND` (every term) and `XOR` (exactly one term,
    not parity). Each term can be negated with `NOT`; a single `NOT` term is a
    plain negation.
  - Terms are **references** (`{ ref: id, not? }`), not copies. Fixing a source,
    including a built-in, updates every combination that uses it. A filter still
    used by a combination cannot be deleted.
  - Nesting is allowed. `combinedMatcher` reports cycles, missing sources and
    invalid regexes, and validation refuses to save a combination that has one.
  - Why not a single regex? The regex is tested on the callsign and the hex
    separately, so `OR` would fit in one pattern. `AND`, `XOR` and `NOT` across the
    two fields would not. A combination is therefore evaluated per aircraft, and
    the selection is held by id in `Filters.savedFilterId` (the query text is
    emptied).
  - `page.tsx` resolves the id against the current saved filters
    (`resolveFilters`, which attaches `Filters.combinedMatcher`, a runtime-only
    field) before `useAircraftTracks`. An edited source therefore applies at
    once. Typing a query or toggling `.*` replaces the combination.
  - Built-in *Military — hex or callsign (NATO/EU)* = hex-ranges `OR` callsigns.
- User filters are stored in localStorage under `adsb-saved-filters`.
  `sanitizeSavedFilters` drops malformed entries and anything posing as a built-in.
- Chat: `setFilters` and `searchLiveFlights` take `savedFilter: <name>`
  (case-insensitive).
  - An unknown name returns `{ error, available: [names] }`.
  - Passing both `savedFilter` and `callsign` is refused.
  - The agent context lists names and descriptions only; the patterns stay in the
    app. Combinations also carry their expression (`combines: "A AND NOT B"`).
  - A combined name: `setFilters` selects it by id, `searchLiveFlights` evaluates
    it, and an unresolvable combination is refused.

**Design Note**: The `historyCount` always reflects filtered history size regardless of
the `showHistory` toggle state. This lets users see how many past tracks are available
before deciding to enable the display.

**Styling**:
- Dark sidebar (`bg-slate-900`)
- Compact form inputs
- Live filter count display

**File**: `src/components/Filters.tsx`

---

#### 7. **Map** (`src/components/Map.tsx`)

**Purpose**: The map's props (`MapProps`) and its loader.

- `dynamic()` with `{ ssr: false }` loads `MapGlInner`: MapLibre needs `window`,
  `document` and WebGL, so the map never renders on the server. A "Loading map..."
  placeholder shows until its chunk arrives.
- `MapProps` is the whole contract between `page.tsx` and the map: tracks and
  history, theme, trajectory style, selection, every layer's data and settings,
  the picker, and the callbacks (selection, track and map menus, seamark cells,
  fly-to). `OtherReceiver` and `TrackMenuOpener` are defined here too.

**File**: `src/components/Map.tsx`

---

#### 8. **MapGlInner** (`src/components/map-gl/MapGlInner.tsx`)

**Purpose**: The map: MapLibre GL 6 with deck.gl 9 **interleaved**, so deck.gl's
layers are drawn inside MapLibre's render pass and share its depth buffer. The
camera can pitch (up to 85°) and rotate, and data is drawn at its real altitude.
It replaced the Leaflet map (`MapInner.tsx`) in phase 2 of
[MAP_ENGINES.md](MAP_ENGINES.md); see *Why MapLibre* below for the measurements
behind the switch.

**Split: MapLibre owns the ground, deck.gl owns the data, both declarative.**

| | MapLibre (style) | deck.gl (layers) |
|---|---|---|
| Owns | the **ground**: base map, `hillshade` relief from Terrarium elevation, EMODnet depth, OpenSeaMap seamarks, radar frames, `fill-extrusion` buildings. What will drape over terrain in phase 3 | **everything that comes from React state**: dots, tracks, aircraft, labels, H3 density, airspaces, METARs, events, rejected positions, receivers, range lines, flight path, simulated routes, OpenSky, wind barbs and particles, the picker's rubber band |
| Described by | `buildStyle(settings)` (`src/lib/map-gl/style.ts`, pure), applied with `map.setStyle(style, { diff: true })`. Ids stay stable across settings so the diff patches rather than rebuilds | one pure builder per feature in `src/lib/map-gl/layers/`, assembled in a `useMemo`, applied with `overlay.setProps({ layers })` |
| Picking | none: the ground is not interactive | one `deck.pickObject`, whose priority is the draw order |

`MapGlInner` is the thin glue between them: it creates the map (`maxPitch: 85`;
MapLibre's default 60 silently clamps camera placement), calls `exposeTransform`
(below), creates one `MapboxOverlay({ interleaved: true })` and relays pointer
events. Everything the map *decides* lives in pure, tested modules under
`src/lib/map-gl/`; the glue itself is not unit-tested.

**Draw order** (bottom to top). Ground, in the style: base map, relief, sea
depth, radar, seamarks, buildings. Then deck.gl: airspaces, METARs, density (all three on
the ground), wind particles, track legs (tilted map only), track paths (history, DB History, imported, live),
simulated routes, flight path, receivers, the four dot sets, events, rejected
positions, OpenSky, wind barbs, range lines, aircraft, labels, and the picker's
band on top. Selected items are drawn last within their layer.

**Altitude.**
- Each layer's `modelMatrix` scales z by `altitudeFactor(pitch, exaggeration)`
  (`src/lib/map-gl/altitude.ts`). A flat map draws everything at z = 0, so it
  matches the ground exactly (a perspective camera would otherwise push a point
  at altitude ~45 px outward at the screen edge). Height grows with the pitch
  and is full at 30°. Changing the factor re-uploads no buffer.
- **Altitude exaggeration** (×1–×10, default ×5) is in Map Layers → 3D view:
  at true scale an airliner sits 11 km above a map tens of km wide.
- Ground layers (density, airspaces, METARs, areas) use
  `depthCompare: "always"` and write no depth (`GROUND_PARAMETERS`,
  `layers/ground.ts`), so they never fight the ground.
- **Track legs** (`layers/legs.ts`, `LegLayerBuilder`) tie a track in the air
  to the ground on a tilted map. They hang under each live aircraft's current
  position and under every point of the selected tracks, in every set and in
  **both** trajectory styles (`legSets` is `dotSets` without the style gate).
  They never hang under the whole history, because 200k legs is clutter.
  Map Layers → 3D view (`TrackLegsControl`, `useTrackLegs`, local storage key
  `adsb-map-track-legs`, normalised by `normalizeTrackLegs`) has three settings:
  - **on/off**
  - **opacity**: 5–100 %, default 30 %. At full colour the legs hid the map.
    It is the layer's `opacity` prop, not baked into the colours, so dragging
    the slider reuses the same buffers and uploads nothing.
  - **style**:
    - *lines to ground*: a 1 px `LineLayer`.
    - *ground markers*: a 3 px flat `ScatterplotLayer` at z = 0,
      `billboard: false`, with the ground depth parameters. It draws the
      track's shadow.
  - **ground track** (off by default): a 1.5 px `PathLayer` at z = 0 that
    links each *selected* track's ground points, drawn under its legs, in
    either style. It never links the live heads, because those are single
    points from different aircraft. `DotBuffers.starts` serves directly as
    deck.gl's `startIndices`, with per-vertex colours.
  - **color**: *by altitude* (each point's own colour, the default) or *grey*,
    one `LEG_SHADE` colour for the map theme: slate-300 on the dark map and
    slate-600 on the light map. It applies to legs, markers and the ground
    track. Grey mode leaves the colour attribute out of the layer's binary data
    so a constant accessor applies. The positions are shared between modes, so
    switching repacks nothing.
  - **Legs for OpenSky positions** (off by default): `openSkyLegSets` adds
    OpenSky's positions as one more source:
    - heads under every OpenSky aircraft
    - a curtain, and the ground track when that is on, under the selected
      OpenSky flights: live OpenSky tracks (matched by key or HEX, as the
      OpenSky layers do), backfills and history flights. Backfills and history
      flights become waypoint tracks with keys of their own.
  The builder takes generic `LegSet`s (`curtain` and `heads` track lists); the
  receiver's come from `legSetsOf(dotSets, selected)`, memoized in the map.
  Legs pack with `minPoints: 1`: an aircraft seen once has no trail, but it has
  a position to hang a leg from.
  Legs are not pickable, so hovering one never reads as its dot.
- Aircraft, dots, lines and barbs **face the camera** (`billboard: true`): laid
  flat, a tilted map squashed them by cos(pitch). An icon's angle is its heading
  *as seen on screen*, `screenHeading(h, bearing, pitch)`.

**Layer builders** (`src/lib/map-gl/layers/`, each with tests of ids, data,
accessors, `updateTriggers` and order): `tracks` (PathLayer; DB History cyan,
imported indigo and dashed), `aircraft` (IconLayer from a canvas atlas: fill,
outline, OpenSky's dashed hollow cell; a ring for the selection), `labels`
(`layoutLabels` unchanged, projected with deck.gl's `WebMercatorViewport` and z;
TextLayer + leader sprites), `density` (PolygonLayer of `computeH3Density`'s
hexagons), `airspaces`, `metars`, `events`, `rejected`, `receivers`,
`range-lines` (great-circle arc up to the aircraft, distance chip),
`flight-path`, `sim-routes`, `opensky` (areas with a 📌 badge, backfills,
histories, gaps, trails, connectors, points, hollow aircraft) and `weather`
(barbs from `windBarbSvg` glyphs; particles, below). The dots reuse
`buildDotBuffers` / `updateDotChunks` (`src/lib/deck-dot-layers.ts`) with z
added: binary attributes, rebuilt only for the newest points each flush, plus a
`-selected` layer per set. Dashes use `PathStyleExtension`.

**Pointer** (`src/lib/map-gl/pointer.ts`, pure):
- **Hover**: one `MapTooltip` (DOM, under the pointer) whose content comes from
  the existing formatters (`dotTooltipHtml`, `trackTooltipHtml`, ...). A datum
  may carry its own `tooltip`, precomputed or as a lazy getter. Airspaces and
  METARs list everything under the cursor in the bottom-left box
  (`airspacesAt`, `nearestMetar`); seamarks use `nearestSeamark`.
- **Click** selects whatever `trackKeyOfPick` finds (aircraft, `tracks-*`,
  `opensky-*`); a click on nothing deselects.
- **Menus** open on a secondary press *released in place* (`isClick`, 4 px):
  the track menu over a track, else the map menu (*What's here?*). On a Mac a
  Ctrl + click is a left press with `ctrlKey`, which MapLibre also uses to rotate,
  so `isSecondaryPress` accepts it and the Ctrl + left `click` does not select.
- **Picker** (`picker.ts`): a point on one click, an area from two corners with
  an amber rubber band on the ground; Escape cancels; no selection or map menu
  while picking.

**Wind particles.** A binary `LineLayer` rewritten every animation frame, outside
React state, at the altitude of the chosen pressure level. `wind-particles.ts`
keeps the simulation. Each particle keeps its last 16 positions (`WindTrails`),
fading by 0.92 a segment, in map coordinates, so trails move with the map.
Particles are seeded at random screen pixels unprojected onto the level's plane
(`screenSpawner`, `unprojector`): spread evenly over the visible ground, they were
sparse on a tilted map. Two deck.gl traps, both pinned by tests:
- deck.gl applies props at its next render and skips uploading an array it
  already holds. Each frame therefore hands it **new exact-length views**
  (`subarray`); reused or merely alternating arrays flashed stray lines whenever
  a pan dropped frames.
- A new particle set (the view moved) resets the trails (`WindTrails` keys its
  history on the set's identity), or each re-seeded particle drew a line from its
  predecessor.

**Zoom units.** MapLibre's zoom (512 px tiles) is Leaflet's minus 1.
`src/lib/map-gl/zoom.ts` (`toAppZoom` / `fromAppZoom`) keeps every zoom the map
hands to the app in the old units: H3 resolution, seamark cells, the agent's
`panMapTo`, *Center on antenna* at 8. No threshold changed.

**Tiles and credits.** Base map tiles go through the `cached://` protocol
(`src/lib/tile-cache/protocol.ts`, see [Map Tile Cache](#map-tile-cache)); relief
(Terrarium), sea and seamark tiles are fetched directly, through the HTTP cache only. deck.gl data has no style source, so its
credits (OpenAIP, METAR, weather) ride on empty GeoJSON sources that `buildStyle`
adds for the attribution control.

**Runtime requirements.**
- **Hardware WebGL2.** `gpu.ts` reads the renderer; a software one (SwiftShader,
  llvmpipe) is reported in the status bar, because it redraws the whole scene
  at about 2 s a frame during gestures.
- **`exposeTransform`** (`maplibre-compat.ts`): deck.gl 9.4.1 reads
  `map.transform`, which MapLibre 6 moved to `map._camera.transform`. The shim
  re-exposes it; the canary test `deck-compat-canary.test.ts` fails when deck.gl
  stops needing it.
- **The worker** is emitted by webpack from
  `new URL("maplibre-gl/dist/maplibre-gl-worker.mjs", import.meta.url)`
  (`worker.ts`), for dev, named stacks and `next build` alike.

**Why MapLibre: the measurements that confirmed the switch.** The same app, the
same seeded traffic through the real pipeline (`make up-load`, debug build), on
both engines (2026-12-08; details in MAP_ENGINES.md → *Phase 2 results*):

| L1, 2000 aircraft, 10 min | Leaflet | MapLibre |
|---|---:|---:|
| fps, median | 41 | **60** |
| fps, worst 5 % | 21 | **52** |
| frame p95 | 88 ms | **22 ms** |
| frames over 50 ms | 2,321 | **67** |

| L3 ramp: fps median / worst 5 % | Leaflet | MapLibre |
|---|---|---|
| 1000 aircraft | 53 / 52 | 60 / 60 |
| 2000 aircraft | 43 / 17 | 60 / 59 |
| 4000 aircraft (15–20 s) | 1 / 1 | 59 / 59 |

Leaflet slowed down as trails grew (44 to 22 fps over the L1 run, 0.5 to 2.3 M
trail points); MapLibre held 60 fps throughout while holding more points. What
still fails the load criteria (DuckDB persist time in a debug build) is not the
map. Earlier synthetic measurements, flat and pitched, are in MAP_ENGINES.md and
MAP_BENCH.md.

**Base map tiles** (`src/lib/basemap.ts`, `tileConfig`):
- Light theme: `https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png`
- Dark theme, CARTO key configured: `https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png?key=<key>` (CARTO Dark Matter, max zoom 20)
- Dark theme, no key: `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}` (Esri Dark Gray Canvas, keyless, max zoom 16; note `{y}/{x}`)

Since 2026-09-25 CARTO serves raster tiles only with a key; a keyless request
renders an "API KEY REQUIRED" tile instead of the map. Keys are free
(carto.com/basemaps/apikey, 5M tiles/month non-commercial). The key comes from
`NEXT_PUBLIC_CARTO_API_KEY`, which `scripts/stack.sh` sets from
`[desktop] carto_api_key` in `adsb-stack.toml` (or put it in the desktop's
gitignored `.env.local`). Next inlines it at dev-server start / `next build`, so
changing it means restarting the desktop. CARTO's vector styles are keyless for
now, but CARTO has said that may change; the map still uses raster base maps
(vector tiles are phase 4, as PMTiles).

`TileConfig.provider` (`osm`, `esri-dark`, `carto-dark`) is the cache's key
prefix, so a rotated CARTO key keeps its tiles.

**Files**: `src/components/map-gl/MapGlInner.tsx`, `src/components/map-gl/MapTooltip.tsx`,
`src/lib/map-gl/` (`style`, `altitude`, `pointer`, `picker`, `viewport`,
`screen-heading`, `zoom`, `tooltip`, `gpu`, `maplibre-compat`, `worker`),
`src/lib/map-gl/layers/`, `src/lib/deck-dot-layers.ts`, `src/lib/basemap.ts`

---

#### 9. **MapTileToggle** (`src/components/MapTileToggle.tsx`)

**Purpose**: Button to toggle map theme (light/dark)

**Props**: `onToggle: () => void`

**Responsibilities**:
- Render floating button in top-right corner of map
- Display sun/moon icon based on current theme
- Call `onToggle` callback on click

**File**: `src/components/MapTileToggle.tsx`

---

#### 10. **MetricsBar** (`src/components/MetricsBar.tsx`)

**Purpose**: Footer bar displaying performance metrics

**Props**: `metrics: MetricsWithRates`

**Responsibilities**:
- Display metrics in compact horizontal layout
- Show: Messages sent, errors, throughput, elapsed time
- Update in real-time (polled every 1 second)

**Metrics Displayed**:
- **Messages Sent**: Total messages forwarded to backends
- **Errors**: Total errors encountered
- **hits/s**: every line received, parsed or not: MSG, SEL/ID/AIR/STA/CLK, heartbeats, garbage (windowed rate from `lines_received`)
- **msgs/s**: MSG messages used to update aircraft information, MSG1–7 (windowed rate from `messages_parsed`)
- **pos/s**: the merged messages that carry a lat/lon (windowed rate from `positions_parsed`)
- The three are nested, so hits/s ≥ msgs/s ≥ pos/s. All three are counted by the shared
  `IngestPipeline`, never by the socket client, so they work for MQTT sources (whose base
  `Metrics` is a zeroed handle) as well as socket sources
- **Elapsed Time**: Time since feed started
- **Bytes Sent/Received**: Network traffic stats

**File**: `src/components/MetricsBar.tsx`

---

#### 11. **ResizeHandle** (`src/components/ResizeHandle.tsx`)

**Purpose**: Draggable divider between map and table

**Props**:
- `onResize: (deltaY: number) => void`: Called during drag
- `onResizeEnd: () => void`: Called when drag ends

**Responsibilities**:
- Render horizontal divider with hover effect
- Capture mouse down and track drag events
- Emit `deltaY` (change in Y position) to parent

**Styling**:
- Thin horizontal line (`h-1`)
- Hover cursor: `cursor-row-resize`
- Visual feedback on hover/drag

**File**: `src/components/ResizeHandle.tsx`

---

#### 12. **LeftPanel** (`src/components/LeftPanel.tsx`)

**Purpose**: Collapsible resizable left sidebar that wraps the `FiltersPanel`

**Props**:
- `isOpen: boolean`: Expanded or collapsed
- `width: number`: Panel width in px (clamped 180–400, persisted)
- `onToggle: () => void`: Toggle expanded/collapsed
- `onWidthChange: (w: number) => void`: Called during drag resize
- Plus all `FiltersPanel` props: `filters`, `onChange`, `trackCount`, `showHistory`, `onToggleHistory`, `historyCount`, `showDensity`, `onToggleDensity`, `densityMetric`, `onDensityMetricChange`, `liveColorMode`, `onLiveColorModeChange`, `historyColorMode`, `onHistoryColorModeChange`, `importedCount`, `showImported`, `onToggleImported`, `onClearImported`, `includeImportedInDensity`, `onToggleIncludeImportedInDensity` (note: `onImportTracks` removed — DB History browsing moved to `DBHistoryPanel`)

**Two States**:
1. **Collapsed** — 32px strip with `>>` button ("Show filters panel")
2. **Expanded** — full-width panel with `<<` button ("Hide filters panel") and `FiltersPanel` content

**Resize Behavior**:
- Right edge: 1px `col-resize` draggable strip (tracks `clientX` delta; moving right = expanding)
- Width clamped: min 180px, max 400px
- Width state is owned by parent (`onWidthChange` callback), same pattern as `AircraftDetailsPanel`

**Design Note**: The `LeftPanel` is the left-side mirror of `AircraftDetailsPanel`. Both use the same collapsed-strip + expanded-panel + drag-resize architecture. The key difference: `LeftPanel` is always rendered (no "hidden" state), while `AircraftDetailsPanel` is conditionally mounted based on selection. The sidebar toggle in the header bar also controls `isOpen`.

**File**: `src/components/LeftPanel.tsx`

---

#### 13. **AltitudeLegend** (`src/components/AltitudeLegend.tsx`)

**Purpose**: Floating altitude-to-color gradient bar overlaid on the map

**Responsibilities**:
- Render a vertical 3×120px gradient bar using `ALTITUDE_SCALE_STOPS` from `colors.ts`
- Display three labels: `50k` (top), `25k` (middle), `0` (bottom) with `ft` unit
- Position in top-right of map with `z-[1000]` and `pointer-events-none`

**Dependencies**: Uses `ALTITUDE_SCALE_STOPS` (named export from `colors.ts`) — an array of `[normalizedPosition, cssColor]` pairs used to build the CSS `linear-gradient`.

**File**: `src/components/AltitudeLegend.tsx`

---

#### 14. **AircraftDetailsPanel** (`src/components/AircraftDetailsPanel.tsx`)

**Purpose**: Collapsible right panel showing full details for the currently selected aircraft

**Props**:
- `track: AircraftTrack | null`: Selected track; returns `null` (renders nothing) when absent
- `isOpen: boolean`: Whether the panel is expanded or collapsed to a 32px strip
- `width: number`: Panel width in px (clamped 200–720, persisted)
- `onToggle: () => void`: Called when fold/unfold button is clicked
- `onWidthChange: (w: number) => void`: Called during drag resize
- `isImported?: boolean`: When `true`, displays an indigo `IMPORTED` badge in the header (defaults to `false`)
- `isDbHistory?: boolean`: When `true`, displays a cyan `DB HISTORY` badge in the header (defaults to `false`)
- `isLive?: boolean`: A live selection (`isLiveSelection` in `page.tsx`): its Messages table streams. Otherwise it lists what was recorded (defaults to `false`)

**Three States**:
1. **Hidden** — `track === null`: renders nothing; map fills full width
2. **Collapsed** — `isOpen === false`: 32px strip with `>>` button (title "Unfold panel")
3. **Expanded** — `isOpen === true`: full-width panel with content and `<<` button (title "Fold panel")

**Content Sections** (expanded state). The header and identity are always shown. Everything below them sits in a foldable `DetailsSection` (`src/components/DetailsSection.tsx`): a header button with `aria-expanded`, and a body that is **not rendered** while folded. Fold state is one map under the localStorage key `adsb-details-sections` (`useDetailsSections`). It is remembered across selections and restarts. Every section starts open except **Messages**.
1. **Header**: "Aircraft Details" label + optional `IMPORTED` badge (indigo, shown when `isImported === true`) + optional `DB HISTORY` badge (cyan, shown when `isDbHistory === true`) + fold button `<<`
2. **Identity**: ICAO hex (monospace, prominent), callsign (or "—")
3. **Flight infos** (when `flightInfo`): `FlightInfoSection`. It is plain content; the section is its region.
4. **OpenSky** (when `openSky` or `openSkyHistory`): `OpenSkyGapSection` and `OpenSkyHistorySection`
5. **Location & movement**:
   - **Altitude / Speed / Heading**: altitude ft, ground_speed kts, track °, on-ground badge
      - **Distance** from the receiver to the latest position, great-circle (`receiverDistanceNm` → `haversineDistanceNm`), shown as `km / NM` (1 NM = 1.852 km; one decimal below 100, whole above) by `formatDistance` in `lib/aircraft-details.ts`. It comes from the configured receiver location (`receiverLocation` prop), regardless of the *Show receiver* toggle, and applies to live, imported and DB-history selections alike. The row is omitted when no receiver is configured, and shows `—` for a track with no position yet.
      - **Azimuth**: initial great-circle bearing from the receiver, degrees true (`receiverAzimuthDeg`). It shows `—` exactly overhead, where no bearing exists.
      - **Elevation**: angle above the receiver's local horizon, degrees, negative below it (`receiverElevationDeg`). It is geometric on the same sphere as the distance, so curvature is included (an aircraft at ground level 100 km away reads −0.45°) and refraction is not. Aircraft altitude and `receiver_altitude` are both **feet** (null receiver altitude = sea level). It shows `—` without an aircraft altitude.
      - All three rows are omitted when no receiver location is configured.
   - **Vertical Tendency**: arrow icon (▲ green / ▼ red / → slate) + formatted rate; SVG sparkline with axes:
      - **Y-axis**: min/max altitude labels (`data-testid="sparkline-alt-min/max"`)
      - **SVG** (120×40 viewBox): `<polyline>` coloured by tendency
      - **X-axis**: `formatTrackTime(first_seen, resolvedTzName)` and `formatTrackTime(last_seen, resolvedTzName)` — timezone from `useDisplayTz().resolvedTzName` (`data-testid="sparkline-time-start/end"`)
   - **Wind** at the aircraft, when a weather snapshot covers it
6. **Squawk**: 4-digit code (or "—") + special label badge (7700=EMERGENCY, 7600=RADIO FAILURE, 7500=HIJACK). Folded, the header still shows the badge (or the code).
7. **Messages**: the track's own count and last seen, then every message about this aircraft in a `DataGrid` (`AircraftMessagesTable`, columns in `components/aircraft-messages/columns.tsx`): the receiver's SBS-1 lines and OpenSky's state vectors. Columns: time to the ms in the display zone, **Source** (Receiver / OpenSky, a select filter), **Type**: `MSG1`–`MSG8` (colour and description from `MESSAGE_TYPES`), or `OpenSky` for a state vector, which has no SBS-1 type, so the Type filter can take OpenSky rows in or out with the message types. Every Type value is a string: the grid compares values as numbers unless both are strings, so a number beside "OpenSky" would sort as NaN, alt, GS, track, lat/lon, VR, squawk, callsign, ground, and the raw line, which is hidden by default (`GridColumn.defaultHidden`). Newest first. Folded, the header shows the count. Scrolled to the top (or, sorted oldest first, the bottom) it follows incoming rows; scrolled anywhere else it holds the rows being read (DataGrid → Follow mode).
   - **Source** (`useAircraftMessages`): the recorded lines (`get_raw_messages`, i.e. `raw_messages`, present only where REC raw was on) from `first_seen`, to now for a live selection or to `last_seen` otherwise. A live selection then gets each flush's new lines from **`adsb:raw-messages`** (~2/s), recorded or not.
   - **Streaming only while open.** The list is mounted only inside the open section. While mounted for a live selection it holds the backend's single raw watch (`set_raw_watch(hex)`) and releases it (`null`) on fold, deselection or unmount. A folded section costs nothing.
   - **The track's count is not the table's.** A live track's `message_count` is the MSG1–7 lines merged into it since this session first saw it ("Merged messages"). A recorded track's is its stored positions ("Recorded positions": `arrowToTracks` sets it to the flight's row count, at most one per 500 ms flush, each merged from several lines). The table lists every raw line, MSG8 included, so it lists several times more. Both are labelled, and the table header counts what it lists per source ("4,331 receiver lines · 83 OpenSky states") under the window it covers: "Flight HH:MM:SS – HH:MM:SS" for a recorded track (one `flight_id` segment), "Since HH:MM:SS" for a live one.
   - **OpenSky rows**: the aircraft's recorded states (`get_opensky_aircraft_states` → `opensky_states`, at their position time), then, for a live selection, this aircraft's states in each `adsb:opensky` poll. **Every poll that reported the aircraft counts**, whatever triggered it: followed, gap filling or a drawn area, from any desktop or stack (the recorder keeps every poll on the bus). A state's `matched` still says why it was polled (Raw column). A followed-polls-only filter was tried and dropped: the table is the flight's information, and an area poll over an airfield is as much about the aircraft as a follow. An unreadable OpenSky store is not an error (OpenSky may never have been recorded). An OpenSky row's identity is its position time alone (`messageKey`): OpenSky repeats a frozen position across polls, and the stored and polled copies of one state differ in their fields. Its Raw cell is the state vector as JSON.
   - Rows are joined by `mergeMessages` (`lib/aircraft-messages.ts`): deduplicated on time + line (backfill and stream overlap), time-ordered, with no cap: the table lists every message of the flight (the table is virtualized, so the row count costs no DOM; neither the frontend nor `get_raw_messages` truncates, which once kept 5,000 newest rows on top of a backend `LIMIT 10000` that kept the oldest). A simulated aircraft has no messages and shows a note instead.

**Resize Behavior**:
- Left edge: 1px `col-resize` draggable strip (tracks `clientX` delta; moving left = expanding)
- Width clamped: min 200px, max 720px (room for the Messages table)
- Owned internally by `ExpandedPanel` sub-component (compare: `ResizeHandle` delegates `deltaY` to parent)

**Pure Utilities** (`src/lib/aircraft-details.ts`):
- `verticalTendency(vr)`: threshold ±200 ft/min; null → "level"
- `formatVerticalRate(vr)`: "+2,400 ft/min", "—", "±0 ft/min"
- `altitudeHistory(positions)`: extract non-null altitudes from position array
- `altitudeRange(altitudes)`: `{ min, max } | null`
- `formatTrackTime(ms)`: local "HH:MM:SS" string for sparkline axis labels
- `altitudeSparklinePoints(altitudes, width, height)`: SVG `points` string; flat data → `height/2`

**File**: `src/components/AircraftDetailsPanel.tsx`

---

### Custom Hooks

#### 1. **useAircraftTracks** (`src/hooks/useAircraftTracks.ts`)

**Purpose**: Consume filtered aircraft data from the global `AircraftTrackingProvider`

**Parameters**: `filters: Filters`

**Returns**: `{ tracks, history, imported, dbHistory, importTracks, clearImported, loadDbHistoryTracks, clearDbHistory }`

**Responsibilities**:
- Read raw track, history, imported, and dbHistory Maps from `AircraftTrackingContext`
- Apply callsign/altitude/speed filters to active and history tracks
- Apply optional filter to imported tracks (when `includeImportedInFilter` is set)
- Return dbHistory unfiltered (controlled by the DB History panel, not live filters)
- Expose `loadDbHistoryTracks` and `clearDbHistory` for the DB History panel

**Implementation**:
```typescript
export function useAircraftTracks(filters: Filters) {
  const {
    tracks: tracksMap, history: historyMap, imported: importedMap, dbHistory: dbHistoryMap,
    version, importTracks, clearImported, loadDbHistoryTracks, clearDbHistory,
  } = useAircraftTrackingContext();

  const tracks = useMemo(() => Array.from(tracksMap.values()).filter(t => matchesFilters(t, filters)), [version, filters]);
  const history = useMemo(() => Array.from(historyMap.values()).filter(t => matchesFilters(t, filters)), [version, filters]);
  const imported = useMemo(() => { /* optional filter */ }, [version, filters]);
  const dbHistory = useMemo(() => Array.from(dbHistoryMap.values()), [version]); // NOT filtered

  return { tracks, history, imported, dbHistory, importTracks, clearImported, loadDbHistoryTracks, clearDbHistory };
}
```

**Design Change (v2)**: This hook was refactored from managing its own state to consuming
the global `AircraftTrackingProvider`. The provider handles all event listening, TTL expiry,
and data accumulation. This hook is now a **pure filter layer** that derives view-specific
arrays from global state.

**Benefits**:
- ✅ Data persists across page navigation (provider stays mounted in layout)
- ✅ No duplicate event listeners (single global listener vs. one per page mount)
- ✅ Continuous accumulation (data collection runs even when dashboard is not visible)
- ✅ Simpler hook logic (no event handling, just filtering)

**Filter extraction**: The `matchesFilters()` function is extracted as a module-level
pure function to keep the filtering logic testable and avoid duplication.

**See Also**: [Global Context Manager Pattern](#global-context-manager-pattern) for
detailed provider implementation and architecture.

**File**: `src/hooks/useAircraftTracks.ts`

---

#### 2. **useConnectionStatus** (`src/hooks/useConnectionStatus.ts`)

**Purpose**: Poll connection status from backend

**Returns**: `StatusResponse`

**Responsibilities**:
- Call `get_status()` command every 1 second
- Update state with latest status
- Handle errors gracefully

**Polling Logic**:
```typescript
useEffect(() => {
  const interval = setInterval(async () => {
    const status = await getStatus();
    setStatus(status);
  }, 1000);
  return () => clearInterval(interval);
}, []);
```

**File**: `src/hooks/useConnectionStatus.ts`

---

#### 3. **useLocalStorage** (`src/hooks/useLocalStorage.ts`)

**Purpose**: Persist UI preferences to browser localStorage

**Parameters**:
- `key: string`: Storage key
- `initialValue: T`: Default value

**Returns**: `[value: T, setValue: (value: T) => void]`

**Responsibilities**:
- Load value from localStorage on mount
- Save value to localStorage on change
- Provide React state interface

**Use Cases**:
- Map theme (`adsb-map-theme`)
- Table height (`adsb-table-height`)
- Details panel open state (`adsb-details-panel-open`)
- Details panel width (`adsb-details-panel-width`)

**File**: `src/hooks/useLocalStorage.ts`

---

#### 4. **useMetrics** (`src/hooks/useMetrics.ts`)

**Purpose**: Subscribe to metrics events and compute windowed rates

**Returns**: `MetricsWithRates` (extends `MetricsSnapshot` with `hits_per_sec`)

**Responsibilities**:
- Subscribe to `adsb:metrics` Tauri events (emitted every 1s by `relay_metrics`)
- Compute windowed throughput rates via `useWindowedRate`:
  - `hits_per_sec` (hits/s): windowed rate from `lines_received` (every line received)
  - `throughput_msg_per_sec` (msgs/s): windowed rate from `messages_parsed` (MSG lines merged into an aircraft)
  - `pos_per_sec` (pos/s): windowed rate from `positions_parsed` (merged lines with a lat/lon)
- Window size configurable via localStorage key `adsb-metrics-window-secs` (default 5s)

**File**: `src/hooks/useMetrics.ts`

---

#### 5. **useSimulatedTracks** (`src/hooks/useSimulatedTracks.ts`)

**Purpose**: Self-animating hook producing `AircraftTrack[]` from predefined flight routes for demo/trade-show use

**Parameters**: `enabled: boolean`

**Returns**: `AircraftTrack[]`

**Responsibilities**:
- Animate 20 simulated flights from `SIMULATED_FLIGHTS` in `simulation-data.ts`
- Tick every 2 seconds (`TICK_MS = 2000`), advance `PROGRESS_PER_TICK = 0.04` per tick (~50s per waypoint segment)
- Interpolate linearly between `[lat, lng]` waypoints with heading computed from `computeHeading()`
- Stagger starting positions: `segmentProgress = (i * 0.15) % 1` so aircraft are spread along their routes on first enable
- Cap position trail at 100 entries; clear trail on route loop to avoid teleport line back to waypoint 0
- Reset state and return empty array when `enabled` switches to `false`

**Exported Pure Helpers** (testable without React):
- `computeHeading(lat1, lng1, lat2, lng2): number` — equirectangular heading with `cos(midLat)` correction
- `interpolate(a, b, t): [number, number]` — linear interpolation between two `[lat, lng]` points

**File**: `src/hooks/useSimulatedTracks.ts`

---

#### 6. **useTauriEvent** (`src/hooks/useTauriEvent.ts`)

**Purpose**: Listen for Tauri events with TypeScript type safety

**Parameters**:
- `eventName: string`: Event name (e.g., "adsb:message")
- `handler: (payload: T) => void`: Callback function

**Returns**: `void`

**Responsibilities**:
- Register event listener on mount
- Unregister listener on unmount
- Provide type-safe payload handling

**Usage**:
```typescript
useTauriEvent<AircraftPosition[]>("adsb:message", (batch) => {
  // Handle batch
});
```

**File**: `src/hooks/useTauriEvent.ts`

---

### Utility Libraries

#### 1. **colors.ts** (`src/lib/colors.ts`)

**Purpose**: Map altitude to color for aircraft markers and trajectory dots

**Functions**:
- `altitudeToColor(altitude: number | null, theme = "dark"): string` — one scale per map theme (below). Returns `#888888` for null/undefined.
- `cachedAltitudeToColor(altitude: number | null, theme = "dark"): string` — Bounded `Map` cache per theme (max 512 entries, FIFO eviction) wrapping `altitudeToColor`. Used in hot paths (trajectory dots) to avoid recomputing the same `rgb(...)` string thousands of times per render cycle. Altitudes cluster around common flight levels, yielding ~98% cache hit rate.
- `clearColorCache(): void` — Resets the cache (exported for test isolation).
- `densityColor(normalized: number): { color: string; fillOpacity: number }` — Purple → yellow → red scale for H3 density hexagons. The map multiplies its fill and outline opacity by the user's density intensity (`lib/density-intensity.ts`, kept out of the layer module so the Filters panel does not import deck.gl).
- `altitudeScaleStops(theme)` — the scale's breakpoints (`{ altitude, color }`). `AltitudeLegend` takes its range from them and samples `altitudeToColor` every 1,000 ft for its gradient, placed by altitude: CSS blends stops in sRGB, which between two distant hues (green → magenta) runs through grey.

**Dark theme** (Jet colormap, linear over 0–50,000 ft):
- **0 ft**: Blue `rgb(0,0,255)`
- **12,500 ft**: Cyan `rgb(0,255,255)`
- **25,000 ft**: Green `rgb(0,255,0)`
- **37,500 ft**: Yellow `rgb(255,255,0)`
- **50,000 ft**: Red `rgb(255,0,0)`

**Light theme** (tar1090's `ColorByAlt`, the usual ADS-B colouring on OpenStreetMap):
- Hue is piecewise linear in altitude: 0 ft orange (20°), 2,000 → 32.5°, 4,000 → 43°, 6,000 yellow (54°), 8,000 → 72°, 9,000 → 85°, 11,000 green (140°), 40,000 magenta (300°), 51,000 red (360°). Six of the eight segments are below 11,000 ft, where the detail around a receiver is.
- Saturation 88 %, lightness from tar1090's hue → lightness table, which darkens yellows and greens.
- **Adapted here**: tar1090 outlines its markers in black, so its yellow–green–cyan band (2,000–23,000 ft) is only 1.5–2:1 against OSM land (`#f2efe9`). Our dots and lines have no outline, so lightness is lowered, hue and saturation kept, until the colour reaches 3:1 (WCAG's minimum for graphics). Blue, magenta and red already pass and are tar1090's own.
- The previous light scale (navy → indigo → crimson → orange → dark red) kept to a blue–red hue band; neighbouring bands were half as far apart in RGB, and 50,000 ft returned to the dark red of ~30,000 ft.

**null/undefined**: Gray `#888888` in both themes.

**Track table**: the Alt column follows the map's theme (`MapThemeContext` in `aircraft-table/columns.tsx`, context so the column definitions stay stable). The table stays dark in both themes, so light-scale colours go through `readableOn(…, "#0f172a", 4.5)`: lifted to text contrast, hue kept.

**File**: `src/lib/colors.ts`

---

#### 2. **commands.ts** (`src/lib/commands.ts`)

**Purpose**: Wrapper functions for Tauri commands

**Feed Control Functions**:
- `startFeed(): Promise<void>`: Start the feed client
- `stopFeed(): Promise<void>`: Stop the feed client
- `getStatus(): Promise<StatusResponse>`: Get connection status
- `getMetrics(): Promise<MetricsSnapshot>`: Get metrics snapshot
- `getConfig(): Promise<Config>`: Load configuration
- `saveConfig(config: Config): Promise<void>`: Save configuration
- `validateConfig(config: Config): Promise<void>`: Validate config

**Historical Query Functions (DuckDB)**:
- `queryBbox(query: BboxQuery): Promise<PositionRecord[]>`: Query positions in geographic bounds + time window
- `queryBboxArrow(query: BboxQuery): Promise<number[]>`: Same as above, returns Arrow IPC bytes
- `getTrajectory(query: TrajectoryQuery): Promise<PositionRecord[]>`: Full position history for a single aircraft
- `getTrajectoryBatchArrow(queries: [TrajectoryQuery, string][]): Promise<number[]>`: Batch trajectory query returning Arrow IPC bytes
- `getAircraftSummary(startMs?: number, endMs?: number): Promise<AircraftSummary[]>`: All aircraft seen with stats
- `getFlightSummary(query: FlightSummaryQuery): Promise<FlightSummary[]>`: Per-flight stats with segmentation
- `getFlightSummaryArrow(query: FlightSummaryQuery): Promise<number[]>`: Same as above, returns Arrow IPC bytes
- `getStorageStats(): Promise<StorageStats>`: Database row count, size, flight count, raw msg count, age
- `getTimeDistribution(query: TimeDistributionQuery): Promise<TimeDistributionBucket[]>`: Bucketed counts over a time range for analytics charts. The `metric` field selects positions (default), distinct aircraft, or raw messages
- `getRawMessages(query: RawMessageQuery): Promise<RawSbsRecord[]>`: Raw SBS-1 messages by hex_ident + time range
- `getRawMessagesArrow(query: RawMessageQuery): Promise<number[]>`: Same as above, returns Arrow IPC bytes

**Implementation**:
```typescript
import { invoke } from "@tauri-apps/api/core";

export async function startFeed(): Promise<void> {
  await invoke("start_feed");
}

export async function queryBbox(query: BboxQuery): Promise<PositionRecord[]> {
  return await invoke("query_bbox", { query });
}
```

**File**: `src/lib/commands.ts`

---

#### 3. **types.ts** (`src/lib/types.ts`)

**Purpose**: TypeScript type definitions (mirrors Rust types)

**Key Types**:
- `AircraftPosition`: Single SBS-1 message (from backend). Includes `message_count` (set by bridge before emission).
- `AircraftTrack`: Accumulated track state (frontend only). Key fields:
  - `message_count: number` — cumulative SBS-1 messages, pre-throttle
  - `first_seen: number` — ms epoch of first detection; set **once** when the track is created in `AircraftTrackingContext`, never updated by `mergePositionInto`
  - `last_seen: number` — ms epoch of most recent update
  - `positions: [lat, lng, altitude | null][]` — capped at 100 entries; times live beside it, not in the tuple
  - `position_times?: number[] | Float64Array` — ms epoch per position, index-aligned with `positions`: the SBS-1 *generated* time of the message that carried the fix (`AircraftPosition.position_time_ms`, NaN if absent — never the flush time) for live tracks, `timestamp_ms` for history and DB History, the file's `coordTimes` for imported GeoJSON, production time for demo flights, route start + `t_offset_s` for agent trajectories (`trailTimesUpTo`, aligned with `trailUpTo`); absent for a GeoJSON file without `coordTimes`. `appendPosition` writes it only while it is in step, so it is never started on a track that already has positions
- `MetricsSnapshot`: Performance metrics (flattened `DesktopMetrics` from Rust). Key fields:
  - `messages_received: number` — all TCP lines from socket (core library counter, includes heartbeats)
  - `lines_received: number` — every line delivered to the ingest pipeline, parsed or not (hits/s)
  - `messages_parsed: number` — MSG lines merged into an aircraft, MSG1–7 (msgs/s)
  - `positions_parsed: number` — merged lines carrying a lat/lon (pos/s)
  - `messages_sent: number` — messages forwarded to backends
  - `reconnection_attempts: number` — TCP reconnection count since start
- `ConnectionStatus`: Connection state union (`Disconnected | Connecting | Connected | Degraded | ConnectionLost | Error`)
- `StatusResponse`: Combined status response (socket + pulsar)
- `Config`: Client configuration (includes `socket_read_timeout_secs` used for watchdog thresholds)
- `Filters`: UI filter state
- **DuckDB historical query types** (mirror Rust structs from `adsb-data-engine`):
  - `PositionRecord`: Single stored position row (`hex_ident`, `callsign`, lat/lon, `altitude`, `ground_speed`, `track`, `vertical_rate`, `squawk`, `is_on_ground`, `timestamp_ms`)
  - `BboxQuery`: Geographic + time bounding box (`north`, `south`, `east`, `west`, optional `start_ms`/`end_ms`, `limit`)
  - `TrajectoryQuery`: Single aircraft query (`hex_ident`, optional `start_ms`/`end_ms`)
  - `AircraftSummary`: Per-aircraft statistics (`hex_ident`, `callsign`, `position_count`, `first_seen_ms`, `last_seen_ms`, `min_altitude`, `max_altitude`)
  - `FlightSummary`: Per-flight statistics with segmentation (`hex_ident`, `flight_num`, `flight_id`, `callsign`, `position_count`, `first_seen_ms`, `last_seen_ms`, `min_altitude`, `max_altitude`)
  - `FlightSummaryQuery`: Flight summary query params (`start_ms`, `end_ms`)
  - `StorageStats`: Database health (`row_count`, `db_size_bytes`, `oldest_timestamp_ms`, `newest_timestamp_ms`, `raw_message_count`, `raw_db_size_bytes`, `flight_count`, `flight_size_bytes`)
  - `RawSbsRecord`: Single raw SBS-1 message (`hex_ident`, `msg_type`, `transmission_type`, `timestamp`/`timestamp_ms`, `raw_message`, `source_id`)
  - `RawMessageQuery`: Raw message query params (`hex_ident`, `start_ms`, `end_ms`)

**Type Safety**: These types match Rust structs via `serde` serialization

**File**: `src/lib/types.ts`

---

#### 4. **format.ts** (`src/lib/format.ts`)

**Purpose**: Pure formatting utilities

**Functions**:
- `timeAgo(lastSeen: number): string` — Converts ms epoch to relative time string: `"Xs ago"`, `"Xm ago"`, `"Xh Xm ago"`
- `formatBytes(bytes: number): string` — Converts byte count to human-readable: `"0 B"`, `"1.5 KB"`, `"2.34 MB"`

**File**: `src/lib/format.ts`

---

#### 5. **geojson.ts** (`src/lib/geojson.ts`)

**Purpose**: Bidirectional conversion between `AircraftTrack[]` and GeoJSON `FeatureCollection`

**Key Types**:
- `TrackProperties`: All `AircraftTrack` metadata fields (`hex_ident`, `callsign`, `altitude`, `first_seen`, `last_seen`, `message_count`, etc.) plus `no_position: boolean`
- `TrackFeature`: GeoJSON `Feature` with `Point` or `LineString` geometry
- `TrackFeatureCollection`: GeoJSON `FeatureCollection` with `ExportMetadata` (`exported_at`, `track_count`, `source: "adsb-pulsar-client-desktop"`, `version: 1`)

**Functions**:
- `tracksToGeoJSON(activeTracks, historyTracks?)`: Merges both arrays and serializes each track as:
  - `Point` at `[0,0]` with `no_position: true` if no positions recorded
  - `Point` if exactly 1 position
  - `LineString` if 2+ positions
  - Coordinate axis swap: internal `[lat, lng, alt]` → GeoJSON `[lng, lat, alt]`
- `geoJSONToTracks(geojson)`: Inverse conversion; reconstructs `AircraftTrack[]`; skips features without `hex_ident`; `first_seen` falls back to `last_seen` for legacy files

**File**: `src/lib/geojson.ts`

---

#### 6. **file-io.ts** (`src/lib/file-io.ts`)

**Purpose**: Orchestration layer bridging `geojson.ts` with Tauri native file dialogs

**Functions**:
- `exportTracksToFile(activeTracks, historyTracks)`: Opens native **save dialog** (default filename `adsb-tracks-<ISO-datetime>.geojson`), serializes via `tracksToGeoJSON`, writes with `writeTextFile`. Returns `true` if saved, `false` if cancelled.
- `importTracksFromFile()`: Opens native **open dialog** (`.geojson`/`.json` filter), reads with `readTextFile`, parses via `geoJSONToTracks`. Returns `AircraftTrack[] | null` (null if cancelled).

**Tauri Plugin Dependencies**: `@tauri-apps/plugin-dialog` (`save`, `open`) and `@tauri-apps/plugin-fs` (`writeTextFile`, `readTextFile`)

**File**: `src/lib/file-io.ts`

---

#### 7. **simulation-data.ts** (`src/lib/simulation-data.ts`)

**Purpose**: Static data defining 20 simulated flight routes for demo mode

**Type**: `SimulatedFlight` — `hex_ident`, `callsign`, `squawk`, `altitude`, `ground_speed`, `vertical_rate`, `is_on_ground`, `waypoints: [number, number][]`

**Flight Categories** (all concentrated around Montreal, ~30km radius):

| Category | Count | Altitude Range |
|----------|-------|---------------|
| Helicopters (police, medical, news, fire, tour) | 6 | 600–1,500 ft |
| Float plane / banner tow / skydive | 3 | 500–2,800 ft |
| General aviation / student / VFR | 4 | 1,200–3,000 ft |
| Military (CF-18 aerobatics) | 1 | 8,000 ft |
| Commercial (YUL arrivals/departures/holding) | 4 | 9,000–22,000 ft |
| High-altitude overflight | 1 | 40,000 ft |
| Training (touch-and-go pattern) | 1 | 1,800 ft |

**Notable**: EVAC1 (SIM-0011) has squawk `7700` (EMERGENCY) — useful for testing squawk alert rendering in `AircraftDetailsPanel`.

**File**: `src/lib/simulation-data.ts`

---

## Backend Architecture (Tauri Rust)

### Directory Structure

```
../adsb-data-engine/src/  # Workspace crate — shared by Tauri app
├── lib.rs                # Re-exports public API
├── geo.rs                # Pure geodesic math (haversine, bearing, sector mapping)
├── sbs_parser.rs         # SBS-1 message parser (22-field CSV)
├── storage.rs            # DuckDB StorageHandle (CRUD + queries + detection range + raw messages)
├── types.rs              # PositionRecord, BboxQuery, TrajectoryQuery, AircraftSummary, StorageStats, RawSbsRecord, RawMessageQuery, DetectionRange*
└── error.rs              # StorageError types

src-tauri/
├── src/
│   ├── main.rs           # Entry point (calls lib.rs::run())
│   ├── lib.rs            # Tauri app initialization + init_storage()
│   ├── commands.rs       # Tauri command handlers (feed control + DuckDB queries)
│   ├── state.rs          # Application state (Mutex<Config>, FeedHandle, storage: SharedStorage)
│   ├── bridge.rs         # Bridge between client library and Tauri + DuckDB writes + StatusEventRecorder
│   ├── tool_server.rs    # Loopback axum server on 127.0.0.1:8787 (agent read-only data plane)
│   ├── tool_service.rs   # Tool name → DuckDB query dispatch over SharedStorage
│   │   # Map layers (phase 0), see Map Layers (overview):
│   ├── airspace.rs       # OpenAIP fetch, cached per AIRAC cycle on disk
│   ├── metar.rs          # AviationWeather.gov METARs around the receiver, in memory
│   ├── radar.rs          # Météo-France radar: key check, freshness, download, cache
│   ├── radar_grid.rs     # ODIM_H5 decode, polar stereographic, colour, PNG
│   ├── radar_history.rs  # The last hour of mosaics on disk, rendered-image cache
│   ├── seamarks.rs       # Overpass seamark tags per 2° cell, a week on disk
│   └── terrain.rs        # Terrarium ground height, EMODnet point depth
├── build.rs              # Build script
├── Cargo.toml            # Rust dependencies
├── tauri.conf.json       # Tauri configuration
└── capabilities/
    └── default.json      # Permission capabilities
```

### Backend Component Diagram

```mermaid
graph TD
    Main[main.rs<br/>Entry Point] --> Lib[lib.rs<br/>Tauri Builder + init_storage]
    Lib --> Commands[commands.rs<br/>Tauri Commands]
    Lib --> State[state.rs<br/>AppState]
    Lib --> ToolServer[tool_server.rs<br/>axum on 127.0.0.1:8787]
    ToolServer --> ToolService[tool_service.rs<br/>tool name to query]
    ToolService -->|read-only| Storage

    Commands --> Bridge[bridge.rs<br/>Bridge Layer]
    Bridge --> Client[adsb-pulsar-client<br/>Core Library]
    Bridge --> Parser[adsb-data-engine<br/>SBS-1 Parser]
    Bridge -->|insert_batch every 500ms| Storage[adsb-data-engine<br/>DuckDB StorageHandle]
    Commands -->|query_bbox / get_trajectory<br/>get_aircraft_summary / get_storage_stats| Storage

    Client --> Socket[TCP Socket<br/>dump1090]
    Client --> Pulsar[Pulsar Client<br/>Message Broker]

    Bridge -->|Tauri Events adsb:message| Frontend[Frontend<br/>React]
    Storage -->|PositionRecord list| Frontend

    style Main fill:#E57373
    style Commands fill:#64B5F6
    style Bridge fill:#FFD54F
    style Client fill:#81C784
    style Frontend fill:#BA68C8
    style Storage fill:#CE93D8
    style Parser fill:#CE93D8
    style ToolServer fill:#F48FB1
    style ToolService fill:#F48FB1
```

> The tool server is the **agent data plane** and is reachable only from loopback. It
> shares `SharedStorage` with `commands.rs` but exposes no write path — see
> [AI Agent & AG-UI Integration](#ai-agent--ag-ui-integration).

### Backend Modules

#### 1. **main.rs** (`src-tauri/src/main.rs`)

**Purpose**: Application entry point

**Responsibilities**:
- Call `lib::run()` to start Tauri app
- Minimal bootstrap code

**File**: `src-tauri/src/main.rs`

---

#### 2. **lib.rs** (`src-tauri/src/lib.rs`)

**Purpose**: Tauri application builder and initialization

**Responsibilities**:
- Initialize `tracing` logger (configurable via `RUST_LOG` env var)
- Register Tauri plugins:
  - `tauri-plugin-store`: Persistent config storage (backed by `config.json` in app data dir)
  - `tauri-plugin-shell`: Shell command execution
- Load persisted config from Tauri store on startup (falls back to `Config::default()`)
- Initialize DuckDB storage (non-fatal)
- Manage `AppState` (shared state across commands)
- Register Tauri command handlers

**Config Persistence Functions**:
- `load_config(app)`: Reads `config.json` store, deserializes to `Config`. Missing fields (e.g., after an upgrade) default to `None`/default via `#[serde(default)]`.
- `persist_config(app, config)`: Serializes `Config` to `config.json` store and calls `store.save()` to flush to disk. Called by `save_config` command.

**Command Handlers Registered**:
```rust
.invoke_handler(tauri::generate_handler![
    commands::start_feed,
    commands::stop_feed,
    commands::get_status,
    commands::get_metrics,
    commands::get_config,
    commands::save_config,
    commands::validate_config,
    // Historical query commands (DuckDB):
    commands::query_bbox,
    commands::query_bbox_arrow,
    commands::get_trajectory,
    commands::get_trajectories_batch_arrow,
    commands::get_aircraft_summary,
    commands::get_flight_summary,
    commands::get_flight_summary_arrow,
    commands::get_storage_stats,
    commands::get_detection_range,
    commands::get_hourly_heatmap,
    commands::get_raw_messages,
    commands::get_raw_messages_arrow,
    commands::get_range_preview,
    commands::get_raw_message_count,
    // Recording state commands:
    commands::get_recording_state,
    commands::set_recording_state,
    // Storage management commands:
    commands::get_storage_status,
    commands::release_storage,
    commands::reclaim_storage,
    commands::export_database,
    commands::preview_import_database,
    commands::import_database,
    commands::swap_database,
    // Status timeline:
    commands::get_status_timeline,
])
```

**DuckDB Initialization**:
```rust
fn init_storage(app: &tauri::App) -> Option<StorageHandle> {
    let db_path = app.path().app_data_dir().ok()?.join("adsb_history.db");
    match StorageHandle::open(StorageConfig {
        db_path: Some(db_path),
        source_id: "desktop".to_string(),
        gap_threshold_ms: 3_600_000,
    }) {
        Ok(handle) => {
            // Record AppStart event for audit trail
            let _ = handle.insert_status_event_sync(&StatusEvent::now(
                StatusEventType::Feed, StatusEventStatus::AppStart,
            ));
            Some(handle)
        },
        Err(e) => {
            warn!("Storage init failed: {e}");
            None  // App continues in real-time-only mode
        }
    }
}
```

The storage handle is wrapped in `Arc<tokio::sync::RwLock<Option<StorageHandle>>>` (`SharedStorage` type alias) and stored in `AppState`. The `StorageConfig` is also retained for reopening after release. When the inner `Option` is `None`, all historical query commands return `Err("Storage not available")`.

**File**: `src-tauri/src/lib.rs`

---

#### 3. **commands.rs** (`src-tauri/src/commands.rs`)

**Purpose**: Tauri command handlers (invoked from frontend via `invoke()`)

**Commands**:

##### `start_feed(app: AppHandle, state: State<AppState>) -> Result<(), String>`
- Checks if feed is already running (returns error if yes)
- Loads configuration from state
- Calls `bridge::start_feed()` to spawn background tasks
- Updates connection status to "Connecting"
- Stores `FeedHandle` in state

##### `stop_feed(state: State<AppState>) -> Result<(), String>`
- Takes `FeedHandle` from state (sets to `None`)
- Calls shutdown function
- Waits for background tasks to complete (with 5s timeout)
- Updates connection status to "Disconnected"

##### `get_status(state: State<AppState>) -> Result<StatusResponse, String>`
- Returns current connection status

##### `get_metrics(state: State<AppState>) -> Result<MetricsSnapshot, String>`
- Returns metrics snapshot from `FeedHandle` (or empty if not running)

##### `get_config(state: State<AppState>) -> Result<Config, String>`
- Returns current configuration

##### `save_config(app: AppHandle, config: Config, state: State<AppState>) -> Result<(), String>`
- Checks if feed is running (prevents config changes while running)
- Validates configuration
- Persists config to Tauri store (`config.json`) on disk via `persist_config()`
- Updates in-memory `Mutex<Config>` state

##### `validate_config(config: Config) -> Result<(), String>`
- Validates configuration without saving

##### Historical Query Commands (DuckDB)

All query commands below:
- Read-lock `AppState.storage` and return `Err("Storage not available")` if `None`
- Run on `tokio::task::spawn_blocking` (DuckDB C FFI is blocking)
- Accept optional `start_ms` / `end_ms` epoch-ms time boundaries
- **Arrow IPC variants** (`_arrow` suffix) return `Vec<u8>` (Arrow IPC stream bytes) instead of typed structs — see [Arrow IPC Query Pipeline](#arrow-ipc-query-pipeline)

##### `query_bbox(query: BboxQuery) -> Result<Vec<PositionRecord>, String>`
- Queries all positions within a geographic bounding box (`north`, `south`, `east`, `west`)
- Optional time window (`start_ms`, `end_ms`) and `limit` (default 10,000)
- Results sorted by `hex_ident`, then `timestamp_ms`

##### `query_bbox_arrow(query: BboxQuery) -> Result<Vec<u8>, String>`
- Same as `query_bbox` but returns Arrow IPC bytes (11-column PositionRecord schema)

##### `get_trajectory(query: TrajectoryQuery) -> Result<Vec<PositionRecord>, String>`
- Retrieves all recorded positions for a single aircraft (`hex_ident`)
- Optional time window
- Results sorted by `timestamp_ms` (chronological order)

##### `get_trajectories_batch_arrow(queries: Vec<(TrajectoryQuery, String)>) -> Result<Vec<u8>, String>`
- Batch trajectory query — executes multiple `TrajectoryQuery` in sequence, concatenating results into a single Arrow IPC stream
- Each query's results are tagged with a `flight_id` column (the `String` in the tuple) for partitioning on the frontend
- Frontend uses `arrowToTracks()` to partition by `flight_id` and build `AircraftTrack[]`

##### `get_aircraft_summary(start_ms: Option<i64>, end_ms: Option<i64>) -> Result<Vec<AircraftSummary>, String>`
- Returns summary statistics for all distinct aircraft seen in the time window
- Each `AircraftSummary`: `hex_ident`, `callsign`, `position_count`, `first_seen_ms`, `last_seen_ms`, `min_altitude`, `max_altitude`

##### `get_flight_summary(query: FlightSummaryQuery) -> Result<Vec<FlightSummary>, String>`
- Returns per-flight statistics with flight segmentation (same hex_ident can have multiple flights)
- Each `FlightSummary`: `hex_ident`, `flight_num`, `flight_id`, `callsign`, `position_count`, `first_seen_ms`, `last_seen_ms`, `min_altitude`, `max_altitude`

##### `get_flight_summary_arrow(query: FlightSummaryQuery) -> Result<Vec<u8>, String>`
- Same as `get_flight_summary` but returns Arrow IPC bytes (9-column schema)
- Used by DB History panel's `doLoad()` for efficient flight list loading

##### `get_storage_stats() -> Result<StorageStats, String>`
- Returns database health metrics: `row_count`, `db_size_bytes`, `oldest_timestamp_ms`, `newest_timestamp_ms`, `raw_message_count`, `raw_db_size_bytes`, `flight_count`, `flight_size_bytes`
- Useful for displaying storage status in the UI

##### `get_raw_messages(query: RawMessageQuery) -> Result<Vec<RawSbsRecord>, String>`
- Queries raw SBS-1 messages by `hex_ident` and time range (`start_ms`, `end_ms`)
- Returns every matching record ordered by `timestamp_ms` (no row cap)
- Each `RawSbsRecord` contains the original CSV line plus indexed key fields

##### `get_raw_messages_arrow(query: RawMessageQuery) -> Result<Vec<u8>, String>`
- Same as `get_raw_messages` but returns Arrow IPC bytes (6-column schema)

##### Storage Management Commands

##### `get_storage_status() -> Result<StorageAvailability, String>`
- Returns `available` (connection active), `released` (intentionally dropped), or `unavailable` (never initialized)
- Uses presence of `storage_config` to distinguish `released` from `unavailable`

##### `release_storage(app: AppHandle) -> Result<(), String>`
- Write-locks `storage`, runs `CHECKPOINT` to flush WAL, drops the connection handle (sets to `None`)
- Emits `adsb:storage-status` event with `StorageAvailability::Released`
- Recording silently stops (batches are dropped); queries return "Storage not available"
- DuckDB file is now unlocked — external tools (e.g., DuckDB CLI) can access it

##### `reclaim_storage(app: AppHandle) -> Result<(), String>`
- Reopens the database from the stored `StorageConfig`
- Write-locks `storage`, sets to `Some(handle)`
- Emits `adsb:storage-status` event with `StorageAvailability::Available`
- Recording resumes on the next flush cycle

##### `export_database(target_path: String) -> Result<(), String>`
- Read-locks `storage`, runs `CHECKPOINT` + `ATTACH` + `CREATE TABLE AS` + `DETACH`
- Copies both `positions` and `raw_messages` tables to the target path
- Recording continues uninterrupted (runs within the active connection)
- Target path provided by frontend via Tauri save-file dialog

##### `swap_database(app: AppHandle) -> Result<String, String>`
- Archives current DB as a timestamped snapshot and starts fresh (zero data loss)
- Pre-creates a fresh `StorageHandle` at staging path before taking write-lock
- Atomic swap: write-lock, take old → insert new, release lock
- Checkpoints and drops old handle, renames files: old→snapshot, staging→canonical
- Returns the snapshot file path
- Emits `adsb:storage-status` event with `StorageAvailability::Available`

##### `preview_import_database(path: String) -> Result<ImportPreview, String>`
- Read-locks `storage`, ATTACHes external file as `import_db (READ_ONLY)`
- Queries `COUNT(*)`, `MIN(timestamp_ms)`, `MAX(timestamp_ms)` for each table
- Returns zero-count `TablePreview` for missing tables in the external DB
- Always DETACHes even on error

##### `import_database(path: String) -> Result<ImportResult, String>`
- Read-locks `storage`, CHECKPOINTs, ATTACHes external file as `import_db (READ_ONLY)`
- INSERTs with dedup: `WHERE NOT EXISTS` anti-join on `(hex_ident, timestamp_ms)` for positions, `(hex_ident, timestamp_ms, raw_message)` for raw_messages
- Returns count of newly imported rows per table
- Always DETACHes even on error

##### Status Timeline Commands

##### `get_status_timeline(query: StatusEventQuery) -> Result<Vec<StatusEvent>, String>`
- Queries persistent status events from DuckDB `status_events` table
- Supports optional filters: `start_ms`, `end_ms`, `event_type`, `limit` (default 500)
- Results sorted by `timestamp_ms DESC` (newest first)
- Used by `StatusTimeline` component in DB History panel

##### Lifecycle Event Recording

Several commands record status events via `StatusEventRecorder`:
- `start_feed`: records `Feed`/`Started` after spawning the feed
- `stop_feed`: records `Feed`/`Stopped` after emitting stopped status
- `release_storage`: records `Storage`/`Released` before checkpoint and drop
- `reclaim_storage`: records `Storage`/`Reclaimed` after reopening

**File**: `src-tauri/src/commands.rs`

---

#### 4. **state.rs** (`src-tauri/src/state.rs`)

**Purpose**: Application state management

**Structs**:

##### `ConnectionStatus` (enum)
```rust
pub enum ConnectionStatus {
    Disconnected,       // Not running / intentionally off (grey)
    Connecting,         // Attempting to establish connection (yellow, pulsing)
    Connected,          // Receiving messages normally (green)
    Degraded,           // No messages for read_timeout + 10s (orange)
    ConnectionLost,     // No messages for read_timeout + 30s (red)
    Error(String),      // Unexpected error (red)
}
```

##### `StatusResponse`
```rust
pub struct StatusResponse {
    pub is_running: bool,
    pub socket_status: ConnectionStatus,
    pub pulsar_status: ConnectionStatus,
}
```

##### `FeedHandle`
```rust
pub struct FeedHandle {
    pub metrics: Metrics,                        // Metrics handle (lock-free)
    pub shutdown_fn: Box<dyn Fn() + Send + Sync>, // Shutdown callback
    pub task_handles: Vec<JoinHandle<()>>,       // Background tasks
}
```

##### `StorageAvailability` (enum)
```rust
#[serde(rename_all = "lowercase")]
pub enum StorageAvailability {
    Available,    // Connection active and usable
    Released,     // Intentionally dropped (user clicked release)
    Unavailable,  // Init failed or never configured
}
```

##### `AppState`
```rust
pub struct AppState {
    pub config: Mutex<Config>,                    // Current configuration
    pub feed_handle: Mutex<Option<FeedHandle>>,   // Running feed (None when stopped)
    pub connection_status: Mutex<StatusResponse>, // Current status
    pub storage: SharedStorage,                   // Arc<RwLock<Option<StorageHandle>>>
    pub storage_config: Option<StorageConfig>,    // Kept for reopening after release
    pub record_positions: Arc<AtomicBool>,        // Toggle position recording
    pub record_raw: Arc<AtomicBool>,              // Toggle raw message recording
}
```

`storage` is `Arc<tokio::sync::RwLock<Option<StorageHandle>>>` — shared between the relay task and Tauri commands. The relay task and query commands take a read-lock on each access. Release/reclaim takes a write-lock. `tokio::sync::RwLock` (not `std::sync`) is used because the lock is held across `.await` points in query commands. `storage_config` retains the `StorageConfig` used at init, enabling reclaim after release.

**File**: `src-tauri/src/state.rs`

---

#### 5. **bridge.rs** (`src-tauri/src/bridge.rs`)

**Purpose**: Bridge between `adsb-pulsar-client` library and Tauri frontend

> **Note (Phase 2 refactor).** The parse → merge → throttle → persist path no longer lives
> here. It moved to `adsb_data_engine::ingest::IngestPipeline` so the desktop app and the
> headless `adsb-data-server` daemon share one implementation and cannot drift. `bridge.rs`
> now supplies only the Tauri-specific half: an `EmitSink` implementing
> `adsb_data_engine::BatchSink` that emits `adsb:message` (and, from `on_raw`, `adsb:raw-messages`), plus the caller-owned toggles and
> counters. `merge_into_buffer`, `persist_batch` and `persist_raw_batch` are gone from this
> file — see `adsb-data-engine/src/ingest.rs`. The watchdog, metrics relay and
> `StatusEventRecorder` stay here, because they are UI-facing.
>
> **Raw tap.** `BatchSink::on_raw` (a default no-op, so the daemon is unchanged) receives, on
> each flush, the raw lines of the one aircraft named by the pipeline's `RawWatch`
> (`AppState.raw_watch`, set by `set_raw_watch`), `timestamp_ms` resolved in the dump1090 zone.
> It is read **before** the REC raw switch clears the buffer, so the details panel's Messages
> table streams whether or not raw lines are recorded. With nothing watched it costs one read
> lock per flush.

**Key Function**: `start_feed(app: AppHandle, config: Config, storage: SharedStorage, ...) -> Result<FeedHandle, String>`

**Responsibilities**:
1. Create `ADSBFeedClient` with configuration
2. Attach message tap (broadcast channel with 4096 buffer)
3. Spawn 4 background tasks:
   - **Client Task**: Runs the feed client, listens for shutdown signal
   - **Message Relay Task**: Parses and batches messages, emits `adsb:message` events; updates shared `last_message_time` on every received message
   - **Metrics Relay Task**: Emits `adsb:metrics` events every 1 second
   - **Socket Watchdog Task**: Monitors message activity and emits `adsb:status` events (see below)
4. Return `FeedHandle` for shutdown and metrics access

**Message Relay Strategy** (Throttling + DuckDB persistence):
- Buffer messages in `HashMap<hex_ident, AircraftPosition>` (latest per aircraft)
- Track per-aircraft message counts in a separate `HashMap<hex_ident, u64>` — incremented on every successful parse (before throttle discard)
- Buffer raw SBS messages in a `Vec<RawSbsRecord>` for audit/replay (every valid MSG line, unmerged)
- Flush batch every 500ms:
  1. Attach accumulated `message_count` to each position
  2. **Persist merged positions to DuckDB** via read-lock on `SharedStorage` → `insert_batch(positions, dump1090_tz)` — non-fatal; silently skipped if storage is `None` (released)
  3. **Persist raw messages to DuckDB** via read-lock on `SharedStorage` → `insert_raw_batch(raw_records, dump1090_tz)` — non-fatal; silently skipped if released
  4. Emit `adsb:message` Tauri event to frontend
- Prevents overwhelming the webview with high-frequency updates
- Each received message updates `Arc<RwLock<Instant>>` shared with the watchdog

**Connection Monitoring** (three-layer architecture):

The connection health is monitored at three independent levels:

1. **TCP socket read timeout** (core library, `client.rs`): Raw `tokio::time::timeout` on `stream.read()`.
   Default 75s. Catches fully dead sockets where the OS keeps the TCP connection "alive."

2. **Heartbeat monitor** (core library, `connection_monitor.rs`): Tracks dump1090 heartbeat messages
   (hex_ident `000000`, sent every ~60s) via byte-level pattern matching. If no heartbeat or data
   message arrives within `heartbeat_timeout_secs` (default 90s), declares the connection stale and
   triggers reconnection. Checked every 1s in the housekeeping tick. This catches half-open TCP
   connections faster than the raw socket timeout.

3. **Socket watchdog** (bridge-level, `socket_watchdog` task): UI-level status indicator. Does NOT
   trigger reconnection — only emits status events to the frontend.

**Socket Watchdog** status thresholds (derived from `socket_read_timeout_secs`, default 75s):

| Condition | Status | Color |
|-----------|--------|-------|
| Message received within `read_timeout + 10s` | **Connected** | Green |
| No message for `read_timeout + 10s` | **Degraded** | Orange (pulsing) |
| No message for `read_timeout + 30s` | **ConnectionLost** | Red |
| Message received again | **Connected** | Green (auto-recovery) |

```
[Start] → Connecting (2s wait)
            ↓ (first message)
          Connected ◄─────────────────────────────┐
            ↓ (silence > read_timeout + 10s)      │
          Degraded                                 │ (message received)
            ↓ (silence > read_timeout + 30s)      │
          Connection Lost ────────────────────────►┘
```

- **Check interval**: Every 5 seconds (fast transition detection)
- **Heartbeat**: Emits current status to frontend every 60 seconds regardless of change
- **Pulsar status**: Always `Disconnected` when `test_mode = true`

**Reconnection strategy** (`run_client_mode` in core library):

Exponential backoff between reconnection attempts: `initial_retry_delay_secs` (default 1s)
→ doubles each attempt → capped at `max_retry_delay_secs` (default 60s). Resets to initial delay
on successful connection. `Metrics.reconnection_attempts` counter is incremented on each attempt.

**Metrics relay** (`DesktopMetrics`):

The `adsb:metrics` event emits a `DesktopMetrics` struct that flattens the core `MetricsSnapshot`
(via `#[serde(flatten)]`) and adds three ingest-pipeline counters:
- `messages_received` (from core): all TCP lines including heartbeats (zero on an MQTT source)
- `lines_received` (pipeline): every line received, parsed or not, from any source (hits/s)
- `messages_parsed` (pipeline): MSG lines merged into aircraft state (msgs/s)
- `positions_parsed` (pipeline): merged lines carrying a lat/lon (pos/s)

**Which MSG types update aircraft state** (`updates_aircraft_state` in
`adsb-data-engine/src/sbs_parser.rs`). Every MSG line is still archived as a raw message,
so the DB History message-type charts show all eight types.

| Type | Carries | Merged |
|------|---------|--------|
| MSG1 | callsign | yes |
| MSG2 | surface position: altitude, speed, track, lat/lon, on-ground | yes |
| MSG3 | airborne position: altitude, lat/lon, on-ground | yes |
| MSG4 | ground speed, track, vertical rate | yes |
| MSG5 | altitude (surveillance reply) | yes |
| MSG6 | squawk, altitude | yes |
| MSG7 | altitude (air-to-air, DF16/ACAS) | yes: it is the aircraft's own barometric altitude, and often the main altitude source for a TCAS-equipped Mode S aircraft without ADS-B |
| MSG8 | on-ground flag only (all-call reply) | **no**: it adds nothing, and merging it only refreshed `last_seen` for an aircraft with no data |

A non-merged MSG8 counts toward hits/s but not msgs/s, and not toward an aircraft's
`message_count`. An aircraft heard only through all-call replies does not appear on the map.

**SBS flag fields use `-1` for true.** BaseStation, and dump1090 which copies it, writes a set
flag as `-1` (the Visual Basic `True`) and a clear one as `0`; empty means unknown. `parse_bool`
used to read `-1` as `false`, so every taxiing aircraft was reported airborne. Live traffic
confirms the convention: airborne MSG1/3/4/8 all carry `0`. Position rows recorded before the fix
hold `false` where the aircraft was on the ground; the raw table still has the original text.
- `reconnection_attempts` (from core): TCP reconnection count since start

**Status Event Recording** (`StatusEventRecorder`):

A thin wrapper that records lifecycle events to DuckDB — non-fatal, non-blocking:
```rust
#[derive(Clone)]
pub(crate) struct StatusEventRecorder {
    storage: SharedStorage,
}
```
- `record(event)` — read-locks storage, inserts event; failures logged with `warn!`, never propagated
- Cloned into `client_task` and `socket_watchdog` — cheap (Arc<RwLock> clone)
- Records on **transitions only** (not heartbeats): Connecting, Error, Stopped, Disconnected (client_task); Connected, Degraded, ConnectionLost (watchdog)
- Watchdog events include detail string: `"no message for {elapsed}s"`

**Shutdown Mechanism**:
- Uses `tokio::sync::oneshot` channel to signal shutdown
- `tokio::select!` waits for either client completion or shutdown signal
- Emits `adsb:stopped` event when client stops

**File**: `src-tauri/src/bridge.rs`

---

#### 6. **sbs_parser.rs** (`src-tauri/src/sbs_parser.rs`)

**Purpose**: Parse SBS-1 (BaseStation) format messages

**Struct**: `AircraftPosition` (mirrors TypeScript type)

**Functions**:

- `parse_sbs_message(line: &str) -> Option<AircraftPosition>` — Full position parsing for the merged positions table
- `parse_sbs_raw_fields(line: &str) -> Option<(String, String, Option<u8>)>` — Lightweight metadata extraction (`hex_ident`, `msg_type`, `transmission_type`) for the raw messages table. Same validation as `parse_sbs_message` (≥22 fields, MSG type, non-empty hex, not "000000") but skips field-level parsing.
- `extract_sbs_timestamp(line: &str) -> Option<String>` — Extracts timestamp string from SBS fields 6+7 without full parsing

**Parsing Logic** (`parse_sbs_message`):
1. Split CSV line by commas
2. Extract message type (expect "MSG")
3. Extract transmission type (1-8)
4. Parse fields: hex_ident, callsign, altitude, lat/lon, etc.
5. Handle optional fields gracefully (return `None` for empty strings)
6. Construct `AircraftPosition` struct with `message_count: 0` (actual count set by bridge)

**Error Handling**:
- Returns `None` for invalid messages (logged but not propagated)
- Tolerates missing fields (SBS-1 often has partial data)

**File**: `adsb-data-engine/src/sbs_parser.rs`

---

## Data Flow

### Startup Flow

```mermaid
sequenceDiagram
    participant User
    participant Frontend
    participant Commands
    participant Bridge
    participant Client
    participant Socket
    participant Pulsar

    User->>Frontend: Click "Start"
    Frontend->>Commands: invoke("start_feed")
    Commands->>Bridge: start_feed(app, config)
    Bridge->>Client: ADSBFeedClient::new(config)
    Bridge->>Bridge: spawn 4 background tasks
    Bridge-->>Commands: FeedHandle
    Commands-->>Frontend: Ok()

    Client->>Socket: TCP connect (dump1090)
    Client->>Pulsar: pulsar-client connect
    Bridge->>Frontend: emit "adsb:status" (Connecting / Pulsar=Disconnected if test_mode)

    loop Every 500ms
        Bridge->>Bridge: Parse & batch messages
        Bridge->>Bridge: Update last_message_time
        Bridge->>Frontend: emit "adsb:message" (batch)
    end

    loop Every 1s
        Bridge->>Frontend: emit "adsb:metrics"
    end

    loop Every 5s (watchdog check)
        Bridge->>Bridge: Evaluate socket health vs thresholds
        Bridge-->>Frontend: emit "adsb:status" (on transition)
    end

    loop Every 60s (heartbeat)
        Bridge->>Frontend: emit "adsb:status" (current status)
    end
```

### Message Flow (Real-time Updates + DuckDB Persistence)

```mermaid
graph LR
    A[dump1090<br/>TCP Socket] -->|SBS-1 lines| B[ADSBFeedClient]
    B -->|broadcast::Receiver| C[Bridge: Message Relay]
    C -->|parse_sbs_message| D[AircraftPosition]
    C -->|update| LMT[last_message_time]
    D -->|buffer in HashMap| E[Batch]
    E -->|every 500ms| DB[DuckDB<br/>insert_batch]
    E -->|every 500ms| F[Tauri Event<br/>adsb:message]
    F -->|listen| G[useAircraftTracks]
    G -->|merge & filter| H[tracks: AircraftTrack list]
    H -->|props| I[Map + Table Components]

    LMT -->|read every 5s| W[Socket Watchdog]
    W -->|on transition + 60s heartbeat| S[Tauri Event<br/>adsb:status]
    S -->|listen| SI[Status Indicators]

    style B fill:#E57373
    style C fill:#FFD54F
    style G fill:#81C784
    style I fill:#64B5F6
    style W fill:#FF9800
    style LMT fill:#CE93D8
    style DB fill:#CE93D8
```

### Shutdown Flow

```mermaid
sequenceDiagram
    participant User
    participant Frontend
    participant Commands
    participant Bridge
    participant Client

    User->>Frontend: Click "Stop"
    Frontend->>Commands: invoke("stop_feed")
    Commands->>Bridge: (shutdown_fn)()
    Bridge->>Client: shutdown()
    Client->>Client: Close TCP socket
    Client->>Client: Close Pulsar producer
    Bridge->>Frontend: emit "adsb:stopped"
    Bridge-->>Commands: tasks completed
    Commands->>Commands: Update status to Disconnected
    Commands-->>Frontend: Ok()
    Frontend->>Frontend: setIsRunning(false)
```

---

## State Management

### Backend State (Rust)

**Managed by**: `AppState` (Tauri managed state)

**Concurrency**: `Mutex` for thread-safe access from command handlers

**State Fields**:
- `config: Mutex<Config>`: Current configuration (loaded from `config.json` Tauri store on startup; saved back on `save_config`)
- `feed_handle: Mutex<Option<FeedHandle>>`: Handle to running feed (None when stopped)
- `connection_status: Mutex<StatusResponse>`: Current connection status
- `storage: Option<StorageHandle>`: DuckDB handle (None if init failed); set once at startup, never changes

**Access Pattern**:
```rust
let config = state.config.lock().map_err(|e| e.to_string())?;
```

### Frontend State (React)

**State Management Strategy**: Local component state + custom hooks

**No Global State Library**: Uses React Context API sparingly, prefers prop drilling for clarity

**State Locations**:

| State | Location | Persistence |
|-------|----------|-------------|
| `tracks: Map<string, AircraftTrack>` | `AircraftTrackingProvider` (global context) | In-memory (5 min active TTL) |
| `history: Map<string, AircraftTrack>` | `AircraftTrackingProvider` (global context) | In-memory (6 hour history TTL) |
| `imported: Map<string, AircraftTrack>` | `AircraftTrackingProvider` (global context) | In-memory (until cleared) |
| `dbHistory: Map<string, AircraftTrack>` | `AircraftTrackingProvider` (global context) | In-memory (until cleared, populated from DuckDB queries) |
| `analysis: Map<string, AircraftTrack>` | `AircraftTrackingProvider` (global context) | In-memory (additive, until cleared) |
| `tracks: AircraftTrack[]` (filtered) | `useAircraftTracks` hook (derived from context) | Computed on each render |
| `history: AircraftTrack[]` (filtered) | `useAircraftTracks` hook (derived from context) | Computed on each render |
| `dbHistory: AircraftTrack[]` (unfiltered) | `useAircraftTracks` hook (derived from context) | Computed on each render |
| `analysis: AircraftTrack[]` (filtered) | `useAircraftTracks` hook (derived from context) | Computed on each render |
| `activeMode: ActiveMode` | `Dashboard` + `useLocalStorage` | localStorage |
| `liveFilters: Filters` | `Dashboard` component | None |
| `analysisFilters: Filters` | `Dashboard` component | None |
| `isRunning: boolean` | `Dashboard` component | None |
| `selectedHexIdent: string \| null` | `Dashboard` component | None (auto-deselects on track disappear) |
| `selectedTrack: AircraftTrack \| null` | `Dashboard` component (derived) | None (useMemo from selectedHexIdent) |
| `mapTheme: "light" \| "dark"` | `Dashboard` + `useLocalStorage` | localStorage |
| `tableHeight: number` | `Dashboard` + `useLocalStorage` | localStorage |
| `showHistory: boolean` | `Dashboard` + `useLocalStorage` | localStorage |
| `detailsPanelOpen: boolean` | `Dashboard` + `useLocalStorage` | localStorage |
| `detailsPanelWidth: number` | `Dashboard` + `useLocalStorage` | localStorage |
| `metrics: MetricsSnapshot` | `useMetrics` hook | Polled from backend |
| `status: StatusResponse` | `useConnectionStatus` hook | Polled from backend |

**Event-Driven Updates**:
- `adsb:message` → `useAircraftTracks` → Re-render map/table
- `adsb:metrics` → `useMetrics` → Re-render footer (every 1s)
- `adsb:status` → `useConnectionStatus` → Re-render status badges (on transition + heartbeat every 60s)
- `adsb:stopped` → Dashboard → `setIsRunning(false)`

---

## Global Context Manager Pattern

### Overview

The application uses a **Global Context Manager** pattern to maintain aircraft tracking state across all pages and route navigation. This ensures that aircraft data (active tracks and 6-hour history) accumulates continuously, even when the user navigates away from the dashboard to settings or other pages.

### Architecture

**File**: `src/contexts/AircraftTrackingContext.tsx`

```mermaid
graph TD
    Layout[RootLayout<br/>app/layout.tsx] -->|wraps| Provider[AircraftTrackingProvider<br/>Global Context]
    Provider -->|listens| Events[Tauri Events<br/>adsb:message]
    Provider -->|maintains| State[In-Memory State<br/>tracks + history Maps]

    Dashboard[Dashboard Page] -->|consumes| Hook[useAircraftTracks<br/>with filters]
    Settings[Settings Page] -.->|doesn't consume| Hook

    Hook -->|reads from| State
    Events -->|updates| State

    style Provider fill:#81C784
    style State fill:#FFD54F
    style Events fill:#64B5F6
    style Settings fill:#E0E0E0,stroke-dasharray: 5 5
```

### Key Components

#### 1. **AircraftTrackingProvider** (`src/contexts/AircraftTrackingContext.tsx`)

**Purpose**: Global state provider that stays mounted across all pages

**Responsibilities**:
- Listen to `adsb:message` events continuously
- Maintain `tracksRef: Map<string, AircraftTrack>` (active tracks, 5min TTL)
- Maintain `historyRef: Map<string, AircraftTrack>` (history, 6h TTL)
- Apply TTL expiry logic (active → history → eviction)
- Trigger React re-renders via state update counter

**Lifecycle**: Mounted once in `app/layout.tsx`, persists across all client-side navigation

**Implementation Details**:
```typescript
export function AircraftTrackingProvider({ children }: { children: ReactNode }) {
  const tracksRef = useRef<Map<string, AircraftTrack>>(new Map());
  const historyRef = useRef<Map<string, AircraftTrack>>(new Map());
  const [updateCounter, setUpdateCounter] = useState(0);

  const handleBatch = useCallback((batch: AircraftPosition[]) => {
    // Mutate existing tracks in-place via mergePositionInto()
    // Accumulate message_count: track.message_count += pos.message_count
    // Use push()+shift() for position arrays (no spread allocation)
    // Consolidated history sync via same mergePositionInto() helper
    setUpdateCounter(c => c + 1);
  }, []);

  // TTL cleanup runs on a separate 15s interval (not every batch)
  useEffect(() => {
    const id = setInterval(() => { /* expire active→history, evict stale history */ }, 15_000);
    return () => clearInterval(id);
  }, []);

  useTauriEvent<AircraftPosition[]>("adsb:message", handleBatch);

  // Memoized context value — new object only when updateCounter changes
  const value = useMemo(
    () => ({ tracks: tracksRef.current, history: historyRef.current, version: updateCounter }),
    [updateCounter]
  );

  return (
    <AircraftTrackingContext.Provider value={value}>
      {children}
    </AircraftTrackingContext.Provider>
  );
}
```

#### 2. **useAircraftTrackingContext** Hook

**Purpose**: Access raw aircraft tracking data from global context

**Returns**: `{ tracks: Map<string, AircraftTrack>, history: Map<string, AircraftTrack>, version: number }`

**Usage**: Internal hook called by `useAircraftTracks`. The `version` field is a monotonically increasing counter that changes on every batch, enabling `useMemo` to detect data changes even though the Map references are stable.

#### 3. **useAircraftTracks** Hook (Refactored)

**Purpose**: Provide filtered aircraft data to components

**Before** (component-local state):
```typescript
// Old implementation - data lost on unmount
export function useAircraftTracks(filters: Filters) {
  const tracksRef = useRef<Map<...>>(new Map());
  useTauriEvent("adsb:message", handleBatch);  // Stops when component unmounts
  return { tracks, history };
}
```

**After** (global context consumer):
```typescript
// New implementation - data persists across navigation
export function useAircraftTracks(filters: Filters) {
  const { tracks: tracksMap, history: historyMap, version } = useAircraftTrackingContext();

  const tracks = useMemo(
    () => Array.from(tracksMap.values()).filter(t => matchesFilters(t, filters)),
    [version, filters]  // version (not Map ref) triggers recomputation
  );

  const history = useMemo(
    () => Array.from(historyMap.values()).filter(t => matchesFilters(t, filters)),
    [version, filters]
  );

  return { tracks, history };
}
```

**Key Changes**:
- No event listeners, no local state — just reads from global context and applies filters
- `version` counter (not Map ref) in `useMemo` deps ensures recomputation on each batch

### Design Principles

#### 1. **Separation of Data Collection and Presentation**

**Data Collection** (Provider):
- Lives in `app/layout.tsx` (always mounted)
- Listens to Tauri events continuously
- Accumulates data in `useRef` Maps (mutable, no re-renders)

**Data Presentation** (Hook):
- Lives in page components (can mount/unmount)
- Reads from context (immutable reference to mutable Maps)
- Applies filters and returns filtered arrays

**Benefit**: Data collection continues even when no component is consuming it

#### 2. **In-Memory, Not Persistent**

**Decision**: Use in-memory Maps instead of localStorage or IndexedDB

**Rationale**:
- **Performance**: No serialization/deserialization overhead
- **Simplicity**: No schema versioning or migration logic
- **Freshness**: Data is always current-session only
- **Privacy**: No tracking data persists after app closes

**Trade-off**: History is lost on app restart, but this is acceptable for a real-time monitoring tool

#### 3. **React Context Provider Lifecycle**

**Key Insight**: Next.js App Router preserves `layout.tsx` during client-side navigation

**Navigation Flow**:
```
User on Dashboard → Click "Settings"
  ├─ Dashboard page unmounts (useAircraftTracks hook cleanup)
  ├─ Settings page mounts
  └─ layout.tsx STAYS MOUNTED (AircraftTrackingProvider keeps running)

User on Settings → Tauri emits adsb:message
  └─ AircraftTrackingProvider receives event, updates Maps
      (no components consuming, but data still accumulates)

User clicks "Back to Dashboard"
  ├─ Settings page unmounts
  ├─ Dashboard page remounts
  ├─ useAircraftTracks hook reads from context
  └─ All accumulated history instantly available
```

**Benefit**: Seamless persistence without localStorage complexity

#### 4. **Version Counter Pattern**

**Problem**: React's `useMemo` compares dependencies by reference. Since Maps are mutated in-place via `useRef`, the Map reference never changes, so `useMemo` would never recompute filtered arrays.

**Solution**: Expose a `version` counter in the context value and use it as the `useMemo` dependency in consumer hooks:
```typescript
// Provider: include version in memoized context value
const [updateCounter, setUpdateCounter] = useState(0);
const value = useMemo(
  () => ({ tracks: tracksRef.current, history: historyRef.current, version: updateCounter }),
  [updateCounter]
);

// Consumer hook: use version (not Map ref) as dependency
const { tracks: tracksMap, version } = useAircraftTrackingContext();
const filtered = useMemo(
  () => Array.from(tracksMap.values()).filter(matchesFilters),
  [version, filters]  // version changes on every batch
);
```

**How It Works**:
1. Maps are mutated in-place (fast, no copying)
2. State counter increments → `useMemo` creates new context value object
3. Consumer hooks receive new `version` → `useMemo` deps change → recomputation
4. `Array.from(tracksMap.values())` creates fresh array from mutated Map
5. Filter applied to fresh array → new result

**Why `version` instead of Map ref**: The Map reference from `useRef` is stable across renders. Without `version`, `useMemo([tracksMap, filters])` would only recompute when `filters` change — not when new aircraft data arrives. This was a critical stale-data bug in the initial implementation.

**Alternative Considered**: Clone Maps on every update (`new Map(tracksRef.current)`)

**Why Rejected**: Cloning 200+ tracks every 500ms is expensive; version counter is O(1)

### File Structure

```
src/
├── contexts/
│   └── AircraftTrackingContext.tsx  # NEW: Global provider
├── hooks/
│   └── useAircraftTracks.ts         # REFACTORED: Now consumes context
└── app/
    └── layout.tsx                   # UPDATED: Wraps children in provider
```

### Integration Points

#### Layout.tsx Wrapper
```typescript
// src/app/layout.tsx
import { AircraftTrackingProvider } from "@/contexts/AircraftTrackingContext";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <AircraftTrackingProvider>
          {children}
        </AircraftTrackingProvider>
      </body>
    </html>
  );
}
```

#### Dashboard Consumption (Unchanged)
```typescript
// src/app/page.tsx
const { tracks, history } = useAircraftTracks(filters);
// No changes needed - API is identical
```

### Performance Characteristics

| Aspect | Measurement | Notes |
|--------|-------------|-------|
| **Memory footprint** | ~420 KB for 200 aircraft @ 6h | 100 positions × 16 bytes + metadata |
| **Update frequency** | Every 500ms (batch interval) | Throttled by bridge.rs |
| **Re-render cost** | O(filtered tracks) | Only filtered arrays passed to components |
| **Event listener overhead** | 1 global listener | vs. N listeners (one per page mount) |
| **GC pressure** | Minimal | In-place mutation via `push()`/`shift()`, no array spread |
| **Context value allocation** | 1 object per batch | Memoized via `useMemo([updateCounter])` |
| **TTL cleanup frequency** | Every 15 seconds | Separate interval, not on every batch |

### Testing Considerations

**To Verify Global Context Behavior**:

1. **Start feed** → Enable history → Observe 5-10 tracks
2. **Navigate to Settings** → Wait 1 minute
3. **Return to Dashboard** → History should contain all tracks from step 2 + new tracks received during settings view
4. **Check track count** in table — should be cumulative, not reset to zero

**Edge Cases**:

- **Empty state on first mount**: Provider initializes with empty Maps
- **Multiple consumers**: Dashboard + future pages can all read from same context
- **Race conditions**: Single event listener serializes all updates (no concurrent writes)

### Future Enhancements

1. **Persistent History** (Implemented via DuckDB):
   - DuckDB `adsb_history.db` writes every 500ms batch — survives restarts
   - Query via `queryBbox`, `getTrajectory`, `getAircraftSummary` commands
   - See [DuckDB Persistent History](#duckdb-persistent-history) for full details
   - Remaining: UI to expose these historical queries

2. **Context Segmentation**:
   - Separate contexts for metrics, status, tracks
   - Reduce re-renders (only metrics consumers re-render on metric updates)

3. **Selectors**:
   - Use selector pattern (like Recoil/Zustand) for granular subscriptions
   - e.g., `useTrackCount()` re-renders only on count change, not position updates

### Design Guideline: When to Use Global Context Managers

**Use Global Context When**:
- Data must persist across page navigation
- Multiple pages need the same data source
- Background data collection should continue when UI is inactive
- Event-driven updates come from outside React (Tauri, WebSocket)

**Avoid Global Context When**:
- Data is page-specific (doesn't need to survive navigation)
- Frequent updates that don't affect all consumers (use local state)
- Simple prop passing (1-2 levels deep) is sufficient

**This Pattern Applies To**:
- ✅ Aircraft tracking (current use case)
- ✅ Real-time metrics streaming
- ✅ Global notification queue
- ❌ Form state (page-local)
- ❌ Modal visibility (UI-specific)

---

## Performance Considerations

### Backend Optimizations

1. **Async I/O**: All I/O operations (TCP, Pulsar) use Tokio async runtime
2. **Lock-Free Metrics**: `adsb-pulsar-client::Metrics` uses `Arc<AtomicU64>` for concurrent reads
3. **Buffered Parsing**: SBS-1 messages parsed in batches (500ms intervals)
4. **Broadcast Channel**: 4096-message buffer prevents blocking on slow consumers
5. **Socket Watchdog**: `Arc<RwLock<Instant>>` shared between message relay (writer) and watchdog (reader) for minimal contention; dual-timer (`tokio::select!`) handles both 5s health checks and 60s heartbeat in a single task

### Frontend Optimizations

1. **Event Batching**: Messages batched into 500ms intervals (reduce React re-renders)
2. **One GPU scene**: the map is MapLibre with deck.gl interleaved: every aircraft, track, dot and label is a deck.gl layer, so there are no per-aircraft DOM nodes and nothing is rebuilt on pan, zoom, pitch or rotation (MapGlInner)
3. **GPU Dots**: Trajectory dots drawn by one deck.gl `ScatterplotLayer` per set from chunked typed arrays (`deck-dot-layers.ts`, `deck-dot-chunks.ts`); a flush rebuilds only the newest points, which matters at the real 24 h view of about 200k points (docs/MAP_BENCH.md)
4. **Cached Altitude Colors**: `cachedAltitudeToColor()` uses a bounded `Map` cache (512 entries, FIFO eviction) to avoid recomputing `rgb()` strings — ~98% hit rate due to altitude clustering around flight levels
5. **Lazy Tooltips**: dot tooltip HTML is built only for the dot picked under the cursor (`dotTooltipHtml`), never per point
6. **Lazy Loading**: Map component loaded dynamically (no SSR overhead)
7. **In-Place Track Mutation**: Existing tracks are mutated via `mergePositionInto()` instead of allocating new objects per position update
8. **Zero-Allocation Position Append**: `push()`+`shift()` replaces `[...spread, newItem]` for position arrays — eliminates ~800 array allocations/sec with 40 aircraft
9. **Memoized Context Value**: Provider value is wrapped in `useMemo([updateCounter])` to prevent unnecessary consumer re-renders
10. **Version Counter in useMemo Deps**: Consumer hooks use `version` (not Map ref) in `useMemo` deps to correctly detect data changes
11. **Deferred TTL Cleanup**: TTL expiry scans run on a 15s interval instead of every 500ms batch
12. **useReducer State Batching**: DB History panel uses `useReducer` to batch every result of a Load into a single dispatch, so a load re-renders once, not once per query
13. **Virtual Flight List**: the DB History flight list is a `DataGrid` (see [Track Table (DataGrid)](#track-table-datagrid)) — only visible rows are rendered, and every column sorts, with search and column filters
14. **Arrow IPC Query Pipeline**: DuckDB queries use Arrow IPC (`query_arrow()` → `StreamWriter` → `tableFromIPC`) instead of JSON serialization — ~4x smaller wire size, ~5x faster browser parsing. See [Arrow IPC Query Pipeline](#arrow-ipc-query-pipeline)
15. **Memoization**: (Future) Use `React.memo()` for expensive components

### Memory Management

1. **Active Track TTL**: Expire tracks after 5 minutes of inactivity (moved to history, not deleted)
2. **History TTL**: Evict history entries after 6 hours of inactivity (permanently deleted)
3. **Position History Limit**: Max 100 positions per track (prevent unbounded growth)
4. **HashMap Cleanup**: A 15-second interval scans for expired active tracks (moved to history) and stale history entries (evicted). Decoupled from the 500ms batch loop to avoid redundant scans.
5. **Dual-Ref Architecture**: Both `tracksRef` and `historyRef` are `useRef` (not `useState`), so mutations during the batch loop don't trigger intermediate re-renders. A single `setUpdateCounter(c => c + 1)` call at the end of each batch triggers exactly one render cycle.

**Memory Budget Estimate**: With ~200 aircraft over 6 hours, each track holding 100 positions
(~800 bytes per position pair + metadata), history consumes approximately 200 x (100 x 16 + 500) ≈ 420 KB — negligible for desktop apps.

---

## Security Considerations

### Content Security Policy (CSP)

**Configured in**: `src-tauri/tauri.conf.json`

```
default-src 'self';
img-src 'self' https://*.tile.openstreetmap.org https://*.openstreetmap.org
        https://*.basemaps.cartocdn.com https://server.arcgisonline.com data: blob:;
style-src 'self' 'unsafe-inline' https://unpkg.com;
script-src 'self' 'unsafe-inline';
connect-src 'self' ipc: http://ipc.localhost https://*.tile.openstreetmap.org
            https://*.basemaps.cartocdn.com https://server.arcgisonline.com
            http://localhost:8000 http://127.0.0.1:8000;
```

Mirrored by `scripts/tauri-dev-config.py` for per-stack `tauri dev -c` overrides;
a new tile host must be added to **both**, in `img-src` **and** `connect-src`
(the tile cache `fetch`es tiles). `src/lib/__tests__/csp.test.ts` derives the
required sources from `basemap.ts` and checks both files, including that the
override's `img-src`/`connect-src` match the committed CSP apart from the agent
port; `scripts/tests/test_stack_paths.sh` checks the override too.

**Purpose**:
- Allow only necessary external resources (map tiles)
- Permit IPC communication between frontend and backend
- Prevent XSS attacks by restricting script sources

### Tauri Capabilities

**Configured in**: `src-tauri/capabilities/default.json`

**Permissions**:
- `shell:allow-open`: Allow opening URLs in default browser
- `store:allow-get`, `store:allow-set`: Persistent configuration storage

**Principle of Least Privilege**: Only grant permissions required for functionality

---

## Build and Deployment

### Development

```bash
# Install dependencies
npm install

# Run Next.js dev server + Tauri (hot reload)
npm run tauri dev
```

### Production Build

```bash
# Build Next.js static export
npm run build

# Build Tauri app (platform-specific binary)
npm run tauri build
```

**Output Artifacts**:
- **macOS**: `src-tauri/target/release/bundle/macos/ADS-B Aircraft Tracker.app`
- **Windows**: `src-tauri/target/release/bundle/msi/adsb-aircraft-tracker_0.1.0_x64_en-US.msi`
- **Linux**: `src-tauri/target/release/bundle/deb/adsb-aircraft-tracker_0.1.0_amd64.deb`

### Cross-Compilation

Tauri supports cross-compilation for different platforms. See:
- https://tauri.app/v2/guides/building/cross-platform

---

## Testing

### TDD Workflow

All development follows Test-Driven Development (Red-Green-Refactor):

1. **Red** — Write a failing test describing the desired behavior
2. **Green** — Write minimum code to pass
3. **Refactor** — Clean up, keeping tests green

### Rust Tests

```bash
# From adsb-feed/rust/
cargo test --workspace                        # All tests
cargo test -p adsb-data-engine               # Data engine: SBS parser + storage
cargo test -p adsb-pulsar-client-desktop-lib  # Tauri crate: state tests
```

**adsb-data-engine modules with tests:**
- `sbs_parser.rs` — SBS-1 message parsing (MSG subtypes 1/3/4/5, edge cases, field trimming, message_count default)
- `storage.rs` — DuckDB insert/query round-trips (in-memory DB via `StorageConfig { db_path: None }`)

**adsb-pulsar-client-desktop-lib modules with tests:**
- `state.rs` — AppState defaults, ConnectionStatus/StatusResponse serialization

### TypeScript Tests (`src/`)

```bash
npm test            # All tests (CI)
npm run test:watch  # Watch mode (TDD)
```

**Test stack:** Vitest + jsdom + @testing-library/react

| Directory | Tests | Coverage |
|-----------|-------|----------|
| `src/lib/__tests__/` | colors, types, h3-density, format (**formatWithTz**), track-ordering, aircraft-details (**formatTrackTime** with tzName), **geojson**, **file-io**, **commands** (DuckDB wrappers), **arrow-utils** (Arrow IPC converters) | Pure utility functions (incl. TZ formatting, GeoJSON conversion, file dialog orchestration, DuckDB command invoke wrappers, Arrow IPC parsing) |
| `src/contexts/__tests__/` | AircraftTrackingContext (appendPosition, mergePositionInto message_count) | Context merge logic |
| `src/hooks/__tests__/` | useLocalStorage, useAircraftTracks, useSimulatedTracks, **useDisplayTz** | Hook logic, filters, TZ persistence |
| `src/lib/map-gl/__tests__/`, `src/lib/map-gl/layers/__tests__/` | style, altitude, pointer, picker, viewport, screen heading, zoom, GPU check, the deck.gl compat canary; one file per layer builder | The map's decisions, without a map |
| `src/components/__tests__/` | ConnectionStatus, MetricsBar, Filters, AircraftTable (selection, RxTS, Msg#, **imported row highlight**, **section-aware visibility**, **group eye toggle**, **selection-aware batch eye toggle**), AircraftDetailsPanel (fold/unfold, sparkline, axes, **IMPORTED badge**), **AltitudeLegend**, **LeftPanel** | Component rendering and interactions |

**Mocking:** `src/test/mocks/tauri.ts` provides mock `@tauri-apps/api` (invoke, events) for testing without Tauri runtime.

### What Is NOT Tested (and Why)

- **`commands.rs` / `bridge.rs`** — Tightly coupled to `tauri::AppHandle`; tested via Tauri integration testing. Note the ingest path they used to own is now unit-tested in `adsb-data-engine::ingest` against a `RecordingSink`, with no `AppHandle` required
- **`MapGlInner.tsx`** — WebGL glue between MapLibre and deck.gl; jsdom has no WebGL. Everything it decides is in tested pure modules under `src/lib/map-gl/`, so what is left untested is wiring
- **Pulsar connectivity** — Use `Config::test_mode = true` to bypass in tests
- **DuckDB live persistence** — `bridge.rs` DuckDB writes tested indirectly; storage unit tests use in-memory DuckDB (`db_path: None`) to avoid file system dependencies

---

## Future Enhancements

### Planned Features

1. **Historical Query UI** ✅ Implemented: `DBHistoryPanel` (dockable/floating) with `DBHistoryContent` provides stats, time-range browsing, trajectory loading, and recharts analytics (time distribution + altitude histogram) using `get_aircraft_summary`, `get_trajectory`, `get_time_distribution`, `get_storage_stats` commands. Tracks load into dedicated `dbHistory` category (cyan styling).
2. **KML Export**: Export tracks to KML format (GeoJSON export/import is already implemented — see [GeoJSON Export/Import](#geojson-exportimport))
3. **Alerts**: Configurable alerts for specific aircraft (e.g., "notify when AAL123 appears")
4. **Performance Dashboard**: More detailed metrics visualization (charts)
5. **Multi-Source Support**: Connect to multiple dump1090 instances simultaneously
6. **Dark Mode Toggle**: Full dark/light theme (not just map tiles)

### Technical Improvements

1. **Virtual Scrolling**: Handle 1000+ aircraft efficiently in table
2. **WebGL Rendering**: Use WebGL-based map library for even higher density rendering (canvas renderer handles current scale well)
3. **Worker Threads**: Move heavy parsing to Web Workers
4. **DuckDB Data Pruning UI**: Surface `prune(older_than_ms)` command to let users manage database size from Settings
5. **E2E Testing**: Add Playwright tests for UI flows
6. **CI/CD**: Automate builds for macOS, Windows, Linux

### Design Debt

Known shortcuts that later work will have to pay back. Each entry says what
breaks and where to start.

#### Receiver location: one current point, per process

**Where it lives.** It has two independent copies, and nothing keeps them in step:

| Copy | Edited in | Used by |
|---|---|---|
| `[receiver]` in `adsb-stack.toml` (fleet: `site`) | the file, then `make render` | feed (mock origin), weather grid centre, **data server's quarantine sweep** (`receiver_latitude/longitude` in `data-server.toml`) |
| desktop settings store (`config.json`) | Settings → Receiver Location | map centre and receiver marker, range lines, METAR and rain-radar cut-outs, the DB History detection-range radar (sent as query coordinates), **the desktop's embedded-mode quarantine sweep** (read on every tick) |

**1. Not point-in-time.** It records where the antenna is *now*, never where it
was. Stored rows carry a `source_id` but no position. Moving the antenna, or fixing
a typo in the coordinates, therefore changes the past without a trace:

- The radar recomputes every historical distance and bearing from the new point.
- The quarantine cursor starts at 0 on every start, so the first sweep after a
  restart re-judges the whole of `positions` against the new point. A wrong or
  moved location quarantines real history (recoverable from
  `rejected_positions`, but only speed rejects ever go back automatically).
- `rejected_positions.distance_nm` is frozen against whatever point was
  configured at rejection time, and which point that was is not recorded.

**2. No multi-receiver support** (roadmap: Planned Features #5, *Multi-Source
Support*, and fleets with several feed nodes on one bus). One location per
process is applied to every row, whatever its `source_id`:

- The range check measures a second antenna's traffic from the first one's
  position. It would quarantine fixes legitimately heard by receiver B that sit
  more than 500 NM from receiver A, and accept B's glitches that land near A.
- The radar would blend all receivers into one polar plot.
- The recorder stamps **its own** `source_id` on every row (`storage.rs`,
  `insert_batch_sync`; raw messages likewise), not the feed's. A recorder fed by
  several receivers therefore cannot tell their rows apart at all. Feed and
  recorder sharing one id is a convention (`render-config.py`
  `fleet_source_id`), not something the data carries.
- The dev database already holds two ids (`dev-laptop`, `dev-laptop-dev`) for
  the same antenna, harmless only because the antenna didn't move.

**3. The copies can disagree.** The daemon's sweep and the desktop's radar (and,
in embedded mode, its own sweep) can use different points with no warning.

**Resolved 2026-11-23** — see [Receivers & Location History](#receivers--location-history).
The original sketch was an append-only table read with `ASOF JOIN` and the
`source_id` carried in the MQTT payload. What was built differs on both points:

- **Closed periods (`valid_to_ms`) rather than append-only rows.** Back-dated
  moves, corrections and removals then stay single, checked operations, and the
  range join is plain SQL that runs the same over Quack.
- **The id in the topic, not the payload.** SBS lines stay exactly what
  dump1090 wrote, and an older recorder keeps working on the base topic.

The section is kept as the record of why.

---

## In-Memory Aircraft History

### Overview

When a tracked aircraft stops transmitting and its 5-minute active TTL expires, the track is
**moved to a history collection** rather than being deleted. History tracks are retained for up
to 6 hours, allowing users to review past trajectories while the app is running. No disk
persistence is used — history exists only in the current session.

### Design Decisions and Rationale

#### 1. Separate Collections (Active vs History)

**Decision**: Use two separate `Map` instances (`tracksRef` and `historyRef`) instead of a
single map with a status field.

**Rationale**: The active map receives frequent mutations on every 500ms batch. Mixing active
and expired tracks in one collection would require filtering on every iteration of the update
loop and introduce conditional logic throughout. Separate collections keep the hot path clean
and make the code easier to reason about.

#### 2. `useRef` for Both Maps

**Decision**: Both `tracksRef` and `historyRef` are `useRef`, not `useState`.

**Rationale**: During a single `handleBatch` call, multiple mutations happen (merge positions,
expire tracks, evict old history). Using `useState` would trigger intermediate re-renders or
require complex batching. `useRef` allows all mutations to complete, then a single
`setTracks()` + `setHistory()` call at the end triggers exactly one render cycle.

#### 3. Filters Applied to History

**Decision**: The same callsign/altitude/speed filters are applied to history tracks.

**Rationale**: When a user searches for a specific callsign, they expect to see both the
live track and any historical appearances. Applying filters uniformly avoids confusion
where history tracks don't match the active filter state.

**A recorded flight is named after its last *known* callsign.** The receiver writes a
callsign only on the messages that carry one (MSG,1), so a flight's last stored row
usually has none. The startup preload (`recordsToFlightTracks`) used to name each
flight after that row. A callsign search then dropped the receiver's own flight, while
its OpenSky track passed, because OpenSky puts the callsign on every state. With no
receiver track on the map, Gaps only had nothing to compare with and drew every
OpenSky point. `recordsToFlightTracks` now falls back to the flight's last non-empty
callsign. `recordsToTrack` itself stays last-row (15d4aef): callers holding a
`FlightSummary` set the callsign from it.

#### 4. History Toggle Persisted to localStorage

**Decision**: The `showHistory` boolean is stored via `useLocalStorage("adsb-show-history")`.

**Rationale**: Users who prefer to see history shouldn't have to re-enable it every session.
The toggle state is lightweight (single boolean) and has no privacy implications.

#### 5. Dimmed Rendering (No Marker Icons for History)

**Decision**: History tracks render as faded trajectories only — no aircraft marker icon.

**Rationale**: The aircraft is no longer present at the last-known position. Showing a marker
icon would be misleading. The trajectory-only rendering clearly communicates "this aircraft
was here" without implying it still is. Reduced opacity (`0.25` for lines, `0.2` for dots)
provides further visual distinction from active tracks.

#### 6. Z-Order via JSX Rendering Order

**Decision**: History is rendered before active tracks in the JSX tree (not via z-index CSS).

**Rationale**: Later-drawn layers appear on top. On the MapLibre map the history path and
dot layers come before the live ones in the deck.gl layer list (MapGlInner → *Draw order*),
which keeps the same order with no z-index.

#### 7. History Continuity (Append-Only Trajectory Log)

**Decision**: When a new message arrives for a `hex_ident` that exists in history, the history
entry is **kept and completed** — new positions and metadata are appended to the existing
history entry alongside the active track.

**Rationale**: An aircraft that disappears for 20 minutes and reappears is the same flight.
Deleting its history on reappearance would lose the earlier trajectory segment. By keeping
the history entry and continuously appending new positions, the history builds a **complete
trajectory spanning all active/inactive cycles** within the 6-hour window. This is more
useful for reviewing flight paths and understanding an aircraft's full route.

**Implementation detail**: On each incoming position, if a history entry exists for that
`hex_ident`, its metadata (callsign, altitude, etc.) and positions array are updated in
sync with the active track. When the active track later expires, it is only moved to history
if no history entry already exists — the existing entry is already up-to-date and preserves
the full position chain across cycles.

### Visual Summary

```mermaid
graph TD
    Batch[adsb:message batch] --> Active[Active Map<br/>tracksRef]
    Batch -->|hex_ident in history| Sync[Sync positions + metadata<br/>to history entry]
    Active -->|5 min TTL expired<br/>not already in history| History[History Map<br/>historyRef]
    Active -->|5 min TTL expired<br/>already in history| Delete[Delete from active only<br/>history already up-to-date]
    History -->|6 hour TTL expired| Evicted[Garbage Collected]

    Active -->|matchesFilters| FilteredActive[tracks state]
    History -->|matchesFilters| FilteredHistory[history state]

    FilteredActive --> MapActive[Map: markers + trajectories]
    FilteredHistory -->|if showHistory| MapHistory[Map: dimmed trajectories only]
    FilteredActive --> TableActive[Table: active rows]
    FilteredHistory -->|if showHistory| TableHistory[Table: dimmed rows + last seen]

    style Active fill:#81C784
    style History fill:#FFD54F
    style Evicted fill:#E57373
    style Sync fill:#CE93D8
    style Delete fill:#90A4AE
    style MapHistory fill:#FFD54F,stroke-dasharray: 5 5
    style TableHistory fill:#FFD54F,stroke-dasharray: 5 5
```

### localStorage Keys

See the complete localStorage keys table in the [Simulated Flights](#simulated-flights-demo-mode) section.

---

## DuckDB Persistent History

### Overview

Alongside the in-memory 6-hour history (session-only), the application maintains a **file-backed DuckDB database** that persists all aircraft positions across app restarts. Every 500ms flush writes the current position batch to `adsb_history.db` in the Tauri app data directory.

The two systems are complementary:

| Feature | In-Memory History | DuckDB Persistent History |
|---------|-------------------|--------------------------|
| **Scope** | Current session only | Survives app restarts |
| **TTL** | 5 min active → 6h history | No TTL (use `prune` or manual) |
| **Query** | Filter via React context | SQL queries via Tauri commands |
| **UI access** | "Show history" toggle | Query commands (UI TBD) |
| **Storage** | ~420 KB for 200 aircraft | ~128 bytes/row (grows indefinitely) |

### Storage Engine (`adsb-data-engine` crate)

**Location**: `adsb-data-engine/src/storage.rs`

**Database**: `StorageHandle` wraps an `Arc<Mutex<Connection>>` (thread-safe DuckDB connection).

**Schema** (four tables: merged positions, raw messages, flights, status events):

```sql
-- Merged positions: one row per aircraft per 500ms flush window
CREATE TABLE positions (
    hex_ident    TEXT NOT NULL,
    callsign     TEXT,
    latitude     DOUBLE,
    longitude    DOUBLE,
    altitude     DOUBLE,
    ground_speed DOUBLE,
    track        DOUBLE,
    vertical_rate DOUBLE,
    squawk       TEXT,
    is_on_ground BOOLEAN,
    timestamp_ms BIGINT NOT NULL,
    source_id    TEXT
);
CREATE INDEX idx_positions_ts     ON positions(timestamp_ms);
CREATE INDEX idx_positions_hex_ts ON positions(hex_ident, timestamp_ms);

-- Raw messages: every individual SBS-1 line for audit/replay
CREATE TABLE raw_messages (
    hex_ident         TEXT    NOT NULL,
    msg_type          TEXT,
    transmission_type INTEGER,
    timestamp_ms      BIGINT  NOT NULL,
    raw_message       TEXT    NOT NULL,
    source_id         TEXT
);
CREATE INDEX idx_raw_msgs_ts     ON raw_messages(timestamp_ms);
CREATE INDEX idx_raw_msgs_hex_ts ON raw_messages(hex_ident, timestamp_ms);

-- Status events: connection/feed/storage lifecycle audit trail
CREATE TABLE status_events (
    timestamp_ms   BIGINT  NOT NULL,
    event_type     TEXT    NOT NULL,  -- "feed", "socket", "pulsar", "storage"
    status         TEXT    NOT NULL,  -- "AppStart", "Connected", "Error", etc.
    detail         TEXT,
    source_id      TEXT
);
CREATE INDEX idx_status_events_ts      ON status_events(timestamp_ms);
CREATE INDEX idx_status_events_type_ts ON status_events(event_type, timestamp_ms);
```

The `status_events` table records connection and feed lifecycle events for audit purposes. Events are inserted via `StatusEventRecorder` (non-fatal). This table is **excluded from export/import** — status events are instance-local audit data. See [Status Event Audit Trail](#status-event-audit-trail) for full details.

The `raw_messages` table stores every valid MSG line at full granularity (hybrid format: raw CSV line + indexed key columns). It grows ~50x faster than `positions` since positions are merged per-aircraft per flush window. Both tables are pruned together by `prune(older_than_ms)`.

**Async/sync dual API**: All public methods are async (wrapping `tokio::task::spawn_blocking`) since DuckDB is a blocking C FFI library.

### Query Operations

| Method | Parameters | Returns | Description |
|--------|-----------|---------|-------------|
| `insert_batch` | `Vec<AircraftPosition>` | — | Persist a batch of merged positions |
| `insert_raw_batch` | `Vec<RawSbsRecord>` | — | Persist a batch of raw SBS-1 messages |
| `query_bbox` | `BboxQuery` | `Vec<PositionRecord>` | All positions in lat/lon box + time window |
| `query_bbox_arrow` | `BboxQuery` | `Vec<u8>` (IPC) | Same as `query_bbox` but returns Arrow IPC bytes |
| `get_trajectory` | `TrajectoryQuery` | `Vec<PositionRecord>` | Full path for one aircraft |
| `get_trajectories_batch_arrow` | `Vec<(TrajectoryQuery, flight_id)>` | `Vec<u8>` (IPC) | Batch trajectory query — returns all flights in a single Arrow IPC stream with `flight_id` column |
| `get_aircraft_summary` | `start_ms?`, `end_ms?` | `Vec<AircraftSummary>` | Stats for all aircraft seen |
| `get_flight_summary` | `FlightSummaryQuery` | `Vec<FlightSummary>` | Per-flight stats with segmentation |
| `get_flight_summary_arrow` | `FlightSummaryQuery` | `Vec<u8>` (IPC) | Same as `get_flight_summary` but returns Arrow IPC bytes |
| `get_storage_stats` | — | `StorageStats` | Row count, DB size, flight count, raw msg count, age |
| `get_time_distribution` | `TimeDistributionQuery` | `Vec<TimeDistributionBucket>` | Bucketed message counts over time range |
| `get_detection_range` | `DetectionRangeQuery` | `Vec<DetectionRangeSector>` | Max detection distance per 10-degree azimuth sector |
| `query_raw_messages` | `RawMessageQuery` | `Vec<RawSbsRecord>` | Raw SBS lines by hex_ident + time range, oldest first, every match (no row cap) |
| `get_raw_messages_arrow` | `RawMessageQuery` | `Vec<u8>` (IPC) | Same as `query_raw_messages` but returns Arrow IPC bytes |
| `insert_status_event` | `StatusEvent` | — | Persist a single status lifecycle event (low-frequency `execute`, not Appender) |
| `query_status_events` | `StatusEventQuery` | `Vec<StatusEvent>` | Query events with optional time/type filters, DESC order, default limit 500 |
| `prune` | `older_than_ms` | deleted row count | Delete old data from both tables |
| `checkpoint` | — | — | Flush WAL to disk (call before releasing connection) |
| `export_database` | `PathBuf` | — | Copy DB to target path via ATTACH + CREATE TABLE AS (non-blocking to recording) |
| `swap_database` | — | `String` (snapshot path) | Archive current DB as snapshot and start fresh (zero-loss atomic swap) |

### Data Flow

```
[SBS-1 messages from dump1090]
        ↓
  [bridge.rs — every 500ms]
        ↓
  ┌──────────────────────────────────┐
  │  insert_batch(positions, tz)     │   → DuckDB: positions table (merged, always UTC ms)
  │  insert_raw_batch(raw_msgs, tz)  │   → DuckDB: raw_messages table (every SBS line)
  │  emit("adsb:message", ...)       │   → Frontend: in-memory AircraftTrackingContext
  └──────────────────────────────────┘
        ↓
  [DuckDB file on disk]
  ~/.config/adsb-pulsar-client-desktop/adsb_history.db
        ↓
  [Frontend query via invoke()]
  queryBboxArrow / getTrajectoryBatchArrow / getFlightSummaryArrow / getRawMessagesArrow / getStorageStats / ...
```

### Accessing DuckDB Data from the Frontend

DuckDB query commands are available in `src/lib/commands.ts`. High-throughput queries use **Arrow IPC** variants (see [Arrow IPC Query Pipeline](#arrow-ipc-query-pipeline)):

```typescript
import {
  getFlightSummaryArrow, getTrajectoryBatchArrow, queryBboxArrow,
  getRawMessagesArrow, getAircraftSummary, getStorageStats, getRangePreview
} from "@/lib/commands";
import {
  arrowToFlightSummaries, arrowToTracks, arrowToPositionRecords, arrowToRawSbsRecords
} from "@/lib/arrow-utils";

// Check storage health:
const stats = await getStorageStats();

// Count what a time range holds (the Browse preview):
const preview = await getRangePreview(start, end);

// Load the flights in a time range (Arrow IPC):
const bytes = await getFlightSummaryArrow({ start_ms: start, end_ms: end });
const flights = arrowToFlightSummaries(bytes);

// Load trajectories for multiple flights in a single batch (Arrow IPC):
const queries = flights.map(f => [
  { hex_ident: f.hex_ident, start_ms: f.first_seen_ms, end_ms: f.last_seen_ms },
  f.flight_id,
] as [TrajectoryQuery, string]);
const trackBytes = await getTrajectoryBatchArrow(queries);
const tracks = arrowToTracks(trackBytes, flights);

// Query a geographic bounding box (Arrow IPC):
const bboxBytes = await queryBboxArrow({
  north: 46.0, south: 45.0, east: -73.0, west: -74.0,
  start_ms: now - 86_400_000, end_ms: now, limit: 10_000,
});
const positions = arrowToPositionRecords(bboxBytes);
```

### UI: DB History Panel

Historical queries are surfaced through the **DB History Panel** — a first-class dockable/floating panel (see [DB History Panel](#db-history-panel)). The panel provides:
- **Stats strip**: Row count, flight count, flight size, raw message count, raw size, total DB size, oldest/newest timestamps (via `getStorageStats`)
- **Time range picker**: Uncontrolled `datetime-local` inputs (WKWebView-safe pattern)
- **Flight list**: Load results from `getFlightSummaryArrow` (after the Browse preview, see [Browse, then Load](#browse-then-load)) → `arrowToFlightSummaries()`, load trajectories via `getTrajectoryBatchArrow` → `arrowToTracks()`. The list is a `DataGrid` (`components/db-history/flightColumns.tsx`): Callsign, Hex, Source, First/Last seen, Dur, Pts, Min/Max alt, newest last-seen first by default. See [Flight sources](#db-history-flight-sources) for the Source column.
- **Analytics**: recharts-based time distribution bar chart + altitude histogram (via `getTimeDistribution`)
- **Track management**: Loaded tracks go into the `dbHistory` category (cyan, independent from `imported`)

### Design Decisions

**Why DuckDB over SQLite?**
DuckDB is an OLAP (analytical) engine — it handles range scans and aggregations over millions of rows efficiently. SQLite is OLTP-oriented and would be slower on `SELECT ... WHERE timestamp_ms BETWEEN ...` over large datasets. DuckDB also supports `ST_Distance` spatial queries via its `spatial` extension for future geo-aware queries.

**Why a separate `adsb-data-engine` crate?**
Isolating parser + storage in a shared workspace crate lets the data engine be tested independently of Tauri. The `sbs_parser.rs` tests don't need a Tauri runtime. The storage tests use an in-memory DuckDB (`StorageConfig { db_path: None }`).

**UTC-only storage — timezone is a parsing concern, not a storage concern**

`timestamp_ms BIGINT` always stores **true UTC epoch milliseconds**. The dump1090 timezone (`Config.dump1090_tz`) is applied by `parse_timestamp_to_ms(ts, tz)` at insertion time (bridge → DuckDB), converting the naive SBS-1 wall-clock string to UTC before writing. Display timezone is a separate UI concern handled by `useDisplayTz` in the frontend. This separation means:
- Stored data is timezone-agnostic and always comparable
- `dump1090_tz` changes take effect on the next flush without any DB migration
- Existing rows are not retroactively corrected when `dump1090_tz` changes

**Both DB History charts are in the display zone, and say which.** The time zone is a display choice, so the server stays in UTC: `get_hourly_heatmap` counts per UTC day and hour, as it always has. The time chart formats its bucket times with `useDisplayTz`. The heatmap used to show the UTC cells as they came, so in Local mode it disagreed with the time chart by the UTC offset, and neither said which clock it used. Now `buildHeatmapGrid` moves each UTC cell to the local day and hour its UTC hour starts in:
- **Exact in a whole-hour zone**, summer time included: each local hour is one UTC hour, so even distinct aircraft and flight counts carry over. On the autumn clock change the two UTC hours that land on the repeated local hour add up (aircraft seen in both count twice, for that one hour); the skipped spring hour stays empty, so the grid keeps 24 columns.
- **UTC in a half- or quarter-hour zone** (`heatmapDisplayZone`: India, Nepal, Newfoundland...). A local hour there straddles two UTC hours, and distinct counts cannot be split or added, so the heatmap shows UTC and its label's tooltip says why, rather than approximate.
- Days are date keys (the epoch of a local date's midnight UTC), labelled with `formatDayLabel` in UTC, never converted again.
- Both titles carry the zone (`· Europe/Paris`); `useDisplayTz().zoneName` is always a concrete IANA name. Changing Time Display re-renders both charts at once, with no new query.
- The tooltip's lookup (`buildHeatmapCellLookup`) is keyed in the same zone as the grid and adds up the same cells. It used to be keyed by UTC day and hour, so the colours moved to the local hour while the hover showed the UTC cell's numbers: the heatmap looked as if it ignored the setting.
- `formatAdaptiveTimeLabel` reads a missing zone as the machine's local zone, like `formatWithTz`. It used to default to UTC, and the panel passes no zone in Local mode, so the time chart drew UTC whichever mode was selected: switching appeared to do nothing. The chart now formats with the concrete `zoneName`.
- A first version passed the zone to the server, which grouped by local hour. It was dropped: the zone is a display concern, and for every whole-hour zone the browser's result is identical.

**A receiver on the wrong time zone is reported, not corrected.** The SBS-1 string carries no zone, so `"Local"` silently assumes the dump1090 host and this machine share one. In November 2026 the receiver's Pi was on Montréal time while the Mac was on CET, and every row was stored 6 h early. `insert_batch_sync` now compares each batch's newest timestamp with the clock (`zone_offset_minutes`): a whole number of quarter hours (within 2 min), between 30 min and 14 h, logs one warning per offset (`zone_warning`), e.g. "dump1090 timestamps are 6h00 behind this computer's clock". Normal latency, a stalled batch and a replayed recording do not match. Nothing is corrected automatically, because a replay of a recent file could match by chance; fix the receiver's time zone instead.

**Files**:
- `adsb-data-engine/src/geo.rs` — Pure geodesic math (haversine, bearing, sector mapping) for test validation
- `adsb-data-engine/src/sbs_parser.rs` — `parse_sbs_message`, `parse_sbs_raw_fields`, `extract_sbs_timestamp`
- `adsb-data-engine/src/storage.rs` — `StorageHandle`, `StorageConfig`, all query methods including detection range, raw messages, Arrow IPC variants, `write_arrow_ipc` helper, `checkpoint`, `export_database`, `move_database_to_snapshot`
- `adsb-data-engine/src/types.rs` — `PositionRecord`, `BboxQuery`, `TrajectoryQuery`, `AircraftSummary`, `FlightSummary`, `FlightSummaryQuery`, `StorageStats`, `RawSbsRecord`, `RawMessageQuery`, `TimeDistributionBucket`, `TimeDistributionQuery`, `DetectionRangeQuery`, `DetectionRangeSector`
- `src-tauri/src/lib.rs` — `init_storage()` returns `(handle, config)`, storage wrapped in `Arc<RwLock<...>>`
- `src-tauri/src/state.rs` — `SharedStorage` type alias, `StorageAvailability` enum, `storage_config` field
- `adsb-data-engine/src/ingest.rs` — `persist_batch()` + `persist_raw_batch()` read-lock `SharedStorage` on every 500ms flush (moved out of `bridge.rs` in the Phase 2 refactor)
- `src-tauri/src/commands.rs` — historical query commands + storage management: `get_storage_status`, `release_storage`, `reclaim_storage`, `export_database`, `swap_database`
- `src/lib/commands.ts` — TypeScript wrappers: `queryBbox`, `queryBboxArrow`, `getTrajectory`, `getTrajectoryBatchArrow`, `getAircraftSummary`, `getFlightSummary`, `getFlightSummaryArrow`, `getStorageStats`, `getTimeDistribution`, `getRawMessages`, `getRawMessagesArrow`, `getStorageStatus`, `releaseStorage`, `reclaimStorage`, `exportDatabase`, `swapDatabase`
- `src/lib/arrow-utils.ts` — Arrow IPC converters: `arrowToTracks`, `arrowToFlightSummaries`, `arrowToPositionRecords`, `arrowToRawSbsRecords`
- `src/lib/types.ts` — TypeScript mirrors of all DuckDB types + `FlightSummary`, `FlightSummaryQuery`, `StorageAvailability`
- `src/components/MetricsBar.tsx` — DB status button (release/reclaim) + Export DB button

---

## Storage Management (Release/Reclaim/Export)

### Problem

DuckDB uses exclusive file locking — no multi-process concurrent access. The Tauri app holds a read-write connection to `adsb_history.db` for its entire lifetime, so external tools (DuckDB CLI, Python scripts) get "database locked".

### Solution

Two complementary operations, both controlled from the `MetricsBar` footer:

#### Release/Reclaim

**Release**: Temporarily drops the DuckDB connection so external tools can access the original `.db` file.
1. Write-locks `SharedStorage`
2. Runs `CHECKPOINT` to flush the WAL
3. Sets the inner `Option` to `None`
4. Emits `adsb:storage-status` event with `released`

While released: recording batches are silently dropped (relay task read-locks, sees `None`, skips). All query commands return "Storage not available".

**Reclaim**: Reopens the database from the stored `StorageConfig`.
1. Opens a new `StorageHandle` from `storage_config`
2. Write-locks `SharedStorage`, sets to `Some(handle)`
3. Emits `adsb:storage-status` event with `available`
4. Recording resumes on the next 500ms flush

#### Live Export

**Export**: Copies the database to a user-chosen path without stopping recording.
1. Read-locks `SharedStorage`
2. Runs `CHECKPOINT` (flush WAL)
3. Runs `ATTACH target_path AS export_db`
4. Runs `CREATE TABLE export_db.positions AS SELECT * FROM positions`
5. Runs `CREATE TABLE export_db.raw_messages AS SELECT * FROM raw_messages`
6. Runs `DETACH export_db`

This all runs within the existing connection — recording continues uninterrupted. The frontend uses the Tauri `save()` dialog to pick the target path.

#### Database Import (Merge)

**Import**: Merges records from an external `.db` file into the current database with deduplication.
1. User clicks "Import DB" → native `open()` file picker (`.db` filter)
2. Read-locks `SharedStorage`
3. Runs `ATTACH 'path' AS import_db (READ_ONLY)`
4. Preview: queries `COUNT(*)`, `MIN/MAX(timestamp_ms)` per table → shown in confirmation dialog
5. On confirm: `INSERT INTO positions SELECT * FROM import_db.positions WHERE NOT EXISTS (... dedup on hex_ident + timestamp_ms)`
6. Same for `raw_messages` (dedup on hex_ident + timestamp_ms + raw_message)
7. `DETACH import_db` (always, even on error)

Recording continues uninterrupted. The inner `Mutex<Storage>` serializes the INSERT with ongoing recording flushes — a brief pause may occur for large imports.

### Shared Storage Architecture

```
AppState.storage: Arc<tokio::sync::RwLock<Option<StorageHandle>>>
                  ──────────────────────────────────────────────
                            │                    │
                   relay_messages()        query commands
                   (read-lock per flush)   (read-lock per call)
                            │                    │
                   release_storage()       reclaim_storage()
                   (write-lock)            (write-lock)
```

**Why `tokio::sync::RwLock`** (not `std::sync`): Query commands are async and hold the read lock across the `.await` of `spawn_blocking` calls. `std::sync::RwLock` would block the async runtime.

### UI (MetricsBar)

Two elements in the footer metrics bar:

| Element | Condition | Appearance | Action |
|---------|-----------|------------|--------|
| **DB button** | `available` | Lock icon + "DB" (subtle) | Click → release |
| **DB Released** | `released` | Unlock icon + "DB Released" (amber) | Click → reclaim |
| **Swap DB** | `available` | Rotate icon + "Swap DB" | Click → swap (archive + fresh DB) |
| **Export DB** | `available` | Download icon + "Export DB" | Click → save dialog → export |
| **Import DB** | `available` | Upload icon + "Import DB" | Click → open dialog → preview → confirm → import |
| *(hidden)* | `unavailable` | Not rendered | — |

The export button shows "Exporting..." with disabled state during the operation.

### Events

| Event | Payload | When |
|-------|---------|------|
| `adsb:storage-status` | `StorageAvailability` (`"available"` / `"released"`) | After release or reclaim |

#### Database Swap (Rolling Snapshot)

**Swap**: Archives the current database as a timestamped snapshot and starts fresh — analogous to log rotation. Zero data loss: the `SharedStorage` is never `None` during the swap.

Sequence:
1. Pre-create a fresh `StorageHandle` at a staging path (`adsb_history_next.db`) — outside any lock
2. Write-lock `SharedStorage`: take old handle, insert new handle (atomic swap)
3. Release write-lock — relay task resumes immediately with the new DB
4. Checkpoint old handle (flush WAL), then drop it (close connection)
5. `fs::rename(adsb_history.db → snapshots/adsb_history_{timestamp}.db)`
6. `fs::rename(adsb_history_next.db → adsb_history.db)`
7. Emit `adsb:storage-status` with `available`

The rename in step 6 is safe on Unix: the active connection holds an fd to the inode, not the pathname.

`move_database_to_snapshot()` is a free function in `adsb-data-engine/src/storage.rs` — it creates parent dirs, renames the DB file, and renames the WAL file if present.

### Frontend Integration

`page.tsx` initializes `storageStatus` state from `getStorageStatus()` and listens for `adsb:storage-status` events. The status and handlers are passed to `MetricsBar` as props.

---

## DB History Panel

### Overview

The DB History Panel is a **first-class dockable/floating panel** that provides rich browsing, loading, and analytics for DuckDB-persisted aircraft history. It replaces the previous `HistoryBrowser` component (which was a cramped `<details>` section inside `Filters.tsx` that loaded tracks into the `imported` category).

### Architecture

The panel consists of three components:

| Component | Purpose |
|-----------|---------|
| `DBHistoryPanel` | Panel shell — docked (right-side flex sibling) or floating (fixed overlay), with resize/drag/pin/unpin |
| `DBHistoryContent` | Inner content — stats strip, time range picker, Browse preview (`db-history/RangePreview`), flight list, load/clear buttons |
| `DBHistoryAnalytics` | recharts-based analytics — time distribution bar chart (cyan), altitude histogram (indigo), summary stats |

### Panel Modes

**Docked mode** (`floating === false`): Renders as a flex sibling of the map in the map row (right side). Three sub-states:
1. **Hidden**: `dbHistoryOpen === false` — panel not rendered at all
2. **Collapsed**: 32px strip with `<<` expand button (cyan-tinted)
3. **Expanded**: Full panel (240–560px) with left-edge resize handle, content, and unpin button

**Floating mode** (`floating === true`): Renders at the document root with `position: fixed; z-index: 50`. Draggable via title bar, resizable via bottom-right corner handle. Close button (x) hides, pin button docks.

When switching docked to floating, position/size come from persisted localStorage values.

### Track Category: `dbHistory`

Loaded trajectories go into the `dbHistory` track category (4th category in `AircraftTrackingContext`), separate from `imported`:

- **Color**: Cyan (`#06b6d4`) on map and in table
- **Filtering**: NOT filtered by live Filters — controlled entirely by the DB History panel
- **Map layer**: Renders between history and imported layers
- **Table section**: Dedicated "DB History" collapsible section (cyan-900/20 background)
- **Selection**: `isDbHistorySelection` drives a cyan "DB HISTORY" badge in `AircraftDetailsPanel`

### Browse, then Load

Browse counts and Load computes. On a 10 GB database a 3-month range used to
start eight to ten queries on one click: the aircraft summary (a `GROUP BY`
over `positions`), the flight list, the histogram, radar, heatmap and message
types. Choosing a range now only previews it.

| Step | Started by | Queries | Shows |
|------|-----------|---------|-------|
| **Browse** (`doPreview`) | a preset, *Browse* (Custom), Refresh before a load | `get_range_preview` alone | `RangePreview` (`components/db-history/RangePreview.tsx`): Aircraft, Flights, Positions, Raw msgs, OpenSky states and tracks (when any), first and last position, and a **Load** button |
| **Load** (`doLoad`) | *Load*, Refresh once loaded, chart zoom, the *Include OpenSky flights* toggle once loaded | the full set (below), plus `get_range_preview` again | flight list and Analytics; the preview tiles get the load-time counts |
| **Sections** (`useDbRateStats`, `RejectedPositions`) | opening Message Rates or Rejected Positions, once loaded | `get_rate_stats` ×3, `get_rejected_positions` | the loaded range; before Load an open section says "Load the range…" and queries nothing |
| **Histogram** (`doTimeBuckets`) | granularity or metric change, once loaded | `get_time_distribution` + `get_message_type_distribution` | only the histogram and the message-type stack |

- **`get_range_preview`** (`adsb-data-engine/src/storage/range_preview.rs`, via
  `tool_service::get_range_preview`). Plain `COUNT`/`MIN`/`MAX` statements on
  `flights`, `positions`, `raw_messages`, `opensky_states` and `opensky_tracks`.
  Flights use the flight list's overlap rule, so *Flights* in the preview is the
  length of the list Load returns. The OpenSky counts give 0 when a server has no
  such tables.
- **One table per statement.** In remote mode each table is a view over the
  Quack-attached catalog. One SELECT with a subquery per table would make several
  remote scans and fail with *"Multiple streaming scans"*.
  `a_remote_client_previews_a_range_over_quack` pins this.
- **Load loads the previewed range** (`BrowseState.range`), not whatever the
  Start/End inputs say now. Analytics and the select-all fast path read the same
  range.
- **Stale answers are dropped** (`browse-reducer.ts`). Each request carries a
  sequence number: `seq` for previews, `loadSeq` for loads (reset by a new
  preview), `bucketsSeq` for histogram-only requests. A slow 3-month load cannot
  land over a 24 h preview chosen meanwhile. A refresh or zoom runs a preview and
  a load of the same range together, and a preview answering mid-load leaves the
  phase at `loading`.
- **A new preview clears the loaded results**, so the counts and the charts on
  screen always describe the same range.
- `onBrowse` (the weather-in-history clock) and `onSummariesLoaded` fire on Load,
  not on Browse.
- **Load re-reads the counts.** The recorder keeps writing between Browse and
  Load, so the two used to disagree by a few rows (Positions 1 333 927 against
  1 333 929). Load runs `get_range_preview` again, in place of the
  `get_raw_message_count` and `get_opensky_state_count` it used to run, and
  its `preview` part replaces the preview with it (or keeps the old one if it
  failed). Every count on screen is then from the same moment.
- **Each answer shows as it arrives.** Load's queries run together, and each
  one dispatches its own `LOAD_PART` (flights, summaries, timeBuckets,
  messageTypes, detection, heatmap, preview) when it answers, so the flight
  list does not wait for the slowest chart. A failed query is an empty part.
  `LOAD_DONE`, once every query has answered, sets the phase to `loaded`, which
  is what Message Rates, Rejected Positions, histogram re-queries and the
  *Reload* label wait for. Parts and the end carry the load's `seq`, so a
  superseded load's late answers are dropped. The flights part waits for the
  OpenSky reads when *Include OpenSky flights* is on, since it merges both.
- **Concurrency, measured** (30 days of the real recorder, remote mode,
  `examples/load_timing_probe.rs`). The engine runs one statement at a time
  per connection, so the queries execute in turn: about 310 ms in all, the
  slowest the message types and the counts (~100 ms each). Separate
  connections per query brought it to ~245 ms, not worth more Quack
  connections; DuckDB already uses every core inside each query. The desktop
  side was the cost: `mergeFlightSources` took 346 ms (see Flight sources).
- **No figure appears twice.** The preview *counts* (Aircraft, Flights,
  Positions, Raw msgs, OpenSky states · tracks). Analytics shows only what has
  to be computed from loaded data (below).

### Analytics (recharts + custom SVG)

When **Load** runs, `getAircraftSummary`, `getTimeDistribution`, `getMessageTypeDistribution`, `getHourlyHeatmap` and `getDetectionRange` (if a receiver is configured) are fetched together, and each chart fills in as its query answers (above). The analytics are displayed in a collapsible `<details>` section:

1. **Summary tiles**: figures the preview cannot give (plain flex, no charting library). **Avg duration** and **Max duration**, each as *receiver · OpenSky* (`computeDurationStats`, `lib/db-history-analytics.ts`). The receiver half uses the gap-segmented `flights`; the OpenSky half uses the tracks the load built, which exist only with *Include OpenSky flights* on, otherwise "—" with a tooltip saying so. **OpenSky states · tracks · track positions**, from the load-time `RangePreview` (track positions = the waypoints of the stored `/tracks` flights overlapping the range), shown when any is > 0. The counts (Aircraft, Flights, Positions, Raw msgs) live in the Browse preview only
2. **Time distribution**: `<BarChart>` with cyan bars, ~120px tall, labels formatted as HH:MM in the user's display timezone. A metric toggle (Positions / Aircraft / Raw Msgs) selects what the bars count — position rows, distinct aircraft, or raw SBS-1 messages. Under **Raw Msgs** a *By type* toggle (on by default, remembered in `localStorage` key `adsb-dbhist-raw-by-type`) stacks each bar by SBS-1 transmission type (MSG,1–8, plus a neutral *Other* for unparsed types), with a legend of the types present and a tooltip listing the hovered bucket's non-zero types and total. Each legend entry is a single-click toggle for its segment (hidden set in `localStorage` key `adsb-dbhist-hidden-types`); the Y axis rescales to what is shown, the tooltip total sums only visible types ("N of M" when some are hidden), and the last visible type cannot be switched off. Double-clicking a label isolates that type when every type is on, and shows all types otherwise (the chart is never empty, so "all off" means "only this one"). The two `click`s that precede a `dblclick` cancel each other out, so no click-delay timer is needed and single clicks stay instant. If a stored preference hides every type present in a new range, all are drawn. The same selection also filters the Message Types section (see the shared MSG-type filter below)
   - **Message types**: each type's count and share over the whole range, shown whatever the metric, as horizontal direct-labeled **Bars** and/or a **Pie** (donut) with a key beside it (hovering a slice or key row dims the others). Bars and Pie are independent switches, not a choice: both can be on (pie below bars), and the last one on refuses to switch off so the section is never empty. `#` and `%` switch counts and percentages on and off independently, applying to both displays. All four switches persist (`adsb-dbhist-msgtype-show-bars`, `-show-pie`, `-show-count`, `-show-pct`). The pie is hand-rolled SVG from `buildPieSlices` rather than Recharts, so it renders, and is tested, under jsdom; a lone 100% slice is drawn as a `<circle>` because an SVG arc cannot start and end at the same point. Same data as the stack, summed over buckets — one query (`get_message_type_distribution`) feeds both, fetched in `doLoad` (and `doTimeBuckets`) with the histogram's `num_buckets` so the stack lines up with the totals bucket for bucket. A failure degrades to `[]` rather than failing the browse
   - Colors: the 8-slot categorical palette (dark steps, validated against the slate-900 surface), assigned **by type number, never by rank**, so a type keeps its color whichever others are present
   - Bucketing uses integer `//`. It used `CAST(ts / w AS BIGINT)` until this change: DuckDB's `/` is float division and `CAST` rounds, so every row past a bucket's midpoint was counted in the *next* bucket (`test_time_distribution_floors_into_containing_bucket`)
3. **Altitude histogram**: `<BarChart>` with indigo bars, ~100px tall, 10 bins of 5000ft each (0–50k ft)
4. **Detection range radar**: Custom SVG polar chart showing max detection distance by 10-degree azimuth sector. Only shown when receiver location is configured and sectors have data.
   - **Rings at round steps.** A selector (Auto / 10 / 25 / 50 / 100 NM, default 25, `localStorage` key `adsb-radar-ring-step`) sets the ring spacing. At most 5 rings: a step that would need more moves up to the next one (Auto starts at 10; past 200 NM, multiples of 200). The outermost ring sits on the chart edge and **every shape is scaled to it**, not to the max range, so a 25 NM wedge reaches the 25 NM ring.
   - **Density** is a toggle that works with either mode, not a third mode. Cells are colored by position count on the activity heatmap's ramp (`src/lib/heatmap-color.ts`, shared), relative to the busiest cell, and the tooltip lists the count of each ring band. **Not linearly**: density falls off steeply with distance, so most cells held a few percent of the busiest one and landed in the ramp's near-transparent slate band (the radar looked dull). `densityIntensity` maps `t` to `0.15 + 0.85·√t`, so sparse cells spread over the cyan range and every non-empty cell is visible. The activity heatmap keeps its linear scale. Both modes stay polar; only the radial cell length differs:
     - **Polar**: one cell per 10° sector × ring band (at most 36 × 5 = 180 paths); the wedges' fill drops to a 6% veil (more cyan on top washed the amber out).
     - **Polygon**: one cell per 10° sector × **10 NM** (`POLYGON_DENSITY_CELL_NM`), re-binned from the backend's 5 NM bins; the polygon fill drops to a 5% veil. When the scale is not a multiple of 10 (25 NM steps give 75 or 125 NM), the last cell is clipped at the outer ring (`buildDensityCells`'s `scaleNm`). At most 36 × 40 paths on a 400 NM scale.
     - **Cells are clipped to the range shape** (`<clipPath>` holding the polygon, or the wedges in Polar). A cell is a whole band and a ±5° arc, while the shape stops at each sector's max range and the polygon joins sector centres with straight lines, so unclipped cells spilled past the outline.
     - Tried and dropped: a fine 5 NM radial heatmap in Polar (rings only a scale, wedges as outlines). The user preferred colour per sector × ring there.
   - Mode and density are session state; only the step is remembered.

**Chart styling ("glass")**, shared through `src/lib/chart-style.ts` (pure, tested) — Recharts plus hand-rolled SVG, no new dependency:
- Bars are drawn by a custom `shape` (`glassBar`): a translucent fill with a **solid 1.25px top edge** in the series colour, top corners rounded to 4px (`roundedTopRectPath` / `topEdgePath`, radius clamped for thin or short bars). The edge carries identity at full strength, so the transparency never costs colour recognition.
- Single-series charts (time distribution, altitude) fill with a vertical **fade gradient** (85% → 20%); gradient ids come from `useId`, sanitised for `url(#…)`.
- The stacked histogram stays at **80%** opacity, flat rather than graded, because translucent stacked segments blend into each other; segments are separated by a 1px gap and only the top one is rounded. Its entry animation is **off**, so a filter click re-lays out the stack instantly.
- **One MSG-type filter, shown in two places.** `DBHistoryAnalytics` owns the hidden set (`localStorage` key `adsb-dbhist-hidden-types`) and passes a `TypeFilter` to both the stacked histogram's legend (`dbhist-type-legend-*`, Raw Msgs only) and a filter row in Message Types (`msgtype-filter-*`, any metric). Hiding a type in either place hides it in both. The logic is pure in `db-history-analytics.ts`: `visibleTypes` (never empty), `toggleHiddenType` (click; refuses to hide the last visible type), `toggleAllHiddenTypes` (double-click: isolate, or show all), and `rebaseShares`. Message Types recomputes shares over the visible types, so the donut still sums to 100% and its centre shows the visible total.
- **No hover dimming anywhere.** Filtering is the selection tool. An earlier hover highlight left a clicked-away type "hovered", so every remaining type sat at 25% and the filter looked broken. Hover only drives the donut's centre readout and slice lift. `DBHistoryAnalytics.render.test.tsx` renders the real Recharts bars (fixed-size `ResponsiveContainer`, animation off) to pin the filtering.
- The pie is a **donut**, 120px (hole 60% of the radius) showing the total in compact notation, or the hovered type's share (count when only `#` is on); a hovered slice lifts 2.5px along its bisector.
- Tooltips are **frosted** (`rgba(15,23,42,0.72)` + `backdrop-filter: blur`), the hover cursor is a faint band, and charts have faint dashed horizontal gridlines.

Pure utility functions in `src/lib/db-history-analytics.ts`:
- `buildAltitudeBins(summaries)` — 10 bins, places each aircraft by `max_altitude`
- `computeDbHistorySummary(summaries)` — totals + weighted average duration
- `formatTimeChartData(buckets, tzName?, rangeMs?)` — formats bucket timestamps as adaptive labels (HH:MM / MMM DD HH:MM / MMM DD depending on range)
- `buildStackedTypeData(rows, tzName?, rangeMs?)` / `buildMessageTypeTotals(rows)` — pivot long-format `MessageTypeBucket` rows into zero-filled stacked bars, or per-type totals with percentages; `MESSAGE_TYPES` holds the fixed order, labels and colors
- `buildPieSlices(totals, cx, cy, r)` — clockwise-from-12-o'clock slice paths for the Message Types pie

Pure SVG geometry functions in `src/lib/detection-radar.ts`:
- `computeMaxRange(sectors)` — max distance across all sectors (min 1)
- `polarToCartesian(bearingDeg, normalizedRadius, center, maxRadius)` — aviation convention (0 = North/up)
- `buildRadarPoints(sectors, config?, scaleNm?)` — 36 cartesian points from sector data, normalized to `scaleNm` (default: max range; the component passes the outer ring)
- `buildRadarPath(points)` — closed SVG path string
- `buildSectorWedges(sectors, config?, scaleNm?)` — polar-mode wedges, same scale rule
- `resolveRingStep(maxRange, choice)` — `{ stepNm, ringCount, outerNm }`, at most `MAX_RINGS` (5)
- `buildDistanceRings(maxRange, step, config?)` — concentric rings at multiples of the resolved step
- `rebinBandCounts(bandCounts, binNm, stepNm, ringCount)` — folds the backend's 5 NM bins into ring bands; beyond the outer ring lands in the last band, so the total is kept
- `densityIntensity(t)` — square-root ramp position with a 0.15 floor for non-empty cells
- `buildDensityCells(sectors, stepNm, ringCount, config?, binNm?, scaleNm?)` — annular-sector paths with count and `t`; radii normalized to `scaleNm` and clipped at it
- `buildCardinalLabels(config?)` — N, E, S, W label positions

The detection range computation runs entirely in DuckDB (haversine + bearing trig in SQL), returning only up to 36 pre-bucketed sectors regardless of dataset size. The Rust `geo` module provides reference implementations for test validation.

**Distance bands are opt-in.** `DetectionRangeQuery.band_width_nm` (the desktop sends `RADAR_BAND_WIDTH_NM` = 5) adds `band_counts` to each sector: positions per `[i·w, (i+1)·w)` NM, trailing zeros trimmed. Without it the field is omitted from the JSON, so the agent's `getDetectionRange` tool and `adsb-data-server` see the same payload as before. The query uses `GROUP BY GROUPING SETS ((sector), (sector, band))` and tells the rows apart with `GROUPING(band)`. This keeps it to one pass: the glitch filter's window functions run once, and `flight_count` stays a real `COUNT(DISTINCT)`, which summing the bands could not give. The bins are 5 NM because every selectable step is a multiple of 5, so changing the step only re-buckets in the browser and needs no new query. A width that is not a finite positive number is rejected; it is formatted into the SQL as a literal, so the existing bind parameters keep their order.

**Decode glitches are left out.** A sector's value is a maximum, so one bad fix sets it: the live database held positions at 71°N 115°W and in the mid-Atlantic, in the middle of tracks over western France, and the radar showed 3,695 NM. A position is kept only if one of its aircraft's two fixes before or after (`LAG`/`LEAD` over `hex_ident`) could reach it at `PLAUSIBLE_MAX_SPEED_KT` (1000 kt) plus `POSITION_JITTER_NM` (0.5 NM); the second neighbour lets the fixes around a glitch see past it. A position with no neighbour is kept. On that database this dropped 9 of 1.56 M positions and brought six sectors from 138-3,695 NM back to 43-120 NM.

**Glitches also come in self-consistent bursts.** Seen 2026-11-21: 4CAE9A had two fixes at 83.7°N 58°E, 0.06 NM and 0.9 s apart, in the middle of a track over France. Each one is a plausible neighbour of the other, so both passed the speed test and the radar showed 2,400 NM at 10°. dump1090 decodes later frames relative to the last fix, so one bad global CPR decode can carry over to the next few frames. The query therefore also drops anything farther than `MAX_RECEPTION_RANGE_NM` (500 NM) from the receiver. That's about twice the radio horizon at FL450 (~270 NM), which leaves room for tropospheric ducting. The neighbour test is shared with the quarantine sweep below as SQL builders (`plausible_fix_sql`, `NEIGHBOUR_COLUMNS_SQL`, `haversine_nm_sql`).

### Quarantined positions (`rejected_positions`)

Filtering at query time fixed only the radar. The H3 map, trajectories and stats still drew the glitches. So the **ingest owner moves them out of `positions`** into `rejected_positions`: the same 12 columns, plus `reason`, `distance_nm` and `rejected_at_ms`. Nothing is lost, and `raw_messages` is untouched.

| Reason | Rule |
|---|---|
| `out_of_range` | more than `MAX_RECEPTION_RANGE_NM` from the receiver (skipped when no receiver is configured) |
| `implausible_speed` | fails the neighbour test, computed **among in-range fixes only** |

The order matters. A real fix whose only neighbours are a far glitch pair would fail the speed test along with the pair. Setting out-of-range fixes aside first lets it reach its true neighbours (`test_quarantine_neighbours_skip_out_of_range_fixes`).

- **Who sweeps.** The data server does, on each maintenance tick before the checkpoint, using `receiver_latitude/longitude` that `render-config.py` now copies from `[receiver]` (or `site` for a fleet). The desktop does too, in embedded mode only (`src-tauri/src/quarantine.rs`, every 5 min, first run 30 s after launch), reading the receiver from its config on each tick. In remote mode `quarantine_positions_sync` is a no-op: the daemon owns the observed tables, and the views are not ours to write.
- **`QuarantineCursor`** (engine) is shared by both. It sweeps `[watermark − 10 min, now − 60 s]`. The 60 s settle delay lets the next neighbours arrive. The 10 min overlap catches fixes whose dump1090 timestamp lags the wall clock. The watermark starts at 0, so the first sweep backfills the whole history. The sweep is idempotent and runs as one transaction (INSERT, then DELETE matching `hex_ident, timestamp_ms, latitude, longitude`, because `positions` has no key).
- `rejected_positions` is an **observed** table: it's in `OBSERVED_TABLES`, so a remote client reads it through a view, and an older daemon without it costs only that one view. Retention pruning and export include it.
- On the dev database (1.78 M positions) the rule set aside 11 `out_of_range` fixes (797–6,181 NM). It also set aside 168 `implausible_speed` fixes. 160 of those were mock-feed `TST00x` tracks jumping ~3,000 kt; the other 7 were single fixes of real aircraft jumping 120–195 NM in about 1 s and back.
- **Not yet handled** (step 2): `flights.position_count` and the altitude bounds still include quarantined fixes, and a glitch burst *within* 500 NM that agrees with itself still passes.
- **Receiver location is point-in-time and per receiver.** The range check measures each fix from its own receiver's location at the fix's time (`receiver_locations`), with the configured point only as a fallback. See [Receivers & Location History](#receivers--location-history).

**DB History → Rejected Positions** is a section between the analytics and Status Timeline, collapsed by default and mounted only when opened **and a range is loaded**, so a closed section, or a range only previewed, costs no query. It lists the rows for the loaded range (`BrowseState.range`, not the Start/End inputs), newest first, up to 500 (`get_rejected_positions` → `{ total, rows }`). Times use the panel's display zone.

- **Speed kt** (`implied_speed_kt`, speed rejects only) is the *lowest* speed at which any of the four neighbours reaches the fix. That's the number the rule judged: even the most lenient neighbour needs more than 1000 kt. Coincident timestamps count as 1 ms apart, so it stays finite (JSON has no infinity). The column came after the table did, so it is added with `ALTER TABLE … ADD COLUMN IF NOT EXISTS`. Speed rejects recorded without it are moved back to `positions` on open (`REQUEUE_UNSPEEDED_REJECTS_SQL`) and re-judged by the next sweep. That way one code path computes the speed, instead of a second one rebuilding neighbours from what is left.
- **Show on the map.** Each row has an eye; checkboxes drive *Show/Hide selected*, and there's also *Show/Hide all* (all rows listed). The shown set lives in `page.tsx` (`rejectedOnMap`), not in the section, so it stays on the map when the section or the panel is closed. `rejectedLayers` (`src/lib/map-gl/layers/rejected.ts`) draws, per row, a point coloured by reason and the H3 cell holding the fix at `zoomToH3Resolution(zoom)`, the density layer's resolution, so it outlines the cell the glitch used to inflate. Its info is the **same hover tooltip as every other dot**: `rejectedTooltipHtml` sits beside `dotTooltipHtml` in `lib/dot-tooltip.ts`, with the same layout (callsign, hex, altitude), the reason as the coloured tag, and the speed or distance it was judged on. It shares that file's escaping, since callsigns are whatever was received off the air, and the overlay's tooltip options (`direction: "auto"`, opacity 0.9). Rows are identified by `rejectedKey` (hex, time, lat, lon); `rejected_at_ms` is not part of it, so a re-sweep does not change a row's identity.

### Design Decisions

**Why a separate `dbHistory` category instead of reusing `imported`?**
The old `HistoryBrowser` loaded tracks into `imported`, conflating file imports with DB queries. This made it impossible to distinguish track sources in the UI, and clearing imported tracks also cleared DB history results. A separate category enables independent lifecycle, styling, and selection behavior.

**Why docked/floating dual mode?**
The panel can be large (analytics charts, aircraft list) but users also need full map visibility during live tracking. Floating mode gives maximum map area; docked mode keeps the panel always visible and spatially stable.

**Why recharts?**
React-native SVG charting (~45KB gzipped), composable with existing React patterns, no D3 dependency management. The two charts (time distribution + altitude histogram) use simple `<BarChart>` with minimal configuration.

**Why uncontrolled datetime inputs?**
Tauri's WKWebView on macOS has a bug where controlled React inputs (`value + onChange`) interfere with the native datetime segment picker, so these inputs were once uncontrolled (`defaultValue + ref`). They are controlled again today: `value` is `toZonedInput(startMs, resolvedTzName)`, so the fields follow the display zone, and `onChange` parses with `fromZonedInput`. *Browse* previews the inputs' range, and *Load* loads the range that was previewed.

### Files

- `src/components/DBHistoryPanel.tsx` — Panel shell (docked/floating)
- `src/components/DBHistoryContent.tsx` — Inner content (stats, Browse preview, Load, clear, multi-select + batch load to Live/Analysis)
- `src/components/db-history/RangePreview.tsx` — the Browse step's counts and the Load button (pure props)
- `src/lib/browse-reducer.ts` — panel state: phase (idle → previewing → previewed → loading → loaded), previewed range, request sequence numbers
- `src/components/DBHistoryAnalytics.tsx` — recharts analytics (time distribution, altitude histogram) + detection radar
- `src/components/DetectionRadar.tsx` — Custom SVG polar radar chart component
- `src/lib/db-history-analytics.ts` — Pure analytics utilities
- `src/lib/detection-radar.ts` — Pure SVG geometry utilities for radar chart
- `src/contexts/AircraftTrackingContext.tsx` — `dbHistoryRef`, `loadDbHistoryTracks`, `clearDbHistory`, `analysisRef`, `addAnalysisTracks`, `removeAnalysisTrack`, `clearAnalysis`
- `src/hooks/useAircraftTracks.ts` — Exposes `dbHistory` array (unfiltered) + `analysis` array (filtered)
- `src/app/page.tsx` — 10 localStorage state variables, header toggle, dual-mode rendering, mode-conditional props

---

## Status Event Audit Trail

### Overview

The application records connection and feed lifecycle events to a DuckDB `status_events` table for persistent audit purposes. This provides a historical timeline of app starts, feed starts/stops, connection state changes, storage release/reclaim, and errors — surviving app restarts.

### Architecture

```
[bridge.rs — client_task, socket_watchdog]
        ↓ (on transitions only)
  StatusEventRecorder.record(event)
        ↓ (read-lock SharedStorage)
  StorageHandle.insert_status_event(event)
        ↓
  DuckDB: status_events table
        ↓
  get_status_timeline Tauri command
        ↓
  StatusTimeline React component (DB History panel)
```

**`StatusEventRecorder`** is a thin wrapper around `SharedStorage`:
- Non-fatal: failures are logged with `warn!`, never propagated
- Non-blocking: read-locks storage, uses async `insert_status_event`
- Cheap to clone (Arc<RwLock> internals) — cloned into background tasks

### Instrumented Events

| Source | Event Type | Status | When |
|--------|-----------|--------|------|
| `lib.rs` init | Feed | AppStart | App launches with storage available |
| `commands.rs` | Feed | Started | User clicks Start |
| `bridge.rs` client_task | Feed | Connecting | Feed client starting |
| `bridge.rs` watchdog | Socket | Connected | First message received |
| `bridge.rs` watchdog | Socket | Degraded | No message for `read_timeout + 10s` |
| `bridge.rs` watchdog | Socket | ConnectionLost | No message for `read_timeout + 30s` |
| `bridge.rs` client_task | Feed | Error | Fatal error (with detail) |
| `bridge.rs` client_task | Feed | Stopped | Client task exits normally |
| `commands.rs` | Feed | Stopped | User clicks Stop |
| `bridge.rs` client_task | Socket | Disconnected | Final state on exit |
| `commands.rs` | Storage | Released | User releases DB |
| `commands.rs` | Storage | Reclaimed | User reclaims DB |

### Schema

Enum types (`StatusEventType`, `StatusEventStatus`) provide compile-time safety. They serialize to strings via `Display`/`FromStr` for DuckDB TEXT columns and JSON frontend consumption.

```rust
pub enum StatusEventType { Feed, Socket, Pulsar, Storage }
pub enum StatusEventStatus {
    AppStart, Started, Stopped, Connecting, Connected,
    Degraded, ConnectionLost, Disconnected, Released, Reclaimed, Error,
}

pub struct StatusEvent {
    pub timestamp_ms: i64,
    pub event_type: StatusEventType,
    pub status: StatusEventStatus,
    pub detail: Option<String>,
    pub source_id: Option<String>,
}
```

Builder API: `StatusEvent::now(type, status).with_detail("...").with_source_id("...")`

### Design Decisions

| Decision | Rationale |
|----------|-----------|
| `StatusEventRecorder` not observer pattern | One consumer (DuckDB). Refactor to observer when second consumer appears — `record()` call sites become `emit()` with no other changes |
| Enums for `event_type` and `status` | Compile-time safety, no typos. Serde serializes to strings for DuckDB/JSON |
| `execute` not Appender | Low-frequency single inserts (a few per session) |
| Non-fatal persistence | Recorder failure must never block feed operation |
| No heartbeat persistence | Would bloat table with ~1440 redundant "Connected" rows/day |
| Excluded from export/import | Status events are instance-local audit data, not flight data |
| Recorder cloned into tasks | Cheap (Arc clone), same pattern as existing SharedStorage cloning |

### Frontend

`StatusTimeline` component in the DB History panel:
- Collapsible `<details>` section, lazy-loaded on expand
- Vertical timeline with color-coded dots per status (green/red/orange/yellow/gray/blue)
- Duration between consecutive events displayed
- Filter pill buttons: All / Feed / Socket / Pulsar / Storage
- Scrollable container (max 200 events), empty state message

### Files

| File | Purpose |
|------|---------|
| `adsb-data-engine/src/types.rs` | `StatusEvent`, `StatusEventType`, `StatusEventStatus`, `StatusEventQuery` enums and structs |
| `adsb-data-engine/src/storage.rs` | `status_events` table schema, `insert_status_event_sync`, `query_status_events_sync`, async wrappers |
| `src-tauri/src/bridge.rs` | `StatusEventRecorder` struct, instrumentation of client_task and socket_watchdog |
| `src-tauri/src/commands.rs` | `get_status_timeline` command, lifecycle recording in start/stop/release/reclaim |
| `src-tauri/src/lib.rs` | AppStart recording in `init_storage`, command registration |
| `src/lib/types.ts` | TypeScript types: `StatusEvent`, `StatusEventType`, `StatusEventStatus`, `StatusEventQuery` |
| `src/lib/commands.ts` | `getStatusTimeline` invoke wrapper |
| `src/components/StatusTimeline.tsx` | Timeline component with filtering and color-coded dots |
| `src/components/__tests__/StatusTimeline.test.tsx` | 11 tests (rendering, filtering, duration, colors) |

---

## Bidirectional Track Selection

### Overview

Clicking an aircraft marker on the map or a row in the table selects it. Selection is reflected bidirectionally: highlighted row in the table, emphasized trajectory and static ring on the map marker. Clicking the same target again or clicking empty map space deselects. The selected track auto-deselects when it disappears (TTL expiry).

### Design Decisions and Rationale

#### 1. State Lives in `page.tsx`, Not Context

**Decision**: `selectedHexIdent: string | null` is a `useState` in `Dashboard`, passed via props.

**Rationale**: Selection is a **UI concern between two sibling components** (Map and Table), not application-wide data. Adding it to `AircraftTrackingContext` would conflate view state with data state and cause unnecessary re-renders in components that don't care about selection. Prop drilling through one level (page → Map/Table) is simpler and more explicit.

#### 2. Toggle Behavior via `useCallback`

**Decision**: `handleSelectTrack(hex)` toggles — clicking the same hex deselects (`prev === hex ? null : hex`).

**Rationale**: Users expect click-to-toggle on both surfaces. A separate "deselect" button would add UI clutter. A click on empty map space also deselects (MapGlInner → *Pointer*).

#### 3. Render-Order Z-Index (No CSS z-index for Map Layers)

**Decision**: `orderTracksWithSelectedLast()` moves the selected track to the end of the array before rendering.

**Rationale**: Later-drawn items appear on top, so ordering the data is enough: the layer builders draw the selected track, aircraft and dots last within their layer, with no z-index.

#### 4. Pure Aircraft Layer Builder for Testability

**Decision**: The aircraft are built by `aircraftData` / `aircraftLayers` (`src/lib/map-gl/layers/aircraft.ts`), pure functions returning plain data and deck.gl layer descriptions, tested without a map.

**Rationale**: The icon has two visual states (selected: 36 px, white outline, a ring; unselected: 24 px, black outline). Asserting them on plain data needs no WebGL. On the Leaflet map this role was played by `aircraftIconHtml()` around `L.divIcon()`, removed with Leaflet.

#### 5. Static Ring (Not Pulsing Animation)

**Decision**: The selection ring is a static `border-radius: 50%` circle with `pointer-events: none`.

**Rationale**: A static ring provides clear visual feedback without the distraction of continuous animation. `pointer-events: none` prevents the ring div from intercepting clicks intended for the marker beneath it.

#### 6. Auto-Deselect on Track Disappearance

**Decision**: A `useEffect` in `page.tsx` checks if `selectedHexIdent` still exists in `allTracks`, `visibleHistory`, or `visibleImported`. If not, it sets selection to `null`.

**Rationale**: When an aircraft's active TTL expires and it moves to history (or history TTL expires and it's evicted), or when imported tracks are cleared, the selected state would become stale — highlighting nothing. Auto-deselection keeps the UI consistent without user intervention.

#### 7. No Click Handlers on Dots

**Decision**: Aircraft icons and track paths are clickable on the map (`trackKeyOfPick`). Dots are not clickable for selection.

**Rationale**: Dots were originally thousands of `L.circleMarker` objects, where click handlers would have negated their performance benefit. They are GPU-drawn now and picking is cheap (hover already uses it), so this is no longer a cost. It remains a UX choice: which dot represents "the aircraft"? Users select via the aircraft icon, its path or the table row.

### Files

| File | Purpose |
|------|---------|
| `src/lib/track-ordering.ts` | `orderTracksWithSelectedLast()` — render-order utility |
| `src/lib/map-gl/layers/aircraft.ts` | `aircraftData()` / `aircraftLayers()` — icons, outline and selection ring |
| `src/app/page.tsx` | `selectedHexIdent` state, toggle handler, auto-deselect effect |
| `src/components/Map.tsx` | Prop passthrough |
| `src/components/map-gl/MapGlInner.tsx`, `src/lib/map-gl/pointer.ts` | Click to select or deselect (`trackKeyOfPick`) |
| `src/components/AircraftTable.tsx` | Row click, highlight, auto-scroll |

---

## GeoJSON Export/Import

### Overview

The application supports exporting aircraft tracks (active + history) to GeoJSON files and importing previously exported tracks back for visualization. This enables sharing flight data between sessions, devices, or users.

### Architecture

```mermaid
graph LR
    Export[Export button<br/>page.tsx] -->|onClick| FIO[file-io.ts<br/>exportTracksToFile]
    FIO -->|serialize| GJ[geojson.ts<br/>tracksToGeoJSON]
    GJ -->|FeatureCollection| FIO
    FIO -->|native save dialog| Tauri[Tauri plugin-dialog<br/>+ plugin-fs]
    Tauri -->|writeTextFile| Disk[.geojson file]

    Import[Import button<br/>page.tsx] -->|onClick| FIO2[file-io.ts<br/>importTracksFromFile]
    FIO2 -->|native open dialog| Tauri2[Tauri plugin-dialog<br/>+ plugin-fs]
    Tauri2 -->|readTextFile| FIO2
    FIO2 -->|parse| GJ2[geojson.ts<br/>geoJSONToTracks]
    GJ2 -->|AircraftTrack list| Hook[useAircraftTracks<br/>importTracks callback]
    Hook -->|updates| Context[AircraftTrackingContext<br/>importedRef Map]

    style FIO fill:#FFD54F
    style GJ fill:#81C784
    style Tauri fill:#64B5F6
    style Context fill:#CE93D8
```

### GeoJSON Schema

Each exported file is a standard GeoJSON `FeatureCollection` with metadata:

```json
{
  "type": "FeatureCollection",
  "metadata": {
    "exported_at": "2026-02-22T15:30:00.000Z",
    "track_count": 42,
    "source": "adsb-pulsar-client-desktop",
    "version": 1
  },
  "features": [
    {
      "type": "Feature",
      "geometry": { "type": "LineString", "coordinates": [[lng, lat, alt], ...] },
      "properties": {
        "hex_ident": "ABC123",
        "callsign": "AAL456",
        "first_seen": 1708617000000,
        "last_seen": 1708620600000,
        "message_count": 1234,
        "coordTimes": ["2026-02-22T15:30:00.123Z", null, ...],
        ...
      }
    }
  ]
}
```

**Geometry rules**:
- `LineString` for tracks with 2+ positions
- `Point` for tracks with exactly 1 position
- `Point` at `[0,0]` with `no_position: true` for tracks with no recorded positions

**Coordinate axis swap**: Internal storage uses `[lat, lng, alt]` — GeoJSON uses `[lng, lat, alt]`. The conversion handles this transparently.

**Per-coordinate times (`coordTimes`)**: one entry per coordinate, in order, from
`AircraftTrack.position_times` — ISO 8601 with milliseconds, `null` for an unknown time.
This is the `coordTimes` property `@tmcw/togeojson` writes for GPX and KML, so tracks
converted from those formats import with their times. RFC 7946 says positions SHOULD NOT
carry a fourth element, so the times stay out of the coordinates. Rules:
- Written only when `position_times` has exactly one entry per position; otherwise omitted.
- Import also accepts epoch-ms numbers. An unparseable entry becomes unknown (NaN), and a
  `coordTimes` whose length differs from the coordinates is ignored. A bad time never
  rejects the file.
- Files without it (older exports) import as before, with no per-point time.
- `version` stays 1: the property is optional and older readers ignore it.
- Size: about 27 bytes per point, roughly 5 MB more for a 200k-point history export.

### Imported Tracks Lifecycle

1. **Import**: `importTracksFromFile()` → `geoJSONToTracks()` → `importTracks()` callback updates `importedRef` Map in `AircraftTrackingContext`
2. **Display**: Controlled by `showImported` toggle in `LeftPanel`; rendered as indigo-tinted rows in table and dashed indigo polylines (or dots) on map
3. **Clear**: "Clear import" button removes all imported tracks from memory
4. **Persistence**: Imported tracks exist only in memory — they are not persisted across app restarts

### Design Decisions

#### 1. Imported Tracks as Third Collection

**Decision**: Imported tracks are stored in a separate `importedRef: Map<string, AircraftTrack>` alongside `tracksRef` (active) and `historyRef` (history).

**Rationale**: Imported tracks have a different lifecycle (no TTL expiry, no Tauri event updates). Mixing them with active or history tracks would require discriminant fields and complicate the hot path. A separate collection keeps concerns cleanly separated.

#### 2. Indigo Visual Identity

**Decision**: Imported tracks use indigo (`#818cf8`) as their accent color — indigo polylines, indigo text tint in table rows, indigo `IMPORTED` badge in details panel, indigo selection highlight (`bg-indigo-900/40`).

**Rationale**: Blue is already used for active selection (`bg-blue-900/40`). Indigo provides a visually distinct but harmonious accent that clearly communicates "this data was imported, not received live." The consistent indigo theme across all surfaces (map, table, details panel) reinforces this distinction.

### Files

| File | Purpose |
|------|---------|
| `src/lib/geojson.ts` | `tracksToGeoJSON` / `geoJSONToTracks` conversion |
| `src/lib/file-io.ts` | Tauri native dialog integration |
| `src/app/page.tsx` | Export/Import button handlers, `clearImported` |
| `src/contexts/AircraftTrackingContext.tsx` | `importedRef` Map, `importTracks` / `clearImported` |
| `src/hooks/useAircraftTracks.ts` | Exposes `imported`, `importTracks`, `clearImported` from context |

---

## Imported Tracks Selection

### Overview

Imported tracks (loaded via GeoJSON import) participate fully in the bidirectional selection system. Clicking an imported track row in the table, or an imported polyline on the map, selects it and displays its details in the `AircraftDetailsPanel` with an `IMPORTED` badge.

### Design Decisions

#### 1. Four-Source `selectedTrack` Lookup

**Decision**: The `selectedTrack` memo in `page.tsx` searches four collections in order: `allTracks` → `visibleHistory` → `visibleDbHistory` → `visibleImported`.

**Rationale**: Live tracks take priority (an aircraft transmitting live should always "win" over a stale import). History is next, then DB history queries, then file imports. This ordering also applies to the auto-deselect `useEffect`.

#### 2. `isImported` Prop (Not Type Field)

**Decision**: An `isImported?: boolean` prop is passed to `AircraftDetailsPanel` rather than adding a `source` field to `AircraftTrack`.

**Rationale**: The source of a track is a UI concern (badge display), not a data concern. Adding a field to `AircraftTrack` would leak presentation logic into the data model and require changes to GeoJSON serialization. The boolean prop keeps the concern at the page level where the three collections are already available.

#### 3. Polyline Click for Imported Tracks

**Decision**: Imported track paths are clickable for selection (on the MapLibre map every track path is: `trackKeyOfPick` accepts any `tracks-*` layer). This diverges from Decision 7 (No Click Handlers on Dots) because imported tracks have no aircraft icon.

**Rationale**: Live aircraft have a `<Marker>` icon as the click target. Imported tracks render only as polylines/dots — without a clickable polyline, the only way to select an imported track would be via the table. Adding click handlers to the relatively few imported polylines (typically dozens, not thousands) has negligible performance impact.

#### 4. Selection Visual Emphasis for Imported Tracks

**Decision**: When an imported track is selected:
- **Map polyline**: `weight: 3` (vs 2), `opacity: 0.8` (vs 0.5), solid line (vs dashed `6 4`)
- **Map dots**: Larger radius, higher opacity (same as live/history selection pattern)
- **Table row**: `bg-indigo-900/40` (vs `opacity-60`), matching indigo accent
- **Details panel**: `IMPORTED` badge in header, all other sections render normally

### Files

| File | Change |
|------|--------|
| `src/app/page.tsx` | `selectedTrack` lookup includes `visibleDbHistory` and `visibleImported`; auto-deselect checks all four; `isImportedSelection` and `isDbHistorySelection` derived; `isImported` and `isDbHistory` props passed to panel |
| `src/components/AircraftDetailsPanel.tsx` | `isImported` prop (indigo `IMPORTED` badge) + `isDbHistory` prop (cyan `DB HISTORY` badge) in header |
| `src/lib/map-gl/layers/tracks.ts`, `src/lib/deck-dot-layers.ts` | Selection emphasis on paths and dots; any path selects its track (`trackKeyOfPick`) |
| `src/components/AircraftTable.tsx` | Imported row `bg-indigo-900/40` selection highlight |

---

## Simulated Flights (Demo Mode)

### Overview

The application includes a built-in simulation mode that animates 20 aircraft along predefined routes near Montreal. This enables demonstrations, UI development, and testing without a live ADS-B feed or dump1090 connection.

### How It Works

1. **Enable**: Toggle "Demo flights" at the top of `SimulationPanel` → sets `showSimulation = true`
2. **Hook**: `useSimulatedTracks(true)` starts a 2-second tick interval
3. **Animation**: Each tick advances aircraft by `PROGRESS_PER_TICK = 0.04` along their waypoint segments
4. **Merge**: `allTracks = [...tracks, ...simulatedTracks]` — simulated tracks are indistinguishable from live tracks in rendering
5. **Disable**: Toggle off → state resets, empty array returned

### Design Decisions

#### 1. Simulated Tracks Merge with Live Tracks

**Decision**: Simulated tracks are concatenated into `allTracks` alongside real live tracks.

**Rationale**: The simulation is intended for UI development and demos. Simulated tracks should exercise the same rendering paths (markers, polylines, dots, selection, details panel) as live tracks. Keeping them separate would require duplicating all rendering logic.

#### 2. Client-Side Animation (Not Backend)

**Decision**: Simulation runs entirely in the React hook, not via Tauri events.

**Rationale**: The simulation doesn't need the bridge/parser pipeline. Running it client-side avoids the complexity of mocking TCP sockets or Pulsar, and provides instant enable/disable without backend state management.

#### 3. Staggered Starting Positions

**Decision**: Aircraft start at different progress offsets: `segmentProgress = (i * 0.15) % 1`.

**Rationale**: Without staggering, all 20 aircraft would start at waypoint 0 simultaneously, creating an unrealistic cluster. Staggering spreads them along their routes from the first tick, immediately providing a realistic-looking traffic picture.

### localStorage Keys (Complete)

| Key | Type | Default | Purpose |
|-----|------|---------|---------|
| `adsb-map-theme` | `"light" \| "dark"` | `"dark"` | Map tile theme |
| `adsb-table-height` | `number` | `256` | Resizable table height in px |
| `adsb-sidebar-open` | `boolean` | `true` | Left panel expanded/collapsed |
| `adsb-sidebar-width` | `number` | `224` | Left panel width in px (180–400) |
| `adsb-trajectory-style` | `"line" \| "dots"` | `"line"` | Trajectory rendering mode |
| `adsb-show-positions` | `boolean` | `true` | Toggle the position trail behind live aircraft |
| `adsb-show-labels` | `boolean` | `false` | Toggle `HEX/CALLSIGN` labels beside live aircraft |
| `adsb-show-range-lines` | `boolean` | `false` | Range-line mode: receiver → selected aircraft |
| `adsb-show-history` | `boolean` | `false` | Toggle visibility of history tracks |
| `adsb-show-density` | `boolean` | `false` | Toggle H3 density overlay |
| `adsb-density-metric` | `DensityMetric` | `"positions"` | Which metric for H3 hexagons |
| `adsb-show-simulation` | `boolean` | `false` | Toggle simulated demo flights |
| `adsb-live-color-mode` | `AltitudeColorMode` | `"track"` | Color mode for live tracks |
| `adsb-history-color-mode` | `AltitudeColorMode` | `"track"` | Color mode for history tracks |
| `adsb-show-imported` | `boolean` | `true` | Toggle visibility of imported tracks |
| `adsb-include-imported-density` | `boolean` | `false` | Include imported in H3 density |
| `adsb-include-opensky-density` | `boolean` | `false` | Include OpenSky tracks in H3 density |
| `adsb-density-resolution-by-zoom` | `number[]` (23) | built-in rule | H3 resolution per app zoom 1-23 |
| `adsb-density-resolution-editor-open` | `boolean` | `false` | "Cell size per zoom" fold state |
| `adsb-density-intensity-dark`, `adsb-density-intensity-light` | `number` | `1` | Opacity factor of the H3 cells, one per map theme (`useDensityIntensity`), 0.25–4 (slider 25–400 %); the slider shows and sets the current theme's. A stored value out of range reads as the default. Fill alpha is capped at 0.6 and outline at 0.9 (`DENSITY_MAX_*_ALPHA` in `lib/map-gl/layers/density.ts`), so the cells stay transparent at any setting |
| `adsb-details-panel-open` | `boolean` | `true` | Details panel expanded vs. collapsed |
| `adsb-details-panel-width` | `number` | `280` | Details panel width in px (200–720) |
| `adsb-dbhistory-open` | `boolean` | `false` | DB History panel visible |
| `adsb-dbhistory-docked-expanded` | `boolean` | `true` | DB History docked panel expanded vs collapsed |
| `adsb-dbhistory-width` | `number` | `360` | DB History docked panel width in px (240–560) |
| `adsb-dbhistory-floating` | `boolean` | `false` | DB History floating mode vs docked |
| `adsb-dbhistory-float-x` | `number` | `100` | DB History floating panel left position |
| `adsb-dbhistory-float-y` | `number` | `80` | DB History floating panel top position |
| `adsb-dbhistory-float-w` | `number` | `400` | DB History floating panel width |
| `adsb-dbhistory-float-h` | `number` | `600` | DB History floating panel height |
| `adsb-show-dbhistory` | `boolean` | `true` | Toggle visibility of DB History tracks |
| `adsb-active-mode` | `ActiveMode` | `"live"` | Active dashboard mode: Live or Analysis |

---

## Config Persistence & Receiver Location

### Config Persistence

The application persists the full `Config` struct across restarts using `tauri-plugin-store`.

**Store file**: `config.json` in the Tauri app data directory (e.g., `~/Library/Application Support/com.adsb.aircraft-tracker/config.json` on macOS).

**Lifecycle**:
1. **Startup** (`lib.rs::setup`): `load_config()` reads the store. If the file exists and deserializes successfully, that config is used. Otherwise, `Config::default()` is used. Missing fields (e.g., after an app upgrade adds new config fields) fall back to their serde defaults (`None` for `Option<T>`, type default for others).
2. **Save** (`commands::save_config`): Validates the config, serializes to `serde_json::Value`, writes to the store, and calls `store.save()` to flush to disk. Then updates the in-memory `Mutex<Config>`.
3. **No auto-save**: Config is only persisted when the user explicitly clicks "Save" in the Settings page.

**Backward compatibility**: All `Config` fields use `#[serde(default)]` or `#[serde(default = "fn")]`, so old store files (missing new fields) deserialize cleanly.

### Receiver Location

The `Config` struct includes three optional fields for the receiver's physical location:

| Field | Rust Type | TypeScript Type | Default |
|-------|-----------|-----------------|---------|
| `receiver_latitude` | `Option<f64>` | `number \| null` | `None` / `null` |
| `receiver_longitude` | `Option<f64>` | `number \| null` | `None` / `null` |
| `receiver_altitude` | `Option<f64>` | `number \| null` | `None` / `null` (feet) |

**Settings page** (`src/app/settings/page.tsx`): A "Receiver Location" section between "Connection" and "Pulsar" with latitude, longitude, and altitude fields. Empty inputs map to `null` on save.

**Map integration** (`src/components/map-gl/MapGlInner.tsx`, `src/lib/map-gl/layers/receivers.ts`):
- If `receiver_latitude` and `receiver_longitude` are both set, the map uses them as the initial center (replacing the hardcoded Montreal default).
- A magenta antenna icon, standing on its foot and facing the camera, marks the receiver location, with a tooltip showing "Receiver" and altitude if set. Other receivers in the database are drawn grey and dimmer.
- If no receiver location is configured, the map falls back to `DEFAULT_CENTER` (`[45.5, -73.6]`).

**Data flow**: Dashboard (`page.tsx`) loads config on mount via `getConfig()`, derives a `receiverLocation` object, and passes it through `Map.tsx` → `MapGlInner.tsx`.

**Also the quarantine reference.** In embedded mode the desktop's quarantine loop (`src-tauri/src/quarantine.rs`) reads these fields on every tick and moves fixes farther than 500 NM from them out of `positions` (see [Quarantined positions](#quarantined-positions-rejected_positions)). Since [Receivers & Location History](#receivers--location-history), these fields are the **fallback**: when the database has a location for the receiver being shown, the map, range math, radar and sweep use the database's, at each fix's time.

### Design Decisions

- **`Option<f64>` / `number | null`**: Backward-compatible — old configs without these fields deserialize to `None`/`null`. No validation needed (any float is a valid coordinate).
- **`#[cfg_attr(feature = "cli", arg(skip))]`**: These fields are hidden from the CLI since they're only meaningful in the desktop app.
- **The centre is initial-only**: the map is created centred on the receiver (`initialCenter`, a ref read once). After that, user panning takes over, so the receiver location sets the starting view without fighting user interaction.
- **Altitude in feet**: Consistent with SBS-1 aircraft altitude units used throughout the app.

---

## Analysis Mode

### Overview

Analysis Mode provides a dedicated workspace for historical aircraft data exploration, separate from live monitoring. Users switch between **Live** and **Analysis** views via a tab bar above the track table. The map and table update to show whichever mode is active, while live data processing continues uninterrupted in the background.

### Architecture

The mode is implemented entirely in the UI layer with no backend changes. `page.tsx` acts as a multiplexer, selecting which data arrays flow to Map and Table based on `activeMode`.

| Aspect | Live Mode | Analysis Mode |
|--------|-----------|---------------|
| Map tracks | `allTracks` (live + simulated) | `[]` |
| Map history | `visibleHistory` | `[]` |
| Map imported | `visibleImported` | `[]` |
| Map dbHistory | `visibleDbHistory` | `analysis` (filtered) |
| Density overlay | live + history + imported | analysis tracks |
| Table tracks | `allTracks` | `analysis` |
| Table remove button | Hidden | Visible (× per row) |
| Filters | `liveFilters` | `analysisFilters` (independent) |

### Components

| Component | Role |
|-----------|------|
| `ModeTabs` | Tab bar between ResizeHandle and table — Live/Analysis tabs with counts, "Clear all" button on Analysis tab |
| `AircraftTable` | `onRemoveTrack` prop — renders × button per row in Analysis mode |
| `DBHistoryContent` | Multi-selection with checkboxes, "Select All", "→ Live" / "→ Analysis" batch action buttons |

### Analysis Track Category

The `analysis` ref in `AircraftTrackingContext` is a `Map<string, AircraftTrack>` with **additive** semantics:

- `addAnalysisTracks(tracks)` — sets entries without clearing (accumulates multiple loads)
- `removeAnalysisTrack(hexIdent)` — deletes a single entry
- `clearAnalysis()` — empties the map

This contrasts with `dbHistory` which clears before each load (`loadDbHistoryTracks` calls `map.clear()`).

### DB History Multi-Selection

The flight list in `DBHistoryContent` supports multi-selection:

- **Checkboxes** on each flight row (`selectedFlights: Set<string>` keyed by `flight_id`)
- **Select All / Deselect All** toggle
- **"→ Live" button** — batch loads selected trajectories to Live overlay via `getTrajectoryBatchArrow` → `arrowToTracks` (replaces, as before)
- **"→ Analysis" button** — batch loads selected trajectories additively to Analysis mode, then switches to Analysis tab
- Batch loading sends all selected flights in a single `getTrajectoryBatchArrow` call — one IPC roundtrip for N flights
- Single-click on a flight row loads to Live overlay via the same Arrow batch path (single-element batch); the checkbox only selects (`stopPropagation`)
- **Select All selects every flight of the load**, not only the rows the grid's search and filters leave, which keeps the single-query fast path (`getAllTrajectoriesArrow`) for that case
- **Select shown (N)** appears while the search or filters hide flights: the selection becomes exactly the N shown flights (`SELECT_ONLY`; clicking again clears it). The grid reports them through `onVisibleKeysChange`

### DB History Flight Sources

The flight list can include flights known only from OpenSky. This is an option, the **Include OpenSky flights** checkbox under the time range. It is off by default and kept under `adsb-dbhist-include-opensky`.

- **Off.** Load doesn't query OpenSky at all (nor does the Browse preview, which only counts OpenSky rows): every flight is a receiver flight from the `flights` table, and Source reads Receiver.
- **On.** Load also reads the range's stored OpenSky states (`query_opensky_history_arrow`) and the stored flights fetched from `/tracks` that overlap it (`query_opensky_tracks_history`, the gap filler's backfills). Each is one table, so both work over Quack. `openSkyTrackRowsToRecords` clips the flights' waypoints to the range, and `openSkyRowsToHistoryTracks` merges them with the states (a waypoint on a state's second is dropped) and splits the result into flights at a 1 h gap, the same `gap_threshold_ms` the receiver's flights use. A flight known only from `/tracks` is therefore listed too, including one whose states retention has pruned. Each read fails on its own. A failure, such as a server that doesn't record OpenSky, leaves the receiver's list as it was. Changing the checkbox once a range is loaded loads it again; before that, it only applies to the next Load.
- **Source** (`mergeFlightSources`, `lib/db-flight-sources.ts`, run in the browse reducer):
  - **Mixed**: a receiver flight that an OpenSky flight of the same aircraft overlaps in time, touching edges included.
  - **Receiver**: any other receiver flight.
  - **OpenSky**: an OpenSky flight that overlaps no receiver flight. It is listed on its own: `flight_id` is its `osky:HEX_n` track id, and Pts counts its states.
  - **Cost.** The OpenSky tracks are grouped by upper-case hex first, so each receiver flight is compared with its own aircraft's tracks only. The first version compared every flight with every track: 346 ms on the main thread for 30 days of the real recorder (17 000 flights, 800 tracks), against 2 ms now. A test pins the result against that version (`src/test/reference/legacyMergeFlightSources.ts`) and asserts a speed ratio, not milliseconds.
- **Loading.**
  - A Receiver or Mixed row queries the receiver's positions, as before.
  - A Mixed row also loads the OpenSky flights that overlap it, as separate `osky:` tracks; history never merges the two sources.
  - An OpenSky row loads the track built at Load time, with no query.
  - The select-all fast path applies when every receiver flight is selected.
- **Counter**: the list's heading gives the total, *Flights (N)*, then how many of each source, coloured like the column, e.g. "8 Receiver 2 Mixed 3 OpenSky" (`countFlightSources`). A source no flight has is left out, so with the option off the heading reads "Flights (N) N Receiver".
- **The reducer keeps two lists.** `flightSummaries` holds the receiver's flights; the analytics and the fast path use it, so their figures mean what they did. `flightRows` is the list shown, and Select all acts on it.

### Independent Filters

Each mode owns its own filter state:

```typescript
const [liveFilters, setLiveFilters] = useState<Filters>(DEFAULT_FILTERS);
const [analysisFilters, setAnalysisFilters] = useState<Filters>(DEFAULT_FILTERS);
const activeFilters = activeMode === "live" ? liveFilters : analysisFilters;
```

Switching modes swaps which filter set the `LeftPanel` and `useAircraftTracks` hook use. Analysis tracks are filtered by `analysisFilters` via the standard `matchesFilters()` logic.

### Design Decisions

**Why a separate `analysis` category instead of reusing `dbHistory`?**
`dbHistory` clears on each load (replace semantics). Analysis mode needs additive loading — users load multiple trajectories that accumulate for comparative analysis. A separate ref with additive semantics avoids changing `dbHistory` behavior.

**Why mode state in `page.tsx` instead of a new context?**
The mode is purely a view concern — it determines which arrays flow to Map and Table. No data ownership changes. `page.tsx` already orchestrates these data flows, so a simple `useLocalStorage<ActiveMode>` string is sufficient.

**Why independent filters per mode?**
Analysis workflows (e.g., filtering historical data by altitude band) should not interfere with live monitoring filters. Each mode's filter state is independent so users can switch freely without losing their filter configuration.

**Why zero changes to Map component?**
The Map already renders whatever arrays it receives via props. The mode switch is implemented entirely by changing what `page.tsx` passes, demonstrating the value of keeping components as pure renderers of props.

### Files

- `src/lib/types.ts` — `ActiveMode` type
- `src/contexts/AircraftTrackingContext.tsx` — `analysisRef`, `addAnalysisTracks`, `removeAnalysisTrack`, `clearAnalysis`
- `src/hooks/useAircraftTracks.ts` — Exposes filtered `analysis` array + 3 functions
- `src/components/ModeTabs.tsx` — Tab bar component
- `src/components/AircraftTable.tsx` — `onRemoveTrack` prop + × button
- `src/components/DBHistoryContent.tsx` — Multi-selection UI, batch loading
- `src/app/page.tsx` — Mode state, independent filters, mode-conditional Map/Table props

---

## Section-Aware Track Visibility

### Overview

Each track in the table can be hidden from the map independently per section. A track with the same `hex_ident` can appear in multiple sections (e.g., live and history) with independent visibility state. Hiding a track from the map does not remove it from the table — the row is dimmed (`opacity-40`) and the eye icon shows closed.

### State Model

A single `Map<TrackSection, Set<string>>` (`hiddenSections`) is the sole source of truth for track visibility:

```
hiddenSections: Map<TrackSection, Set<string>>
  "live"     → Set { "ABC123", "DEF456" }   // these two hidden in live
  "history"  → Set { "GHI789" }             // this one hidden in history
```

There is no separate `hiddenGroups` state. Group visibility is **derived**:
- Group eye icon shows **eye-closed** when every hex_ident in the section is present in `hiddenSections[section]`
- Group eye icon shows **eye-open** when any track in the section is visible (including mixed state)

### Interactions

| Action | Effect |
|--------|--------|
| Click per-track eye (no multi-select) | Toggle that hex_ident in `hiddenSections[section]` |
| Click per-track eye (track is multi-selected) | Toggle all selected hex_idents within that section |
| Click per-track eye (track is NOT selected, multi-select active elsewhere) | Toggle only that one hex_ident |
| Click group eye (some/none hidden) | Add ALL hex_idents in section to `hiddenSections[section]` ("hide all") |
| Click group eye (all hidden) | Remove `hiddenSections[section]` entirely ("show all") |

### Density Overlay Independence

The H3 density overlay is **not affected** by per-track or per-group visibility toggles. `densityTracks` is computed from unfiltered track arrays by `selectDensityTracks` (`lib/density-tracks.ts`):

- **Live mode**: `allTracks + history + (imported if includeImportedInDensity) + (live OpenSky tracks if includeOpenSkyInDensity)`
- **Analysis mode**: `analysis`

**OpenSky tracks are left out unless *Include OpenSky* is ticked** (`includeOpenSkyInDensity`, off by default). That covers both modes. Recorded OpenSky flights reach `history` when *Include OpenSky history* is on, and they reach `analysis` when added from the table. Every one of them carries `source: "opensky"` (`isOpenSkyTrack`). Without this filter the receiver's coverage map showed hexes it never heard. The DB History statistics are unaffected: they are queried server-side from `positions`, which never holds OpenSky rows.

Density is controlled exclusively by the left panel toggles (`showDensity`, `includeImportedInDensity`, `includeOpenSkyInDensity`, altitude range). This separation ensures that density always represents "what coverage do I have" regardless of which individual tracks are visible on the map.

### H3 resolution per zoom

The density's cell size at each zoom level is a table the user edits while the map runs. It is
under *Cell size per zoom* in the density section (`DensityResolutionEditor`), and the pure logic
is in `lib/h3-zoom-resolution.ts`.

- The table has **one entry per app (Leaflet-unit) zoom level, 1-23**. That is MapLibre's default
  range 0-22, shifted by `toAppZoom`. Values are H3 resolutions 0-15. Each option shows H3's
  average edge length (`getHexagonEdgeLengthAvg`), so the user picks a size, not a bare number.
- **The defaults are the built-in rule**, `zoomToH3Resolution` (≤5→3, 6→4, 7→5, 8-9→6, 10-11→7,
  12-13→8, ≥14→7). `DEFAULT_RESOLUTION_TABLE` is built by calling it, so an untouched table draws
  what the app always drew. *Reset to defaults* restores it.
- **Normalised on read** (`normalizeResolutionTable`). A missing, non-numeric or out-of-range entry
  falls back to its zoom's default or is clamped, so a stale or hand-edited localStorage value
  never breaks the map.
- `densityResolution(zoom, table)` reads it when a move ends, as before. Rejected positions use the
  same `densityRes` for their cells, so they follow the table too.
- The map reports its rounded app zoom on `moveend` (`onZoomEnd`). The editor highlights that row,
  so a change can be seen on the map at once.
- DB History statistics are not affected: they do not use this table.

### Track labels

"Show track labels" (Display Layers) draws `HEX/CALLSIGN` next to every **live**
aircraft. Live-only needs no check of its own: outside live mode `page.tsx` hands the
map `EMPTY_TRACKS`, and hidden-section filtering has already been applied.

| Piece | Role |
|-------|------|
| `lib/label-layout.ts` | Pure: `formatTrackLabel`, `layoutLabels` — all placement decisions, fully unit-tested |
| `lib/map-gl/layers/labels.ts` | Drawing: aircraft projected with the deck.gl camera at their drawn altitude; a `TextLayer` chip with an altitude-coloured bar and, on the outer ring, a leader line, all anchored on the aircraft and shifted by the slot's pixel offset. No depth test, never picked. Slots are recomputed on each feed update and when a move ends; during the move the labels follow their aircraft in the same frame |

**Placement** works in container pixels. Each label has 16 candidate slots: 8 compass
directions on a ring just outside the icon, and the same 8 on an outer ring that gets a
leader line. The ring is *square*, not circular: the icon is square, and a circle of
radius `r` puts a diagonal slot's corner at `r·0.707`, inside the icon. Costs, lower is better:

- `|d − 90|` where `d` is the slot's angle from the **trail** (`heading + 180°`), so beside
  the aircraft is best and ahead is acceptable;
- plus `max(0, 90 − d)`, so trail-side slots are penalised twice;
- plus 5 for the left of the heading (right-hand side first), and 60 for the outer ring;
- **minus 40 for last frame's slot**. Without that hysteresis, labels jump at the feed's 2 Hz refresh.

Labels are placed greedily, selected tracks first and then by `last_seen` descending. A slot is
taken only if it overlaps no placed label, no other aircraft's icon, and stays inside the
viewport. A label with no free slot is **hidden**, which is the only way to guarantee no overlap
in dense traffic. The exception is a selected aircraft's label, which falls back to its
best inner slot. Labels use a 10px monospace font with an explicit width, so the rendered box is
the reserved box with no DOM measuring. The layout re-runs on every feed update and on
`zoomend`/`moveend`/`resize`, and `setIcon` is called only when slot, text, colour or selection changes.

**Readable text in dark mode.** Dark-theme label text uses the altitude colour, and the scale
starts at pure blue, which is about 2:1 contrast on the slate chip. That is unreadable for anything
below roughly 6,000 ft. `readableOn` (`lib/colors.ts`) lifts a colour toward white only as far as needed
to reach WCAG 4.5:1 (0 ft: `rgb(0,0,255)` → `rgb(110,110,255)`). It leaves colours that already pass
unchanged (everything from about 8,000 ft up). The chip's left border keeps the true altitude colour,
and light-theme text is near-black anyway.

**Cost.** The layout runs on the main thread at 2 Hz. Collision checks go through a uniform
48px `ObstacleGrid`: each icon and each placed label is filed under the cells it touches, and
icons outside the viewport are never filed, since a label cannot leave the viewport. The first,
brute-force version compared each candidate with every icon and label, which is quadratic. Mean
time per layout on a 1920×1080 viewport:

| Aircraft | Brute force | Grid |
|---|---|---|
| 300 | 2.6 ms | 1.0 ms |
| 1,000 | 37 ms | 4.0 ms |
| 3,000 | 92 ms | 11.7 ms |

The original full scan is kept as `layoutLabels(…, { index: "scan" })`, **for tests only**.
`label-layout.perf.test.ts` uses it in three ways:
- as an **equivalence oracle**: the grid must return identical layouts, including frame-to-frame with hysteresis;
- as a **same-machine speed baseline**: the grid must be at least 3× faster at 1,000 aircraft (measured
  9–10×) and with 20,000 off-screen (13×), timed in interleaved runs;
- alongside a full overlap check on a 2,000-aircraft random fleet.

**Never use absolute millisecond budgets for this.** The first version did (12 ms at 1,000 aircraft),
and it failed CI at 21 ms. That was not a regression: the same grid code ran in 4 ms locally on
faster hardware. A ratio against the reference cancels out machine speed, and a real return to
quadratic behaviour still fails at a ratio of about 1.0×. The block also sets an explicit 30 s
timeout, and the exhaustive check asserts once on a collected list. Calling `expect` about 10^6
times took more than 5 s on a loaded machine.

### Range lines

A dashed magenta (receiver colour) line from the receiver to **every selected aircraft**,
with a midpoint chip such as `111 km / 60.0 NM · 180.0° · el 5.0°`.

| Piece | Role |
|-------|------|
| `lib/range-line.ts` | Pure: `greatCirclePoints`, `midpoint`, `rangeLineLabel`, `rangeLineTargets` |
| `RangeLineButton.tsx` | Map control (`top-20`, under *Center on antenna*); exports the shared icon and `rangeLineTitle` |
| `lib/map-gl/layers/range-lines.ts` | Per target: a dashed great circle rising from the receiver on the ground to the aircraft's altitude, and the chip at its midpoint. Never picked |

- **A mode, not an action.** The target moves at 2 Hz and selection already says "these
  aircraft", so the toggle persists across selections and restarts and the lines follow
  their aircraft. With the mode on and nothing selected, nothing is drawn and the button
  title says so.
- **Great circle, not a straight map line.** A two-point line is a rhumb line in Web
  Mercator, and its direction at the receiver would disagree with the azimuth in its own label.
  The line is interpolated with 32 segments of spherical linear interpolation (slerp).
- **The origin is not gated by *Show receiver*.** `page.tsx` passes the map `receiverLocation`
  only while the receiver marker is shown, so range lines get their own `rangeLineOrigin`. The
  button is disabled only when no receiver location is configured.
- **One formatter set.** The chip is built from the details panel's helpers in `lib/aircraft-details.ts`,
  so the two can never disagree.
- The map's right-hand control stack moved down one slot to make room: theme toggle
  `top-[7.25rem]`, altitude legend `top-[10.25rem]`, wind legend `top-[19.25rem]`.

### Map Filtering

The `filterBySection` callback applies `hiddenSections` to map arrays only:

```typescript
const filterBySection = (section: TrackSection, tracks: AircraftTrack[]) => {
  const sectionSet = hiddenSections.get(section);
  if (!sectionSet || sectionSet.size === 0) return tracks;
  return tracks.filter(t => !sectionSet.has(t.hex_ident));
};
```

Table arrays are passed unfiltered — the table shows all tracks with visual dimming for hidden ones.

### Second entry point: the Simulation panel

`SimulationPanel` exposes the same eyes over its trajectories, writing to the **same**
`hiddenSections["live"]` set — simulated aircraft are ordinary members of `allTracks`, so
one aircraft has one visibility wherever it is toggled from.

Two things had to change to make that true:

**1. The route overlay was never filtered.** `visibleRoutes` consulted playback alone, so
a simulated aircraft hidden from the *table* still drew its dashed planned route. That was
a live pre-existing bug; the route list now applies the hidden set (and, per
*Trajectory visibility* above, nothing else).

**2. A subset toggle must not replace the section's set.** `handleToggleGroupVisibility`
does `set(section, new Set(hexIdents))`, which is correct for the table — its hexes *are*
the whole section — and wrong for the panel, whose trajectories are a **subset** of live.
Reusing it would silently reveal every other hidden live aircraft. `toggleScopedVisibility`
unions/subtracts only the hexes it is handed:

```typescript
// lib/track-visibility.ts — pure, so the scoping rule carries its own tests
const allHidden = hexIdents.length > 0 && hexIdents.every(h => next.has(h));
for (const h of hexIdents) allHidden ? next.delete(h) : next.add(h);
return next.size === 0 ? undefined : next;   // empty set ⇒ drop the entry
```

Group state stays derived the same way as the table's: the header eye reads closed only
when *every* trajectory is hidden.

### Files

| File | Role |
|------|------|
| `src/app/page.tsx` | `hiddenSections` state, `handleToggleMapVisibility` (per-track), `handleToggleGroupVisibility` (bulk add/remove), `handleToggleTrajectoriesVisibility` (scoped, panel-only), `filterBySection`, `visibleRoutes`, `densityTracks` (unfiltered) |
| `src/components/AircraftTable.tsx` | `GroupEyeButton` (derived state from tracks + hiddenSections), per-track eye with selection-aware batch toggle, row dimming |
| `src/components/SimulationPanel.tsx` | Per-trajectory + all-trajectories eyes, row dimming; the eye sits **outside** the row `<label>` (a button inside it would also toggle the transport checkbox) |
| `src/components/EyeIcon.tsx` | Shared open/closed SVG, lifted out of `AircraftTable`; keeps `data-icon="eye-open"` / `"eye-closed"` (tests key on them) |
| `src/lib/track-visibility.ts` | `toggleScopedVisibility` — the subset rule |

---

## Arrow IPC Query Pipeline

### Overview

DuckDB query commands that return large result sets use **Apache Arrow IPC** as the wire format instead of JSON serialization via serde. This eliminates the Rust `query_map()` → `Vec<T>` → serde JSON → Tauri IPC → `JSON.parse()` chain, replacing it with DuckDB's native `query_arrow()` → Arrow `StreamWriter` → IPC bytes → browser `tableFromIPC()`.

**Performance gains** (measured on batch trajectory loading):
- **~4x smaller wire size**: Arrow columnar format with null bitmaps vs. JSON's repeated field names and string encoding
- **~5x faster browser parsing**: `tableFromIPC()` (zero-copy typed array views) vs. `JSON.parse()` (allocates JS objects per row)

### Architecture

```
[DuckDB]                    [Rust]                       [Tauri IPC]           [Browser]
query_arrow()  →  RecordBatch  →  StreamWriter  →  Vec<u8>  →  number[]  →  tableFromIPC()  →  domain types
  (zero-copy       (native          (IPC stream       (JSON array     (typed array       (columnar
   from columnar)   Arrow batches)   serialization)    over IPC)       views, no copy)    access)
```

### Rust: `write_arrow_ipc` Helper

All Arrow query methods share a common helper in `storage.rs`:

```rust
fn write_arrow_ipc(batches: impl Iterator<Item = RecordBatch>) -> Result<Vec<u8>, StorageError> {
    let mut buf = Vec::new();
    let mut writer: Option<StreamWriter<&mut Vec<u8>>> = None;
    for batch in batches {
        if writer.is_none() {
            writer = Some(StreamWriter::try_new(&mut buf, &batch.schema())?);
        }
        writer.as_mut().unwrap().write(&batch)?;
    }
    if let Some(w) = writer.as_mut() { w.finish()?; }
    Ok(buf)
}
```

Each `_arrow_sync` method: prepare SQL → `stmt.query_arrow(params)` → `write_arrow_ipc(batches)`. The batch trajectory variant additionally injects a `flight_id` column into each `RecordBatch` to tag which query produced each row.

### TypeScript: Arrow Converters (`src/lib/arrow-utils.ts`)

Four converter functions parse IPC bytes into domain types using `apache-arrow`'s `tableFromIPC()`:

| Function | Input Schema | Output Type | Notes |
|----------|-------------|-------------|-------|
| `arrowToTracks(bytes, flights)` | 12 columns (incl. `flight_id`) | `AircraftTrack[]` | Partitions by `flight_id`, enriches callsign from `FlightSummary` |
| `arrowToFlightSummaries(bytes)` | 9 columns | `FlightSummary[]` | `Number()` conversion for Int64 fields |
| `arrowToPositionRecords(bytes)` | 11 columns | `PositionRecord[]` | Direct columnar-to-record mapping |
| `arrowToRawSbsRecords(bytes)` | 6 columns | `RawSbsRecord[]` | Sets `timestamp: ""` (not stored in DB) |

All converters use columnar access (`table.getChild("column_name")!.get(i)`) — no per-row object creation from Arrow.

### Commands with Arrow Variants

| JSON Command | Arrow Command | Active UI Consumer |
|-------------|---------------|-------------------|
| `get_flight_summary` | `get_flight_summary_arrow` | DB History `doLoad()` |
| `get_trajectory` (single) | `get_trajectories_batch_arrow` (batch) | DB History single-flight + batch load |
| `query_bbox` | `query_bbox_arrow` | Available for future use |
| `get_raw_messages` | `get_raw_messages_arrow` | Available for future use |

### Unified Trajectory Loading

Both single-flight and batch-flight loading use the same Arrow path:

```typescript
// Single flight (click on flight name):
const bytes = await getTrajectoryBatchArrow([
  [{ hex_ident: f.hex_ident, start_ms: f.first_seen_ms, end_ms: f.last_seen_ms }, f.flight_id],
]);
const tracks = arrowToTracks(bytes, [flight]);

// Batch load (multi-select → Live or → Analysis):
const queries = selectedFlights.map(f => [
  { hex_ident: f.hex_ident, start_ms: f.first_seen_ms, end_ms: f.last_seen_ms },
  f.flight_id,
] as [TrajectoryQuery, string]);
const bytes = await getTrajectoryBatchArrow(queries);
const tracks = arrowToTracks(bytes, selectedFlights);
```

This eliminates the previous code path that used `getTrajectory` (JSON) + manual `recordsToTrack` conversion + callsign enrichment.

### Files

| File | Purpose |
|------|---------|
| `adsb-data-engine/src/storage.rs` | `write_arrow_ipc` helper, `*_arrow_sync` methods, async wrappers |
| `src-tauri/src/commands.rs` | 4 Arrow Tauri commands |
| `src-tauri/src/lib.rs` | Command registration |
| `src/lib/commands.ts` | TypeScript `invoke()` wrappers returning `Promise<number[]>` |
| `src/lib/arrow-utils.ts` | 4 Arrow IPC → domain type converters |
| `src/lib/__tests__/arrow-utils.test.ts` | 13 tests building IPC with `apache-arrow` and verifying converters |

---

## AI Agent & AG-UI Integration

The desktop app embeds an **optional local AI assistant**: a natural-language chat
panel (CopilotKit / AG-UI) backed by a Python **LangGraph ReAct agent**. The user can
ask questions about live and historical traffic ("how many aircraft did we see in the
last hour?", "show the trajectory of AFR123") and issue UI commands ("pan to LFPG",
"start the feed", "filter above 30,000 ft") — by text or by voice. The agent reasons
over the app's DuckDB store server-side and forwards UI actions back to the frontend.

> The agent is a **separate, optional process**. If it is not running, the rest of the
> app is unaffected — the chat panel simply reports the agent as unreachable. Backend
> setup, environment variables, and voice-model installation live in
> [`adsb-agent/README.md`](../../adsb-agent/README.md); this section documents the **design** and how
> the pieces connect to the desktop app.

### Architecture Overview

```
┌───────────────────────────── Tauri Desktop App ──────────────────────────────┐
│                                                                              │
│  Next.js Frontend                                  Rust Backend (Tauri)      │
│  ┌────────────────────────┐                        ┌───────────────────────┐ │
│  │ AIChatPanel            │                        │ tool_server.rs        │ │
│  │  └ CopilotChat (AG-UI) │                        │  POST /tools/{name}   │ │
│  │ useCopilotContext (7)  │                        │  → tool_service.rs    │ │
│  │ useCopilotTools (~27)  │                        │  → SharedStorage      │ │
│  │ useVoiceInput / MicBtn │                        │   (DuckDB, read-only) │ │
│  └───────────┬────────────┘                        └──────────▲────────────┘ │
└──────────────┼────────────────────────────────────────────────┼─────────────┘
               │ AG-UI SSE (client tools, context, messages)     │ HTTP loopback
               │ http://localhost:8000/ag-ui                     │ 127.0.0.1:8787
               ▼                                                  │ (server tools)
        ┌──────────────────────────── Agent (FastAPI, :8000) ─────┴───────────┐
        │  LangGraph ReAct loop  (graph.py)                                   │
        │    START → agent (LLM) → route()                                    │
        │              ├─ all server tools? → execute in-loop → back to agent │
        │              └─ any client tool?  → END, forward to frontend        │
        │  LLM: OpenAI-compatible endpoint (LM Studio / Ollama, :1234)        │
        └─────────────────────────────────────────────────────────────────────┘
```

Two transports meet in the agent: the **AG-UI SSE channel** to the frontend (chat
messages, ambient context, client-tool calls/results) and a **loopback HTTP tool
server** to the Rust backend (read-only data queries). This split is the core design
decision below.

### Tool-Plane Split

The agent partitions every tool into one of two planes:

| Plane | Defined by | Executed by | Examples | Why |
|-------|-----------|-------------|----------|-----|
| **Server (backend) tools** | The agent: `adsb-agent/src/adsb_agent/server_tools.py` (`SERVER_TOOLS`, `SERVER_TOOL_NAMES`) | Agent loop, via the tool server (`:8787`). `getCurrentDateTime` is resolved locally and `generateSimulatedTrajectory` goes over A2A | `getStorageStats`, `getAircraftSummary`, `getFlightSummary`, `getTrajectory`, `getTimeDistribution`, `getHourlyHeatmap`, `getEventsOfInterest`, `getCurrentDateTime`, `generateSimulatedTrajectory` | Read-only DuckDB queries, plus the simulation proxy. Chaining them in-loop lets the agent gather data and reason over multiple hops **without** a frontend round-trip per call. |
| **Client tools** | The desktop: `useCopilotTools.ts`, sent in `RunAgentInput.tools` on every run | Frontend, via AG-UI round-trip | `selectAircraft`, `panMapTo`, `setFilters`, `setMapTheme`, `setActiveMode`, `toggleSidebar`, `setLayerVisibility`, `setHistoryWindow`, `setColorMode`, `setDensityConfig`, `setEventFilter`, `toggleDemoFlights`, `searchLiveFlights`, `startFeed`, `stopFeed`, `createEventOfInterest`, `setWeatherLayer`, `getWindAloft` | UI mutations and state changes. Keeping these client-side preserves **user-in-the-loop** control and direct access to live React state. |

**Backend tools are owned by the agent, not supplied by the client.** That follows
AG-UI: "`RunAgentInput.tools` is only for these client-provided tools. It is not
intended to contain every tool available to the backend agent… advertise them through
agent capabilities instead of sending their schemas from the client"
(docs.ag-ui.com/concepts/tools). In practice:

- `effective_tools(client_tools)` binds `SERVER_TOOLS` plus the client tools on every
  run. A client copy of a backend tool, from an older desktop, is dropped, so the agent's
  schema wins.
- `/ag-ui/info`, `/info` and the single-endpoint `info` method advertise them as
  `agents.adsb_agent.capabilities.tools`:
  `{ supported, items: SERVER_TOOLS, clientProvided: true, parallelCalls: false }`
  (AG-UI `ToolsCapabilities`). CopilotKit ≥ 1.85 exposes this as
  `agent.getCapabilities()`, and 1.55 ignores it.
- `useCopilotTools.test.ts` pins that the desktop registers **none** of the backend
  names.

This used to be the other way round. A server tool was callable only if the desktop
had sent its schema (`partition_tool_names` intersected with `RunAgentInput.tools`), so
the desktop declared seven backend tools whose handlers and renders never ran.
`getTimeDistribution` and `getHourlyHeatmap` were silently unreachable, because no
frontend declared them. Their schemas now match the Rust query types:
`TimeDistributionQuery` requires `startMs`, `endMs` and `numBuckets`, and
`HourlyHeatmapQuery` requires `startMs` and `endMs`.

**Client tools still travel on every run**, as the protocol intends. Uploading them once
and sending a digest was considered and rejected. AG-UI has no mechanism for
registering client tools, so it would have been a private extension, and runs would no
longer be self-describing. Removing backend tools from the payload does not reduce
token use either, since the model still sees every schema.
See `docs/plans/2026-11-10-agent-owned-backend-tools.md`.

The `route()` function loops back into the agent **only when every pending tool call is
server-side**. As soon as one client tool is requested, the graph hits `END` and
forwards the call to the frontend over AG-UI. This guarantees UI-affecting actions are
never executed silently inside the reasoning loop. Loop depth is capped by
`agent_recursion_limit` (default 25).

### Desktop Fast Path

A direct display command is carried out by a small model before the main agent
is involved. It lives in the agent service for now (`adsb-agent/src/adsb_agent/fast_path.py`),
behind the same AG-UI endpoint, so the desktop is unchanged; the small model is
meant to move to the desktop later.

```mermaid
flowchart TD
    R[New user request] --> E{Fast path enabled}
    E -- no --> A[Main agent]
    E -- yes --> G{Embedding gate: margin over threshold}
    G -- no --> A
    G -- yes --> V{Veto enabled}
    V -- no --> X[Small executor]
    V -- yes --> D{Decision model: display command}
    D -- no --> A
    D -- yes --> X
    X -- hands off, text, invalid call, error --> A
    X -- valid direct tool call --> T[Tool call to the desktop, id fp-...]
    T --> U[Desktop runs the tool and re-runs the agent]
    U --> C{Result of an fp- call, no error}
    C -- yes --> K[Fixed confirmation, no model call]
    C -- no --> A
```

- **Parameters**: `ADSB_AGENT_FAST_PATH_ENABLED` (the fast path) and
  `ADSB_AGENT_FAST_PATH_VETO_ENABLED` (the veto), both on by default; the full
  list is in `adsb-agent/README.md` and `.env.example`.
- **Fail-open**: any failure or timeout in a stage sends the request to the main
  agent unchanged.
- **Call ids** starting with `fp-` are how the closing run is recognised, without
  any server-side session state.
- **Descriptions**: the gate and the executor use a packaged rewrite of the 15
  direct tools' descriptions; the main agent keeps the ones from
  `useCopilotTools.ts`.
- Measured: `adsb-agent/eval/fastpath_agent/FAST_PATH_EXPERIMENT.md`.

### Tauri Tool Server (read-only data plane)

The Rust backend exposes the read-only data plane over a **loopback-only** HTTP server:

- `src-tauri/src/tool_server.rs` — `axum` router `POST /tools/{name}`, spawned from
  `lib.rs` on `127.0.0.1:8787` (override via `ADSB_AGENT_TOOL_SERVER_PORT`). Binds
  loopback only — never exposed off-host. Bind failure is non-fatal: tools report as
  unavailable and the agent degrades gracefully.
- `src-tauri/src/tool_service.rs` — dispatches each tool name to a query against
  `SharedStorage` (`Arc<RwLock<Option<StorageHandle>>>`). If storage is `None`, returns a
  readable "storage not available" error instead of failing.
- **Wire contract**: JSON args body, snake_case fields; response envelope
  `{ "ok": true, "data": … }` or `{ "ok": false, "error": "…" }`. The agent transforms
  the LLM's camelCase args (`startMs`) to snake_case (`start_ms`) before dispatch.
- DuckDB calls run on `tokio::task::spawn_blocking` (the `duckdb-rs` FFI is synchronous),
  reusing the same storage layer as the Tauri IPC commands.

### Frontend Integration (CopilotKit / AG-UI)

| Concern | File | Notes |
|---------|------|-------|
| Provider | `src/components/CopilotKitProvider.tsx` | Wraps the app in `<CopilotKit runtimeUrl="http://localhost:8000/ag-ui" agent="adsb_agent">`. `AGENT_ID` must match the agent runtime info. |
| Inspector switch | `src/lib/copilotkit-inspector.ts` | `NEXT_PUBLIC_COPILOTKIT_DISABLE_INSPECTOR=true` → `enableInspector={false}`. Default unset (inspector available). With the stack: `[desktop] copilotkit_inspector = false` in `adsb-stack.toml`, which `stack.sh` (`desktop_frontend_env`) turns into that variable; at the default it leaves the variable unset, so `.env.local` still applies. CopilotKit mounts the inspector only in a dev build on localhost; there it is the app's only third-party traffic: news feeds from `cdn.copilotkit.ai`, Google Fonts, and promo videos. Read at compile time, so restart `tauri dev` after changing it. |
| Dark theme | `AIChatContent.tsx`, `globals.css` | The chat wrapper carries `dark` (CopilotKit 1.85's built-in dark theme, chat only) and `adsb-chat`. `.adsb-chat.dark [data-copilotkit]` retints its tokens to the app's slate; it must target that element, since CopilotKit sets the tokens there and an ancestor's values would be shadowed. The input box hard-codes `#303030`, so `.copilotKitInput` gets its own rule. |
| Ambient context | `src/hooks/useCopilotContext.ts` | Registers 7 readables (active mode, connection status, storage status, selected aircraft, active filters, UI/theme/layers, live track count). Bundled into `RunAgentInput.context` each turn and attached by the agent to the **latest user message** (`attach_context`, setting `ADSB_AGENT_CONTEXT_PLACEMENT=user`) — the LLM always "sees" current UI state. It is deliberately *not* in the system prompt: the model server reuses a prompt only up to the first difference, so state near the top made every turn reprocess ~7k tokens (17 s to first token, against 0.4 s). |
| Tool registration | `src/hooks/useCopilotTools.ts` | The 31 **client** tools via `useFrontendTool`. Backend tools are deliberately absent; see Tool-Plane Split. `useSafeFrontendTool` wraps each handler: catches exceptions → error JSON (prevents tool-call short-circuit), coerces results to string (AG-UI contract), emits a debug breadcrumb. |
| Result rendering | `src/components/chat/` | Client tools have a `render()` callback that displays a card keyed off CopilotKit status (`in_progress` / `executing` / `complete`). Server tools run inside the graph, and the agent streams each call as `TOOL_CALL_START/ARGS/END` followed by `TOOL_CALL_RESULT`. CopilotKit never executes a call that already has a result, so the app only draws them, through render-only `useRenderTool` registrations (`useAgentToolRenderers` in `useCopilotTools.ts`): `getStorageStats`, `getAircraftSummary`, `getFlightSummary`, `getTrajectory` and `getEventsOfInterest` show their card, and a wildcard `"*"` renderer shows every other call without a render of its own as a `ToolCallChip` (name and parameters, no result). These calls are display-only: `convert_agui_messages_to_lc` drops them, with their results, from the history each run sends back, so the LLM never sees earlier server calls and re-queries. That is what it saw before they were streamed. |
| Chat panel shell | `src/components/AIChatPanel.tsx` | Three docking modes — collapsed (32px strip), docked (resizable 280–560px), floating (draggable window). State persisted via `useLocalStorage` keys `adsb-aichat-open` / `-docked-expanded` / `-width` / `-floating` / `-float-x/y/w/h`. |

### Simulation Agent (A2A)

Trajectory generation lives in a **second Python service**, `adsb-simulation-agent` on
`:8300`, which `adsb-agent` calls over the [A2A protocol](https://a2a-protocol.org/). It
is not part of the Cargo workspace.

```
Frontend ──POST /simulate/trajectory──▶ adsb-agent :8000 ──A2A──▶ adsb-simulation-agent :8300
   or                                        │                            │
Chat ──generateSimulatedTrajectory──────────▶ ┘                       LLM :1234
                                                                  (route-hint classify only)
```

Why a separate service rather than a tool inside the chat agent:

| Concern | Consequence |
|---------|-------------|
| **Flight dynamics is a domain, not a prompt** | `kinematics.py`, `geometry.py`, `trajectory.py` and `validate.py` encode turn rates, climb envelopes and plausibility checks. That is deterministic code with its own test suite — it does not belong in a reasoning loop. |
| **The LLM is optional here** | The model only *classifies a route hint*. With no LLM reachable, seeded default plans are used and generation still succeeds. Degradation, never failure. |
| **Two entry points, one implementation** | The Simulation panel calls it directly over HTTP; chat reaches it as a tool. Both land on the same generator. |
| **Retry belongs next to validation** | `ADSB_SIM_AGENT_MAX_RETRIES` regenerates after a failed plausibility check, in-service — invisible to the caller. |

Traces from both services share the **same MLflow experiment** and are linked, so one chat
turn yields one trace spanning both processes:

```
chat_turn (adsb-agent)
└─ tool.generateSimulatedTrajectory
   └─ simulate_trajectory (adsb-simulation-agent)
```

Key modules: `graph.py` (LangGraph flow), `intent.py` (route-hint classification),
`trajectory.py` + `kinematics.py` + `geometry.py` (generation), `validate.py`
(plausibility), `executor.py`, `agent_card.py` (A2A discovery at
`/.well-known/agent-card.json`), `server.py` (Starlette app, `/health`).
Full setup: [`adsb-simulation-agent/README.md`](../../adsb-simulation-agent/README.md).

### Voice Input

Voice is layered on top of the same chat thread (`src/hooks/useVoiceInput.ts`,
`src/components/MicButton.tsx`, transcript banner in `src/components/AIChatContent.tsx`):

```
mic click → POST /voice/start ─┐
                               ├─ SSE GET /voice/transcript  (interim + final chunks)
stop click → POST /voice/stop ─┘   → { transcript }
                                       │
                          manual mode: green banner with Edit / Send
                          auto mode:   agent.addMessage() + runAgent()  (auto-submit)
```

- **Two backends** (selected via the mic button, persisted in `adsb-voice-backend`):
  **Voxtral** (streaming STT, transcript arrives incrementally) and **LFM2.5-Audio**
  (batch — buffers audio while recording, runs end-to-end inference once on stop via a
  local `llama-liquid-audio-server` on `:2026`).
- **Auto-send mode** (`adsb-voice-autosend`): on final transcript, programmatically
  inject + submit via `agent.addMessage()` + `runAgent()` (the supported CopilotKit v2
  path — *not* DOM event faking). A `sentTranscriptRef` dedups against double-send on
  re-render.
- **Thread isolation**: a `useEffect` on `threadId` stops and clears any in-flight
  capture when the chat thread changes, so a transcript never bleeds into a new thread.

### Ports

| Service | Address | Purpose |
|---------|---------|---------|
| Agent (FastAPI) | `:8000` | AG-UI SSE chat + voice endpoints |
| Simulation agent (A2A) | `:8300` | Trajectory generation, called by `adsb-agent` |
| Tauri tool server | `127.0.0.1:8787` | Read-only DuckDB data tools (loopback only). `scripts/stack.sh` moves it to `:8788` via `ADSB_AGENT_TOOL_SERVER_PORT`, because `adsb-data-server` also wants `:8787` |
| MQTT broker | `:1883` | Raw SBS-1 bus (Mosquitto), when `source_kind = mqtt` |
| adsb-data-server (Quack) | `:9494` | Remote DuckDB catalog the desktop can `ATTACH` |
| LLM endpoint | `:1234` | OpenAI-compatible model (LM Studio / Ollama), external |
| llama-liquid-audio | `127.0.0.1:2026` | LFM2.5-Audio inference (auto-spawned on first voice request) |
| MLflow (optional) | `:5010` | Agent tracing backend |

Agent-side endpoints used by the app: `POST /ag-ui` (single-endpoint transport),
`POST /ag-ui/agent/{agent_id}/run` (REST transport, SSE), `GET /ag-ui/info` (runtime
discovery), plus the `/voice/*` routes above. See `adsb-agent/src/adsb_agent/main.py`.

### Key Files

| File | Purpose |
|------|---------|
| `adsb-agent/src/adsb_agent/server_tools.py` | Backend tool definitions (`SERVER_TOOLS`), `effective_tools()`; advertised in `/info` capabilities |
| `adsb-agent/src/adsb_agent/graph.py` | LangGraph ReAct loop, `partition_tool_names`, `route()`, arg transform |
| `adsb-simulation-agent/src/adsb_simulation_agent/` | A2A trajectory generator: `graph.py`, `intent.py`, `trajectory.py`, `kinematics.py`, `geometry.py`, `validate.py` |
| `src/lib/simulate-api.ts` / `scenario-describe-api.ts` | Direct HTTP calls to `adsb-agent`, usable with the chat panel closed |
| `adsb-agent/src/adsb_agent/main.py` | FastAPI service: AG-UI + voice endpoints |
| `adsb-agent/src/adsb_agent/config.py` | `ADSB_AGENT_*` settings (LLM, tool server, ports) |
| `adsb-agent/src/adsb_agent/voice/` | `base.py`, `voxtral.py`, `lfm2_audio.py`, `audio_capture.py` |
| `src-tauri/src/tool_server.rs` | Loopback HTTP tool server (`POST /tools/{name}`) |
| `src-tauri/src/tool_service.rs` | Tool name → DuckDB query dispatch over `SharedStorage` |
| `src/components/CopilotKitProvider.tsx` | AG-UI provider (agent URL + id) |
| `src/hooks/useCopilotContext.ts` | Ambient UI-state readables |
| `src/hooks/useCopilotTools.ts` | ~27 frontend tools + safe wrapper + render cards |
| `src/hooks/useVoiceInput.ts` | Voice capture, SSE transcript, auto-send |
| `src/components/AIChatPanel.tsx` / `AIChatContent.tsx` / `MicButton.tsx` | Chat UI shell, content, mic control |

See [`adsb-agent/README.md`](../../adsb-agent/README.md) for backend setup, environment variables, the
model-capability requirement (a reliable tool-calling model such as Qwen2.5-7B-Instruct),
and voice-model installation.

---

## Receivers & Location History

Plan: `docs/plans/2026-11-23-receiver-location-history-multi-receiver.md`.
Resolves the design debt [Receiver location: one current point, per process](#receiver-location-one-current-point-per-process).

### What changed

A receiver's position is now **data, stored with the fixes it measured**,
instead of a setting each process keeps its own copy of:

- every receiver the database knows is a row in `receivers`;
- where it was, and when, is a list of periods in `receiver_locations`
  (a slowly changing dimension, type 2);
- every calculation that needs a position takes **the location in force at the
  fix's timestamp**, for **the fix's own receiver**;
- one recorder can ingest several receivers into one database, and keeps every
  row attributed to the receiver that heard it.

### Data model

Two observed tables (`SCHEMA_OBSERVED_SQL`), shared over Quack like the others
(`share::OBSERVED_TABLES`):

```sql
receivers (source_id TEXT PRIMARY KEY, name TEXT, first_seen_ms BIGINT NOT NULL)

receiver_locations (
  source_id TEXT, valid_from_ms BIGINT,     -- PRIMARY KEY (source_id, valid_from_ms)
  valid_to_ms BIGINT,                       -- NULL = current
  latitude DOUBLE, longitude DOUBLE, altitude_ft DOUBLE,
  origin TEXT,                              -- config | mqtt | cli | desktop | backfill
  recorded_at_ms BIGINT, note TEXT)
```

Periods are **half-open**, `[valid_from_ms, valid_to_ms)`: a move at T closes
one period at T and opens the next at T, so a fix stamped exactly T belongs to
exactly one. The range join every consumer uses is
`ts >= valid_from_ms AND (valid_to_ms IS NULL OR ts < valid_to_ms)`.

**Invariants** (per receiver): sorted, never overlapping, at most one open
period and only the last, no empty period. Gaps are allowed and mean "location
unknown".

### Operations: pure rules, one transactional swap

`adsb-data-engine/src/receiver_history.rs` holds the rules as pure functions
over one receiver's `Vec<LocationPeriod>`. Each returns the replacement set,
`None` for a no-op, or a `HistoryError`:

| Operation | Meaning | Used by |
|---|---|---|
| `observe(pos, at)` | "I am here as of `at`." Same position = no-op; a new one closes the current period at `at`. Dated at the current start = in-place correction; earlier = `StaleObservation` | recorder config at startup, feed announcements |
| `move_at(pos, at)` | "It moved at `at`", possibly in the past: splits the period containing `at`, keeps later ones; fills a gap or the time before the first period. At an existing start = `PeriodStartsAt` (that is a correction) | CLI, desktop editor |
| `correct(from, pos)` | "That period was really here": position and provenance replaced, dates kept | CLI, desktop editor |
| `remove(from)` | "That period never happened": the previous adjacent period absorbs its span, otherwise it becomes a gap | CLI, desktop editor |

"Same position" is within about 1 m and 1 ft (`SAME_POSITION_NM`), so float
round-trips through TOML and JSON, and a retained message replayed on every
reconnect, never open a new period. A known altitude never equals an unknown
one: learning it is a change worth recording.

`storage/receivers.rs` reads the receiver's periods, applies the change and
**swaps the whole set** (`DELETE` then `INSERT`, plus the `receivers` upsert)
in one transaction. A refused or no-op change writes nothing. The rules are
therefore checked in one place, unit-tested without DuckDB, and the table never
holds a half-applied edit.

**Remote mode writes run on the daemon.** Through an attached Quack catalog only
a plain `INSERT` works: `UPDATE` and `DELETE` fail with *"Can only delete from
base table"*, `ON CONFLICT` with *"GetStorageInfo not implemented"*. So a remote
handle builds one `BEGIN … COMMIT` script with quoted literals (`swap_script`)
and runs it with `SELECT * FROM quack_query_by_name('edge', ?)`, where the
tables are real. A failed script leaves that server session inside its
transaction, so it is always followed by an explicit `ROLLBACK`. This is the
path both the desktop editor (remote mode) and the CLI (while the recorder holds
the file lock) take, and an in-process Quack test covers it end to end.

### Where periods come from

| Origin | Written when | Dated |
|---|---|---|
| `config` | the recorder opens, from its `[receiver]` (`Recorder::open` → `bootstrap_receiver_location_sync`) | now |
| `backfill` | the same, for a receiver with stored fixes but no history yet | its oldest stored fix, so existing data gets a location. Correct it with a move if the antenna was elsewhere then |
| `mqtt` | a feed's retained announcement arrives (`receivers::record_announcement`) | the feed's `since_ms` (process start), clamped to now; if a newer period already exists, now |
| `cli` | `adsb-data-server receiver move/correct/remove` | as given |
| `desktop` | Settings → Location History | as given |

**The announcement.** The MQTT forwarder publishes, **retained**, on every
connect, a `ReceiverLocationMessage` JSON (`latitude, longitude, altitude_ft,
since_ms`) to `adsb/<stage>/receiver/<source_id>`, when its config has a
position. A recorder subscribed to `adsb/<stage>/receiver/+` therefore learns a
remote Pi's location, and any later edit of its config, with no manual step.
`since_ms` is the feed process's start, so a recorder that was down during a
move still dates the new period from when the feed started with it.

### Using the location in force

- **Quarantine sweep** (`quarantine_positions_sync`): `located_positions_sql`
  range-joins each fix to its receiver's period and measures from `rx_lat/rx_lon`.
  The configured receiver is only the fallback for fixes no period covers. A fix
  heard before a move is no longer quarantined for being far from the new site.
  `rejected_positions.distance_nm` is now measured from the right location.
- **Detection range** (`get_detection_range_sync`): `DetectionRangeQuery` takes
  an optional `source_id` filter; `receiver_lat/lon` became an optional fallback.
  Each fix's bearing and distance come from its own receiver's location at the
  time, so a radar spanning a move no longer bends. A fix with no known location
  is left out rather than measured from somewhere arbitrary.

### Several receivers, one recorder

```
[pi-garden]  feed ──publish──→ adsb/prod/sbs/raw/pi-garden-prod ──┐
[pi-roof]    feed ──publish──→ adsb/prod/sbs/raw/pi-roof-prod  ───┤→ broker → recorder
[old feed]   feed ──publish──→ adsb/prod/sbs/raw  ────────────────┘   (subscribes to
                                                                        sbs/raw AND sbs/raw/+)
```

- **The id travels in the topic, not the payload.** With
  `mqtt_per_receiver_topic` the forwarder publishes to `<mqtt_topic>/<source_id>`
  (`Config::publish_topic`). SBS lines stay byte-for-byte what dump1090 wrote,
  and the broker already routes on topics. `mqtt_topic` stays the **base**: the
  weather topic and every subscription derive from it unchanged. The source_id
  must be one topic level (`validate` refuses `/`, `+`, `#`).
- **Subscribers listen on both** (`Config::sbs_subscriptions`): the base, for
  feeds that do not name themselves, and `<base>/+`. `route_publish` returns
  `Route::Sbs { receiver }` with the id read back allocation-free
  (`receiver_from_topic`). Lines on the base topic belong to the recorder's own
  id, exactly as before. Turning the setting on therefore needs only recorders
  new enough to subscribe to `<base>/+`, which is why it defaults to off in code
  and in fleets, and is on in the stack template.
- **Attribution is opt-in per consumer.** `MqttSource::subscribe_sourced` is a
  second channel of `SourcedLine { receiver, line }`, filled only when asked
  for. The plain line channel the desktop uses is unchanged; the live map merges
  every receiver, which is what a live map should do.
- **One pipeline per receiver.** `receivers::demux` starts an `IngestPipeline`
  the first time it hears a receiver, with `IngestConfig::attribute_source_id`,
  so the per-aircraft merge never mixes two receivers' fixes and every row is
  stored under the receiver that heard it (`insert_batch_for` /
  `insert_raw_batch_for`). The desktop's pipeline leaves it off, so what it
  records stays under its storage id.
- **Flights stay aircraft-level.** The flight tracker is keyed by hex, so two
  receivers hearing the same aircraft extend the same flight. Positions keep
  their own `source_id`.

### Desktop

- `useReceivers` reads the database's receivers (on open, every minute, and
  whenever storage becomes available). `resolveReceiverLocation` picks the
  receiver to show (the selection, else this app's `source_id`, else the only
  located one) and **takes its location from the database**, with Settings as
  the fallback. It never lends this app's Settings location to another receiver.
  A remote desktop therefore centres on the daemon's receiver with nothing typed
  in; previously a new named stack fell back to Montréal.
- A header selector (`ReceiverSelector`) appears once the database holds two
  receivers; the others are drawn as dimmer markers.
- The DB History radar sends the selected receiver's `source_id`, but **only for
  a receiver the database knows**: an embedded desktop stamps its rows with its
  storage id (`desktop`), not its configured one, and filtering by the latter
  would empty the radar.
- Settings → **Location History** (`ReceiverHistoryTable`, a `DataGrid`: sortable,
  searchable, see [Track Table (DataGrid)](#track-table-datagrid)) lists the periods and
  records moves, corrections and removals through `apply_receiver_change`
  (origin `desktop`). For the same reason as the radar, it is offered only for
  a receiver the database knows; an embedded desktop with none is told the
  recorder keeps the history and the Settings location applies.

### CLI

```bash
adsb-data-server --config /etc/adsb/data-server.toml receiver list
adsb-data-server ... receiver history [--receiver ID]
adsb-data-server ... receiver move --lat 46.7 --lon -2.3 [--alt-ft 20] --at 2026-10-01 [--note ..]
adsb-data-server ... receiver correct --from 2026-10-01T00:00:00.000Z --lat .. --lon ..
adsb-data-server ... receiver remove --from 2026-10-01T00:00:00.000Z
make receivers | make receiver-history [R=id] | make receiver ARGS="move ..."
```

`--receiver` defaults to the node's `source_id`. Instants accept `now`, epoch
ms, a date (midnight UTC) or RFC 3339; history prints starts at millisecond
precision so they can be pasted into `--from`. The command opens the file
without sharing; when the running recorder holds the lock it goes through the
recorder's Quack share (`share = true`).

### Known limits

- **Desktop live-only mode does not read announcements yet.** Without a
  database the desktop uses its Settings location; subscribing the live feed to
  `adsb/<stage>/receiver/+` would close that gap.
- **The quarantine fallback is the recorder's own location.** A remote receiver
  with no history yet (an older feed that does not announce) is judged from it,
  as before. Give it a history with `receiver move`.
- ~~Weather is centred on one receiver~~: resolved 2026-11-24, see Weather Layer → A grid around each active receiver.
- **`make doctor` does not warn** about a feed with per-receiver topics talking
  to a recorder too old to subscribe below the base topic.
- **Import keeps one history per receiver.** A receiver's history is imported
  only when this database has none for it, because two histories of one receiver
  could overlap and the table cannot refuse that by itself.

---

## Message Sources & the MQTT Broker

### Overview

The app has always read SBS-1 straight off dump1090's TCP socket. That works only when the
receiver is reachable from the machine running the UI, and it makes the desktop a
*mandatory* participant: close the app and nothing is recorded.

The MQTT broker breaks both constraints. A feed client next to the receiver publishes raw
SBS-1 lines to a topic; anything that wants the feed subscribes. The desktop becomes one
subscriber among several, and `adsb-data-server` keeps recording whether the desktop is
running or not.

MQTT was chosen over reusing Apache Pulsar for the edge hop because Pulsar is a JVM
cluster: too heavy for a Raspberry Pi, and it needs a `protoc`-built C++ client. Mosquitto
is a single ~200 KB binary. Pulsar remains available as an *additional* fan-out leg for the
Spark/Delta analytics path — the two are not alternatives.

### The `MessageSource` / `MessageForwarder` symmetry

`MessageForwarder` already answered "where do raw lines *go*". `MessageSource` is its
mirror: "where do they *come from*". Both ends of `adsb-pulsar-client` trade in the same
currency — a `broadcast::Receiver<Vec<u8>>` of raw SBS-1 lines, exactly the shape
`ADSBFeedClient::with_message_tap` already produced.

```mermaid
flowchart LR
    dump["dump1090<br/><i>TCP 30003</i>"]

    subgraph pi["Edge — adsb-pulsar-client"]
        sock1["SocketSource"]
        fwd["MessageForwarder fan-out"]
    end

    broker[("Mosquitto<br/><i>adsb/sbs/raw, QoS 0</i>")]

    subgraph consumers["Consumers — MqttSource"]
        desktop["Tauri backend<br/><i>bridge.rs</i>"]
        server["adsb-data-server"]
    end

    pulsar["Apache Pulsar<br/><i>optional</i>"]

    dump --> sock1 --> fwd
    fwd -->|"MqttForwarder"| broker
    fwd -.->|"PulsarForwarder"| pulsar
    broker --> desktop
    broker --> server
```

That symmetry is what kept the change small. Because a source hands back the same
broadcast receiver the socket path did, **every downstream consumer works unchanged**:
the parser, the 500 ms throttle, batch persistence, the status events, the UI. Only the
few lines that *construct* the stream had to learn about the second option.

### Configuration

One flag selects the input; everything else is transport detail.

| Field | Env override | Default | Meaning |
|-------|--------------|---------|---------|
| `source_kind` | `ADSB_SOURCE_KIND` | `socket` | `socket` or `mqtt` |
| `mqtt_broker` | `ADSB_MQTT_BROKER` | `localhost` | Broker host |
| `mqtt_port` | `ADSB_MQTT_PORT` | `1883` | Broker port |
| `mqtt_topic` | `ADSB_MQTT_TOPIC` | `adsb/sbs/raw` | Topic, shared by publisher and subscriber |
| `mqtt_client_id` | — | derived from `source_id` | **Must be unique per connection** — see below |
| `mqtt_qos` | — | `0` | 0, 1 or 2; validated by `Config::validate` |

The desktop loads its config from the Tauri store, never through clap, so
`apply_env_overrides` in `lib.rs` re-implements the precedence the CLI binaries get for
free: **default < stored < environment**. Only the fields a launch script needs are
covered — deliberately a scripting seam, not a second configuration system. Before it
existed, every `ADSB_*` variable the CLI advertises in `--help` silently did nothing in
the desktop app.

Blank and unparseable values are ignored rather than fatal: `export ADSB_MQTT_BROKER=` is
a common accident and must not stop the app starting.

### Broker configuration and its consequences

`infrastructure/mqtt/mosquitto.conf` makes three choices that the rest of the design has
to respect:

- **`persistence false`.** A live ADS-B stream has no value in replay to a subscriber that
  was not connected — a position from ten minutes ago is history, not news. Durability is
  `adsb-data-server`'s job, in DuckDB. On a Pi this also avoids constant SD-card writes.
- **QoS 0 by default.** Combined with the above, this makes **start order a correctness
  requirement**: a recorder that is not yet subscribed does not receive a backlog, it
  loses those messages outright. `scripts/stack.sh` therefore starts broker → recorder →
  feed, in that order.
- **`allow_anonymous true`.** This is a LAN-local bus. Port 1883 must not be exposed beyond
  the LAN; the alternative is `allow_anonymous false` plus a `mosquitto_passwd` file and
  `mqtt_username`/`mqtt_password` on both ends.

Publishing is non-blocking (`try_publish`). The forwarder fan-out runs in sequence, so a
wedged broker must never stall the socket read loop or the Pulsar leg — a full outbound
queue is reported as an error and accounted for by the caller's retry queue, not awaited.

### Liveness: a broker hop is not a socket

The connection indicator cannot reuse the socket thresholds. A subscription has no TCP
read timeout, and it has an extra hop that can retry without the consumer noticing. What
it does have is dump1090's 60 s heartbeat, relayed through the feed client.

| Policy | Degraded after | Lost after | Derived from |
|--------|----------------|------------|--------------|
| `LivenessPolicy::for_socket(75)` | 85 s | 105 s | read timeout + 10 / + 30 |
| `LivenessPolicy::for_mqtt(60)` | 90 s | 180 s | 1.5 heartbeats / 3 heartbeats |

`resolve()` lets **transport state win over the timers**: a broker that has dropped us is
`Lost` even if a message arrived a moment ago, because the timers describe the *feed*
while the transport describes the *connection*.

### Reconnect pacing (`backoff.rs`)

Both MQTT ends share one module, because they failed the same way. `rumqttc`'s
`EventLoop::poll` returns its error **immediately** and applies no backoff of its own — a
naive `loop { poll().await }` spins. Measured before the fix: ~2500 reconnects/second,
**567,698 reconnects and a 144 MB log file**.

| Rule | Value | Why |
|------|-------|-----|
| Delay | 100 ms doubling to 30 s | Saturating, capped |
| Reset the attempt counter | after **30 s connected** | *Not* on connect — see below |
| Log an attempt | first 3, then every 10th | Keeps a long outage to a readable log |
| Suspect a duplicate id | 3 connections shorter than 5 s | See below |

The reset rule is the subtle one. Resetting on `ConnAck` looks obviously right and is wrong
for the failure that motivated this: two clients sharing an id evict each other, so the
storm **connects successfully every time** — 59 successful connections in 12 seconds. A
reset on connect would pin the backoff at its minimum forever. Only a connection that has
*held* proves the transport is healthy.

The same distinction produces the diagnostic. Retry count cannot separate "broker down"
from "duplicate id", because a down broker never `ConnAck`s at all. Counting *short-lived
established* connections can:

```
MQTT connection to localhost:1883 keeps dropping (2 times). Another client is
probably connected with the same id ('dev-laptop') and evicting this one --
check for a second adsb-pulsar-client, or set a distinct mqtt_client_id.
```

`MqttSource` also **re-subscribes on every `ConnAck`**, not once at startup. A broker
restart otherwise leaves a connected client that receives nothing — the worst kind of
failure, because every indicator reads healthy.

### Message framing

`MqttForwarder` publishes one SBS-1 line per message, but nothing in MQTT guarantees a
producer will not batch several into one payload, and a payload arrives as an opaque blob
with no framing of its own. `source::split_lines` splits on `\n`, normalises CRLF and drops
blanks, preserving the invariant every consumer relies on: **one broadcast message is
exactly one SBS-1 line**.

### Cargo feature wiring

Both MQTT halves are behind the `mqtt` feature of `adsb-pulsar-client` (`rumqttc` with
`default-features = false`, so no rustls comes along). The desktop crate takes
`default-features = false` to keep `clap` out of the app, which means it must ask for
`mqtt` **explicitly**: `bridge.rs` names `MqttSource` unconditionally, with no `#[cfg]`
fallback.

It compiled for a while without asking, because `adsb-data-server` depends on the same
crate with `features = ["mqtt"]` and Cargo unifies features within a build. That is a
build that works by accident — removing an unrelated dependency would have broken the
desktop app from a distance. The dependency line now declares what it actually uses.

### Per-stack data directories

The app can run twice on one machine, one instance per stack, and the two must
not share history. `ADSB_STACK` selects a **subdirectory** of the Tauri app-data
directory; unset keeps the historical layout exactly, so an existing install's
database does not move.

| `ADSB_STACK` | Location |
|---|---|
| (unset) | `<app-data>/` — `config.json`, `adsb_history.db`, `adsb_local.db` |
| `prod` | `<app-data>/prod/` — the same three names |

A directory rather than a filename suffix, because it makes scoping the
*default* for anything added later: with suffixes every new artifact must
remember to apply one, and forgetting is a silent cross-mix. `to_storage_config`
needed no change at all — `init_storage` simply passes it a different base.

Two details that bite:

- **`init_storage` must create the directory.** DuckDB does not create a missing
  parent, and the failure lands in the graceful-degradation arm — a window
  running real-time-only with no history and nothing naming the cause.
- **The name is validated** (`[A-Za-z0-9_-]+`, else the default). It becomes a
  path component, so `../..` would otherwise place the database anywhere the
  process can write.

The other three collisions are handled outside the app, by
`scripts/stack.sh`: the Next dev port and the CSP via `tauri dev -c` (the CSP
pins the agent's port, so a second instance is blocked without it), and
`NEXT_PUBLIC_AGENT_URL` so each window's chat reaches its own stack's agent.

### Files

| File | Purpose |
|------|---------|
| `src-tauri/src/lib.rs` | `stack_data_dir`, `store_path`, `stack_name` validation |
| `scripts/tauri-dev-config.py` | The `tauri dev -c` override: dev port + CSP |
| `src/lib/agent-url.ts` | One agent URL for the frontend's three call sites |
| `adsb-pulsar-client/src/source/mod.rs` | `MessageSource` trait, `SourceStatus`, `LivenessPolicy`, `split_lines` |
| `adsb-pulsar-client/src/source/mqtt_source.rs` | Subscriber; re-subscribes per `ConnAck` |
| `adsb-pulsar-client/src/source/socket_source.rs` | Direct dump1090 TCP source |
| `adsb-pulsar-client/src/forwarder/mqtt_forwarder.rs` | Publisher; non-blocking `try_publish` |
| `adsb-pulsar-client/src/backoff.rs` | Reconnect pacing shared by both ends |
| `src-tauri/src/lib.rs` | `apply_env_overrides` — `ADSB_*` precedence for the desktop |
| `infrastructure/mqtt/mosquitto.conf` | Broker settings and their rationale |
| `infrastructure/mqtt/docker-compose.yml` | `make up` starts the broker from here |
| `src-tauri/Cargo.toml` | Must request `features = ["mqtt"]` explicitly |

See [`QUICKSTART.md`](../../../QUICKSTART.md) for the three supported topologies and the
`run-adsb-stack` skill for launching them.

---

## Weather Layer

### Overview

The map showed traffic but not the air it flies through. An aircraft at FL340 can ride a
150 kt jet stream while the surface is calm, and SBS-1 carries only ground speed and track
— no airspeed, no heading — so wind **cannot be derived from our own feed**. It has to
come from a weather model.

`adsb-weather-server` fetches gridded winds aloft and mean-sea-level pressure around the
receiver from [Open-Meteo](https://open-meteo.com) and publishes them as **one retained
MQTT message**. The desktop subscribes on the connection it already has for the live
feed, draws wind barbs for a chosen pressure level, and shows the wind each selected
aircraft is flying through.

Scope is deliberately narrow: current conditions only (no forecast slider, no history) and
wind barbs plus a pressure tooltip (no isobars). Weather data only ever travels over MQTT;
the one HTTP surface is the service's small control API (enable/disable), see *Control and
status*. Animated particles and chat tools came later and have their own sections below.

```mermaid
flowchart LR
    om["Open-Meteo<br/><i>hourly, per grid point</i>"]

    subgraph svc["adsb-weather-server"]
        refresh["Refresher<br/><i>schedule, retry, cache</i>"]
        pub["Publisher<br/><i>retained, QoS 1</i>"]
    end

    broker[("Mosquitto<br/><i>adsb/stage/weather/grid</i>")]

    subgraph desk["Desktop"]
        src["MqttSource<br/><i>aux topic</i>"]
        relay["weather.rs<br/><i>validate, hold last good</i>"]
        ui["Map barbs, controls,<br/>aircraft wind row"]
    end

    om -->|"HTTPS"| refresh --> pub --> broker --> src --> relay -->|"adsb:weather"| ui
```

### The service

**Grid.** A regular lat/lon grid centred on `[receiver]`, the centre snapped to a multiple
of the spacing so a slightly edited receiver position keeps the same points. Longitude
spacing widens by 1/cos(latitude): at 47°N, ±300 NM at 1° is 11 rows × 17 columns =
**187 points**. Rows are clipped at the poles, columns wrap at the antimeridian.

**Open-Meteo facts the design rests on:**

| Fact | Consequence |
|------|-------------|
| Pressure-level variables exist only under `hourly=`, not `current=` | Request `past_hours=1&forecast_hours=2`, pick the hour nearest now — a short forecast in the second half of each hour |
| Several locations come back as a JSON array; one location is a bare object; a rejection is `{"error":true,"reason":…}` | An untagged enum with the error variant **first**, so the API's reason survives |
| Free tier: 10,000 calls/day, non-commercial, CC BY 4.0 | Budget computed and logged at startup; attribution shown on the map |
| Each location counts as a call; more than 10 variables costs fractionally more | 187 points × 15 variables (1.5 calls) × 24 = **~6,732 calls/day** |
| Default `cell_selection` is `land` | `nearest`, or a grid point over the Bay of Biscay is moved ashore |

Geopotential height was dropped to stay inside the budget (21 variables would reach
~8,300 calls/day). It is not needed: SBS-1 altitude is a *pressure* altitude referenced to
1013.25 hPa, which the ISA formula maps straight to hPa.

**Refresh loop** (`refresh.rs`). Snapshots leave through a `watch` channel holding only the
latest one. After a success it waits the refresh interval; after a failure it waits according to
the failure's class — a network blip, a rate limit and a rejected request each get their own
wait (see *Retry and rate limits*). A failed fetch **never clears the channel** —
the consumer judges staleness from `valid_time_ms`. The wait sleeps to a fixed deadline, so a
spurious shutdown notification cannot trigger an early, quota-spending fetch.

**Cache** (`cache.rs`). The last good snapshot is written atomically (temp file + rename)
and replayed on start, so a node whose uplink is down still publishes something. A cache
written for a different grid or level set is ignored rather than drawn over the wrong area.

**Publisher** (`publisher.rs`). One retained message, **QoS 1** — unlike the SBS feed, one
message an hour is the only copy on the bus. It is republished on **every ConnAck**, not
only when a new snapshot arrives: the broker runs with `persistence false`, so a broker
restart erases the retained message and only the publisher can put it back. The republish
comes from memory and costs no API call. Client id `<source_id>-weather`, distinct from the
feed's and the recorder's.

### Retry and rate limits

Open-Meteo refuses in different ways, and each needs a different wait. The provider
classifies every failure (`ProviderError::class`) by **HTTP status first, body second**:
Open-Meteo sends the same `{"error": true, "reason": …}` body with a 400 and a 429. Until
this was fixed, a real 429 decoded as a plain API rejection, `is_rate_limited()` returned
false, and a spent quota was retried like a network blip — a test using a plain-text 429
body hid it.

| Class | Cause | Next attempt (`refresh::next_delay`) |
|-------|-------|--------------------------------------|
| Transient | Network error, timeout, 408, 5xx, a body that is not the API's | Exponential from 1 min, capped at the refresh interval; jitter shortens it by up to half |
| Rate limited | 429 | Until the window named in the reason rolls over: minutely 60 s; hourly the next UTC hour; daily the next UTC midnight, but at most 6 h (the reset time is undocumented); unknown `max(refresh, 30 min)`. Never before `Retry-After`; hourly, daily and unknown never before a refresh. Jitter only lengthens it, by up to 10% |
| Rejected | Any other 4xx, or an API rejection in a 200 | A full refresh interval, reported as `rejected` with the reason |

Three more rules stop retries spending the quota:

- **Not-before survives restarts.** A rate-limit deadline is written to `state_path` as
  `not_before_ms` and honoured at startup and on re-enable, so `make restart-weather` after
  a daily 429 does not ask again straight away. Any other outcome clears it.
- **Partial fetches resume.** A grid is fetched in chunks of 50 locations. Chunks that
  succeeded before a failure are kept for the same model hour, and the retry requests only
  the missing ones; a retry in a later hour fetches everything again.
- **Requests are paced.** A token bucket (`budget::TokenBucket`) spends at most 80% of the
  600 calls/minute limit, charging each chunk its weighted cost before it is sent. The
  default grid (~280 calls a refresh) never waits; a 0.5° grid (~1,100) is spread over
  about 80 s. The startup budget log also warns when one refresh exceeds the hourly limit.

### Control and status

The service can be paused and resumed while it runs, and it reports what it is doing. The
design is **CQRS**: commands and status travel on different paths, and every piece of state
has exactly one writer.

```mermaid
flowchart LR
    cmd["make weather-enable<br/>desktop switch"] -->|"PUT /v1/enabled"| control

    subgraph svc["adsb-weather-server"]
        control["Control<br/><i>persist, desired</i>"]
        refresh["Refresher<br/><i>reported</i>"]
        proj["Projection<br/><i>WeatherStatus</i>"]
        pub["Publisher"]
        get["GET /v1/status"]
    end

    control -->|"desired"| refresh
    control -->|"desired"| proj
    refresh -->|"reported"| proj
    proj --> pub
    proj --> get
    pub --> broker[("adsb/stage/weather/status<br/>adsb/stage/weather/availability")]
    broker --> relay["Desktop relay<br/><i>only writer of the view</i>"] --> ui["Fetch weather switch"]
```

**Desired vs reported.** `WeatherStatus.enabled` is the operator's accepted, persisted
setting; `state` — `idle | fetching | retrying | rate_limited | rejected | disabled` — is what
the refresh loop is doing. A command appears in `enabled` at once and `state` follows when
the loop acts. That gap is what the desktop shows as pending.

**One writer each.** `Control` writes the desired setting: to `state_path` first, then to a
`watch` channel, so a failed write returns 500 and changes nothing. The refresh loop writes
the reported state. The projection joins the two and is the only writer of the status
channel, which the publisher and `GET /v1/status` both read, so HTTP and MQTT cannot
disagree. On the desktop, the MQTT relay is the only writer of the service view:
`set_weather_service_enabled` returns nothing and never touches it.

**Disabling** pauses fetching only. An in-flight fetch is cancelled; the last grid stays
retained, is still republished on reconnect, and is marked stale by its age. **Re-enabling**
never fetches before the deadline already pending — `max(now, pending, not_before)` — so
toggling cannot buy an early fetch or skip a back-off, while a deadline that passed during
the pause fires at once.

**Topics.** Three retained siblings, all derived from the grid topic by
`WeatherTopics::from_grid_topic`, which the service and the desktop both call:

| Topic | Payload | Published |
|-------|---------|-----------|
| `…/weather/grid` | `WeatherSnapshot` | New snapshot; every ConnAck |
| `…/weather/status` | `WeatherStatus`, versioned JSON | On change; every ConnAck |
| `…/weather/availability` | `online` / `offline` | `online` on every ConnAck (birth); `offline` as the retained last will, and sent explicitly before a graceful disconnect |

Liveness is kept off the status topic on purpose. A last will is fixed at CONNECT, so a will
carrying a full status would overwrite the real one with fields frozen at connect time. With
the split, a crash leaves `offline` beside the last real status: "offline, was paused".

**HTTP API** (`api.rs` contract, `api_server.rs`, `api_client.rs`):

| Route | Answers |
|-------|---------|
| `GET /v1/status` | 200, `WeatherStatus` |
| `PUT /v1/enabled` `{"enabled": bool}` | 202 `{"enabled": bool}`: accepted and persisted, not yet acted on. 400 for a bad body; 500 `{"error"}` when the setting cannot be saved |
| `GET /v1/openapi.json` | The OpenAPI document for the routes above |
| `GET /swagger-ui/` | Swagger UI over that document (feature `swagger-ui`, part of the default `cli` build) |

The OpenAPI document is **generated, not written**. utoipa derives the schemas from the
contract types — behind an `openapi` feature, so the desktop's `client` build never compiles
it — and utoipa-axum's `OpenApiRouter` registers each route from the same `#[utoipa::path]`
attribute that documents it, so routing and documentation cannot diverge. `tests/openapi.rs`
pins what that does not: the document lists exactly the contract's routes, every documented
operation is routed, and schema field names and enum strings equal what serde writes. The
Swagger UI assets are `vendored`, so building needs no network (offline and arm64 Docker
builds).

Commands use HTTP rather than an MQTT command topic: the caller gets a synchronous error, a
retained command cannot replay on every reconnect, and the desktop stays subscribe-only on
the broker. The API has **no authentication**. It binds `127.0.0.1` by default
(`[weather] http_bind`; `http_port = 8789`, `0` disables it) and logs a warning when bound
anywhere else.

**Desktop.** The *Fetch weather* switch sits under *Winds aloft*, separate from drawing the
layer. The command goes through Rust (`set_weather_service_enabled` → `api_client`), so the
webview CSP stays closed. The URL is `ADSB_WEATHER_API_URL`, which `make up-desktop` and
`make client` export, else the broker's host on port 8789; a desktop on another machine also
needs `http_bind = "0.0.0.0"` on the node. `useWeatherSnapshot` keeps the requested setting
pending until the status topic reports it, and gives up after 10 s with *No confirmation
from the weather service*.

Operators: `make weather-status | weather-enable | weather-disable`.

### The 10 KiB trap

rumqttc caps packets at **10 KiB in both directions** by default, and a default-grid
snapshot is ~16 KB. On the publisher that fails the publish. On a **subscriber** it is worse:
an oversized incoming packet fails the event loop, the client reconnects, the broker
re-delivers the retained message, and it fails again — a reconnect storm on the same
connection as the live SBS feed.

Both ends are raised to 1 MiB (`MAX_PACKET_BYTES`, `MAX_INCOMING_PACKET_BYTES`). Only
`adsb-weather-server` can see both constants — it depends on `adsb-pulsar-client`, not the
reverse — so a `const { assert!(…) }` there fails the build if the subscriber limit ever
drops below the publisher's.

### Desktop: a second topic on the live connection

`MqttSource::with_aux_topic` adds a subscription on the existing connection and hands each
payload over **whole**, through one `watch` channel per topic — the grid, the service
status and its availability each get their own. `route_publish` checks the SBS topic
first, then the aux topics, and ignores anything else, so the SBS path is byte-for-byte
unchanged and a JSON document can never reach the line splitter. An aux topic equal to the
SBS topic stays SBS and is not subscribed twice. `Connected` status follows the SBS
subscription only.

Consequently **weather is available only when `source_kind = mqtt`**; a socket session has
no weather layer and the controls say so.

**Topic derivation — one rule, two places.** Unset, the weather topic is derived from the
feed topic: `adsb/<stage>/sbs/raw` → `adsb/<stage>/weather/grid`, any other topic →
`<topic>/weather`. `scripts/render-config.py` (`weather_topic`) renders the service's topic
and `Config::weather_topic` derives the desktop's subscription with the same rule, each
pinned by tests with the same cases. If they disagreed the desktop would subscribe to a
topic nobody publishes to and silently draw nothing. `ADSB_MQTT_WEATHER_TOPIC` overrides it.

**Relay** (`src-tauri/src/weather.rs`). Payloads are validated in Rust — version and array
lengths — before the webview sees them. A different valid snapshot replaces the held one
and is emitted as `adsb:weather`; an identical one (every reconnect re-delivers the
retained message) is ignored; anything malformed is logged and the last good snapshot
stays. The snapshot lives in `AppState`, not the `FeedHandle`, so it survives a feed
restart. `get_weather_snapshot` serves a late-mounting UI; `get_weather_availability`
returns `available | waiting | unsupported_source`.

### Recording weather

The desktop holds one snapshot to draw. Nothing kept it: the next publish overwrote the
retained message, so the stack recorded where aircraft flew but not the air they flew
through, and the two could never be correlated afterwards. The restriction on per-aircraft
wind above — live selections only — existed for exactly that reason.

**That restriction is now lifted**, and the sections below say how. Recording the weather
created the data that made it liftable, so the guard became a *routing* decision rather
than a suppression: a DB-history or imported selection is given the wind of the hour
recorded nearest its own `last_seen`, while the live aircraft beside it keep the live
snapshot. See *Browsing recorded weather* below.

**The recorder is the writer**, not the weather service. DuckDB takes an exclusive file
lock and `adsb-data-server` holds it, so the service could not write to the database even
if it wanted to. It keeps publishing to MQTT and the recorder subscribes, which also keeps
one writer per piece of state.

It costs no new connection. `main.rs` registers the grid topic with
`MqttSource::with_aux_topic` before handing the source to `Recorder::run_with_weather`,
which spawns `weather::persist_weather` beside ingest and maintenance and aborts it the
same way. `run` delegates to `run_with_weather(source, None)`, so the SBS path is
unchanged and its existing tests are the regression. `with_aux_topic` needs `&mut source`
*before* the source is moved, which is why the caller registers it rather than the
recorder: `MessageSource` knows nothing about auxiliary topics and must not learn.

**One row per model hour.** Retained means the broker re-delivers on every ConnAck, so
"we already have this one" is the ordinary case. It is caught twice: in the task, against
the last hour stored, and authoritatively by an anti-join on
`(source_id, valid_time_ms)` that also survives a restart. The anti-join is deliberate
rather than `ON CONFLICT DO NOTHING` — that needs a `PRIMARY KEY` on the conflict target,
and this schema has **no migration mechanism at all**, so a key committed today could
never be widened.

**The schema is metadata plus the raw payload.** `weather_snapshots` carries the model
hour, the fetch and receipt times, source, model, version, the grid's shape and the level
set — everything worth filtering on in SQL — beside `payload`, the snapshot JSON **as
received**. Not a re-serialisation: a serde round-trip is free to reorder keys, and the
point of the column is that a replay is identical to what was published. `received_at_ms`
is the only clock the recorder owns, and so the only way to notice that the weather host's
is wrong.

| Topic | Rows | Read as |
|-------|------|---------|
| `…/weather/grid` | one per model hour, ~16 KB each | `getWeatherSnapshots` — metadata, newest first, **no payloads**, with `payload_bytes` |
| | | `getWeatherSnapshot` — one hour, payload verbatim |

The two tools are split so a caller cannot pull a day of grids by accident. Both are
read-only, like everything else on that endpoint.

**Weather is never pruned.** `prune_sync` drops positions and raw messages; a year of
weather is ~140 MB and it is the slow-moving context that makes old flight data
interpretable. A test pins that, because the next reader will reasonably assume otherwise.

Two consequences of adding an *observed* table, both of which bite silently:

- It must be registered in `share::OBSERVED_TABLES` too, or a desktop in remote mode sees
  no weather at all. Those views are now created **one per table**, tolerantly: DuckDB
  binds a view body at `CREATE VIEW` time, so as a single batch a table an older daemon
  lacks would abort `StorageHandle::open` entirely — costing the user every other view,
  not just weather. The statistics count is `unwrap_or(0)` for the same reason.
- `preview_table` hardcoded `timestamp_ms`. Weather is timed by the model hour it
  describes, so the time column is a parameter now.

**Mixed deployments.** The recorder parses with `WeatherSnapshot::from_json`, which rejects
an unknown `SNAPSHOT_VERSION`. Inside the workspace both binaries rebuild together, so a
bump is safe; an *older recorder beside a newer service* would store nothing and log a
warning per publish. There is deliberately no store-the-rejected-payload path — the
metadata columns require a parse.

### Browsing recorded weather

Recording it was half the job. The map still drew **whatever `adsb:weather` last pushed** —
the current model hour — with no reference to what was on screen, so browsing a week-old
track showed today's winds over it, silently. That is worse than drawing nothing, because
it looks like an answer.

**Two instants, not one.** The map follows the browsed window's end; each selected aircraft
follows its own `last_seen`. `weatherTimesFor` derives both. Analysis mode has no window of
its own — its set is accumulated across several browses — so its span outranks the last
window requested, which may describe none of what is displayed.

The aircraft instant is deliberately **not gated on live/history alone**: a DB-history or
imported track loaded onto the *live* map is still historical and gets its own hour, while
the live aircraft beside it keep the live snapshot. That is the lifted guard, restated as
routing.

**Two hops, cheap first.** `getWeatherHistory` lists model hours over ±3 h as metadata
(bytes), a pure `nearestSnapshotTime` picks one, and only then does `getWeatherAt` fetch the
~16 KB payload. The LRU is keyed by `valid_time_ms` rather than by the requested time:
many browsed instants resolve onto one hour, and the map and aircraft slots share the cache
whenever they land on the same one.

**Selected on mode, never on "whichever is non-null".** The MQTT subscription keeps running
while history is on screen, so a retained republish would otherwise repaint week-old tracks
with the current hour. `selectMapWeather` reproduces today's live behaviour byte-for-byte in
the live branch and **never falls back to it** in the other — the fallback *is* the bug.

**`unsupported_source` is a claim about the live plane only.** It means weather arrives over
MQTT and this session reads a dump1090 socket. Recorded weather comes out of DuckDB, so a
socket session can still browse hours a remote daemon recorded; gating the recorded path on
it would blank the feature for every socket user. In `WeatherControls` this splits into
`browsing` and `liveUnsupported`, because the flag gated four things and three of them —
the disabled toggle, the advice to change sources, the *Fetch weather* switch — are wrong
while browsing.

**Validity forks; `isStale` does not.** `isStale` stays signed on purpose (a model hour
slightly ahead is the short forecast, not staleness). History asks a different question,
answered by `isOffHour` / `describeRecordedValidity`, which avoids the word *"valid"*
because in `weather.ts` that means "relative to now" — `"valid 6 d ago"` would read as a
fault rather than as the answer.

**The agent sees what the map shows.** Both weather chat tools' `unsupported_source` early
returns are live-only, and the context readable carries a `mode`. Leaving the copilot
live-only would reproduce the bug in prose, which is worse: text carries no visual cue that
it is the wrong day. `windReport` is unchanged — its other callers are all live — so
`getWindAloft` overrides `validity`/`stale` itself when browsing. The copilot reads a
snapshot for the *view*, not the one *drawn*: the drawn one goes null when the layer is
switched off, and the tools must keep answering with it hidden.

**The browse seam.** `DBHistoryContent` fires `onBrowse` from `doLoad`, the funnel for every
window that gets loaded (Load, refresh once loaded, chart zoom). A Browse preview does not
move it, and granularity and metric changes no longer reload;
`page.tsx` had never passed it. It must be `useCallback`'d — `doLoad` lists it in
its dependency array and six handlers capture it — and passed at **both** call sites, docked
and floating.

**Panel state is per-instance.** The docked and floating panels each own their window state,
so toggling between them remounts and resets to the 24 h default while the page keeps the
last browsed window. The weather then describes the page's window, not the panel's display.

### Frontend

| Piece | Role |
|-------|------|
| `lib/weather.ts` | Types, ISA pressure altitude, interpolation, components, barb parts, staleness; the service status line and switch state |
| `lib/wind-barb.ts` | SVG barb geometry (`windBarbSvg`), pure and unit-tested |
| `lib/aircraft-wind.ts` | Wind and components for a tracked aircraft |
| `lib/wind-format.ts` | `070° / 20 kt`, `85 kt headwind`, `49 kt from the left` |
| `hooks/useWeatherSnapshot.ts` | Hydrate, `adsb:weather`, re-check availability on `adsb:status`; the service view from `adsb:weather-service`, and the pending enable/disable request |
| `lib/weather-history.ts` | Reading *recorded* weather: payload validation, nearest recorded hour, the analysis span, `weatherTimesFor`, the two mode selectors, the bounded LRU |
| `hooks/useHistoricalWeather.ts` | Two instants in, two slots out. A sibling of `useWeatherSnapshot`, never an extension: pull-by-time versus push, and the consumer needs two weathers at once |
| `components/WeatherControls.tsx` | Toggle, level picker, Barbs / Particles / Speed field display toggles, Particles / Speed field opacity sliders, validity, stale badge, credit; the *Fetch weather* switch and service status |
| `lib/map-gl/layers/weather.ts` `windBarbData` / `windBarbLayer` | One barb per grid point at the level's altitude, MSL pressure tooltip |
| `lib/wind-particles.ts` | Field sampler, particle simulation, speed buckets and colours — pure, unit-tested |
| `lib/map-gl/layers/weather.ts` `WindTrails` / `windParticleLayer` / `screenSpawner` | Particle trails as a binary deck.gl `LineLayer`, rewritten every frame (MapGlInner → *Wind particles*) |
| `lib/wind-field-raster.ts` | The speed field as an image: u/v upsampled (clamped Catmull-Rom), Mercator-spaced rows, the continuous speed ramp — pure, unit-tested |
| `lib/map-gl/layers/weather.ts` `windFieldLayer` | The field as a deck.gl `BitmapLayer` at the level's altitude, one cached image per raster |
| `components/WindSpeedLegend.tsx` | Speed key under the altitude legend: particle buckets, or the field's continuous ramp while the field is drawn |

**Interpolation.** Horizontally bilinear, on **u/v components** — averaging 350° and 010° as
numbers gives 180°. Vertically linear in ln(p) between the two levels bracketing the
aircraft's pressure, with the surface as a level at 1013.25 hPa. Above the top level
(200 hPa ≈ FL390) its wind is held down to 150 hPa (≈ FL450) rather than extrapolated, since
FL410 traffic is common; above that the wind is unknown. ISA is a power law below the
tropopause (36,089 ft) and exponential above it — the power law alone is ~3 hPa off at FL450.

**Rendering.** Barbs point into the wind with northern-hemisphere feathers: 50 kt pennants,
10 kt lines, a 5 kt half line, a circle when calm. Each barb is a north-pointing SVG glyph
(one per 5 kt and theme, auto-packed by deck.gl's `IconLayer`), drawn at the level's ISA
altitude and turned to the wind direction as seen on screen (`screenHeading`), so it stays
right when the map is rotated or tilted. The Open-Meteo credit rides on an empty style source
(MapGlInner → *Tiles and credits*) whenever barbs **or** particles are drawn — either one
shows the data.

**Particles.** Barbs and particles are independent toggles under "Winds aloft"
(`adsb-weather-barbs`, default on; `adsb-weather-particles`, default off — a continuous
animation is opt-in). Our own simulation, not a plugin such as `leaflet-velocity` (rejected
on the Leaflet map): that one has been unmaintained since 2023 and wants GRIB-JSON — a second conversion of
data `lib/weather.ts` already interpolates. The design, in the order a frame runs:

- **Field.** `createWindField` converts one level to u/v typed arrays once per snapshot and
  level; `sampleWind` interpolates bilinearly with no allocation. A cell with a missing
  corner is no wind, as for barbs.
- **Motion.** Particles live in geographic coordinates and move at a constant **screen**
  speed of 0.6 px/s per knot at every zoom — true wind speed would be invisible (100 kt is
  about 0.0005°/s). On Web Mercator a pixel spans `cos φ` times as many degrees of latitude
  as of longitude, so `Δlat` carries that factor and motion is isotropic on screen.
- **Respawn.** A particle is re-seeded when it ages out (2–5 s), reaches missing data, or
  leaves the visible part of the grid, and is flagged `reborn` so no segment is drawn for it
  that frame — otherwise each respawn would streak a line across the map. Initial ages are
  staggered so the whole layer does not blink in step. Frame gaps are clamped to 0.1 s, so a
  backgrounded tab does not make particles jump when it resumes.
- **Fading, not popping.** A particle fades in over its first 0.5 s and out over its last
  (`lifeAlpha`, `PARTICLE_FADE_S`). Without it each one appeared and vanished in one frame:
  about 700 of each per second at 2,500 particles. At speed a long streak hides that; in a
  light wind, where a trail is a pixel or two, the layer twinkled.
- **No sub-pixel segments.** At 10 kt a frame moves a particle 0.1 px, and segments that
  short cover a pixel centre only some frames, so a slow particle flickered even while alive.
  `WindTrails.record` (given `degPerPx`) joins steps until a segment spans 1 px
  (`MIN_SEGMENT_PX`), adds the leftover oldest steps to the last segment, and draws a trail
  under a pixel in all as one pixel-long segment ending at the particle. Fast trails are
  unchanged: their steps already exceed a pixel.
- **Drawing.** Each particle keeps its last 16 positions (`WindTrails`), drawn as segments
  whose alpha falls by 0.92 a step, as one binary `LineLayer` at the level's altitude. Colours
  come from the speed bucket (<20, 20–40, … ≥100 kt): pale blue → sky blue → yellow → orange →
  red, more opaque as speed rises. `PARTICLE_COLORS` and `speedBucketLabel` live in
  `lib/wind-particles.ts` and feed both the layer and `WindSpeedLegend`, so the key cannot
  drift from what is drawn.
- **Map interaction.** Trails are in map coordinates, so they move with the map instead of
  being cleared on every pan as the old pixel canvas was. The layer is never picked, so barb
  tooltips and aircraft clicks still work. On `moveend` the particles are re-seeded at random
  screen pixels unprojected onto the level's plane (so a tilted view is evenly filled), and the
  population (`particleCount`) is sized to the screen. The two deck.gl traps this hit are in
  MapGlInner → *Wind particles*.

Known limit: view bounds that cross the antimeridian are not handled; a ±300 NM receiver grid does not
reach it in practice.

**Speed field.** The Windy look: the wind speed as a colour field under the particles, which
then turn one neutral colour, white (`PARTICLE_NEUTRAL`), because the field carries the
speed and the particles only the flow. Off by default (`adsb-weather-field`, per map theme: see below).

- **Built once per snapshot and level**, in a `useMemo`, never per frame. `windFieldLayer` keeps
  one `ImageData` per raster in a `WeakMap`: the deck layers are rebuilt on every bearing or
  pitch change, and a new image object would upload the texture again each time.
- **u/v is interpolated, not speed**, as for the particles and the per-aircraft wind: speed
  interpolation would hide the calm between two opposite winds.
- **Catmull-Rom, clamped to the cell's corners.** On an 11 x 17 grid, bilinear shows every
  cell as a diamond. The clamp keeps a sharp step from ringing past its samples. Where the
  4 x 4 stencil reaches a missing value it falls back to bilinear; a cell with a missing
  corner is transparent, as `sampleWind` returns nothing there.
- **Rows are evenly spaced in Web Mercator y.** `BitmapLayer`'s default image coordinate
  system is the projected (Mercator) plane: rows spaced evenly in latitude would drift
  several percent off across ten degrees, and the colours would no longer sit under the
  particles. (`_imageCoordinateSystem: 'lnglat'` would reproject in the shader instead, but it
  is an experimental prop.)
- **Ramp**: 0–120 kt in 20 kt stops, the particle buckets' hues plus a purple jet core, shared
  by the image and the legend (`WIND_SPEED_RAMP`), and the same for both themes; the layer's
  opacity (default 0.55, `WIND_FIELD_OPACITY`) lets the base map through.
- **At the level's altitude**, like the barbs and particles: four 3D corners and the shared
  `modelMatrix`. It is the last ground layer, so the particles are slotted in right above it.

**Particle colours are the same on both maps** (`PARTICLE_COLORS`, `PARTICLE_NEUTRAL`: light
blues to red by speed, white over the field). The light map once had a dark scheme of its own
(slate, near-black neutral), on the rule "dark ink on a light map". It failed over the speed
field, which looks the same on both themes: near-black trails over its saturated colours.
What differs between the maps is the strength, which is each theme's own slider value.

**Particles and speed field are switched per map theme**, as their opacities are: turning
particles on in the light map leaves the dark map as it was, and switching theme shows that
theme's choice. Barbs stay one switch for both. Persisted as `{ dark, light }` booleans
(`ThemeSetting<boolean>`, `flagFor` / `withFlag`) under the same keys as before,
`adsb-weather-particles` and `adsb-weather-field`; a bare boolean from an older build reads as
both themes' value. The chat's `setWeatherLayer` switches particles for the theme shown.

**Intensity sliders.** Particles and the speed field each have an opacity slider (0-100 %,
step 5) under the display toggles, shown only while that representation is drawn; barbs have
none. **Each map theme keeps its own value**: the caption under the sliders says which map
they apply to, and switching theme moves them to that theme's values. Persisted as a
`{ dark, light }` object (`ThemeOpacity`, `lib/theme-settings.ts`) under
`adsb-weather-particles-opacity` (default 1, `DEFAULT_WIND_PARTICLE_OPACITY`, the look before
the slider) and `adsb-weather-field-opacity` (default 0.55). `opacityFor` reads a bare number,
the format before per-theme values, as the value of both themes, and falls back to the
default for anything unusable; `withOpacity` writes one theme and keeps the other.

- The particles' opacity is deck.gl's layer `opacity`, which scales each segment's own alpha,
  so the fade along a trail keeps its shape when dimmed.
- **The particle loop reads it through a ref** (`particlesOpacityRef` in `MapGlInner`), never
  as a dependency of the animation effect: that effect rebuilds the field and reseeds every
  particle when a dependency changes, so a dependency would restart the animation on each
  slider step.
- The field's opacity is a dependency of the deck layer list, which is cheap: the image is
  cached per raster, so only a uniform changes.
- The legend stays at full strength: it is a key, not the layer.

**The data is the limit, not the drawing.** The grid is 1° (about 11 x 17 points within
300 NM); Windy draws ~9 km model output. The field shows the regional pattern (where the jet
is, how fast) smoothly, but nothing finer than the grid: no valley or coastal effects. A
denser point grid costs Open-Meteo calls (0.5° hourly would be ~27,000 a day against the
10,000 free). Full-resolution bulk files were measured (Open-Meteo's `s3://openmeteo`
`data_spatial/`, 2026-12-09): 19–43 MB per forecast hour for ARPEGE Europe / IFS 0.25°,
~118 MB for IFS native, the whole domain and every variable per file. Too big for the edge,
and set aside.

**Per-aircraft wind.** The details panel shows the wind at the aircraft's pressure altitude
with head/tail and crosswind components along its track — for **live** selections only
(current winds would describe the wrong day for imported or DB-history tracks), not on the
ground, and not once the snapshot is stale (older than 3 hours).

**Availability race.** On mount the snapshot and availability requests race each other and
the event stream. A late `waiting` never hides a held snapshot; `unsupported_source` is never
upgraded by one left over from an earlier MQTT session. A hydrate answer only fills an empty
slot, so it cannot overwrite a newer snapshot that arrived as an event.

### Chat control

The chat can drive the layer and read the wind. Both tools are **client tools**
(`useCopilotTools.ts`): the snapshot lives in the frontend, and the Tauri tool server the
agent's server tools call has no weather. Plan:
`docs/plans/2026-09-15-weather-copilot-tools.md`.

| Tool | Does |
|------|------|
| `setWeatherLayer` | `enabled`, `level`, `barbs`, `particles` — only given fields change |
| `getWindAloft` | Wind for a tracked aircraft (at its altitude, plus head/crosswind on its track), a lat/lon, or the receiver; on the level shown unless `level` or `altitudeFt` is given |

- **Levels are text.** `"SFC"`, `"250 hPa"` and `"FL340"` go through
  `resolveWeatherLevel`: a flight level maps to the nearest carried level, a pressure level
  must be carried exactly, and the error lists every option so the model can retry. A
  `"surface" | number` union would reach the model as an `anyOf` schema, which local models
  fill badly.
- **Validate, then apply.** A bad level changes nothing — not even an `enabled: true`
  in the same call. Asking for barbs or particles also turns the layer on; otherwise the call
  would succeed and visibly do nothing.
- **An unsupported source is refused, not ignored**, with the fix (switch the feed source to
  MQTT) in the message — the chat equivalent of the disabled checkbox. Before the first
  snapshot the layer can still be enabled; it reports that it is waiting.
- **An explicit level wins over the aircraft's altitude.** "Wind at FL340 for UAL123" is a
  what-if; with neither given, the aircraft's own altitude is used.
- **One owner per verb.** `setLayerVisibility` says weather is not one of its layers, and a
  prompt guideline routes display changes to `setWeatherLayer` and wind questions to
  `getWindAloft` — the same kind of description collision that once sent "start simulated
  flights" to `toggleDemoFlights`.
- **Ambient context.** A "Weather layer (winds aloft)" readable tells the agent on every turn
  whether weather is available, what is drawn and how current it is. It takes the page's
  `weatherClockMs`; calling `Date.now()` during render is impure under the React Compiler.

`windReport` rounds to whole degrees and knots and normalises `-0`, so the model quotes
clean numbers. The Python `tools.py` fallback list mirrors both schemas;
`tests/test_weather_tools.py` pins the routing prose and that neither tool is in
`SERVER_TOOL_NAMES`.

### A grid around each active receiver

Plan: `docs/plans/2026-11-24-weather-grid-per-receiver.md`. Builds on
[Receivers & Location History](#receivers--location-history).

**Which receivers.** Each feed publishes, retained, its position
(`adsb/<stage>/receiver/<id>`) and its availability
(`adsb/<stage>/receiver/<id>/availability`: `online` on every connect, `offline`
as its last will). The weather service subscribes to both on its existing
connection (`publisher::Following`); `receivers::ActiveReceivers` folds them into
the sites to fetch:

- its own configured receiver (named by its `source_id`), always;
- every other receiver with a position that is online, or went offline less than
  `offline_grace_minutes` ago;
- at most `max_receivers`, the most recently online first.

A retained `offline` seen at startup, with no `online` before it, gets **no**
grace: that feed may have been down for weeks, and paying for its grid again on
every restart would be waste. A receiver whose availability was never seen is
not active, because a retained announcement outlives the feed that sent it.

**Fetching.** `receivers::follow` turns the sites into grids
(`GridSpec::centered`, unchanged) and publishes the set. `Refresher::with_grids`
fetches the whole set each cycle; the state machine (enable/disable, rate
limits, backoff, status) is the one already described above.

- **Shared points are bought once.** Grids are snapped to the same world
  lattice, so neighbouring receivers overlap exactly. The provider's cache is
  keyed by grid point for one model hour and one set of levels, and `fetch`
  requests only the points it lacks. Measured on the local broker: a second
  receiver about 150 km away added 17 points to 187. The cache lives for one
  cycle: `WeatherProvider::end_cycle`, called after a successful cycle, releases
  it, so the next refresh fetches afresh even within the same hour. A retry after
  a failure reuses what was already paid for.
- **A failure stops the cycle** and keeps the grids already fetched.
- **A receiver joining after a success is topped up at once**: only the missing
  grids are fetched, and the next full refresh keeps its time. A refresher
  waiting out a failure or a rate limit does **not** wake for it; the next cycle
  fetches it anyway.
- **A receiver leaving is dropped at once**, at no cost. Its retained grid stays
  on the broker as that site's last valid weather.
- The budget line is logged for the union of points on every change of set.

**Publishing.** Each receiver's grid goes, retained, on
`adsb/<stage>/weather/grid/<id>` (`WeatherTopics::grid_for`), republished when its
valid time changes and on every connect. The service's own grid **also** stays on
`adsb/<stage>/weather/grid`, through the original channel and cache file, so a
desktop or recorder older than this keeps working. `WeatherStatus.grids` lists
every grid held (receiver, points, valid time).

**Recording.** `MqttSource::with_keyed_aux(prefix)` subscribes to `<prefix>/+` and
keeps each payload whole, latest per key (an empty payload removes the key). It
sees only what nothing else claimed, so the SBS path and exact aux topics are
unchanged. The recorder stores each grid with
`insert_weather_snapshot_for(receiver)`, once per model hour per receiver.

**Desktop.** The bridge relays each receiver's grid (`adsb:weather-receiver`,
`get_receiver_weather_snapshots`). `useWeatherSnapshot().snapshotFor(id)` returns
that receiver's grid, else the shared one (`pickWeatherSnapshot`), and the page
passes the selected receiver. The weather layer, the weather panel and the chat's
wind tools therefore follow the Receiver selector. Historical weather asks for
the selected receiver's recorded grid first, then any grid for that hour; its
cache is keyed by receiver.

**Configuration** (`[weather]`, rendered to `weather.toml`):

| Key | Default | |
|---|---|---|
| `follow_receivers` | `true` | `false` = the configured receiver's grid only, as before |
| `max_receivers` | `4` | grids at once, the service's own included |
| `offline_grace_minutes` | `30` | how long an offline receiver keeps costing calls |

The weather panel lists the receivers with a grid (`Grids: …`) once there is
more than one, from `status.grids`.

**Not done:** the desktop does not record the per-receiver grids in embedded
mode (the recorder does).

### Configuration

`[weather]` in `adsb-stack.toml`, rendered to `.run/weather.toml`. Configs created before
this section existed still render, with every key defaulted.

`make up` starts the service when enabled and `make down` always stops it. `make up-weather`,
`down-weather` and `restart-weather` run it alone — the last to pick up an edited `[weather]`,
which is read once at startup. `up-weather` refuses unless `enabled = true`, so the config
stays the one switch for spending quota, and says `make build` when the binary is missing;
a broker that is not up yet is only a note, since the service retries and the snapshot is
retained. `scripts/tests/test_stack_weather.sh` covers all of it against a fake binary.

`make up-desktop` exports the stack's `ADSB_MQTT_BROKER` / `_PORT` / `_TOPIC` (and an explicit
weather topic only), which the app applies over its stored config on every launch. It used to
export none: a desktop whose store predated staged topics subscribed to `adsb/sbs/raw`, derived
`adsb/weather/grid`, and showed "waiting for the weather service" while the service published to
`adsb/dev/weather/grid`. The source kind is still not exported — that would override Settings →
Feed Source on every launch.

| Key | Default | Meaning |
|-----|---------|---------|
| `enabled` | `false` | `make up` starts the service. Off by default: needs internet and spends a third-party quota |
| `topic` | derived | See topic derivation above |
| `radius_nm` | `300` | Grid radius around the receiver |
| `spacing_deg` | `1.0` | Grid spacing |
| `levels` | `[850, 700, 500, 300, 250, 200]` | hPa; each adds two variables per point |
| `refresh_minutes` | `60` | Model data updates hourly |
| `model` | `best_match` | Open-Meteo model name; validated as a plain identifier because it goes into the URL unencoded |
| `cache_path` | `.run/weather-cache.json` | Stack-scoped, like `storage.db_path` |

**Recording weather adds no new key.** The recorder needs the same topic the service
publishes to, so `render_server` derives `mqtt_weather_topic` into `.run/data-server.toml`
from `[weather].topic` — or, unset, from the same rule applied to `mqtt.topic`. The
operator sets the topic once, or never, and the publisher and the recorder follow it
together. `test_the_recorder_subscribes_to_the_weather_service_s_topic` asserts the two
rendered topics are equal **to each other** rather than to a literal, so a change to the
derivation cannot move one without the other. It is rendered even when `[weather]` is
disabled, which costs nothing and means a later `make up-weather` needs no re-render.
`ADSB_MQTT_WEATHER_TOPIC` overrides it on the recorder as it does on the desktop.

`make doctor` requires the binary only when enabled, counts duplicate instances, checks the
topic carries the stage, and reaches the Open-Meteo **site root** — not the forecast API,
which would spend quota on every health check. Receiver position, broker and `source_id`
come from `[receiver]` and `[mqtt]`, shared with the feed.

### Verified end to end

On the default stack (2026-09-15): the service fetched 187 points from the live API and
published a 16,048-byte retained snapshot, which a fresh subscriber received with every
value present at the surface and all six levels. `docker restart` of the broker was
followed two seconds later by a republish from memory — still a single API fetch — and a
fresh subscriber received the snapshot again, while the recorder re-subscribed in the same
instant.

**Recording** (2026-09-17, same stack, against a 289 MB database holding 19 days of
history). Restarted onto the new binary, the recorder logged `Recording weather snapshots
from 'adsb/dev/weather/grid'`, subscribed to both topics, and recorded the model hour
**3 ms later** — no fetch and no waiting for the next refresh, because the retained
message is replayed on the first ConnAck. The stored row was 187 points (`nlat` 11 ×
`nlon` 17), `payload_bytes` 16,011, `levels` `200,250,300,500,700,850`, and `source_id`
`dev-laptop-dev` — stamped by the storage layer, since the payload carries no receiver
identity. `fetched_at_ms` was **16 minutes older** than `received_at_ms`: one timestamp
column would have conflated when the model was fetched with when this node got it.

Restarting the recorder a second time is the dedupe proof that matters. The new process
starts with an empty in-memory guard, so the replayed retained message really is offered
for insertion — and the result was **no second row and no log line**, leaving the count at
1. Only the database anti-join on `(source_id, valid_time_ms)` can decline that write,
which is the layer that survives a restart. `getWeatherSnapshots`, `getWeatherSnapshot`
(payload byte-identical and re-parseable) and `adsb_recorder_weather_snapshots_rows` all
answered; the same tools returned `Unknown tool` minutes earlier on the previous binary.

Incidentally confirming the two legs are independent: the SBS feed was down throughout
(dump1090 unreachable, `messages_received_total 0`), and weather recorded regardless.

### Files

| File | Purpose |
|------|---------|
| `adsb-weather-server/src/grid.rs` | Receiver-centred grid |
| `adsb-weather-server/src/budget.rs` | Open-Meteo daily call estimate |
| `adsb-weather-server/src/snapshot.rs` | Wire contract + validation |
| `adsb-weather-server/src/open_meteo.rs` | Request building, response decoding |
| `adsb-weather-server/src/provider.rs` | `WeatherProvider` trait, `OpenMeteoProvider` |
| `adsb-weather-server/src/refresh.rs`, `cache.rs` | Schedule, retry, last-good cache |
| `adsb-weather-server/src/publisher.rs` | Retained publish, republish per ConnAck |
| `adsb-pulsar-client/src/source/mqtt_source.rs` | `with_aux_topic`, `route_publish`, packet limit |
| `adsb-pulsar-client/src/config.rs` | `mqtt_weather_topic`, `weather_topic()` |
| `src-tauri/src/weather.rs` | Relay, availability |
| `adsb-data-server/src/weather.rs` | Recorder-side relay: classify a payload, map it to a row, persist |
| `adsb-data-server/src/recorder.rs` | `run_with_weather` — the persist task beside ingest |
| `adsb-data-server/src/config.rs` | `mqtt_weather_topic`, `feed_config()` |
| `adsb-data-engine/src/storage.rs` | `weather_snapshots` DDL, insert with dedupe, listing, fetch |
| `adsb-data-engine/src/share.rs` | `OBSERVED_TABLES`, per-table remote views |
| `src/lib/weather.ts`, `src/lib/wind-particles.ts` | Interpolation; particle field and simulation |
| `src/lib/wind-field-raster.ts` | Speed field image and colour ramp |
| `src/lib/map-gl/layers/weather.ts`, `src/components/map-gl/MapGlInner.tsx` | Barb, particle and speed-field layers; the particle frame loop |
| `src/hooks/useCopilotTools.ts`, `src/hooks/useCopilotContext.ts` | `setWeatherLayer`, `getWindAloft`, weather readable |
| `adsb-agent/src/adsb_agent/tools.py`, `prompt_sections.yaml` | Fallback schemas, routing guideline |
| `scripts/render-config.py`, `scripts/stack.sh` | `[weather]` rendering, start/stop/doctor |

---

## OpenSky Gap Filling

The local receiver has blind spots: terrain, range, a low antenna. An aircraft
selected on the map can drop out of local reception, and some sectors are never
covered. The OpenSky Network sees much of the same sky through thousands of
receivers. This feature asks OpenSky for **exactly what the user asks for** --
followed aircraft that the receiver has lost, and areas drawn over blind
sectors -- and draws the answer beside the local tracks.

Plan: `docs/plans/2026-11-25-opensky-gaps.md`.

### Principles

- **Never mixed into the receiver's data.** OpenSky data is recorded, but only
  in its own tables (`opensky_states`, `opensky_tracks`; see *Storage*). The
  desktop relay never reaches `IngestPipeline`, and nothing goes into
  `positions`. That table stays "what my antenna heard", so coverage, range and
  detection statistics stay honest.
- **A dedicated service holds the credentials.** `adsb-opensky-server` is the
  only process that talks to OpenSky. The desktop only says what it wants, over
  the service's control API, and reads what the service publishes.
- **The budget sets the pace.** OpenSky allows 4,000 `/states` credits a day to a
  registered user (8,000 to an active feeder, 400 anonymous). A fixed 10 s poll
  of one small area is 8,640 a day. The interval is computed from what one poll
  cycle costs and what is left; there is no interval setting.
- **The allowance is configured, not discovered.** OpenSky's replies carry
  `X-Rate-Limit-Remaining` (what is left) but nothing says which allowance the
  account has. `[opensky] feeder` (true by default) budgets 8,000, `false`
  4,000; `daily_credits`, when set, overrides both. Anonymous access is capped
  at 400 whatever is set. The remaining count is served beside it, in
  `GET /v1/credits` (`states_remaining`, `tracks_remaining`) and in the status.
- **Nothing watched, nothing spent.** The service polls the union of its
  clients' watch leases; with none, it idles.

### Flow

```mermaid
flowchart LR
  UI[Desktop UI: selection, areas] -->|set_opensky_watch every 20 s| TAURI[Tauri commands]
  TAURI -->|PUT /v1/watch/client, 60 s lease| SVC[adsb-opensky-server]
  SVC -->|OAuth2 bearer, GET /states/all| OS[OpenSky REST]
  SVC -->|adsb/stage/opensky/states, not retained| MQ[MQTT broker]
  SVC -->|status + availability, retained| MQ
  MQ --> RELAY[bridge.rs aux topics, opensky.rs relay]
  RELAY -->|adsb:opensky, adsb:opensky-service| UI
```

### What is asked for

`computeWatch` (`src/lib/opensky.ts`) turns the **followed** aircraft into
icao24s. Following is explicit: **Follow on OpenSky** in the details panel or
the track's context menu (`useOpenSkyFollow`, session state). Selecting an
aircraft spends nothing -- it used to follow it, and since a click on a History
line selects it, every click on a recently lost flight started polling. An
aircraft known nowhere any more (neither the receiver's tracks nor OpenSky's)
is unfollowed.

**Pinning** (📌, beside Follow in the details panel and in the context menu)
lifts the two follow limits for one aircraft: it stays asked for past 5 min
after the receiver lost it and past 250 NM, for as long as OpenSky has data on
it. Everything else still applies -- the gap rule in *Gaps* mode, the no-data
backoff and its give-up, the 20-aircraft cap. Pinning follows the aircraft if it
was not; *Stop following* also unpins it; unpinning leaves it followed within
the default limits. `useOpenSkyFollow.pinned` is a subset of `followed` (a pin
never outlives its follow), passed to `computeWatch` as `pinned`. Session
state, like following. It costs credits for as long as it lasts, which is why
it is per aircraft and explicit rather than a setting.

An **area** can be pinned too (📌 on its line under *Areas*). It pins nothing by
itself and costs nothing: an aircraft *followed* while a poll names it for a
pinned area starts pinned (`pinningArea`), and Follow then reads *Follow on
OpenSky (📌 area A1)* so the cost is visible before the click. Pinning or
unpinning the area later changes no aircraft already followed. The flag is
desktop-only, kept with the areas in localStorage; `serviceAreas` strips it
from the watch request, whose `Area` is geometry and id.
On the map (`areaSymbology`, drawn by `openSkyLayers` in `lib/map-gl/layers/opensky.ts`, on the ground) a plain area is dashed
and faint; a pinned one is solid, heavier, a little more filled, with a 📌 on
its north-west corner and a tooltip saying what the pin does -- following from
it costs credits for longer, so it has to be told apart without hovering.

**Area management.** Each area also carries three desktop-only fields, all
stripped by `serviceAreas` and all *absent = on*, so areas stored before they
existed need no migration:

| Field | Switch | Effect |
|---|---|---|
| `description` | click the line under the area, Enter/blur saves, Escape cancels, empty clears | shown in the list and on its own line in the map tooltip |
| `hidden` | eye | the rectangle leaves the map, and so does every aircraft named **only** by hidden areas and not followed (`hiddenOnlyByAreas`). Still polled, still in the table |
| `inactive` | checkbox | not sent to the service (`polledAreas`), so no credits; drawn dotted and unfilled, "not polled" |

Two master switches sit on the *Areas* header, a global eye
(`adsb-opensky-areas-shown`) and a global poll switch
(`adsb-opensky-areas-active`). They never write into the areas: turning one back
on restores each area as it was. The service's cap of 4 counts **active** areas
only (`canActivateArea`): *Draw area* is never disabled, an area drawn past the
cap arrives inactive, and an inactive area's switch is disabled until another
is deactivated. An inactive area is named by no poll, so it pins nothing either.

| Rule | Value |
|---|---|
| A followed aircraft enters the gap after | 20 s without a local **position** (`last_position_ms`, not `last_seen`, which any message moves) |
| ...in **Always** mode | at once, while followed |
| Followed until | 5 min after the last local position, **or** 250 NM from the receiver, whichever first; a **pinned** aircraft has neither limit |
| Never asked | simulated aircraft (`SIM-…`, renamed hexes): only six hex digits pass |
| Per client | 20 aircraft, 4 **active** areas (any number stored), areas up to 100 sq° |

Areas are drawn with the existing map picker (`MapPickerLayer`, area mode),
tagged with a purpose so a pick never reaches the event form. They live in the
desktop's localStorage: the service keeps no list. An aircraft is shown while a
poll of its area names it, and dropped once polls stop doing so (2.5 × the
interval, at least a minute) -- "until it leaves the area".

A position older than 2 minutes (`POSITION_MAX_AGE_MS`) is never **drawn**, even
if polls still name the aircraft. OpenSky keeps reporting an aircraft it has
lost, at its last position, and a followed aircraft is polled by name. Without
this rule a frozen aircraft stayed on the map for as long as it was followed.
Listing and drawing follow different rules:

| Named by | Without a fresh position |
|---|---|
| an **area** only | dropped: `mergeStates` does not take it in, and `pruneExternal` drops it. "Until it leaves the area" |
| a **follow** (`matched` holds `aircraft`) | **listed, not drawn**: a table row with `—` for latitude/longitude, no marker. The user asked about it, and "OpenSky knows it but cannot place it" is an answer |

`ExternalTrack.position_ms` is when OpenSky last placed the aircraft (null if it
never did); `last_seen` is its last contact. `visibleExternal` feeds the table.
The map gets `drawableExternal`, which re-checks freshness against the watch
clock, so a position going stale between polls stops being drawn. A dropped
track takes its traces with it: the trail, the gap connector and its
**backfilled path** (`pruneOpenSky`). Only a backfill for an aircraft OpenSky
never followed stays until hidden.

**Why a followed aircraft can show nothing.** An aircraft the receiver hears but
never places (Mode S without a position) is usually unplaced at OpenSky too.
Often OpenSky does not know it at all: the poll comes back `"states": []`. The
details panel says which case it is (`openSkyFollowStatus`):

| Status | Line |
|---|---|
| `pending` | followed, not asked for yet (the receiver still has it) |
| `waiting-answer` | asked; no poll has answered for it yet |
| `no-data` | a poll came back without it: OpenSky has no data, nothing to draw; asked again in *n* s |
| `gave-up` | no data for 5 min: no longer asked; following it again retries |
| `no-position` | OpenSky names it without a fresh position: listed, not drawn |
| `placed` | last OpenSky position *n* s ago |

A backfill (*Fill gaps*) with fewer than two waypoints is not drawn either, and
the panel says "OpenSky's track has no positions to draw".

**No-data backoff** (`lib/opensky-backoff.ts`, driven by `useOpenSkyWatch`). A
never-placed aircraft has no loss time, so the 5-minute loss cap never ended its
watch: one OpenSky does not know was asked for on every poll for as long as it
was followed. Now each poll that covered it and came back without it leaves it
out of the watch list and schedules one probe: 15 s, 30 s, 60 s, 120 s later.
Once the next probe would fall past 5 min of no data (`NO_DATA_GIVE_UP_MS`) it is
not asked for again. That is about five polls instead of one every interval, and
nothing at all between probes when it is the only aircraft watched.

- **Only a poll made after the service accepted the aircraft answers for it.**
  `useOpenSkyWatch` keeps when each hex was acknowledged (`set_opensky_watch`
  resolved). `recordPoll` ignores older polls, so the empty poll that was already
  in flight when you clicked Follow does not count.
- **Being named resets it**, and so does unfollowing (following again starts
  afresh) or the receiver placing it after the backoff began (`pruneBackoff`).
- **Probes are on time.** The hook arms a timer for the next one, rather than
  waiting up to 5 s for the gap tick.
- **It is per desktop, not in the service.** The service polls whatever the
  union of leases holds; the client knows what was followed and why.

All aircraft share **one** `/states/all?icao24=…&icao24=…` call (1 credit
however many); each area is one call costing 1 credit up to 25 sq°, 2 up to 100.

### The lease

`PUT /v1/watch/{client_id}` replaces the client's list and leases it for 60 s.
The desktop (`useOpenSkyWatch`) sends on every change of content, renews every
20 s, re-sends when the service's availability turns `online` (a restarted
service has lost every lease), and `DELETE`s when the layer goes off. Renewing
an identical list does not wake the poller (`Control::put_watch` compares the
union before and after). A crashed desktop costs nothing after one lease.

### Scheduling (`budget.rs`, `credits.rs`, `poller.rs`)

- Steady interval: `cycle_cost × 86,400 / (daily allowance × 0.9)`, never under
  `min_interval_s` (10 s; OpenSky's own resolution is 5 s authenticated, 10 s
  anonymous). 1 credit on 4,000 a day → 24 s; on 8,000 → 12 s.
- Over the allowance by our own **24 h ledger**, wait until enough of the oldest
  spending ages out. The ledger is 5-minute slots per bucket, persisted in
  `state_path`, so a restart does not reset the count.
- OpenSky's `X-Rate-Limit-Remaining` is kept beside it. It counts the whole
  account -- another app on the same login spends it too -- so when it is lower
  the rest is spread over a day; below one cycle, wait an hour.
- A new target (the union grows) is polled after `min_interval`, not the full
  interval; a shrinking union waits for its schedule.
- 429: wait `X-Rate-Limit-Retry-After-Seconds` (an hour if absent). Transient:
  30 s doubling to 10 min. Refused credentials: stop until re-enabled.

### Authentication

OAuth2 client credentials only: Basic auth no longer works at OpenSky. The token
(30 min) is cached until a minute before expiry; a 401 drops it and the request
is retried once with a fresh one. Credentials: `--client-id`/`--client-secret`
(env `ADSB_OPENSKY_CLIENT_ID`/`_SECRET`) or the `credentials.json` OpenSky's
account page downloads (`--credentials-file`). One without the other is an error,
not a silent fall back to anonymous. The secret is never serialised
(`--print-config`), echoed (`--help`), rendered (`.run/opensky.toml`) or passed
on a command line (`stack.sh` exports it inside a subshell).

### Display

| Where | What |
|---|---|
| Filters | Its own top-level **OpenSky Gap Filler** section, between Display Layers and Map Layers: it adds traffic rather than a background layer, so it is not nested under Map Layers |
| Map | Hollow dashed aircraft in the altitude colour, dashed trails, violet dashed areas, a violet dashed connector from where the receiver lost a selected aircraft to OpenSky's first fix, backfilled tracks |
| Table | An **OpenSky** section, rows badged `OSKY`, keyed `osky:<HEX>` so they never collide with the live row of the same aircraft; they select like any track |
| Details panel | Last OpenSky fix age; **Fill gaps (OpenSky)** → `GET /v1/track/{icao24}` (OpenSky `/tracks/all?time=0`, 4 `/tracks` credits, documented as experimental; sparse waypoints) |
| Bottom bar | `OpenSky: used / limit (24h) · N left`, amber from 70 %, red from 90 % or while rate limited. `limit` is the service's configured allowance (`feeder` → 8,000); `N left` is OpenSky's latest `X-Rate-Limit-Remaining` for `/states` (the whole account), shown once OpenSky has replied, with `/tracks` in its tooltip. Tooltip with the interval |
| DB History panel | A foldable **OpenSky Credits** section between DB Stats and Time Range, folded by default with the 24 h total in its title; open, it charts credits per hour over the last 24 h, both buckets stacked, with the hourly allowance as a reference line -- always the last 24 h, whatever range the panel shows. Absent when no OpenSky service answers |

**Gaps only / Always** changes three things, and none of them starts a track the
receiver never saw (areas do that, in either mode):

- **When a followed aircraft is asked for** (`computeWatch`). Gaps only: once the
  receiver has had no position for it for `GAP_THRESHOLD_MS` (20 s). Always: all the
  time. Selecting an aircraft asks for nothing; following does.
- **What is drawn** (`visibleExternal`, every OpenSky track, areas included). Gaps only
  hides OpenSky's copy of an aircraft while the receiver has a fresh position for it;
  Always draws both.
- **What recorded OpenSky draws in history** (`recordedOpenSkyItems`, track history
  and DB History). Gaps only keeps the stretches where the receiver's tracks on the
  map have no position within the same 20 s, and Always keeps every point. See
  *OpenSky in track history and the filters*.

The buttons' tooltips (`MODE_TITLES` in `OpenSkyControls.tsx`) say this. They used
to speak of "selected aircraft", which neither part depends on.

**Every position OpenSky filled in is a dot**: live trails, backfills and
flight histories alike, filled by altitude like the receiver's points, ringed
in violet, with the receiver's dot tooltip and *OpenSky* as its source.

**Showing, hiding, selecting.** A click on any OpenSky line or dot selects the
flight it belongs to: a flight history its recorded track, a backfill the
receiver's aircraft (OpenSky's when the receiver has none), a live trail its
`osky:` aircraft. The selected one is drawn thicker. Every selecting line
and dot on the map -- these and the receiver's own History, DB History,
imported and live lines -- is picked by deck.gl and resolved by `trackKeyOfPick`
(`src/lib/map-gl/pointer.ts`), so one click selects; only a click on nothing deselects. Backfills and flight histories
each get a **violet eye** on the row that owns them -- a flight history on its
recorded row, a backfill on both the live and the `osky:` row of its aircraft,
one switch -- and a Hide/Show in the details panel. Hiding keeps what was
fetched; **Discard** forgets it, so drawing it again means fetching again (from
storage when settled). The owner is looked up by section as well as key
(`openSkyTraceOwners`), since a live row may share a recorded flight's key.
Hidden traces (`openSkyTraceKey`, `withoutHiddenTraces`) are session state, like
the table's own eyes.

**The track context menu.** A right-click on an aircraft, a track line, an
OpenSky line or dot, or a table row opens `TrackContextMenu` with every OpenSky
action for that track (`openSkyMenuItems`, `src/lib/opensky-menu.ts`): Follow /
Stop following, Pin / Unpin, Fill gaps then Hide/Show and Discard, Fetch flight then
Hide/Show and Discard, and *Turn on OpenSky* while the layer is off. It is built
from the same objects the details panel's OpenSky lines take
(`openSkyGapFor` / `openSkyHistoryFor` in `page.tsx`), so both offer the same
actions under the same rules; what cannot be done is greyed out, its reason as
the tooltip. It acts on the right-clicked track without selecting it. The
right-click goes through `selectingPath`, so it never also opens the map's own
menu.

### Flight history (Analysis, History, DB History)

A recorded flight can be fetched from OpenSky as OpenSky saw it: same aircraft,
same callsign, same flight. That is a flight selected in **Analysis** mode, or a
**History** or **DB History** track in Live mode, but never a live aircraft,
whose flight is not over. It works independently of the live *Fill gaps*
switch. The details panel's **Fetch from OpenSky** button shows the
estimated cost and calls `GET /v1/track/{icao24}?time=T`, which uses OpenSky's
`/tracks/all`. `T` can be any moment of the flight, and OpenSky returns the whole
flight: callsign, start, end and sparse waypoints.

| Endpoint | Why or why not |
|---|---|
| `/tracks/all?time=T` | **Used.** Covers the last 30 days. The server answers 422 beyond that, or for a time in the future |
| `/flights/aircraft` | Only lists a flight after OpenSky's nightly batch, so not today's, and returns no path |
| `/states/all?time=` | Goes back one hour only, one snapshot per call |
| Trino | Full-resolution history, but needs research access |

- **Same flight.** The first call is at the middle of the local
  `[first_seen, last_seen]` span. The answer is kept only if its times overlap
  that span and the callsigns match, ignoring case and padding, when both have
  one (`sameFlight`). If OpenSky's flight ends before the local one does, the DB
  track joined two flights. One more call, at `last_seen`, fetches the second
  flight and the two are merged. There are never more than two calls.
- **Cost.** OpenSky's credit table is ambiguous for one past flight. The server
  checks the budget against a conservative estimate: 4 credits within a day,
  30 beyond (`track_cost`). It then records what `X-Rate-Limit-Remaining` says
  the call actually cost, when the drop is a plausible single charge
  (`observed_cost`).
- **Gaps are measured spatially.** Local positions carry no timestamps. An
  OpenSky waypoint more than 5 NM from every local position is one the receiver
  missed (`historyGaps`). The waypoints' own times give how long each gap lasted,
  e.g. "3 gaps filled, 14 min".
- **The map** draws the path dashed, the gaps solid violet over it, and each
  waypoint as a dot filled by altitude (the receiver's colour scale) with a
  violet ring. Its tooltip is the receiver's dot tooltip with the waypoint's
  time and *OpenSky* as the source (`openSkyWaypointTooltipHtml`).
- **Scope** (`openSkyHistoryScope`). Two sets. *Held* is every Analysis,
  History and DB History track, in either mode, so switching between Live and
  Analysis discards nothing. *Selectable* is what the current mode offers the
  button on: History and DB History in Live, Analysis otherwise.
- **Lifetime.** Entries are keyed by the track key, not the hex, because one
  aircraft can fly several recorded flights. An entry lives while its track is
  held (`useOpenSkyHistory`). Removing the track from Analysis, clearing Analysis
  or DB History, or the track ageing out of History removes its OpenSky path,
  and a fetch still running at that moment is discarded. The drawing is not
  persisted; the fetched flight itself is recorded (see *Storage*).

### Storage

Everything OpenSky returns is recorded beside the receiver's data, never in it.
That makes two things possible: a past flight is shown again without spending
credits, and the gap-fill positions can be analysed later.

| Table | Rows | Key | Kept |
|---|---|---|---|
| `opensky_states` | one per state vector with a position and a position time | `(icao24, time_position_s)`: OpenSky repeats a frozen position across polls, and it is stored once | Pruned with `retention_hours`, like `positions` |
| `opensky_tracks` | one per fetched flight; `path_json` holds OpenSky's waypoints verbatim | `(icao24, start_time_s)` | Indefinitely: small, paid for, and the cache |

- **One ingest path: the bus.** The service publishes each poll on
  `<base>/opensky/states`, and each fetched track as a `TrackMessage`
  (`version`, `fetched_ms`, `track`) on `<base>/opensky/tracks`. Neither is
  retained. A fetch made by any desktop is therefore recorded by every writer
  listening. A writer that is down misses messages, the same as SBS lines.
- **Two writers, one rule.** The data server's recorder writes when
  `record_opensky` is set, and an embedded desktop writes when it is fed over
  MQTT (`records_opensky`). Both go through `adsb_data_server::opensky`, so they
  store identically. A desktop in remote mode never writes: the data server
  does, and a write through the Quack views would fail. `[opensky] record =
  false` turns off both writers (`ADSB_OPENSKY_RECORD=false` for the desktop).
- **Every message is kept.** Both topics arrive through
  `MqttSource::with_aux_stream`, a broadcast of every payload. The existing
  `with_aux_topic` is latest-wins, which suits a retained document, but would
  drop a track that arrives before the previous one was read.
- **A more complete track wins.** A flight fetched while it was still in the
  air ends at the fetch. The stored copy is replaced only by one with a later
  end, or the same end fetched later.
- **The cache.** `get_opensky_track` with a `time` first looks for a stored
  flight covering that time (`find_stored_track`). It uses only a *settled* one,
  fetched at least `OPENSKY_TRACK_SETTLED_S` (30 min) after its end. On a hit,
  the reply says `stored: true` and the panel shows "From storage: no credits
  spent". A live flight (`time` unset) is never served from storage, and a
  storage error falls through to OpenSky.
- **Remote mode** reads both tables through the views (`OBSERVED_TABLES`).
  **Export** copies them.
- **Exposure.** OpenSky's data is for personal, non-commercial use. A Quack token
  holder can read these tables, the same as every other table. The Pulsar leg
  never carries them.

### Message stats

OpenSky is counted beside the feed, never mixed into it. **One OpenSky message
is one distinct report**: a state whose `last_contact` is new for that icao24
(`reportContactMs`, `src/lib/opensky.ts`). A poll repeats an aircraft's last
report until OpenSky hears it again, so counting polls would only measure the
poll interval. The recorder applies the same rule when it stores
`opensky_states` (unique on `icao24, time_position_s`).

| Where | What |
|-------|------|
| Aircraft table, Msg# | Distinct reports per OpenSky track (`mergeStates`) |
| Metrics bar, `osky/s` | Distinct reports per second over a sliding window of max(60 s, 2 poll intervals) (`src/lib/opensky-rate.ts`). Polls are 20-60 s apart, so a 1 s rate would read 0 between them. Counted in `useOpenSky` apart from the held tracks, so the layer switch does not reset it; a 5 s timer lets it decay to 0 when polls stop |
| DB History, DB Stats | `opensky_state_count` / `opensky_track_count` from `StorageStats`, shown only when > 0. Counted tolerantly (0 if the table is missing), like the weather count, because remote mode may face an older daemon |
| DB History, summary | OpenSky figures: `get_range_preview(start_ms, end_ms)` over the loaded range (states by position time, tracks and their waypoints by overlap), in the Browse preview and the Analytics tile |
| DB History, histogram | `opensky_states` metric of `get_time_distribution`, bucketed by `time_position_s * 1000` |
| `/metrics` (data server) | `adsb_recorder_opensky_states_rows`, `adsb_recorder_opensky_tracks_rows` |

The SBS message-type charts (pie, stacked bars) stay SBS-only: OpenSky has no
transmission type.

### OpenSky in track history and the filters

**History.** "Include OpenSky positions" (Filters → under *Show history*, key
`adsb-history-include-opensky`, off by default) makes `AircraftTrackingContext`
load the recorded `opensky_states` over the history window
(`query_opensky_history_arrow` → `query_opensky_states_range_arrow_sync`, Arrow
IPC, grouped by icao24, oldest first; there is no JSON variant) into the history map, together with
the stored `/tracks` flights that overlap the window (`query_opensky_tracks_history` →
`query_opensky_tracks_range_sync`, JSON: few rows, each a path). The waypoints are
clipped to the window and merged with the states before the split, so a
backfilled flight is one track whichever way it was fetched; on the same second
the state wins, since it carries speed and vertical rate. Either read may fail
alone without taking the other down. They become **OpenSky tracks of their own**,
split into flights like the receiver's (`openSkyRowsToHistoryTracks`), keyed
`osky:<HEX>_<n>`, `source: "opensky"`, and never merged into the receiver's
track for the same aircraft. Turning it off removes them; changing the window
reloads them. On the map they are drawn as a live gap fill is, not with the
history style: `MapGlInner` takes every `source: "opensky"` track out of the
history and DB History sets (`splitOpenSkyTracks`) and hands them to the OpenSky
layer as `OpenSkyMapData.recorded` (`recordedOpenSkyItems`). Every position is a
violet-ringed dot. Polled stretches are a dashed trail in the altitude colour,
and backfilled ones (`opensky_backfilled`, set per position when states and
`/tracks` waypoints are merged) are dotted violet. Runs share their joining
point, so the line is unbroken.

They follow the OpenSky mode (`adsb-opensky-mode`), as live gap filling does,
because the recorder stores every poll on the bus, area polls included, and
OpenSky then has the aircraft at the same moments as the receiver. Drawn on top
of the receiver's fainter history dots, the two could not be told apart. In
`gaps` (the default), `recordedOpenSkyItems` keeps only the stretches where
the receiver tracks on the map have no position of that HEX within
`GAP_THRESHOLD_MS` (20 s, `receiverTimesByHex` + a binary search). Each
stretch is one `recorded` item under the flight's key, with the bordering
covered point at each end kept for the line only (`dot: false`, no curtain),
so the gap joins the receiver's track. A receiver track that is filtered or
hidden covers nothing, so OpenSky fills in for it. An aircraft the receiver
never heard is drawn whole. In `always`, every OpenSky point is drawn.

A click selects the history track, as before;
a selected one hangs a 3D curtain like the other OpenSky flights. Their table
rows carry the OSKY badge. Live OpenSky tracks are not moved into history as they age out,
because the database already holds them.

**Filters.** `Filters.source` (`all` | `receiver` | `opensky`) is checked first in
`matchesFilters`. "Receiver" means any track without `source` (simulated
aircraft included). It acts on live, history and OpenSky tracks; imported and DB
History tracks are outside it. `includeOpenSkyInFilter` ("Apply filters to
OpenSky", on by default) lets OpenSky tracks skip callsign, altitude and speed,
but never the source filter. Both fields are optional, so filters saved before
they existed read as All / on. `clearFilters` resets `source` (a filter) and keeps
`includeOpenSkyInFilter` (a preference). The live OpenSky list goes through
`matchesFilters` for display only: what is watched and polled is still computed
from the unfiltered `openSky.external`.

### Control API

`GET /v1/status`, `PUT /v1/enabled` (in memory), `PUT|DELETE
/v1/watch/{client_id}`, `GET /v1/credits`, `GET /v1/track/{icao24}[?time=]`; OpenAPI at
`/v1/openapi.json`, Swagger UI at `/swagger-ui/`, Prometheus at `/metrics`
(outside the document). Loopback by default, no authentication. Port 8791.

## Map Tile Cache

Basemap tiles within a footprint around the receiver (default **500 NM**) are
kept in the webview's **IndexedDB**, so the map loads fast on a slow edge link
and still renders offline. Design and plan:
`docs/plans/2026-11-08-offline-tile-cache.md`.

### Where it lives, and why the client

The cache is frontend — no custom URI scheme, and Rust never touches tiles
(its one part is the read-only `locate_tile_cache`, below). A Rust cache
behind `tiles://` was planned first and would have bought a hard size guarantee,
a download that survives closing the app, and a per-stack directory of plain
files. The client-side design was chosen for simplicity; its accepted costs:

| Cost | Mitigation |
|------|------------|
| The webview owns the storage and may evict it under disk pressure | `navigator.storage.persist()` is requested once; Settings shows the quota and whether persistence was granted |
| "Download area" runs in the webview, so closing the app stops it | It is the window's job (`prefetchJob.ts`), not page state: leaving Settings does not stop it, and coverage per zoom shows what a stopped run left |
| Tiles are fetched, not `<img>`-loaded, so CORS and `connect-src` apply | All three providers send `Access-Control-Allow-Origin: *` (checked 2026-11-08); CSP updated in both files |

### Pieces (`src/lib/tile-cache/`)

| Module | Role |
|--------|------|
| `geometry.ts` | Pure Web Mercator maths: `tileBounds`, `tileIntersectsCircle`, `tilesInRadius` (a generator), `estimateTiles` |
| `keys.ts` | `tileKey` = `provider/z/x/y[@2x]` (never the URL — it carries the CARTO key); `fillTileUrl` fills a `{s}`/`{z}`/`{x}`/`{y}`/`{r}` URL template |
| `store.ts` | `TileStore` over IndexedDB: `get` (read-only; LRU bump batched), `flushAccess`, `put`, `pinIfCached`, `stats`, `evictTo`, `pruneOutside`, `coverage`, `clear` |
| `validate.ts` | `checkTile`: image content type, and not a known provider placeholder |
| `health.ts` | Window-wide log of failed tile writes, read by Settings |
| `overzoom.ts` | Offline fallback: crop and scale the nearest cached ancestor |
| `coverage.ts` | `formatCoverage` — "z0–8 complete · z9 63%" |
| `settings.ts` | `TileCacheSettings` (`enabled`, `radiusNm`, `maxSizeMb`, `prefetchMaxZoom`), validation, tolerant normalisation |
| `loadTile.ts` | Read-through load of one tile — the testable core of the protocol |
| `protocol.ts` | The MapLibre side: `cached://<provider>/{z}/{x}/{y}` tile URLs (`cachedTileUrl`) and their handler (`createCachedTileHandler`), registered once per window (`registerCachedProtocol`) |
| `context.ts` | `CacheContext`: store, enabled, footprint and write callbacks, read per tile |
| `prefetch.ts` | "Download area" — `prefetchArea`, `PrefetchRefusedError` |
| `prefetchJob.ts` | The window's single download run, outside React (`useSyncExternalStore`) |
| `shared.ts` | `sharedTileStore()` — the window's store, opened once, named per stack |

`components/TileCacheSection.tsx` is the Settings card;
`hooks/useTileCacheSettings.ts` is how both pages read the settings.

### Storage layout

One IndexedDB database **per stack**, `adsb-tile-cache-<stack>` (`default` for
the unnamed one) from `get_stack`, so dev and prod never share tiles — the same
separation the DuckDB file and settings get. Two object stores share one key:

- `tiles` — `{key, data: ArrayBuffer, type}`. A buffer, not a `Blob`: Blob
  storage in IndexedDB has a troubled history in WebKit (the macOS webview), and
  jsdom Blobs cannot be structured-cloned in tests. The Blob is rebuilt on read.
- `meta` — `{key, provider, z, x, y, bytes, lastAccess, storedAt, pinned}`,
  indexed on `lastAccess`. Stats, LRU eviction, pruning and coverage walk
  **only** this store, so sizing a 500 MB cache never loads 500 MB of images.
  Records from before `storedAt`/`pinned` existed read as unpinned and due for a
  refresh; no schema version bump was needed (no new store or index).

**Reads never take a write lock.** IndexedDB serializes read-write transactions
on overlapping stores but runs read-only ones concurrently. `get` is read-only;
its LRU bump is kept in memory and written in one transaction by `flushAccess`
(2 s after the first pending read, and always before `evictTo`, so LRU order
stays exact). A flush never recreates a tile evicted meanwhile.

### Read-through

The base map source's tiles are `cached://<provider>/{z}/{x}/{y}` URLs
(`buildStyle`), served by the handler `MapGlInner` registers with MapLibre's
`addProtocol`. The URL carries the provider, never the real URL (the CARTO one
holds the key); the handler fills the real URL per tile from the current config.
For each tile it returns an `ArrayBuffer`:

1. Hit → serve the stored tile. If it was
   stored more than **30 days** ago and the webview is online, refetch it in the
   background and replace it (stale-while-revalidate). A tile is **never
   deleted for its age**: offline, an old tile beats none.
2. Miss → `fetch(url, {mode: "cors"})`, check it (below), show it, and **store
   it only if** it passed, caching is enabled, a receiver location is known,
   and the tile intersects the footprint.
3. Fetch failure → the **nearest cached ancestor** (up to 5 levels up, same
   pixel density) is cropped and scaled up on a canvas. Offline, zooming past
   the downloaded levels shows a blurry map rather than a blank one.
4. No ancestor either → a plain `fetch` of the URL (the webview's HTTP cache may
   still have it); if that fails too, MapLibre leaves the tile empty.

Cache failures never blank the map: a failed read is a miss, a failed write
still returns the tile — but is **recorded** (`health.ts`) and shown in
Settings, because a silent one means an area believed offline-ready is not.

#### Only real tiles are stored

`checkTile` rejects two kinds of bad tile that pass `res.ok`, since offline a
bad tile stored once is what the map shows:

- **A non-image body** (captive portal, proxy error page) — not stored, and
  treated as a failure.
- **A provider placeholder.** CARTO answers a missing *or invalid* key with one
  fixed "API KEY REQUIRED" PNG: 200 OK, `immutable` for 30 days, identical for
  every tile. Its ETag (`"wm-…-dark"`) would identify it, but ETag is not
  CORS-safelisted and CARTO does not expose it, so the page cannot read it.
  It is recognised by size (2513 bytes) and SHA-256 instead; only same-size
  responses are hashed. Shown, never stored; a download stops at the first one.

The handler reads `{store, enabled, footprint}` (`CacheContext`) and the tile
config **on every tile**, so changing settings never rebuilds the style source —
a rebuild reloads every visible tile. `addProtocol` is global to MapLibre, so a
forwarder is registered once and kept on `globalThis` (a module variable would be
reset by Fast Refresh and register twice); later maps only swap its target. The
URL is filled with `fillTileUrl`, the same function prefetch uses: the two must
agree on the URL a key stands for. Retina: `{r}` → `@2x` when
`devicePixelRatio > 1` (`isRetina`), and `@2x` is part of the key.

The footprint centre is the `tileCacheOrigin` prop, fed the receiver location
**ungated** by "Show receiver" — the same reason `rangeLineOrigin` exists:
hiding the marker must not silently switch caching off.

### Footprint and LRU

A tile is in the footprint when the haversine distance from the receiver to the
**nearest point of its box** is within the radius (`haversineDistanceNm` from
`lib/geo.ts`). Testing tile centres would leave a ragged, gappy edge: a z6
tile is ~300 NM across here.

- **Eviction**: `evictTo(maxSizeMb)` deletes least-recently-used tiles until
  under the cap — **browsed tiles first; downloaded (pinned) ones only if that
  is not enough**. Without the two passes, panning around in town would
  silently push out the area downloaded for the field. After new tiles are
  stored it runs **debounced** (5 s) — one scan per burst, not per tile.
- **Pruning**: `pruneOutside(receiver, radius)` deletes tiles that no longer
  touch the footprint. It runs on map mount (covers a receiver that moved while
  the app was closed), whenever radius, cap or receiver change, and on Apply in
  Settings.

### Settings → Map Tile Cache

Shows used MB against the cap with a bar, the tile count, the downloaded
(pinned) share, a per-provider breakdown, the webview quota/persistence, and
**offline coverage per zoom** for the selected provider (`TileStore.coverage`:
footprint tiles cached vs needed; percentages round down, so "complete" means
every tile). Warnings: write failures since launch (count and last error), and
a cap larger than the webview's quota lets the cache grow to.

The receiver location it is given is the **saved** one, not the form being
edited: Apply prunes around it, and a half-typed latitude must not delete the
downloaded area. Controls:

- **Cache tiles as the map loads them**, **Radius (NM)** (10–1000), **Max size
  (MB)** (50–10,000), **Prefetch max zoom** (0–12), with a live tile/size
  estimate. They take effect on **Apply**, not per keystroke: applying prunes,
  and typing "1" on the way to "150" must not delete everything beyond 1 NM.
- **Clear cache**, behind a confirmation step.
- **Download area**: prefetches the footprint up to the zoom cap from Esri or
  (with a key) CARTO, with progress and Cancel. It keeps running after leaving
  Settings; returning shows its progress or outcome.

### Location on disk

Settings shows where the database is, with a Copy button. The page cannot know
this — IndexedDB hides it, and WebKit names the directories by a salted hash
of the origin — so `locate_tile_cache` (`src-tauri/src/webview_storage.rs`)
searches the engine's data directories for the file that mentions the
database name (UTF-8 or UTF-16, first 4 MiB, depth ≤ 8):

| Platform | Searched | Database files |
|----------|----------|----------------|
| macOS (WKWebView) | `~/Library/WebKit/<bundle id>` and `~/Library/WebKit/<executable>` — `tauri dev` runs a bare binary, so it is the second | `WebsiteData/Default/<hash>/<hash>/IndexedDB/<hash>/IndexedDB.sqlite3` |
| Windows (WebView2) | `<local app data>/EBWebView` | `…/IndexedDB/<origin>.indexeddb.leveldb/` |
| Linux (WebKitGTK) | the app's data and local data directories | `IndexedDB.sqlite3`, as on macOS |

Only the macOS layout was checked on a real machine (2026-11-08, ~31 MB
cache, name at byte 49,085 of the SQLite file). The command only accepts
`adsb-tile-cache-*` names, opens nothing for writing, and returns `path: null`
until the first tile is stored. **The origin is part of the path**: `tauri dev`
serves `http://localhost:<port>`, a bundled app a different origin, so changing
the dev port or switching to a release build starts a fresh, empty cache.

### Download area

`prefetchArea` enumerates `tilesInRadius` **coarse zooms first**, four requests
at a time. Every tile it fetches is stored **pinned**, and a tile already
cached by browsing is pinned in place (`pinIfCached`) instead of refetched.
It stops rather than overflow the cap (`cap-reached`), on the first provider
placeholder (`placeholder`), and on `QuotaExceededError` (`storage-full`) —
each later tile would fail the same way. Other failures are counted, and a run
that ends with any is reported as such, not as "complete".
Coarse-first means a cancelled or capped run still leaves a usable low-zoom map
of the whole area. At 500 NM a z10 run is ~5k tiles / ~75 MB; each extra zoom
level is ~4×.

**OpenStreetMap is never prefetched** — its tile usage policy forbids bulk
downloading. `prefetchArea` throws `PrefetchRefusedError` for `osm` and the
Settings picker does not offer it. Tiles viewed in the light theme are still
cached read-through.

The run is the window's single **job** (`prefetchJob.ts`), held at module level
and read with `useSyncExternalStore`. Settings is reached by client-side
navigation, so the JS context — and the run — outlives the page; only closing
the app stops it. A second start while one runs is refused.

Cancel is available from the first instant, not from the first finished tile:
the job is `running` before the first report, and `prefetchArea` reports once
before fetching anything. Deriving it from progress hid Cancel exactly when the
network hangs.

**Prefetch in the build you will use offline.** The cache belongs to the
webview origin: tiles downloaded under `tauri dev` (`http://localhost:<port>`)
are not in the release app's cache. The light theme uses OpenStreetMap, which
is never prefetched, so offline it has only the tiles already viewed — use the
dark theme in the field.

---

## Map Layers (overview)

Phase 0 of `docs/MAP_ENGINES.md` added these data layers to the Leaflet map
without changing engine; phase 2 ported them to MapLibre + deck.gl (see
MapGlInner). Each one has its own section below. This section shows them
together.

**Diagram:** [`docs/map-layers-external-endpoints.svg`](../../../docs/map-layers-external-endpoints.svg)
(repository `adsb-feed/docs/`) shows every external endpoint and which side
calls it.

### In the Filters panel

Weather and the seven data layers are nested sections of one **Map Layers**
section (`Filters.tsx`, `Section nested`):

| Nested section | Switches | Persisted as |
|---|---|---|
| Weather | layer, level, wind barbs; per map theme: particles, speed field and their opacities (see Weather Layer) | `adsb-show-weather`, `adsb-weather-level`, `adsb-weather-barbs`, `adsb-weather-particles`, `adsb-weather-field`, `adsb-weather-particles-opacity`, `adsb-weather-field-opacity` |
| Rain radar | layer, opacity, *Animate last hour* | `adsb-show-radar`, `adsb-radar-opacity`, `adsb-radar-animate` |
| Clouds | layer, product (*Cloud cover* / *Cloud-top height*), opacity | `adsb-show-clouds`, `adsb-clouds-product`, `adsb-clouds-opacity` |
| METAR | layer, opacity, hover info, categories, transition altitude | `adsb-show-metar`, `adsb-metar-*`, `adsb-transition-altitude-ft` |
| Airspaces | layer, opacity, hover info, types | `adsb-show-airspaces`, `adsb-airspace-*` |
| Sea | seamarks (+ *Describe on hover*), depth colours, depth contours, two opacities | `adsb-show-seamarks`, `adsb-seamark-*`, `adsb-show-depth-*`, `adsb-depth-opacity` |
| Relief | layer, opacity | `adsb-show-relief`, `adsb-relief-opacity` |
| Buildings | layer, opacity | `adsb-show-buildings`, `adsb-buildings-opacity` |

Every layer is off by default. The Map Layers parent is always shown: its last
nested section, **3D view**, holds the altitude exaggeration. OpenSky is not one of them: it has its own top-level
**OpenSky Gap Filler** section just above (see OpenSky Gap Filling → Display).

### Drawing order

The ground is the MapLibre style (`buildStyle`), bottom to top:

| Style layer | Content | Interactive |
|---|---|---|
| base map | tile cache (`cached://`) | — |
| relief | `hillshade` from Terrarium elevation, shadows only, at the relief opacity | no |
| sea depth | EMODnet depth colours and contours (WMS) | no |
| clouds | EUMETSAT Meteosat cloud cover with density, or smoothed cloud-top height, redrawn by the `clouds://` protocol; under the radar so rain stays readable | no |
| radar | rain radar, one image source per frame; a frame change only changes opacities | no |
| seamarks | OpenSeaMap tiles; tooltip by nearest pick | no |

Above it, deck.gl, in the order listed in MapGlInner → *Draw order*: airspaces,
METARs and density on the ground, then particles, tracks, dots, OpenSky, barbs,
range lines, aircraft and labels. Airspaces and METARs are not picked: their
hover box comes from the layer's own pick (point in polygon, nearest point), once
per animation frame. Traffic stays clickable above them.

### External endpoints

| Feature | Endpoint | Called from | Key | Cache |
|---|---|---|---|---|
| Base map | `tile.openstreetmap.org`, `server.arcgisonline.com` (Esri Dark Gray), `basemaps.cartocdn.com` (with key) | webview | CARTO only | IndexedDB tile cache (OSM never bulk) |
| Airspaces | `api.core.openaip.net/api/airspaces` | Rust | `ADSB_OPENAIP_API_KEY` | disk, per AIRAC cycle |
| METAR, QNH | `aviationweather.gov/api/data/metar` | Rust | — | memory, 5 min |
| Rain radar | `public-api.meteofrance.fr/public/DPRadar/v1/…/LAME_D_EAU` | Rust | `ADSB_METEOFRANCE_API_KEY` | memory (latest) + disk (last hour) |
| Clouds (frame times, images) | `view.eumetsat.int/geoserver` (layer-scoped GetCapabilities, WMS GetMap) | webview (`clouds://` protocol) | — | HTTP cache (URLs carry the frame time) |
| Seamarks | `tiles.openseamap.org/seamark/…` | webview | — | HTTP cache |
| Seamark text | `overpass-api.de`, then `overpass.private.coffee` | Rust | — | disk, 7 days per 2° cell |
| Depth colours, contours | `ows.emodnet-bathymetry.eu/wms` | webview | — | HTTP cache (100 days) |
| Depth at a point | `rest.emodnet-bathymetry.eu/depth_sample` | Rust | — | none |
| Relief | `s3.amazonaws.com/elevation-tiles-prod/terrarium` (shaded by MapLibre's `hillshade`) | webview | — | HTTP cache |
| Buildings | `tiles.openfreemap.org/planet` (TileJSON, then dated `.pbf` vector tiles) | webview | — | HTTP cache |
| Ground height | `s3.amazonaws.com/elevation-tiles-prod/terrarium` | Rust | — | disk, for good |
| Weather (winds, pressure) | `api.open-meteo.com/v1/forecast` | weather service, via MQTT | — | retained MQTT message |
| Flight info (route, airline, airframe) | `api.adsbdb.com/v0/aircraft/{hex}`, `/v0/callsign/{cs}` | Rust (`adsb-data-server`, `web-lookup`) | — | DuckDB `aircraft_info` 30 d, `flight_routes` 1 d, "unknown" 1 d |
| Flight info, second source (airframes) / first source (routes) | `hexdb.io/api/v2/aircraft/{hex}`, `/api/v2/routes/{cs}` | Rust (`adsb-data-server`, `web-lookup`) | — | same rows, `provider = 'hexdb'` |
| Airport position (only for a route stop given without one) | `hexdb.io/api/v2/airports/{icao}` | Rust (`adsb-data-server`, `web-lookup`) | — | DuckDB `airports` 30 d |
| Aircraft photo | `airport-data.com` (link from adsbdb), `hexdb.io` (link from hexdb) | Rust | — | disk, for good |

Two rules decide which side calls an endpoint:
- **Rust**, when there is a key, a cache on disk, decoding, or fair use to
  enforce (one request at a time). Keys never reach the webview, and Rust
  requests need no CSP entry.
- **The webview**, for plain image tiles. Their hosts go in `img-src` of both
  CSP files, which `csp.test.ts` checks against `basemap.ts`, `sea.ts` and
  `relief.ts`.

Disk caches live under the stack's data directory (`<app-data>/<stack>/`):
`airspaces/`, `radar/`, `seamarks/`, `terrain/`, `aircraft-photos/`.

## Airspaces (OpenAIP)

Controlled and special-use airspace around the receiver, from
[openAIP](https://www.openaip.net) (CC BY-NC-SA 4.0, non-commercial). Filters → Map
Layers → Airspaces turns it on (`adsb-show-airspaces`, off by default). This is the
first layer of phase 0 in `MAP_ENGINES.md` (new layers in Leaflet before any
engine change). Plan: `docs/plans/2026-11-19-openaip-airspaces.md`.

### Split: Rust fetches and caches, TypeScript reads and draws

| Piece | Role |
|---|---|
| `src-tauri/src/airspace.rs` | `airac_cycle`, `parse_countries`, `fetch_page`, `load_country`: download and cache, no interpretation |
| `get_airspaces` (`commands.rs`) | One `CountryAirspaces` per configured country. It never fails because of a key or an outage, since each country carries its own `origin` and `error` |
| `src/lib/airspace.ts` | Pure: `normalizeAirspace`, `formatLimit`, `prepareAirspaces` (type filter and receiver radius), `airspacesAt`, `airspaceStyle`, `airspaceStatus` |
| `hooks/useAirspaces.ts` | Loads the first time the layer is switched on (once, even under StrictMode), then keeps the data for the session |
| `AirspaceControls` / `AirspaceInfo` | Filters section (count, AIRAC cycle, expired alert, errors, Retry, credit) and the hover box |
| `lib/map-gl/layers/airspaces.ts`, `MapGlInner.tsx` | `airspaceData` / `airspaceLayer` (polygons on the ground, largest first) and the hover (cursor → `airspacesAt`, once per frame) |

The key is read by Rust, so it never reaches the JS bundle and needs no CSP
host. The raw OpenAIP `items` are cached untouched, so a change in how they
are read never needs a new download.

### Cache per AIRAC cycle

A file holds one country for one cycle:
`<stack data dir>/airspaces/<CC>-<YYNN>.json`. AIRAC cycles are 28 days long,
counted from cycle 2001 on 2020-01-02.

| Situation | Result (`origin`) |
|---|---|
| The current cycle's file exists | read, no network (`cache`) |
| It does not | every page downloaded, written through a temporary file, older cycles deleted (`download`) |
| The download fails | the newest older file, `expired: true`, with the error (`stale-cache`) |
| …and nothing is cached | empty, with the error (`none`) |

A failure on any page caches nothing, because a half-downloaded country would
look complete until the next cycle. An expired cycle is shown as an **alert**
in the panel, not a footnote: outdated airspace is a safety issue.

### Why non-interactive polygons and a hover box

Airspaces are large and stacked: a CTR inside a TMA, inside a CTA. Picked like
other layers they would take hover from the density hexes and clicks from the
map, and a pick only reports the top object. So the polygon layer is not
pickable (on Leaflet: a canvas pane with `pointer-events: none`). On mousemove, `airspacesAt` runs a point-in-polygon
test (bbox first) and lists **every** airspace at the cursor, lowest first. The
largest polygons are drawn first, so a CTR stays visible over its TMA.

**Opacity.** A slider in the panel (`adsb-airspace-opacity`, 0–100 %, 40 % by
default) scales outlines and fills together. At 0 % the fill disappears but a
faint outline stays, because the slider controls how strong airspaces look,
not whether they are shown. In the dark theme, fills are halved and outlines
reduced to three quarters: a fill lightens a dark basemap much more than it
tints a light one. `airspaceStyle` re-styles the existing polygons in place
(`setStyle`), so dragging the slider never rebuilds them.

**Area types** (`adsb-airspace-hidden-types`) is a combo of checkboxes. It
lists every type present near the receiver with its count, and has All and
None. The setting stores the *hidden* types, so types that appear later are
shown by default. A type hidden elsewhere stays hidden until it is unchecked,
even while it is absent from the current data. Filtering happens after
`prepareAirspaces`, so the options come from the unfiltered list, and the hover
box only reports what is drawn.

**Info on hover** (`adsb-airspace-hover-info`, on by default) controls the
hover box. When it is off, `AirspaceHover` is unmounted: no mousemove listener
is left running, and its cleanup clears any box still shown.

Not drawn: FIR, UIR, ACC, FIS, VFR sectors, LTA and UTA cover the whole map,
and airways and routes are corridors (`HIDDEN_TYPES`).

### Configuration

`[desktop] openaip_api_key` (secret, never printed by `desktop-env`) and
`openaip_countries` (default `FR`) become `ADSB_OPENAIP_API_KEY` and
`ADSB_OPENAIP_COUNTRIES` for the Tauri process. Checked in the running app with
a real key on 2026-11-19. A free key comes from the
openaip.net profile page, under API clients.

- **No keyless path.** OpenAIP's public export bucket became "requester pays"
  (HTTP 400 `UserProjectMissing`), and the API answers 403 without a key
  (checked 2026-11-19).
- **Country filter only.** `GET /api/airspaces` filters by country; it has no
  bbox parameter. `prepareAirspaces` keeps whatever lies within 300 NM of the
  receiver.

### Limits

- **Heights not corrected.** Limits are shown as published (`GND`, `ft` MSL,
  `ft AGL`, `FL`). Comparing them with aircraft would need QNH, from the METAR
  layer, which comes next in phase 0.
- **No chat tool yet.** The tool descriptions are tuned for the fast path, so
  adding a layer there is a change of its own.

## METAR stations

The latest METAR of every station within 300 NM of the receiver, from the
AviationWeather.gov Data API (NOAA). No key is needed. Filters → Map Layers → METAR turns it
on (`adsb-show-metar`, off by default). This is the second phase-0 layer, built
like *Airspaces (OpenAIP)*. Plan: `docs/plans/2026-11-19-metar-layer.md`.

| Piece | Role |
|---|---|
| `src-tauri/src/metar.rs` | `bbox_around` (rounded to 0.1°), `fetch` (custom User-Agent, as AWC asks), `load_metars` (in-memory cache) |
| `get_metars(lat, lng, radiusNm, force)` | `{items, fetchedAtMs, origin, error}`. It never fails because of an outage |
| `src/lib/metar.ts` | Pure: `normalizeMetar`, wind, visibility and cloud formatting, `metarMarkerStyle`, `metarCategories`, `filterByCategory`, `nearestMetar`, report age |
| `hooks/useMetars.ts` | Loads when the layer is switched on, refreshes every 5 min while on; `reload` forces a refresh |
| `MetarControls`, `MetarInfo` | Panel section (count, snapshot age, refresh, stale alert, opacity, info on hover, flight-category filter) and the hover box |
| `ChecklistCombo` | The checkbox dropdown shared with the airspace type filter |

**Cache: in memory only.** An observation is out of date within the hour, so
nothing is kept offline. The cache in MAP_ENGINES.md says: "last reading kept,
age always shown".

| Situation | Result |
|---|---|
| A snapshot under 5 minutes old for the same box | served from memory |
| Older, or a different box | downloaded |
| `force` (Refresh / Retry) | downloaded, but never twice within 60 s (AWC asks for gentle use) |
| The download fails | the last snapshot for that box, with its original `fetchedAtMs` and the error (`stale-cache`) |

**On the map:**
- One dot per station, coloured by flight category: VFR green, MVFR blue, IFR
  red, LIFR magenta, unknown grey.
- The dots sit on a non-interactive canvas pane at z 360, above the airspaces.
- A report older than 90 minutes is drawn as a ring: its colour stays, but
  most of the fill goes.
- Opacity and night dimming work as for airspaces.
- **Hover:** `nearestMetar` picks the station within 10 px of the cursor. Its
  box shows the decoded fields, QNH and the raw report.
- **Hover boxes** are stacked bottom-left: the station first, then the
  airspaces above the point.

**Data shapes**, checked live on 2026-11-19:
- `wdir` is a number or `"VRB"`; `visib` is a number or a string such as
  `"10+"`.
- `fltCat` is null when a station reports no visibility; 20 of 106 stations
  around Montréal did.
- `altim` is QNH in hPa; 17 of 106 stations had none.
- HTTP 204 means no stations in the box.

### Altitude MSL from QNH (`src/lib/qnh.ts`)

ADS-B barometric altitude is **pressure altitude**, referenced to
1013.25 hPa. Terrain, buildings and airspace limits in feet are **above MSL**.
The aircraft details panel therefore adds an *Alt MSL* row, for example
"≈ 3,370 ft QNH 1027 CYUL". It is the value an altimeter set to the nearest
station's QNH would read. When that row is present, the reported altitude is
labelled `STD`.

- **Formula:** `qnhAltitudeFt` is exact in the standard atmosphere,
  `h = K·(1 − (1013.25/QNH)^N·(1 − h_p/K))`. That is about 27 ft per hPa at
  sea level, slightly less higher up (378 ft at 0 ft and 370 ft at 3,000 ft
  for QNH 1027.2). Temperature is ignored, so this is altimeter altitude, not
  true altitude.
- **Station:** `nearestQnh` takes the nearest station within 100 NM that has a
  QNH and a report under 90 minutes old. It looks at every fetched station,
  whatever the category filter hides.
- **Only below the transition altitude.** This is a setting in the METAR
  section (`adsb-transition-altitude-ft`). It defaults to 5,000 ft, the usual
  value in France; it is 18,000 ft across North America. Above it, aircraft
  and limits use flight levels, which are themselves pressure altitudes.
- **Live selections only.** A DB History or imported track flew under another
  day's pressure.
- **Needs the METAR layer on:** nothing is fetched just for this row.

### Airspaces at the aircraft (details panel)

With the airspace layer on, the details panel lists every drawn airspace above
the selected aircraft's position, and marks it **inside**, **below**, **above**
or **?**. The type filter applies here too. Each limit is compared in its own
reference (`verticalStatus` in `airspace.ts`):

| Limit | Compared with |
|---|---|
| `FL` or ft STD | pressure altitude, as reported |
| ft or m MSL | QNH altitude. This applies at any height, because the limit itself is referenced to MSL. Without QNH, pressure altitude is used and the verdict is marked `≈` |
| `GND` (as a lower limit) | always satisfied |
| ft AGL | unknown until there is terrain. The other limit can still decide: an aircraft above the upper limit is "above" |

An example of why it matters: at QNH 1027, an aircraft reporting 1,300 ft is
at about 1,670 ft MSL, so it is inside a TMA based at 1,500 ft MSL. A raw
comparison would place it below.

## Rain radar (Météo-France)

The latest 5-minute rainfall mosaic for mainland France, coloured by rain rate
and cut to 300 NM around the receiver. Filters → Map Layers → Rain radar turns it on
(`adsb-show-radar`, off by default). This is the third phase-0 layer. Plan:
`docs/plans/2026-11-19-radar-layer.md`.

### The product, as served

The API is `DonneesPubliquesRadar` (`/public/DPRadar/v1`), authenticated with
an `apikey` header. The free plan allows 850 requests per 5 minutes.

| Product | Format | Used |
|---|---|---|
| `REFLECTIVITE`, 1 km | BUFR (3.1 MB gz) | no: BUFR needs WMO and local tables |
| `LAME_D_EAU`, 1 km | BUFR | no |
| **`LAME_D_EAU`, 500 m** | **ODIM_H5** (2.6 MB) | **yes** |

What the ODIM_H5 file contains:
- a `uint16` grid of 3472×3472 cells, gzip-chunked, of quantity `ACRR`: rain
  accumulated over the 5-minute window, in mm, with a gain of 0.01;
- 65535 means outside radar coverage; 65534 means covered, no rain;
- a polar stereographic grid:
  `+proj=stere +lat_0=90 +lon_0=0 +lat_ts=45 +x_0=619652.07 +y_0=5262818.34`
  on WGS84, lower-left corner at (0, 0), row 0 at the top.

### Pipeline, all in Rust

| Step | Where | Cost (release; debug) |
|---|---|---|
| Is there a new image? Read the description's `validity_time` (~1 KB), at most every 2.5 min | `radar.rs` | one small request |
| Download the 500 m product, only when `validity_time` changed | `radar.rs` | 2.6 MB |
| Decode ODIM_H5 (`hdf5-reader`, pure Rust, no libhdf5) | `radar_grid::decode_odim` | 46 ms; 360 ms |
| For each pixel of a 1200×1200 Web Mercator image: inverse Mercator, forward stereographic, cell, mm/h, colour | `radar_grid::render` | 19 ms; 355 ms |
| PNG, base64 | `encode_png` | ~10 ms; 104 ms |

- **Projection:** Snyder's ellipsoidal polar stereographic with a latitude of
  true scale. It matches pyproj to within 5 cm on the file's corners and on
  points across France.
- **Dev builds:** the decode and compression crates are compiled with
  `opt-level = 3` (workspace `Cargo.toml`), because `tauri dev` is unoptimised.
- **Rendered image cache:** keyed by image time and box, so a poll between
  two images does not render again.

### Cache and failures

- **The current image is in memory.** Each downloaded mosaic is also kept on
  disk for an hour, for the animation (below); nothing older is kept.
- **Failed check or download:** the last image is served with its own time
  and the error (`stale-cache`). It is not retried before the next interval,
  so a dead network does not mean a request on every poll.
- **Forced refresh:** has a 30 s floor.

**Key:** `[desktop] meteofrance_api_key` (secret), exported as
`ADSB_METEOFRANCE_API_KEY`. Portal keys are JWTs with their own `exp`. The
portal's validity field is in **seconds**, and the first key made for this
project lived 5 s. So `key_problem` reads `exp` and reports "expired on …"
instead of the server's bare "Invalid Credentials". A 403 means the key's
application is not subscribed to Données Publiques Radar.

### Frontend

- **`useRadar`:** polls every 2.5 minutes while the layer is on.
- **`RadarLayer`:** one `L.imageOverlay` on a non-interactive pane at z 340,
  under the airspaces (350) and the METAR stations (360). Opacity is a slider
  (70 % by default), with 0.85 of it at night.
- **`RadarControls`:**
  - the image time in UTC and its age; Refresh;
  - an alert when the image is the previous one;
  - a legend in mm/h built from the `scale` Rust sends with every image,
    so the legend and the image cannot disagree;
  - the credit (Météo-France, Etalab 2.0).

### Animation of the last hour

Plan: `docs/plans/2026-11-19-radar-animation.md`. The API serves only the
current image, so the hour is collected by the app:

- **Kept on disk.** After a new mosaic decodes, `radar_history::save` writes
  it to `<stack data dir>/radar/` and deletes frames more than 60 min older than
  the newest, never the file it just wrote (~31 MB at most). Frames exist only
  for the times the layer was on, and survive a restart.
- **An old session is deleted, not just hidden.** `radar_history::prune` runs
  on every `get_radar` and `get_radar_frames`: once the newest frame is over an
  hour old, every frame goes. Turning the radar on cleans up.
- **And at app start**, in a background thread (`clean_radar_history` in
  `lib.rs`, `radar_history::clean_at_start`): the same rule, plus `.h5.tmp`
  files left by a save that never finished. A restart within the hour keeps
  its frames. `[desktop] radar_cleanup_on_start = false` turns it off;
  `stack.sh` then exports `ADSB_RADAR_CLEANUP_ON_START=false` (unset means
  on), and the frames stay until the radar is next turned on.
- **Memory is bounded by the cache itself.** `RenderCache::insert` drops the
  rendered images more than an hour older than the newest, whichever command
  inserts. (The first version trimmed only in `get_radar_frames`, so with the
  animation off every new image stayed: ~115 MB a day.)
- **`get_radar_frames`** renders the kept frames for the box, oldest first,
  on up to 4 threads. Rendered PNGs are cached per box and shared with
  `get_radar`. The webview sends the frame times it already holds
  (`knownMs`), and those come back without their image.
- **`useRadarFrames`** asks when the animation is switched on and whenever the
  latest image changes. **`useFrameAnimation`** shows each frame for 500 ms
  and holds the newest for 2 s.
- **`RadarLayer`** takes a `RadarView` (all images, plus the time of the one
  shown). It keeps one overlay per frame and switches frames by opacity, so
  the loop never flashes blank.
- **Controls:** "Animate last hour" (`adsb-radar-animate`), the frame time and
  position, and how many of the 12 frames have been collected so far.
- **Timeline on the map** (`RadarTimeline`, bottom centre, while animating with
  at least two frames): the shown frame's offset from the latest and its UTC
  time ("−20 min · 02:50 UTC"), a slider over the frames, play/pause.
  Dragging or scrolling pauses on the chosen frame (`useFrameAnimation.seek`);
  play resumes from it. The wheel steps one frame per 40 px, down or right
  later, up or left earlier, stopping at the ends. The bar sits beside the
  map container, not inside it, so its wheel and drag never reach the map.
- **Cost in a dev build:** the first request for 12 frames decodes and
  renders them all (~0.8 s each, 4 at a time). A release build takes ~75 ms
  each.

**Not yet:**
- a rain-rate readout on hover;
- reflectivity (BUFR);
- a speed control for the animation.

## Clouds (EUMETSAT satellite)

Observed clouds from Meteosat, as EUMETSAT's EUMETView WMS serves them
(`view.eumetsat.int/geoserver/wms`). No key and no fees (the capabilities say
`AccessConstraints none`); the images stay EUMETSAT copyright, credited on the
map and in the panel. Desktop only: nothing goes through the weather service,
MQTT or DuckDB, so clouds are not recorded and need the internet. Plan:
`docs/plans/2026-12-10-cloud-layer-eumetsat.md` (v1, then v2).

**What the server gives, and does not.** Only rendered PNGs: the WCS serves
none of these layers as values, and GetMap ignores GeoServer's
`interpolations` vendor parameter (bicubic came back byte-identical). So
neither product is shown as served. Both go through the `clouds://` protocol
(`src/lib/cloud-protocol.ts`), which fetches the real images and redraws
them (`src/lib/cloud-raster.ts`, pure, tested without a canvas).

**Products** (`src/lib/clouds.ts`):

| Choice | Layers | Redrawn as |
|---|---|---|
| Cloud cover | `msg_fes:clm` (MSG Cloud Mask, 15 min) and `mtg_fd:ir105_hrfi` (MTG IR 10.5 µm, 1 km, 10 min) | *where* from the mask, *how dense* from the infrared |
| Cloud-top height | `msg_fes:cth` (MSG, 15 min) | heights decoded, smoothed, in the aircraft's altitude colours |

**Cloud cover with density.** The mask is binary (at noon on 2026-12-10 the
whole of western France was one "cloud"), so alone it can only be flat white.
The infrared's style is a fixed linear ColorMap (raw 1 → white, 255 → black,
no per-image stretch): its grey is a fixed function of brightness
temperature, and colder means a higher or thicker cloud top.

Per pixel (`densityPixels`):

| Quantity | Computed as | Notes |
|---|---|---|
| `cloud` (0-1) | mask whiteness = `min(r,g,b)/255 × a/255`, then `blurNormalized` with σ = 3 km (`MASK_SIGMA_M`) | cloud is white; clear land (0,192,0) and sea (0,0,255) have a zero channel. The blur hides the mask's 3-5 km pixel steps and fades cloud borders |
| `coldness` (0-1) | `clamp((grey − 100) / (200 − 100))` on the infrared's red channel (`IR_GREY_WARM`, `IR_GREY_COLD`) | not blurred: the 1 km texture is the point. Measured greys: 57-154 at night with a partly clear sky, 103-192 at noon under solid cloud |
| alpha | `cloud × (0.3 + 0.7 × coldness)` (`DENSITY_FLOOR` = 0.3) | a cloud the infrared finds warm (low cloud, fog, as warm as the ground) keeps the floor rather than vanishing, which an infrared-only layer would do |
| colour | `thin + (dense − thin) × coldness`, per channel (`DENSITY_COLOURS`) | follows coldness only, never the mask. Dark map: (175,180,190) → (255,255,255), denser is whiter. Light map, where white would not show: (215,220,228) → (110,120,135), denser is **darker** |

The panel's key draws the same ramp: `thin` at the floor's opacity to `dense`
opaque.

**Mask and infrared are not simultaneous.** Each is at its own latest frame
(MSG every 15 min, MTG every 10), up to ~10 minutes apart, from two
satellites. Where clouds move fast, density can sit a few km off the mask's
outline.

**Cloud-top height, smoothed.** The product's cells are ~10 km.

- **Decoding** (`decodeCth`):
  - `CTH_LEGEND_RAMP` holds 42 colours from the legend (GetLegendGraphic,
    sampled every 12 px). The legend runs linearly from 320 to 16,000 m.
  - Those stops are interpolated to one candidate every ~32 m. Each pixel takes
    the height of the nearest candidate, by Euclidean RGB distance, memoised per
    colour. Heights therefore stay within 320-16,000 m.
  - A pixel is **unknown** (weight 0) when it is transparent or more than 20
    from every candidate. Zoomed out, the server blends colours as it
    downsamples, and only 55% of pixels lie on the ramp, against 94% zoomed in.
- **Two blurs, both `blurNormalized`, σ = 5 km** (`CTH_SIGMA_M`), kept separate
  so the many unknown pixels at wide zoom do not fade every cloud:
  - *heights* = `blur(h·w) / blur(w)`, with `w` = known. Unknown pixels are
    filled from their neighbours, and a blend between two cells is a real
    height, not a mix of two colours. The blurred `w` says how well a pixel's
    height is supported.
  - *presence* = the blur of the image's alpha (`cloudPresence`), meaning
    whether there is cloud here at all.
- **Per pixel** (`cthPixels`):
  - Not drawn if the blurred `w` is below 0.05, i.e. no height nearby.
  - Alpha = `smoothstep(0.15, 0.6, presence)` (`EDGE_FROM`, `EDGE_TO`): clear
    below 0.15, opaque above 0.6, a soft edge between.
  - Colour = `altitudeLut(theme)` at `round(m × 3.28084 / 100)`, i.e. the
    nearest 100 ft, clamped to 0-50,000 ft.
- **Colours.** `altitudeLut` is the aircraft's `altitudeToColor`, sampled once
  per theme: the jet scale on the dark map, the tar1090 scale on the light one.
  A cloud top and an aircraft of the same colour are at about the same height:
  the tops are metres above sea level, the aircraft's barometric altitude is
  close to it. The panel's key is the same scale sampled every 1,000 ft,
  labelled in feet.

**On screen**, both products: the pixel's alpha × the panel's opacity slider
× 0.85 on the dark map, applied by MapLibre's `raster-opacity`, with linear
resampling.

**The blur** (`blurNormalized`): σ is a Gaussian's, made of three box passes
(`boxRadii`). At an image border each pass averages only the pixels inside the
image, so a fully known field keeps its full weight there. The padding below
keeps that border out of the visible tile anyway. σ under half a pixel skips
the blur.

**Tiles without seams.** Each tile asks EUMETSAT for its bbox widened by 48
px on every side (`expandBbox`, 608 px images), blurs, then keeps the centre
(`cropCentre`). Neighbouring tiles therefore blur the same pixels the same
way. Sigma is converted from ground metres to tile pixels through the
latitude's Mercator stretch (`sigmaPixels`), capped at 16 px.

**Which frame.** `useCloudLayer` polls the layer-scoped capabilities
(`/geoserver/<workspace>/<layer>/ows?request=GetCapabilities`, ~6 KB against
~280 KB for the whole server) of **each layer** the product needs, when
switched on and every 5 minutes, reading the `time` dimension's `default`
(`parseLatestTime`). Times are kept by layer, so switching product reuses what
is known. The frame is complete when every layer has answered; its age is the
oldest layer's. A failed check keeps the previous time and names the layer.

**Tile URL.** `clouds://<product>/<theme>?<layer>=<time>…&bbox={bbox-epsg-3857}`:
a new frame or a theme switch is a new URL, so neither MapLibre nor the HTTP
cache shows a stale or wrongly coloured tile, and the source keeps its id, so
the style diff only swaps its tiles. The protocol rebuilds the real GetMap
requests from it (`parseCloudTileUrl`, `wmsGetMapUrl`), checks HTTP status,
content type (GeoServer answers errors as XML with HTTP 200) and image size,
and decodes and encodes with `createImageBitmap` + `OffscreenCanvas`.
Registered once per page on `globalThis`, as the tile cache's protocol is
(Fast Refresh). These tiles skip the IndexedDB tile cache: a frame lives
10-15 minutes, and that cache is for offline base maps.

**Cost.** MapLibre runs protocol handlers on the main thread. In Node, on real
512×410 images: ~10-15 ms for cloud cover, ~30 ms for cloud tops (first tile,
cold colour cache). A real tile is 608×608, about 1.4× the pixels. So expect a
short burst when a new frame arrives. A worker is the next step if that shows.

**Style** (`buildStyle`, `clouds`): one raster source, 512 px tiles, `maxzoom`
7, `raster-resampling: linear` so MapLibre's own scaling is smooth too,
opacity dimmed at night like the other overlays. Stacked above sea depth and
**under the radar**.

**CSP:** `https://view.eumetsat.int` in `img-src` and `connect-src`, in both
`tauri.conf.json` and `scripts/tauri-dev-config.py` (`csp.test.ts`).

**Not yet:**
- chat control (a tool, or a layer in `setLayerVisibility`; either one means
  refitting the fast-path gate);
- animation of the last frames (the WMS has the whole time series, unlike
  Météo-France);
- the redraw in a Web Worker;
- forecast cloud cover (Open-Meteo `cloud_cover_low/mid/high`) in the weather
  snapshot.

## Sea overlays (OpenSeaMap, EMODnet)

Filters → Map Layers → Sea. Three switches, all off by default: **Seamarks**, **Depth
colours** and **Depth contours**. Phase 0 of `docs/MAP_ENGINES.md`. Plan:
`docs/plans/2026-11-19-sea-overlays.md`.

| Layer | Source | Pane | Notes |
|---|---|---|---|
| Seamarks | OpenSeaMap XYZ tiles `tiles.openseamap.org/seamark/{z}/{x}/{y}.png` | z 345, above the radar | Transparent; tiles are empty below zoom 9, so `minZoom: 9` and no requests below |
| Depth colours | EMODnet Bathymetry WMS, `emodnet:mean_multicolour` | z 320, under everything drawn | Land is transparent (checked: alpha 0), sea opaque |
| Depth contours | same WMS, `emodnet:contours` | same image | White lines and labels, made for the dark map |

- **Frontend only.** Both are keyless image services, so there is no Rust
  command. `lib/sea.ts` holds the URLs, the hosts, the defaults and
  `depthLayers`, which builds the WMS `layers` value from the two depth
  switches. Colours and contours come in **one** request, as 512 px tiles,
  because the server takes about 0.8 s per tile.
- **Styles not used:** `emodnet:mean_atlas_land` and the `atlas_land` style
  also draw land, fully opaque. They are base maps, not overlays.
- **Opacity:** seamarks 90 % by default; depth 35 %, because the colour scale
  runs from red to dark blue. Colours and contours share one slider, since they
  are one image. Opacity is × 0.85 at night.
- **Legend:** a gradient in metres (0–3500 m), from colours sampled from
  EMODnet's own legend (GetLegendGraphic). That image has a light grey box, so
  it is not shown as is. The scale is not linear: most of the colour goes to
  shallow water.
- **Caching:** these layers do not go through the tile cache. They load as
  plain images (CSP `img-src` only, in both CSP files, checked by
  `csp.test.ts`) and rely on the HTTP cache; EMODnet sends `max-age` of 100
  days. Seamarks are OpenStreetMap data, and OSM tiles must not be downloaded
  in bulk anyway.
- **Credits:** OpenSeaMap (ODbL) and EMODnet Bathymetry (CC BY 4.0), on the map
  while a layer is on and in the panel.
- **localStorage keys:** `adsb-show-seamarks`, `adsb-seamark-opacity`,
  `adsb-show-depth-colours`, `adsb-show-depth-contours`, `adsb-depth-opacity`.

### Seamark tooltip

The tiles are images only. The text is in the OpenStreetMap tags behind them
(`seamark:type`, `seamark:name`, `seamark:<type>:category|colour|shape`,
`seamark:light:*`, `seamark:topmark:*`, `seamark:information`), read from the
**Overpass API**.

- **Rust (`seamarks.rs`, `get_seamarks`)**: one Overpass query per 2° × 2° cell
  (`nwr["seamark:type"](bbox); out center tags;`), only `seamark:*` and
  `name` kept, ways and relations at their centre. Cached per cell in
  `<stack data dir>/seamarks/N46W006.json` for 7 days; a failed refresh serves
  the old file. `overpass-api.de` first, then the `overpass.private.coffee`
  mirror (the main server answered 502 when busy). One load at a time
  (`SEAMARK_LOCK`). Measured: a cell takes 20-50 s, mostly fixed overhead,
  hence big cells; the Brittany coast is ~8,000 seamarks, 2.6 MB raw.
- **Only cells under the view, from zoom 9, at most 6**: `SeamarkCells` reports
  `seamarkCellsKey` on `moveend`, and `useSeamarks` asks only when that key
  changes. The request box is derived from the key (`cellsBounds`, inset from
  the edges), so the hook depends on the key alone. A late answer for cells the
  view has left is dropped.
- **Tooltip**: the map picks the nearest seamark within 12 px once per frame
  (`nearestSeamark`, with MapLibre's `project`) and shows it in `MapTooltip`. `describeSeamark` writes a
  title (the name, else the kind) and up to four lines, e.g. *Lateral buoy ·
  starboard · green, conical*, *Light Fl(3) G 12s 5M* (chart abbreviation;
  sector lights give the first and a count), *Topmark cone, point up, green*.
- **Tags are user-edited text**: the tooltip is built with `textContent` only,
  never as HTML.
- **Switch**: Seamarks → *Describe on hover* (`adsb-seamark-hover-info`, on).
  Off means no Overpass requests at all. The panel says whether descriptions are
  loading, how many are loaded, or to zoom in.
- No CSP change: Overpass is called from Rust, not the webview.

**Not yet:** the depth under the cursor (WMS GetFeatureInfo); offline copies
(phase 4).

## Relief (hillshade)

Filters → Map Layers → Relief, off by default (`adsb-show-relief`, `adsb-relief-opacity`,
60 %). The last phase-0 layer in `docs/MAP_ENGINES.md`. Plan:
`docs/plans/2026-11-19-relief.md`.

- **Source:** AWS Terrain Tiles (Terrarium-encoded elevation PNGs, keyless,
  `s3.amazonaws.com/elevation-tiles-prod/terrarium`, to z15), shaded by MapLibre's
  own `hillshade` layer (`buildStyle`). The Rust ground-height lookup reads the same
  tiles.
- **Shadows only**, at the relief opacity: flat ground and lit slopes leave the
  map unchanged, as the Leaflet map's `mix-blend-mode: multiply` over Esri World
  Hillshade did. MapLibre cannot multiply a raster over the base map, so it
  shades the elevation itself; the same source will feed 3D terrain in phase 3.
- Not in the tile cache: HTTP cache only. Caching it would need a `terrarium`
  tile provider.

**Not yet:** offline relief (phase 4); 3D terrain (phase 3).

## Buildings (3D)

Filters → Map Layers → Buildings, off by default (`adsb-show-buildings`,
`adsb-buildings-opacity`, 80 %). Plan: `docs/plans/2026-12-09-map-buildings.md`.

- **Source:** OpenFreeMap's hosted OpenStreetMap vector tiles (OpenMapTiles
  schema, keyless). The style points at the TileJSON
  (`tiles.openfreemap.org/planet`), not at a tile template, because the tile
  paths carry the release date. Constants in `src/lib/buildings.ts`.
- **Layer:** one MapLibre `fill-extrusion` on the `building` source layer,
  last in the style so it stands above every flat overlay. Height is
  `render_height` (6 m when OSM has none, about two thirds of buildings),
  base `render_min_height`. Outlines flagged `hide_3d` are skipped: their
  `building:part` pieces are drawn instead, and drawing both would z-fight.
- **From app zoom 14** (MapLibre 13), where the tiles start carrying buildings.
  Flat footprints at pitch 0; heights appear as the map tilts.
- **Occlusion:** deck.gl is interleaved, so a roof hides an aircraft behind it.
  Ground layers (density, airspaces, METARs) use `depthCompare: "always"` and
  therefore paint over roofs.
- Colour per theme (`BUILDINGS_COLOR`), opacity dimmed at night like the other
  overlays. Not in the tile cache: HTTP cache only. CSP: `connect-src` in both
  files (the worker fetches the TileJSON and the tiles), pinned by `csp.test.ts`.

**Not yet:**
- **Offline.** That needs PMTiles around the airports (phase 4).
- **Terrain.** There is no `style.terrain`, so extrusions stand at sea level (phase 3).
- **Height reference.** Building heights are above ground; ADS-B altitude is pressure altitude, so comparing the two needs QNH and the ground height.

## What's here? and height above ground

Plan: `docs/plans/2026-11-19-what-is-here.md`. The relief and depth layers
are pictures and cannot give a value at a point; the data behind them can.

- **Ground height: Terrarium tiles** (keyless, AWS open data). The height is
  in each pixel's colour, `R*256 + G + B/256 − 32768` m. `terrain.rs` fetches
  the z12 tile under a point once, keeps it on disk for good
  (`<stack data dir>/terrain/`), keeps 16 decoded tiles in memory and
  interpolates between pixel centres. Sea is 0 m in these tiles. Checked:
  Mont Blanc reads 4,780 m.
- **Sea depth: EMODnet's point query** (`depth_sample`), with the min and max
  of the survey cell. Over land it answers a positive height, which is dropped.
- **`what_is_here`** asks both together; either half can fail on its own.
  Right-click → **What's here?** opens a box where the menu was: *Ground
  1,234 m (4,049 ft)*, *Sea depth 22.7 m (22.0–23.2 m)*, both on a coast, or
  *Sea level*.
- **Height AGL** (aircraft details): altitude minus `max(ground, 0)`, so the
  sea surface at sea. It uses the QNH altitude at any height when a station is
  near (true height follows the real pressure, flight level or not), otherwise
  pressure altitude marked *std*. There is no row on the ground.
  `useGroundElevation` asks once per ~200 m cell, at the cell centre, so a
  cruising aircraft costs a lookup in memory, and a new tile download about
  every 45 s.
- No CSP change: Rust makes the requests.

## Center on (bring an object back into view)

Panning and zooming lose the aircraft being watched, and a selection made from
the table or the chat can be off-screen. *Center on* moves the map back to it.
One track is centred on its current position. Several are centred on their
**barycentre at the moment of the action**: a snapshot, not a follow mode.

**Entry points.**

| Where | Acts on |
|-------|---------|
| Crosshair button beside *Center on antenna* (`CenterOnSelectionButton`, `top-11 right-12`) | the selection; greyed out when nothing selected has a position |
| `C` key (`useCenterOnShortcut`) | the selection. Ignored while typing (`isTypingTarget`), with a modifier (Cmd+C is copy), on key repeat and in map-picking mode |
| Track context menu, first item (`TrackContextMenu` `actions`) | the whole selection (*Center on selection (n)*) when the right-clicked track is part of a multiple selection, else that track |
| Aircraft details header, crosshair icon (`onCenterOn`) | that aircraft |
| Chat: `centerMapOn({ target, id? })` | `selection`, `track` (hex or callsign, `trackRefById`), `vessel` (MMSI), `receiver` (source id; omitted = the receiver shown) |
| *Center on antenna* | the receiver, at the fixed default zoom, as before |

**One mechanism for every kind of entity.** `lib/center-on.ts`:

```
EntityRef ──locator──▶ GeoPoint[] ──geoBarycenter──▶ centre
                                  └─symmetricBounds──▶ fit zoom (zoom out only)
```

An `EntityRef` is `track` (by `trackKey`, any section), `vessel` or
`receiver`. `page.tsx` builds the locator (`makeLocator`) from what it holds:
tracks from the map (a hidden track is still found, as its table row has a
menu), ships by `vesselPoint` (live position, else the end of the loaded
track, the rule the AIS tables' fly-to also uses), and receivers. A new kind of
entity (an event of interest, an AIS station) needs one `EntityRef` variant and
one locator; the map only ever receives points. The selection is the selected
tracks **drawn on the map** (the range-line rule, so hidden tracks drop out)
plus the selected ship.

**Camera policy.** The zoom, pitch and bearing are the user's. With several
targets the map zooms **out** just enough to show them all and never zooms in
(`centerPlan`). Two details make that work:

- `geoBarycenter` averages unit vectors, not degrees, so two aircraft either
  side of ±180° are not centred on the far side of the globe.
- `symmetricBounds` is the smallest box **centred on the barycentre** (in Web
  Mercator, as the screen is) that holds every target. `cameraForBounds` centres
  the box it is given, so fitting the targets' own bounding box would put the
  box's middle, not the barycentre, at the centre of the screen.

**The aircraft as drawn, not its ground position.** On a tilted map an aircraft
is drawn at its altitude × `altitudeFactor(pitch, exaggeration)`, above and in
front of its ground position. Centring on the ground point leaves it high on the
screen (at 60° and 5× exaggeration, hundreds of pixels). `groundCenterFor`
(`lib/map-gl/viewport.ts`) returns the ground centre that puts the *drawn*
point mid-screen, using the same projection as deck.gl:

- **Start:** the optical axis. A point at height h on it lies h·tan(pitch)
  before the axis meets the ground, so the centre starts that far beyond the
  aircraft along the bearing.
- **Refine:** Newton steps with a numerical Jacobian remove the residual.
  Starting from the ground point instead, or correcting by the ground offset
  under the residual, diverges. A raised point is nearer the camera than the
  ground, so it moves the "wrong" way as the camera advances.
- **Why not MapLibre's camera `elevation`:** `centerClampedToGround` resets it to
  the ground.

**Agent.** `centerMapOn` is a client tool. `panMapTo` is narrowed to explicit
coordinates and points to `centerMapOn`, so one tool owns each verb (the
`toggleDemoFlights` lesson); `useCopilotTools.test.ts` and the agent's
`test_center_map_tool.py` pin the split. It is mirrored in `tools.py` for
frontend-less runs. It is **not** a fast-path direct tool, whose gate threshold is
fitted to its current tool set (rust/CLAUDE.md → Fast path).

## Focus and Follow (camera modes)

*Center on* moves the map once. Studying one aircraft needs more: keep it in
view, see what is around it and, on a tilted map, look from behind it. Two
**camera modes**, each bound to one aircraft, stay on until stopped
(`lib/camera-mode.ts`, plan `docs/plans/2026-12-12-focus-follow-design.md`).

| Mode | On start | On each position update | Dims the rest |
|------|----------|-------------------------|---------------|
| **Focus on track** | Frames the aircraft, its trail (last 10 min, else last 30 fixes), up to 8 live neighbours within 25 NM and the antenna if within 60 NM (`focusPoints`), between app zoom 7 and 13. Tilted: the bearing turns to the heading, so the camera looks along the track | Moves only when the drawn aircraft enters the outer 15 % of the view (`nearEdge`), re-centring at the current zoom, pitch and bearing | Yes |
| **Follow with camera** | Raises pitch to at least 50° and starts no closer than app zoom 9 (`chaseStart`): wide enough to see the traffic around, not only the aircraft (app 11 was found too close). Bearing = heading | `easeTo` over 500 ms (about the flush interval, linear, so it does not stop between fixes), the drawn aircraft at 62 % of the height (`groundCenterFor` with a target pixel), bearing = heading + the user's offset | No |

The antenna rule is the "unless it contradicts" clause: farther than 60 NM,
framing it would shrink the aircraft and its surroundings, which Focus is for.
"Follow with camera" is never shortened to "Follow": *Follow on OpenSky* is
another feature, and the chat tool's description says so too.

**Add to focus.** While Focus runs, any other aircraft can join it, up to
`FOCUS_MAX_ADDED` = 4 others, from its context menu (*Add to focus*, *Remove
from focus* once added, disabled at the limit), the details panel header
(focus icon with + / −), the `A` key (the selected aircraft, in or out) or the
chat (`setCameraMode` `add` / `remove`). All four read `addFocusState`
(add / remove / full / not applicable). Added
aircraft are drawn at full strength with the focused one, the pill counts
them (*Focus on AFR123 +2*), and any focused aircraft reaching the edge
re-frames on all of them with Center on's rule (current zoom unless they do
not fit). One that leaves the map drops out; the mode goes on. Starting Focus
on another aircraft starts with none added.

**The band's list.** Under Focus the band's text is also a toggle (▾) that
opens the list of the aircraft it holds (`focusMembers`): the focused one
first, tagged *focused*, then those added, each with its altitude. The band
keeps its look; Follow, with one aircraft, has no list. Each row's checkbox is
its place in the **map selection** (a tick is a Ctrl+click), not a state of its
own, so ticking several is the app's ordinary multi-selection, and *Select all*
selects every one. A click on the name goes to that aircraft by selecting it
alone (details panel, highlight). The camera does not move: Focus already keeps
every member in frame, and a Center on would fight its re-framing (and stop
it). × takes an added aircraft out of the focus. `Esc` with the list open closes
the list only: the band catches it on `window` in the capture phase, before the
shortcut hook's bubble-phase listener; the next `Esc` stops Focus. A press
outside the list closes it too.

**One reducer** (`cameraModeReducer`, in `page.tsx` via `useReducer`): `start`,
`toggle` (same mode on the same aircraft stops), `stop`, `userDrag`,
`trackGone`. The page derives a `CameraTarget` (point, heading, name, the focus
frame) from `allMapTracksMap` each flush; the map's effects read it through a
ref. A track that leaves the map ends the mode (render-phase dispatch, no
effect). Changing the selection does not: the mode stays on its aircraft.

**Entry points.**

| Where | Acts on |
|-------|---------|
| Map buttons beside *Center on selection* (`CameraModeButton`, `top-11`, right 86 / 124 px) | the selected aircraft; pressed while that mode runs, stops it |
| `F` / `Shift+F` / `Esc` (`useCameraModeShortcuts`) | as the buttons; Esc only stops, and only when a mode runs. Ignored while typing, with Cmd/Ctrl/Alt, on repeat, in map picking and while the track menu is open |
| Track context menu, after *Center on* (`cameraModeMenuItems`) | that track; reads *Stop focus* / *Stop following* on the aircraft whose mode runs |
| Details panel header, beside the crosshair | the shown aircraft |
| Status pill, top centre (`CameraModePill`) | its × stops |
| Chat: `setCameraMode` (focus / follow / stop, `id` = hex or callsign, none = the selection) | mirrored in `adsb-agent` `tools.py`; not on the fast path |

**The user's hand.** Zoom, tilt and rotate by hand are kept: Follow reads zoom
and pitch from the map at every step, skips a step while a gesture runs
(`zoomstart`/`rotatestart`/`pitchstart` with an `originalEvent`), and a rotate by
hand sets the offset from the heading (`bearingOffset`). A **drag** stops
Follow (MapLibre's `dragstart` fires for a drag-pan by hand only, never for
`easeTo`) but **not Focus**, which ends only when the user asks (Esc, the pill's
×, a Stop button or menu item, the chat): a click on the map that moves a few
pixels is a drag to MapLibre, so tying Focus to drags ended it on ordinary
clicks. While a drag runs Focus does not re-frame; after it, the next position
re-frames if the aircraft is near the edge. *Center on* and *Center on antenna* stop a running mode first, since
the mode would undo them. The starting move gets 800 ms before updates resume.

**Dimming** (`lib/map-gl/focus-dim.ts`). Rather than teach every layer builder
about focus, Focus multiplies the opacity of every *traffic* layer, recognised
by id (dot sets and their legs `history-` / `live-` / `imported-` / `dbHistory-`,
`tracks-`, `aircraft`, `labels-`, `opensky-` except its drawn areas,
`sim-routes`) by `FOCUS_DIM` = 0.05 by default (the *Out of focus* slider, see
Track intensity below), and history, DB history and imported
tracks (dots, legs, lines) by `FOCUS_DIM_HISTORY` = 0.001 (practically hidden), a ratio the slider keeps: they are the densest
layers and none of them is the traffic around the aircraft now. A layer's opacity is a uniform: no buffer is
re-uploaded. The focused aircraft's path, icon and label (and those of the aircraft added
to the focus), and the selected dots, are rebuilt alone on top
(`asFocusOverlay`), renamed `focus-…`. Their position dots come from a second
`DotLayerBuilder` over `focusDotSets` (the dot sets restricted to the focused
keys), renamed `focus-dots-…`: under `focus-` they would collide with the main
builder's `-selected` layers, and the prefix tells the hover code which
builder owns a picked dot.
`FOCUS_PICK_DIMMED` (false) decides who answers the pointer: off, the dimmed
traffic is not pickable (no tooltip, no selection on a faded aircraft) and the
overlay is, the pick code mapping its ids back with `pickedLayerId` (an overlay
dot layer shares its data with the original, so `dots.pick` indexes still hold);
on, the dimmed copy answers and the overlay does not.

### Track intensity (selected / not selected, on focus / out of focus)

Plan: `docs/plans/2026-12-13-track-intensity.md`. Display Layers → *Track
intensity* is a fold of its own, closed by default like the other nested
sections, holding four sliders (`TrackIntensityControls`), stored per mode
(`useTrackIntensity`, localStorage `adsb-track-intensity-<live|analysis>`):

| Slider | Applies to | Default |
|---|---|---|
| Selected / Not selected | the selection and the rest, when something is selected and Focus is not running | 100% / 100% |
| On focus / Out of focus | the focused (and added) aircraft and the rest, while Focus runs | 100% / 26% |

- **Fade only** (the user's choice): 100% is the unfaded look, so contrast comes
  from lowering the other group. Brightening above it would mean scaling colour
  alpha inside every builder and rebuilding buffers while a slider moves.
- **Perceived opacity.** deck.gl draws a layer's opacity as `opacity^(1/2.2)`
  (`layer-uniforms.js`), so raw 0.05 looks like 26%. A slider value `v` becomes
  layer opacity `v^2.2` (`toLayerOpacity`) and reads linearly; 26% is exactly
  today's `FOCUS_DIM`.
- **One mechanism** (`emphasisPlan`, then `MapGlInner`'s `deckLayers` memo).
  Focus, when it runs, takes the focus pair; otherwise a selection takes the
  selection pair; at 100% / 100% or with nothing selected the plan is null and the
  layer list is untouched. With a plan, the paths, aircraft icons and labels of
  the tracks of interest leave the faded copy and are drawn on top at their own
  opacity, so their slider alone sets their look. Layers holding only tracks of
  interest move too: under a selection every `isSelectionLayer` (`<type>-selected`
  dots, `-leg-selected`, `-leg-marker-selected`, `-leg-ground-track`); under Focus
  the selected dots, as before.
- The big dot layers (`<type>-c<n>`, `-hot`) still contain the selected tracks'
  dots, faded underneath the `-selected` layer. Taking them out would rebuild the
  200k-point buffers on every selection change.
- **Faded layers do not write depth** (`depthWriteEnabled: false` once their factor
  is below 1; their own depth test is kept, so the ground still hides them). In 3D
  the dots have altitude: a nearly invisible faded dot nearer the camera wrote
  depth and masked the full-strength dots of interest drawn after it. Unfaded
  layers keep writing depth, so ordinary occlusion is unchanged.
- Under a selection the faded traffic stays pickable (that is how another
  aircraft gets selected) unless faded to 0; under Focus `FOCUS_PICK_DIMMED`
  still decides.
- `FOCUS_DIM` / `FOCUS_DIM_HISTORY` live in `lib/track-intensity.ts` (re-exported
  by `focus-dim.ts`) so the sidebar reads them without importing deck.gl.

## Flight info from the web (adsbdb, hexdb)

Plan: `docs/plans/2026-11-20-flight-info.md`. The receiver hears a hex and a
callsign; where the flight is going, the airline and the airframe come from the
public **adsbdb.com** database (keyless). It is the *scheduled* route for a
callsign, **not a filed flight plan**, which is not public.

- **On demand only.** The details panel shows a **Show Flight Infos** button
  (`FlightInfoSection.tsx`); nothing is sent on selection. `useFlightInfo`
  resets to idle when the selected hex or callsign changes and drops an answer
  for the previous one.
- **Never for simulated aircraft.** Tracks carry no simulated flag, so
  `page.tsx` tests membership in `simulatedTracks` / `agentSimulatedTracks`
  (`isSimulatedTrack`) and the button is disabled with *Not available for
  simulated flights*. The Rust side refuses too: `lookup_for_tool` answers
  `simulated: true` without a request when the hex or callsign is in
  `scenario_tracks`. Unsaved agent trajectories are not in the DB, so the
  frontend check is the one that covers them.
- **One implementation, two callers.** `adsb-data-server/src/flight_info.rs`
  holds the parsing, the cache policy and `lookup_for_tool` (fills the missing
  identifier from the latest recorded flight). The desktop command
  `get_flight_info` and the agent tool `lookupFlightInfo` (dispatched by
  `server.rs`, i.e. the desktop's embedded tool server) both call it.
- **The HTTP fetch is behind the `web-lookup` feature**, which only the desktop
  enables. The core takes the fetch as a closure and is tested without a
  network; the edge recorder builds without reqwest/TLS and its tool server
  answers `lookupFlightInfo` with *not available in this build*.
- **Cache in DuckDB, as authored tables** (`aircraft_info` by hex,
  `flight_routes` by callsign — separate because an airframe outlives a route).
  Authored, so they exist in remote mode too. TTLs: airframe 30 days, route 1
  day, "unknown" (`found = false`, HTTP 404) 1 day. A failed refresh shows the
  old row with `stale` (*offline (cached)*). Cache writes are best-effort: with
  storage released the lookup still answers. Rows are written whole from one
  response, so `INSERT OR REPLACE` cannot wipe a field (cf. the COALESCE rule
  for partial updates).
- **Photo.** `get_aircraft_photo` reads the thumbnail link from the cache (never
  from the frontend), allows only `https` on `airport-data.com`, checks the
  bytes are an image (≤ 2 MB), keeps them in `<stack data dir>/aircraft-photos/`
  and returns a `data:` URL: it works offline and needs no CSP `img-src` change.
  The panel credits *airport-data.com* with a link to the full photo.
- Identifiers are validated (6 hex digits; callsign ≤ 8 letters/digits) before
  they go in a URL path.

### Second source: hexdb.io

Plans: `docs/plans/2026-11-24-hexdb-fallback.md`, `2026-11-24-flight-path.md`.
**hexdb.io** is keyless. Its data is courtesy of PlaneBase/PlanePlotter, Jim
Mason, Steve Hibberd, ip2location and Airport-Data. Each part has its own
source order:

| Part | Asked first | Then, only if the first says "unknown" (404) |
|---|---|---|
| Airframe | adsbdb | hexdb |
| Route | hexdb | adsbdb |

Routes start at hexdb because its routes are richer. They list every stop
(QFA1: YSSY → WSSS → EGLL, where adsbdb has only YSSY → WSSS) and carry an
`updated_at` date. adsbdb's routes can be out of date (QFA9).

- **Only "unknown" moves on.** An error from the first source (timeout, 429,
  5xx) is reported, with the stale cache or as an error. The second source is
  not asked: it is there for coverage, not availability.
- **One loop for both parts.** `ask_in_turn` asks the sources in order. When
  none knows the part, the last "unknown" is stored, tagged with the *last*
  source of the order, which records that every source has said so.
  `fetch_adsbdb` is a plain GET used for every URL, and it names the source in
  its errors (`source_name`).
- **Cache.** Rows carry `provider` (`adsbdb` | `hexdb`), added with `ALTER
  TABLE … ADD COLUMN IF NOT EXISTS`. A known row keeps its TTL. A cached
  "unknown" counts as fresh only if every source has given it. Otherwise the
  next click asks the sources that have not answered yet, at once, and skips
  those whose unknown is under a day old (`sources_to_ask`). An untagged row
  predates hexdb and came from adsbdb alone. An *error* is never cached as
  "unknown".
- **API v2.** `/api/v2/aircraft/{hex}` includes `images.full` /
  `images.thumbnail` and `operator_flag_code`. `/api/v2/routes/{cs}` includes
  `origin`, `destination` and `airports` (all airports in order; the ones in
  between become `stops`), each with its position. A 404 body is `{"error":
  {"code": "..._not_found", ...}}`. adsbdb's `midpoint` is also kept as a
  stop.
- **Airline.** hexdb routes have none. When the route has no airline and the
  callsign starts with the airframe's operator code (`EZY12AB` on an `EZY`
  airframe), the airframe owner is shown as the airline (`borrow_airline`).
  It is derived for each answer and never stored, because the two parts are
  cached separately.
- **What hexdb lacks.** It has no owner country. Airport `country` is an ISO
  code (adsbdb gives a name). Its `region` is a state or province, so `city`
  stays empty.
- **Photo.** Image links are kept only if they are https on `hexdb.io`, which is
  also on the photo loader's allow-list.
- **Credit.** The footer names every source *asked*, whether or not it knew
  anything (`FlightInfo.sources`, `sourceLabel`). The backend builds the list
  from the rows (`sources_behind`), so cached answers get it too. ECC602 is
  routed by adsbdb after a hexdb 404, and its airframe is unknown to both, so
  the footer reads *adsbdb.com + hexdb.io*. The panel shows every stop and "Route data of
  <date>" when the source gives one.

### Flight path on the map

Once "Show Flight Infos" has loaded a route for the selected aircraft, the map
draws it as a dashed amber great-circle line through origin → stops →
destination. Each airport gets a marker with a tooltip (`flightPathLayers`,
`src/lib/map-gl/layers/flight-path.ts`). The path is derived in `page.tsx` from `useFlightInfo`, so it
disappears when the selection changes, because the hook resets.

- **Geometry is pure** (`flightPath` in `lib/flight-info.ts`, tested). It
  makes one leg per pair of placeable airports with `greatCirclePoints` (the
  helper the range lines use), and skips an airport without a position.
- **Antimeridian.** Longitudes are unwrapped along the whole path, so they can
  leave [-180, 180]. Sydney → Los Angeles is then drawn across the Pacific,
  not around the world. The markers use the same unwrapped longitudes as the
  line.
- **Positions for every stop.** A route airport without coordinates is looked
  up through `/api/v2/airports/{icao}` (`place_airport`) and cached in the
  DuckDB `airports` table for 30 days. If that fails, the airport keeps only
  its code and is not drawn. That is not an error.
- It is the scheduled route, not a flown track: thin and dashed, with no
  hit-testing on the line.
- **Show/hide.** Two controls share one setting. One is an eye at the end of
  the route line in the details panel. The other is a map button
  (`FlightPathButton`) placed between the range-line button and the
  light/dark toggle; it moved that toggle and the legends below it down one
  slot (2.25rem). The map button is always there, so routes can be turned
  back on before any is looked up. Both use `flightPathTitle` for their
  tooltip. The choice is kept across restarts
  (`adsb-show-flight-path`, on by default). The eye appears only when the
  route can be drawn (`canDrawRoute`), and hiding it means `page.tsx` passes
  the map no path at all.

## Observability (Prometheus)

Every long-lived service in the stack exposes a Prometheus endpoint. Before
this, the telemetry existed but was trapped: the feed client kept excellent
counters and wrote them to one log line every 10 s; the recorder could report
storage statistics only to whoever `POST`ed to its tool endpoint; the weather
service published a status projection, which is a state, not a time series.
Answering "is the feed flowing, is the recorder growing, did weather get rate
limited overnight" meant reading logs on each host.

| Service | Endpoint | Port |
|---|---|---|
| Feed client | `/metrics` | `[metrics] feed_port` (8790) — its own listener |
| Data server | `/metrics` | `[storage] http_port` (8787) — shared |
| Weather service | `/metrics` | `[weather] http_port` (8789) — shared |
| adsb-agent | `/metrics` | 8000 |
| adsb-simulation-agent | `/metrics` | 8300 |

Only the feed client needed a port of its own; everything else rides a listener
it already had. That is why there is exactly one new config setting.

### The desktop is deliberately not a scrape target

`adsb-data-server`'s `server::router` is embedded by the desktop app for its own
agent tool server, so adding `/metrics` there would have made the Tauri app a
scrape target by accident. It is not one: it is a GUI on a laptop, Prometheus
has no idea when it is running, and its DuckDB file is a *different database*
from the recorder's — so its numbers would silently mix two stores in one graph.

The exclusion is structural rather than conventional. `/metrics` lives on
`router_with_metrics`/`serve_with_metrics`, and the desktop takes both
`adsb-data-server` and `adsb-pulsar-client` with `default-features = false`, so
nothing in that build enables the `metrics` feature at all.
`tests/metrics_http.rs` pins it with a test that fails if `/metrics` ever
appears on the plain router.

If desktop metrics are ever wanted — `bridge.rs` already owns a `Metrics` — the
honest mechanism is Prometheus `file_sd` or a push gateway, not a scrape target
that is down most of the time.

### Identity is one series, not a label on everything

Three kinds of identity, three homes:

1. **Which stack a target belongs to** is a *target label* (`stack`,
   `component`) in `prometheus.yml`. The scraper already knows what it was
   pointed at, and it can be relabelled without redeploying. Baking it into the
   process would create two sources of truth that disagree the first time
   someone runs `STACK=prod` with a copied config.
2. **Identity only the process knows** — `source_id`, version, stage — is one
   always-`1` gauge, `adsb_build_info`, joined at query time:
   `rate(...) * on(instance) group_left(source_id) adsb_build_info`. As a label
   on all ~30 series it would be bytes on every scrape, cardinality in the
   database, and series churn the day a receiver is renamed.
3. **Real dimensions** (`state`, `scope`, `tool`, `outcome`) are labels, but
   only ever bounded sets. Never a hex ident, a callsign, a topic, or an error
   string — `last_error` stays in the status API, which is built for it.

### Three choices worth keeping

**The weather state is a state *set*.** `ServiceState` becomes one series per
variant with exactly one at `1`, not a gauge holding `0..5`. It is
self-describing, it alerts on a name
(`adsb_weather_state{state="rate_limited"} == 1 for 30m`) rather than a magic
number, and inserting a variant cannot silently change what an existing alert
means. The label functions match exhaustively, so a new variant fails to
compile instead of being exported as an old one.

**Recorder statistics are cached, never queried per scrape.** `get_stats` runs
several full-table aggregates under the same lock the ingest path holds, so a
scrape-time query would make Prometheus's cadence — plus every retry, every
human hitting `/metrics`, every second scraper — cost recorded messages. A
15 s refresher feeds the endpoint, and the staleness is *exported*
(`stats_age_seconds`, `stats_query_duration_seconds`) rather than hidden.

**Absent is not zero.** Optional timestamps are omitted when they have no
value. A recorder with no rows has no oldest record; exporting `0` would plot a
row from 1970 and make `time() - oldest` a plausible-looking 56 years.

### Reaching host processes from a container

The services are native processes; Prometheus runs in Docker. It reaches them
through `host.docker.internal`, mapped to `host-gateway` so one target string
works on Docker Desktop and Linux alike.

**Whether that reaches a loopback-bound service depends on the Docker host**,
and the two cases behave differently enough to be worth stating:

- On **Docker Desktop** (macOS, Windows) the name is proxied through to the
  host's `127.0.0.1`, so every service stays on loopback and is still scraped.
  This was measured, not assumed: the recorder and the weather service bind
  `127.0.0.1` only, and both targets report UP.
- On **Linux**, `host-gateway` is a real bridge address that cannot reach host
  loopback, so a target there must bind `0.0.0.0` — or Prometheus must not be
  in a bridge network at all.

Which is why the Pi answer is the better one generally:
`infrastructure/docker-compose.pi.yml` puts Prometheus on the host network,
every target becomes `localhost`, and **nothing has to be opened**. That matters
most for the weather service, whose port also carries an unauthenticated
`PUT /v1/enabled` — opening it to scrape counters would hand the LAN a switch
for the weather layer. The feed (`[metrics].feed_bind`) and the recorder
(`[storage].http_bind`) can each be opened deliberately where that is the right
trade; the weather service is the one where it is not.

### Grafana

`make monitoring` starts Prometheus and Grafana without Pulsar, which now sits
behind a compose profile. Dashboards (`adsb-pipeline`, `adsb-recorder`,
`adsb-weather`, `adsb-agents`) are tracked JSON, mounted read-only with
`allowUiUpdates: false` — an edit made in the UI would otherwise become the
source of truth and vanish on the next restart. Grafana keeps `:3000`, which is
why the Next dev server moved to `:3200`.

## Conclusion

The ADS-B Aircraft Tracker desktop application demonstrates a modern, performant architecture:

- **Tauri v2**: Combines Rust backend efficiency with web frontend flexibility
- **Event-Driven IPC**: Clean separation between frontend and backend
- **Type Safety**: Shared types (Rust ↔ TypeScript) via serde
- **Reusability**: Core library (`adsb-pulsar-client`) shared across CLI and desktop apps; `adsb-data-engine` shared parser + storage tested independently of Tauri
- **Responsive UI**: Real-time updates with minimal latency
- **Cross-Platform**: Single codebase builds for macOS, Windows, Linux
- **Dual History System**: In-memory 6-hour session history (instant, filtered) + DuckDB persistent storage (survives restarts, queryable by bounds/trajectory/summary)
- **Graceful Degradation**: DuckDB is optional — the app runs in real-time-only mode if storage initialization fails
- **Optional AI Assistant**: An AG-UI / CopilotKit chat panel backed by a local LangGraph ReAct agent, with a server/client tool-plane split (read-only DuckDB queries in-loop via a loopback tool server, UI actions forwarded to the frontend) and dual-backend voice input — all fully local and optional

This design prioritizes developer experience (hot reload, TypeScript, TDD), user experience (responsive UI, offline-capable, persistent history), and performance (async I/O, efficient rendering, Arrow IPC query pipeline, OLAP-optimized storage).

---

*Last updated: November 2026 — **Backend tools are agent-owned** (AG-UI conformance): `server_tools.py` defines the nine server-executed tools, the agent always binds them and advertises them as `/info` `capabilities.tools`, and the desktop no longer sends their schemas. This also makes `getTimeDistribution` and `getHourlyHeatmap` reachable, with schemas matching the Rust query types. Previous: **browsing recorded weather**: the map, the
per-aircraft wind rows and the chat agent now describe the weather of the time being
viewed rather than the current model hour — two instants (the browsed window's end for the
map, each aircraft's own `last_seen` for its wind), a two-hop metadata-then-payload fetch
behind an LRU keyed by model hour, pure mode selectors that never fall back to the live
snapshot, and `unsupported_source` narrowed to the live plane so a dump1090-socket session
can still browse hours a daemon recorded. **The "live selections only" restriction on
per-aircraft wind is lifted** — it becomes routing rather than suppression. Previous: **recording weather**: the recorder subscribes to the weather grid as an aux topic on the MQTT connection it already has and stores one row per model hour in a new observed `weather_snapshots` table (metadata lifted out of the payload, plus the payload verbatim), deduped by an anti-join on `(source_id, valid_time_ms)` because the retained message is re-delivered on every ConnAck, deliberately exempt from the retention window, and readable through `getWeatherSnapshots` / `getWeatherSnapshot`; remote views are now created one per table so a client newer than its daemon is not locked out of history entirely, and `preview_table` takes its time column as a parameter. Previous: the **Weather Layer**: `adsb-weather-server` (Open-Meteo winds aloft and MSL pressure on a receiver-centred grid, published as a retained MQTT message and republished per ConnAck), the desktop's aux-topic subscription on the live-feed connection, the rumqttc 10 KiB packet trap, u/v and ln(p) interpolation, wind barbs and per-aircraft wind. Previous: Added a **System Architecture (C4 Model)** view — three Mermaid diagrams drawn to C4 conventions (Level 1 Context, Level 2 Container, Level 3 Component), with C4 palette, element-type and technology annotations, and dashed edges for optional dependencies, plus a component inventory table and trust/process boundaries, refreshed the table of contents to match the document's 27 sections, added `tool_server.rs`/`tool_service.rs` to the backend directory tree and component diagram, documented the `adsb-simulation-agent` A2A service on `:8300`, and normalized `adsb-agent/` paths. Previous: simulation scenarios (scenario builder, descriptions, panel layout, trajectory visibility). Previous: AI Agent & AG-UI integration (CopilotKit chat panel, LangGraph ReAct agent on `:8000`, loopback Tauri tool server on `:8787`, server/client tool-plane split, ambient `useCopilotContext` readables, `useCopilotTools`, voice input via Voxtral / LFM2.5-Audio with auto-send). Previous: status event audit trail, Arrow IPC query pipeline, storage management (release/reclaim/export/swap/import), section-aware track visibility, analysis mode, config persistence, `adsb-data-engine` workspace crate, DB History panel.*


---

## Track Table (DataGrid)

The Live/Analysis track table (`AircraftTable`) renders on a generic, reusable grid,
`src/components/data-grid/DataGrid.tsx`. Plan and measurements:
`docs/plans/2026-12-03-track-table-data-grid.md`, `docs/TABLE_BENCH.md`.

### Why it was rewritten

| Problem | Cause | Now |
|---|---|---|
| The view jumped back to the selected row twice a second | The auto-scroll effect depended on the row list, rebuilt on every 500 ms flush, and scrolled smoothly each time | Scroll once per change of `scrollToKey`, tracked in a ref |
| Scrolling a large list drifted back (20k tracks: 3/3 runs, WebKit and Chromium) | Rows were measured (`measureElement`) against a 32 px estimate; every correction moved the scroll offset | Fixed-height rows; nothing is measured |
| Fragile layout near the bottom | One nested `<table>` per virtual row, aligned by percentage `<colgroup>`s, under a sticky `<thead>` | One scroll container, CSS grid rows, a sticky header inside it, `scrollMargin`/`scrollPaddingStart` = header height |
| Only 7 of 11 columns sortable, no search, no column filters | Hard-coded JSX columns, sort state in `page.tsx` | Column definitions (`GridColumn`), grid-owned sort and filters |

### Layers

```mermaid
flowchart LR
  Page[page.tsx sections, unsorted] --> AT[AircraftTable]
  AT -->|groups, GridColumn list| DG[DataGrid]
  DG --> TT[TanStack Table: column model only]
  DG --> PL[applyPipeline: search, filters, sort]
  PL --> FG[flattenGroups: headers and rows]
  FG --> TV[TanStack Virtual: visible rows]
  TV --> Row[GridRow memo]
```

- **TanStack Table is the column model, not the row engine.** It gets `data: []` with
  `manualSorting`/`manualFiltering`, and supplies headers, sort and filter state,
  column visibility, sizing and resizing. Its row models build a `Row` per track with
  every feature API as an own property, and the sorted model copies each: ~4 µs per row
  per flush, 21 ms at 5k tracks and 87 ms at 20k. `lib/data-grid/pipeline.ts` does the
  same job on plain rows (3 ms at 5k, 9.6 ms at 20k in jsdom).
- **Groups are the sections.** Sorting and filtering run over all rows, then
  `flattenGroups` buckets them back by group in group order, so a sort never mixes
  sections. A group with no rows is left out; a group its filters emptied keeps its
  header with `(shown/total)`. Collapsed rows stay in the shift-click `order`, as before.
- **Rows re-render only when their track changes.** Live tracks are mutated in place by
  `mergePositionInto`, so `React.memo` on the object would show stale data; `GridRow`
  compares `getRowVersion` (`last_seen|message_count|callsign`) instead. The columns
  must therefore be stable across flushes: the per-section key list the multi-select eye
  needs reaches its cell through `SectionKeysContext`, not through the columns.
  The RxTS and history ages (`TimeAgo`) tick from one shared one-second clock
  (`useSyncExternalStore`) without re-rendering their rows.
- **Row handlers read the latest callbacks through a ref** set in a layout effect, so
  they stay stable for the memoized rows.

### Follow mode (`follow`, opt-in)

For rows that stream in (the details panel's Messages table, `follow="top"`), the
grid lets the user either watch or read:

- **At an edge, it follows.** Scrolled to the very top or bottom (`edgeOf`, 2 px
  tolerance), every refresh puts the view back on that edge, so new rows show as they
  arrive. It is edges, not "newest": newest-first sticks at the top, oldest-first at
  the bottom, and the user picks one by scrolling there (or Ctrl/Cmd+Home/End).
- **Anywhere else, it holds.** On scroll it records the first row showing and its
  offset (`anchorAt`). After each refresh, a layout effect sets `scrollTop` so that row
  is at the same place before paint (`restoreScrollTop`). Rows inserted above it no longer push
  the view. If the row is gone (the 5,000 cap, a filter), the view stays put. A
  re-sort keeps the held row in view.
- **Toolbar.** "Live ↑/↓" while stuck. While held, a button "Held · N new ↑/↓" counts
  the keys not present when the hold began (`countNew`) and jumps back to the edge last
  followed.
- The geometry (`rowsGeometry`) is computed on a scroll, a key press or a held
  refresh, never on every refresh. One O(n) pass per flush showed up as a 15% slower
  refresh in the track table's perf test. `overflow-anchor: none` keeps the browser's own scroll
  anchoring out of it. Not for grids using `scrollToKey`, which moves the view itself.
- Pure logic: `lib/data-grid/scroll-follow.ts`.

### Keyboard navigation (every grid)

The scroll container is focusable (`tabIndex=0`) and names the active cell with
`aria-activedescendant`. The active cell is `{groupId, key, colId}`, so it stays on its row
through refreshes and re-sorts. If its row leaves the view, there is no active cell.
Arrows move a cell, PageUp/Down a page, Home/End go to the row's first or last column,
and Ctrl/Cmd+Home/End (or Cmd+↑/↓) go to the first or last row, scrolling fully to
that edge, which sticks a following grid. Group headers are skipped. A click on a cell
makes it active. **Enter and Space act as a row click** (`onRowClick` receives the
keyboard event, so Shift+Enter extends a range like Shift+click). Keys typed into the
filter inputs are left alone. Pure logic: `lib/data-grid/grid-nav.ts` (`moveActive`).

### Persistence (`localStorage`)

| Key | Holds |
|---|---|
| `adsb-track-table-sort` | Sort column and direction (default callsign ascending) |
| `adsb-track-table-columns` | Hidden columns |
| `adsb-track-table-sizes` | Column widths after a resize |
| `adsb-track-table-collapsed` | Collapsed sections |

The DB History flight list uses the same four keys under `adsb-dbhist-flights-` (default sort: last seen, descending, the server's order).

Search and column filters are session state only. Widths are `fr` weights with a px
minimum, so the table still fills its box; icon columns (`fixed`) are px.

### Reusing it

`DataGrid<T>` takes `groups` (one group is fine), `columns: GridColumn<T>[]` (`value`
for sort/filter/search, `cell` for display, `filter: "text" | "range" | "select"`, `searchable`,
`fixed`, `defaultHidden`), `getRowKey`, and optionally `getRowVersion` (only for in-place mutation),
`rowClassName`, `selectedKeys`, `scrollToKey`, `onRowClick`, `onRowContextMenu`,
`renderGroupExtra`, `onVisibleKeysChange` (the filtered keys in display order), a `storageKey` prefix and `showGroupHeaders` (off for a single-group
list whose container already names it; a remembered collapse is then ignored, since
nothing could reopen it).

A `"select"` filter needs `filterOptions` (`{ value, label, title? }`, in display order,
`value` compared with the column's `value`). It is a button summarising the choice
("all", "none", one label, "n of m") that opens a checklist over the rows. **Ticked =
shown**, and every choice starts ticked. *All*, *None* and *Invert selection* act on every
choice; *All* is always offered, as the way back. Every choice ticked is sent as
`undefined`, which removes the filter, so rows whose value is missing or outside the
options show too. Any other selection keeps only its values, and an empty one keeps
nothing (`inSelection` in `lib/data-grid/filter-fns.ts`). The Messages
table's Type column offers MSG1 to MSG8 this way, labelled from `MESSAGE_TYPES`.

| Consumer | Groups | Row click | Columns |
|---|---|---|---|
| Track table (`AircraftTable`) | Live / History / DB History / Imported / OpenSky | select (shift/cmd ranges) | `aircraft-table/columns.tsx` |
| DB History flight list (`DBHistoryContent`) | one, headers hidden | load the trajectory | `db-history/flightColumns.tsx` |
| Receiver location history (`ReceiverHistoryTable`, Settings) | one, headers hidden | none; Correct edits inline in the cells | `receiver-history/periodColumns.tsx` |

An inline editor is a column `cell` that renders inputs for the row being edited; the
edit state lives in the owner and the columns are rebuilt from it. Rows keep their keys,
so a focused input survives the rebuild. Persisted under `adsb-receiver-history-`.

Not migrated yet: the chat summary tables.

### Performance tests

`src/components/__tests__/AircraftTable.perf.test.tsx` asserts ratios and counts, never
millisecond budgets: rendered rows bounded and equal at 200 / 2k / 20k; a refresh at 5k
faster than the old table measured interleaved (≥ 1.25×, measured ~1.47×); 2k→20k
refresh growth ≤ 13× (O(N log N)); one changed track re-renders one row; search linear.
The old table and its page-level sort are kept, test- and bench-only, in
`src/test/reference/`. Real-browser numbers: `npm run bench:table` (`bench/table.mjs`,
page `src/bench/TableBench.tsx`), findings in `docs/TABLE_BENCH.md`.

## Load Testing

How to test the desktop under 2000 aircraft, and what it measures: the guide is
`docs/LOAD_TEST.md` at the repo root (`adsb-feed/`); the plan is
`docs/plans/2026-12-03-load-scenario-2000-aircraft.md`.

### Why through the real path

The two existing simulators, demo flights and agent scenarios, inject tracks
straight into React state. That measures rendering and nothing else: no ingest,
no 500 ms flush, no DuckDB write, no 0.7 MB `adsb:message` payload to parse. A
load test of the UI has to include them, because at 2000 aircraft they are
where time goes. So the generator, `rust/adsb-load-sim`, impersonates dump1090,
and everything downstream is the production code.

### Pieces

| Piece | Where | Role |
|---|---|---|
| Generator | `rust/adsb-load-sim` | Seeded fleet, dump1090-like per-type rates, profiles steady/ramp/churn/cluster; logs lines/s and `blocked_ms` with a timestamp every second |
| Stack | `scripts/stack.sh` `start_mock`, `load-config`; `make *-load` | `mock_kind = "load"` picks the generator; the load stack has ports +10000 and stage `load`; its desktop is forced onto MQTT and opens with the overlay |
| Flush stats | `IngestStats` in `adsb-data-engine/src/ingest.rs` | Lagged lines (previously a log line only), and per-stage flush time: positions persist, raw persist, sink. Window max reset on each 1 s read |
| Payload size | `src-tauri/src/emit_payload.rs` | The batch is encoded **once** to a `RawValue`; its length is the size, and Tauri emits it verbatim. Measuring by serializing twice would have doubled the hottest emit's cost |
| Recorder | `src/lib/perf/perf-recorder.ts` | Frame gaps, batch merge, event-to-paint, `<Profiler>` commits. A module singleton, no-op unless enabled |
| Overlay | `src/components/PerfOverlay.tsx` | Shows a 5 s window and appends it to `perf.jsonl` via `record_perf_sample` |
| Report | `scripts/load-report.py`, `make load-report` | Joins generator and perf samples on time; one row per aircraft count; first failing row = knee |

### Decisions

- **Long tasks come from rAF gaps**: WKWebView implements no
  `PerformanceObserver("longtask")`.
- **Event-to-paint closes on the first frame after the batch *and* a commit.**
  React renders a Tauri-listener update in a later task, so the first frame
  after arrival can still show the old state. Closing on it would under-report.
- **The overlay reads the track Maps through refs once per window.** A
  subscription would re-render the overlay on every flush and add to the cost it
  measures.
- **The recorder is a module singleton**, not a context: the probes sit in the
  tracking context, in `page.tsx`'s Profilers and in the overlay, and a context
  provider would re-render what it measures.
- **`perf.jsonl` goes to `.run/<stack>/logs/`** through `ADSB_PERF_LOG`, so the
  report finds it beside the generator's log without knowing the platform's
  app-data path. Unset, it goes to the stack's app-data dir.
- **Fixes are out of scope.** The suspects found by reading the code are listed
  in `docs/LOAD_TEST.md`, to be confirmed by a run and approved one by one.

## Message Rate History & Statistics

Hovering the status bar's rates (hits/s, msgs/s, pos/s, osky/s) opens a
popover. Plan: `docs/plans/2026-12-04-message-rate-history.md`.

The user picks one of **two sources explicitly**, with a segmented control. The
source never changes because of the selected range.

| Source | Ranges | What it shows | Where it comes from |
|---|---|---|---|
| Session (memory), default | 1 min, 5 min, 15 min, 1 h | A line per series. hits and msgs are on the left axis, pos and osky on the right | `useRateHistory`, one sample per `adsb:metrics` tick, held in memory (3,600 samples) |
| DB history | 6 h, 24 h, 7 d | A table of mean, σ, P50, P95, max and uptime per stream; a P5–P95 band over time with mean and median; a histogram of the rates | `get_rate_stats` (`adsb-data-engine/src/storage/rate_stats.rs`) |

The same statistics are also in **DB History → Message Rates**, a section
at the same level as Analytics and directly below it. There they cover the
range that was **loaded** rather than the popover's 6 h / 24 h / 7 d, and the
range is queried once, not refreshed. The section is closed by default and
sends no query until it is opened and a range is loaded
(`useDbRateStats(open && loaded, loadedRange)`): a preset click or an edited
input only previews, and never re-queries the rates.
The hook keys its effect on the two numbers, never on the object: an inline
`{ startMs, endMs }` is a new object on every render, and keying on it
re-queried in a loop until the test worker ran out of memory.

Source and ranges are kept in `localStorage`: `adsb-rate-history-source` and
`adsb-rate-history-range-{session,db}`. DB history is disabled, with a
reason in its tooltip, unless storage is `available`. Its queries run only
while it is chosen **and** the popover is open, and refresh every 60 s.

### Session samples are true 1 s rates

`useRateHistory` subscribes to `adsb:metrics` itself and divides each
counter's change by the elapsed time between two ticks. The status bar's
figures are averaged over a window (`adsb-metrics-window-secs`). Charting
those would draw a smoothed copy of the curve, and the result could not be
compared with the per-second DB statistics.

When the feed stops (elapsed drops to 0) or restarts (elapsed goes back), the
hook inserts a **gap** sample that breaks the line instead of joining it
across the outage. `downsample` (at most 300 points drawn) turns any bucket
that contains a gap into a gap, so the break stays visible on the 1 h view.

The hook is called in `page.tsx`, so history keeps filling while the popover
is closed. `useTauriEvent` keeps the handler from the first render forever, so
the OpenSky rate reaches it through a ref.

### What the DB statistics mean

The three choices below are stated in the panel's own footnote:

- **Zeros included.** Counts are zero-filled with `range()` before
  aggregating. If only seconds that have rows were counted, a quiet receiver
  would show an inflated mean and every percentile would sit above zero.
- **Offline excluded, at the connection monitor's threshold.** A run of
  zero seconds at least as long as the "connection lost" threshold of the
  connection indicator means the feed was down, or REC was off; it is not
  quiet traffic. That threshold is `LivenessPolicy::lost_after` (see the
  Status Event Audit Trail): `socket_read_timeout_secs + 30` for a socket
  (105 s by default) and `3 × heartbeat_timeout_secs` for MQTT (270 s by
  default). The `get_rate_stats` Tauri command fills it into
  `RateStatsQuery.offline_gap_ms` from the desktop's config
  (`with_connection_lost_gap`), so the statistics and the indicator agree on
  what an outage is. The value applied comes back as `RateStats.offline_gap_ms`
  and is printed in the panel's note. `RATE_OFFLINE_GAP_MS` (60 s) is only the
  fallback for callers that have no connection monitor, such as the agent's
  tools and the data server's API. Those seconds leave the statistics and appear as
  `offline_seconds`, which the table shows as "up" %. The runs are found as
  islands: a running count of non-zero units puts each zero run in its own
  group. A range with no events at all is reported as entirely offline, not
  as one long stretch of zeros.
- **Resolution.** `raw_messages` and `positions` are counted per second.
  `opensky_states` is counted per minute, by `fetched_ms`: polls arrive 20 to
  60 s apart, so a per-second rate would be bursts separated by zeros. Its
  threshold is rounded up to whole minutes and never less than 3 minutes, so
  one or two empty minutes between polls are not an outage.

Coverage limits:

- msgs in DB mode come from `raw_messages`, which only fills while REC is on.
- hits are never stored, so they exist only in session mode.

The zero-filled series is built once into a temporary table
(`rate_stats_active`) and then read three times: summary, buckets and
histogram. With a CTE it was rebuilt for each of the three reads, and the
7-day range took 1.8 s; the temp table brings it to 0.78 s (debug build, one
event per second, measured by the ignored `seven_day_range_timing` test).
Temp tables live in the connection's own schema, so this also works in remote
(Quack) mode. The storage lock is held for the whole call, so the fixed table
name cannot collide.

Histogram bins span [0, P99] (24 by default), and the last bin also takes
everything above P99. A bin is never narrower than one event per unit: counts
are whole numbers, so a finer bin would only add empty bars.

---

## SQL Workbook

Free-form SQL on the history database, in a **SQL** panel: tabs, one DuckDB
session each, with asynchronous jobs, a result preview, exports, history and
saved queries. Plans: `docs/plans/2026-12-05-sql-workbook.md` (this lot) and
`docs/plans/2026-12-06-sql-detached-jobs.md` (detached mode, not built).

The guiding rule is **run where the data lives**. In embedded mode a session
runs on this computer. In remote mode its queries are pushed to the recorder,
and only results travel.

| Layer | Where | Role |
|---|---|---|
| Engine | `adsb-data-engine/src/workbook/` (`guard`, `session`, `manager`, `export`) | Sessions, the guard, jobs, exports. No Tauri, so the agent can reuse it |
| Recorder | `adsb-data-engine/src/share.rs` (`ShareLimits`, `Reaper`) | Limits on what clients run over Quack |
| Tauri | `src-tauri/src/sql_workbook.rs`, `commands.rs` (`sql_*`) | `WorkbookSlot`, commands, events, teardown |
| Front | `src/lib/sql-workbook/`, `src/hooks/useSqlWorkbook.ts`, `useSqlLibrary.ts`, `src/components/sql-workbook/` | Statements, Arrow decoding, completion, panel |

### Sessions

| | Embedded | Remote |
|---|---|---|
| Connection | `StorageHandle::clone_connection_sync` (`try_clone`): same instance as ingestion | Its **own in-memory instance** (`memory_limit` 1 GB), `ATTACH` the recorder as `edge`, then `USE edge` |
| Where a query runs | here | On the recorder when it reads only `edge` tables (DuckDB 2.0 remote pushdown, joins included); here with **Local**, which sets `disabled_optimizers = 'remote_pushdown'` for that job (one remote table only) |
| TEMP tables, SET | per session | per session, **on the desktop**. A TEMP table joined to two remote tables fails ("Multiple streaming scans"); the error says to materialise the remote part first |
| Preview | first 10,000 rows (N + 1 read, no COUNT) | the same, with the query wrapped in `LIMIT N + 1` so the limit is pushed and the recorder sends no more |

Each tab has its own session, up to **four** (`TooManySessions`). TEMP tables
and settings survive between queries. Tabs, their text and their Server/Local
choice are kept in `localStorage` (`adsb-sql-tabs`). Sessions are not: after a
restart, a tab that had run something shows that its TEMP tables and settings
are gone.

### The guard

One statement per job, checked **on the desktop** before it is queued
(`workbook/guard.rs`). Accepted:
- queries, recognised as such by DuckDB itself (`json_serialize_sql`);
- `EXPLAIN [ANALYZE]`, `DESCRIBE`, `SHOW`, `SUMMARIZE`;
- `CREATE [OR REPLACE] TEMP TABLE|VIEW` with an unqualified name;
- read-only `PRAGMA`s, rewritten to their table function;
- `SET` / `RESET` of per-connection settings, to a literal value.

Every function call in the query tree is then checked against a blacklist
(`quack_*`, `query`, `write_*`, checkpoints…).

**The guard is not a security boundary.** A Quack token grants read *and*
write on every table of the recorder (Quack's authorization hook is a SQL
macro, which cannot run DML), and anything holding the token can bypass the
desktop. The guard keeps the SQL tab from writing by accident.

### Jobs

Each session runs its jobs on **one OS thread**, in submission order. A job is
`queued`, `running`, then `succeeded`, `failed`, `cancelled` or `timed_out`,
timed as `queue_ms` and `exec_ms`. Every change is an `adsb:sql-job` event.
A session keeps its last five finished jobs and their previews.

- **Stop and timeout** (5 min by default, a per-job watchdog) interrupt the
  connection. In remote mode they also send `quack_cancel`: the interrupt
  alone does not reach a query running on the recorder.
- **`quack_cancel` is a network call, never made under the job table's
  lock.** It is sent by a stopping thread, under the control connection's
  lock. The session's thread takes that lock before starting a job, so a
  late cancel cannot reach the next job.
- A job "runs" while the session's thread executes it, not while its state
  says so (`Shared::current`). A job given up on keeps being cancelled until
  the thread lets go of it.

### Exports

CSV, Parquet, Arrow IPC (file format) and Avro (deflate). Every format and
both modes take **one path**: the query is streamed with `stream_arrow` and
written by Rust writers. `COPY … TO` cannot export a join of remote tables.

An export is a job like any other: queued, timed, cancellable, guarded. It
writes all rows, not the preview, to `<path>.partial`, renamed once complete:
a cancelled, failed or killed export never leaves a truncated file under the
chosen name. The destination comes from the save dialog. Rust writes it, so
the webview needs no file-system permission.

### History and saved queries

`sql_query_history` (one row per finished job, written from the job event)
and `sql_saved_queries` are **authored** tables, local even in remote mode,
like scenarios and events. The History and Saved panes put a query in the
editor; nothing runs until Run.

### Tauri

- `WorkbookSlot` (`AppState.workbook`) starts the `WorkbookManager` on the
  first `sql_open_session`. It picks embedded or remote from the storage
  mode, and history always goes to the local file.
- Commands: `sql_open_session`, `sql_close_session`, `sql_list_sessions`,
  `sql_submit`, `sql_cancel`, `sql_job`, `sql_jobs`, `sql_job_result_arrow`
  (an Arrow IPC `Response`), `sql_export`, `sql_schema` (completion, answered
  while a job runs), `sql_history*`, `sql_saved_*`.
- **Teardown before the database closes.** Embedded sessions hold clones of
  the storage connection. So `release_storage`, `swap_database` and
  `set_storage_mode` shut the workbook down **under the storage write lock**,
  and emit `adsb:sql-sessions-reset`: every tab reopens with a notice.
  `StorageHandle::holders()` pins that nothing but the app holds the database
  afterwards (DuckDB lets one process open a file twice, so "it reopened"
  would prove nothing).
- **On exit** (`RunEvent::Exit`) the app shuts the workbook down too. That
  cancels its remote queries on the recorder; otherwise they would run on
  after the app is gone.

### Frontend

- **Placement.** Docked on the right, floating, or as a **SQL tab beside
  Live and Analysis**. The tab shows the workbook in the table's place, with
  the editor beside the result (`layout="side"`), and leaves the map's mode
  alone (`adsb-sql-dock`, `adsb-sql-tab-selected`).
  - The hooks live in `page.tsx`, so sessions outlive a closed or moved panel.
  - Sessions open the first time the panel is shown.
- **Editor**: CodeMirror 6. Cmd/Ctrl+Enter runs the selection or the
  statement under the cursor (`statementAt`, a lexer that mirrors the guard's
  rules for quotes, comments and dollar quoting). Completion comes from the
  session's `duckdb_columns()`.
- **Result**: the shared `DataGrid` in `columnWidths="scroll"` mode.
  - Columns are sized from their header and first 200 values, and keep that
    width, so a wide result scrolls sideways.
  - Double-click a cell, or use its ⤢ button, to read the whole value. Line
    breaks are kept (EXPLAIN plans) and nested values are indented.
- **Arrow decoding** (`result.ts`), pinned by a fixture written by a real
  session. Read naively, apache-arrow shows three DuckDB types wrong:

  | DuckDB | apache-arrow gives | Shown |
  |---|---|---|
  | DECIMAL(p,s) | the unscaled digits | 12.345, not 12345 |
  | INTERVAL | four raw int32 | `1 month 2 days 01:30:00` |
  | TIME | bigint µs | `12:34:56` |

  BIGINT and HUGEINT stay exact (bigint, never rounded through a number).
- **A page reload leaks no session.** Sessions live in the Rust process, which
  outlives a reload of the webview, while the page forgets them. Before its
  first open, each page load closes every existing session, once. The promise
  is kept on `globalThis`, which Fast Refresh keeps and a reload replaces.

### When one end dies

Measured on DuckDB 2.0.1 with real processes
(`adsb-data-engine/examples/workbook_kill_probe.rs`). Each finding below has a
test, through a TCP relay that can freeze or "restart"
(`tests/workbook_remote.rs`).

| Event | Measured | Handling |
|---|---|---|
| Desktop killed, or quit while a query runs | The recorder **runs the query to its end**: still at 100% CPU after 390 s. Neither the 300 s idle timeout nor the 60 s heartbeat lease (even with `quack_enable_reconnects`) stops it | A clean quit cancels (`RunEvent::Exit`). For the rest, the recorder's **reaper** cancels any query older than `share_max_query_seconds` (600 in the templates) |
| Recorder killed | The job fails in 0.3 s ("Could not connect") | The session is **lost** (`JobInfo.session_lost`). The tab closes it and opens a new one, keeping its jobs to read |
| Recorder restarted | Every later query fails with "Invalid connection id" | Same: lost, reopened |
| Recorder frozen (or link dropped; no FIN) | The job stays `running` past its timeout, and `quack_cancel` never answers. It used to hold the job table's lock, which hung `job()`, `submit()` and `close()`: a database release would have hung under the storage write lock | The cancel is off the lock. `close()` waits `CLOSE_GRACE` (3 s), then gives up on the job ("the server did not answer"). A stop unanswered after `STOP_GRACE` (5 s) loses the session |

How the reaper cancels: `quack_cancel(catalog, connection_id)` is a client
function. So the recorder attaches **itself** as a client and cancels other
clients' queries through that catalog. It reads ages from
`quack_active_connections().query_started_at`, which is UTC. The reaper is
stopped before `quack_stop`, as any client must be. A query the recorder
cancelled reaches the desktop as "Interrupted: query was cancelled", followed
by an explanation that names the limit.

A detached mode is **not** possible on Quack alone. A new process with the
same `client_id` cannot fetch a result computed after the first one died
(measured: it recomputes). See the detached-jobs plan.

### Limits on the recorder

`ShareLimits`, applied when sharing starts (`rust/docs/DEPLOYMENT.md` →
Limits for what clients run): `memory_limit` (384 MB, under the unit's
`MemoryMax`), `quack_server_stream_buffer_bytes` (32 MiB), the connection cap
(left unset: it counts TCP connections, about one per CPU thread of each
desktop) and `share_max_query_seconds`.

A limit that cannot be applied leaves the database **unshared**, while
recording goes on.

**Known upstream issue, not reported:** a Quack server that has served a
pushed-down `list()` or `string_agg()` leaks allocations when it closes. The
debug build aborts on it, so tests against a Quack server avoid those
aggregates.

### Not in this lot

- **Detached jobs**: see the plan.
- **A2UI**: the agent generating result views. The engine API is built for
  it: jobs addressed by id, with a typed schema apart from the rows.
- **A read-only token** for clients: it needs a Quack authorization hook
  able to restrict DML.


## AIS Ships

A second RTL-SDR on 162 MHz receives maritime AIS. The chain mirrors the ADS-B
one: **decoder → `ais-connector` → MQTT → recorder → DuckDB → desktop**. Setup
and operation: `docs/AIS.md` (repo root of `adsb-feed`). Plans:
`docs/plans/2026-12-11-ais-reception-prototype.md`, then
`docs/plans/2026-12-11-ais-all-message-types.md` (every type, 1 to 27).

### Decisions

- **Raw NMEA on the bus, decoded at the edges that use it.** The connector
  checks checksums and forwards lines, like the feed client forwards SBS-1. The
  recorder and the desktop decode with one decoder,
  `adsb-data-engine::ais_parser`, so a decoding fix lands everywhere at once and
  the bus keeps the original sentences.
- **Multi-sentence messages are reassembled per receiver.** `AisAssembler` keys
  fragments by (receiver, channel, sequence id) and drops partials after 5 s.
  Two receivers hearing the same ship cannot splice each other's halves.
- **Separate tabs, not a new `ActiveMode`.** Live AIS and Analysis AIS are built
  like the SQL tab: an `aisTabs` prop on `ModeTabs` and an `aisTab` state in
  `page.tsx`. `ActiveMode` drives aircraft filters, `isLive` and the views in
  many places; widening it would have touched all of them for objects that
  share none of that logic. Selecting an aircraft tab clears `aisTab`, and the
  SQL tab wins if both claim the bottom area.
- **AIS has its own tables.** `ais_positions` (one row per report),
  `ais_vessels` (one row per MMSI), `ais_stations` (base stations and aids
  to navigation, one row per MMSI) and `ais_messages` (text, binary and
  link-management messages, a time series) are observed tables, listed in
  `OBSERVED_TABLES`, so remote mode reads them over Quack unchanged. Nothing
  enters `positions`, which stays "aircraft my antenna heard".
- **Every type is decoded; the decoder stays home made.** Neither public
  crate covers 1 to 27 (`nmea-parser` 0.11 lacks 6/7/8, `ais` 0.12 lacks
  22/23/25/26) or keys fragments per receiver. `nmea-parser` is a
  dev-dependency of the engine only, a test oracle: `tests/ais_oracle.rs`
  fuzzes 300 messages per type through both and compares the shared fields.
  Its known offset bugs (type 27 speed/course, 25/26 application id, type 21
  off position) are listed there and the spec decides.
- **Binary messages stop at the envelope.** Addressing and DAC/FI are
  columns; the payload is kept as hex. Decoding application payloads (IMO
  289...) is a separate piece of work per application.
- **Type 27 has no class.** `AisPosition.class` is an `Option`, None for a
  long-range report, so `ais_positions.vessel_class` is nullable and every
  consumer keeps the last *known* class: the COALESCE upsert of `ais_vessels`,
  `VesselBook::apply_position`, and `groupAisTracks` (the last non-null row's
  class, else the vessel's). "The last row's class" is the latest-row-wins
  trap the history callsign hit.
- **Migrating old files: DuckDB cannot ALTER a table that has indexes**
  ("Cannot alter entry ... entries that depend on it"). An unconditional
  `ALTER ... DROP NOT NULL` in the schema SQL would have failed on the second
  open of every existing database. `storage::ais::migrate_ais_positions`
  checks `information_schema` once and, only when the old shape is found,
  drops the indexes, alters, and rebuilds them in one transaction.
- **Two filter lists, not one.** `connector_drop_types` keeps a type off the
  bus for everyone (`ais-connector`'s `TypeGate`, which does not decode: the
  type is the first payload character of fragment 1, and later fragments are
  followed by channel and sequence id). `ignore_types` keeps it on the bus but
  out of storage and the picture (`AisTypeFilter`, shared by the recorder and
  the desktop). Both refuse a type outside 1 to 27; `render-config.py` checks
  before anything starts.
- **`ais_vessels` is a COALESCE upsert.** Type 24A carries only the name, 24B
  only the type, call sign and dimensions, type 5 everything. An unconditional
  update would erase what the other part gave (the full-row-update trap noted
  for scenarios). `first_seen_ms` / `last_seen_ms` take LEAST / GREATEST.
- **The connector is a second MQTT identity.** Its client id is
  `<source_id>-ais` and its availability topic is
  `ais/connector/<id>/availability`. With the feed's id the two would evict
  each other; on the receiver's availability topic an AIS crash would mark the
  ADS-B receiver offline.

### Topics

`Config::ais_topic` (Rust) and `ais_topic()` (`render-config.py`):
`adsb/<stage>/sbs/raw` → `adsb/<stage>/ais/raw`, else `<topic>/ais`. Lines go
to that topic, or to `<topic>/<source_id>` with `per_receiver_topic`. Every
subscriber listens on both: `MqttSource::with_aux_stream` for the exact topic
and `with_keyed_aux_stream` for `<topic>/+`, which delivers **every** payload
with its last topic level as the receiver. The older `with_keyed_aux` is
latest-wins per key, right for retained state and wrong for a line stream.

### Recorder

`adsb_data_server::ais::AisStreams` decodes into an `AisBatcher` and flushes
once a second: positions and messages through the Appender, vessels and
stations through one upsert per batch each (merged first, `merge_vessel_rows`,
`merge_station_rows`). Per-row statements would repeat the per-row cost
measured on `flights` bookkeeping. SAR aircraft (type 9) go to positions and
vessels with class `SAR`; base stations and aids to `ais_stations`; text,
binary and control messages to `ais_messages`, with the decoded message as
`details_json`. `AisCounters` counts every message by type, plus filtered
(`ais_ignore_types`) and rejected, logged every 5 minutes and exported on
`/metrics`. `record_ais` (default true)
turns it off. An embedded desktop records the same way, gated like OpenSky
(`ADSB_AIS_RECORD`).

### Desktop

```mermaid
flowchart LR
  MQTT[MQTT ais/raw and ais/raw/+] --> SRC[MqttSource aux streams]
  SRC --> BOOK[VesselBook in ais.rs]
  BOOK -->|adsb:ais every 1 s, changed vessels only| HOOK[useAisVessels]
  BOOK -->|get_ais_vessels on mount| HOOK
  BOOK -->|adsb:ais-stations, adsb:ais-messages| HOOK2[useAisStations]
  BOOK -->|get_ais_stats while Types is open| STATS[useAisStats]
  HOOK --> LIVE[Live AIS tab: Ships, Stations, Messages, Types]
  HOOK2 --> LIVE
  STATS --> LIVE
  HOOK --> SHIPS[ships layer]
  HOOK2 --> STL[ais-stations layer]
  DB[ais_positions, ais_vessels] -->|query_ais_tracks_history| AN[Analysis AIS tab]
  DB2[ais_messages] -->|query_ais_messages_history| AN
  AN --> TRK[ship-tracks layer]
```

- **Everything else the book holds.** SAR aircraft are vessels with class
  `SAR` and `altitude_m`. Base stations and aids go to a station map with its
  own dirty set and the same 30-minute prune, sent as `adsb:ais-stations`.
  Text, binary and control messages go to a ring of the last 500, and only the
  ones added since the last tick are sent, as `adsb:ais-messages`. Counts per
  type, filtered and rejected are served by `get_ais_stats`, which
  `useAisStats` polls every 2 s only while the Types view is open.
  `ADSB_AIS_IGNORE_TYPES` (from `[ais] ignore_types`) leaves types out of the
  picture and of embedded recording; a bad list is logged and ignored rather
  than stopping the desktop.
- **`useAisStations` is a sibling of `useAisVessels`**, not an extension: one
  concern per hook. Its message seed is the backend's ring, which already holds
  any batch that arrived first, so only messages newer than the seed's last are
  kept from before it.
- **Stations layer** (`lib/map-gl/layers/ais-stations.ts`): an `IconLayer`
  with a square for a base station and a diamond for an aid, hollow when
  virtual. An aid is coloured by IALA family (`aidTypeFamily`: cardinal,
  port, starboard, isolated danger, safe water, special, light), red when it
  reports itself off position. Drawn under the ships, named by the ship-name
  switch. Filters → Sea: *AIS stations* and *Aids to navigation*, each drawn
  while Live AIS is open or with its switch on, like ships.
- **SAR aircraft** (`ships.ts`): a third atlas cell, an aircraft glyph turned
  to its course, yellow on both themes, labelled `name or SAR mmsi · 303 m`.
  On the tilted map ships become 3D hulls, but SAR aircraft stay icons in
  their own `ais-ships-sar` layer, so they are still picked as ships.

- `src-tauri/src/ais.rs::VesselBook` keeps the latest picture per MMSI:
  position and movement from position reports, merged with whatever static
  data has arrived. A report without a fix keeps the last known position.
  It remembers which vessels changed, so each batch carries only those.
  Vessels unheard for 30 minutes are pruned (an anchored Class B reports
  every 3 minutes, so a few missed reports do not drop it).
- The book lives in `AppState` and outlives a feed restart, like the weather
  and OpenSky state. `get_ais_vessels` serves it whole, and `useAisVessels`
  merges that seed only where it is newer than a batch already received.
- **Ships layer** (`lib/map-gl/layers/ships.ts`): an `IconLayer` hull, rotated
  by `screenHeading` (true heading, else course over ground), or a round marker
  for a ship at anchor, moored, below 0.5 kn or with no direction. Colour by
  ship-type category. A position older than 10 minutes fades. Ages are measured
  against the page's 5 s AIS clock passed as a prop: a `Date.now()` in the map's
  memo is a read the React Compiler cannot see.
- **Tilted map (3D view)**: ships become lit 3D models lying on the water
  (`lib/map-gl/layers/ship-models.ts`, one extruded `SolidPolygonLayer`): a
  pointed hull at its freeboard, and a taller, lighter superstructure where
  that kind of ship carries it (bridge aft on cargo ships and tankers, a long
  deckhouse on passenger ships, a cabin amidships on small craft). The model
  is turned to the true heading in lon/lat, with no screen rotation. It uses
  the real length and beam when known, scaled up so it is never smaller than
  the class's icon size (`SHIP_SIZE`), so Class A and Class B stay apart at any
  zoom. A ship with no heading or course is a low round puck.
- **Sails** (ship type 36, tilted map only; Filters → Sea → *Sails (3D)*, on
  by default, `adsb-show-ship-sails`; off leaves a bare hull): a mast in the extruded parts and
  two triangular sails, a mainsail and a jib, which an extruded footprint
  cannot make. They are one mesh (`SAIL_MESH`, a unit-length ship) drawn by
  `SimpleMeshLayer` (`@deck.gl/mesh-layers`, a direct dependency pinned with
  the other deck.gl packages), turned per ship with yaw `-heading` (deck.gl's
  yaw is counter-clockwise from east) and scaled by the model's length, so
  the rig follows the hull's size rules. Masthead at 1.25 hull lengths.
- **Name labels** (Filters → Sea → *Ship names*, on by default,
  `adsb-show-ship-labels`): a `TextLayer` chip under each ship, the name or
  `MMSI n` until a static report names it, offset by half the zoom-scaled icon
  size. No collision layout, unlike the aircraft labels: there are few ships.
  Drawn without depth test, never picked; faded with a stale position.
- **Size follows the zoom** (icons and models alike): the floor is
  `SHIP_SIZE x shipZoomScale(zoom)`, 1 up to zoom 10, then x1.41 a level,
  capped at 3, after which a 3D model's real dimensions take over. A fixed
  pixel floor made ships shrink against a coast that doubles at every zoom
  level. The zoom is tracked live in quarter steps (a `zoom` listener that sets
  state only when the step changes): sizing at a move's end made the models
  grow with the map mid-gesture, then snap back down.
- **Clicks**: every ship layer id starts with `ais-ships`, and
  `shipMmsiOfPick` turns a pick into an MMSI. A ship click selects the ship
  (`VesselInfo` card) and does not select an aircraft. A click elsewhere
  deselects the ship. A selection from a table also flies to the ship.
- **Live AIS views** (`LiveAisContent`, remembered under
  `adsb-live-ais-view`): *Ships* (`VesselTable`, with a SAR class filter and
  an altitude column), *Stations & AtoN* (`StationTable`), *Messages*
  (`AisMessageList`, newest first, `messageSummary` per row: text, DAC/FI and
  payload size, or the control kind) and *Types* (`AisTypeCounts`).
- **Analysis AIS** has *Tracks* and *Messages* views. *Messages*
  (`AisMessagesHistory`) loads up to 5,000 recorded `ais_messages` for the
  window.
- **Analysis AIS** *Tracks* loads `ais_positions` and `ais_vessels` for a window
  (15 min to 24 h), optionally one MMSI (a 9-digit query is sent to the
  backend) or a name / call sign (filtered after grouping). `groupAisTracks`
  builds one track per vessel. Loading adds; a vessel loaded again is
  replaced.

### Simulator

`ais-sim` encodes types 1, 4, 5, 8, 9, 14, 18, 21, 24A, 24B and 27 with the
same bit layouts the decoder reads, and every encoder is tested by decoding its
output with `ais_parser`. Scenarios take `[[station]]` (base: type 4 every
10 s, broadcasting the simulated UTC; aton: type 21 every 3 min; an optional
`safety_text` as type 14 every 10 min) and `[[sar]]` (type 9 every 10 s,
flown with the ships' kinematics). Ships are placed by bearing and distance from a centre given at
run time, so scenarios hold no location. Reporting intervals follow
ITU-R M.1371 (`schedule.rs`).

### Verified end to end (2026-12-11)

`ais-sim` (demo fleet, 20x for 45 s) → UDP → `ais-connector` → a scratch
broker → `adsb-data-server`: 325 sentences forwarded, 0 checksum errors,
295 position rows for 5 MMSIs, and the 30 static sentences merged into 5
complete `ais_vessels` rows. Report counts matched the rate rules: 5 each
for the anchored tanker and the 1.5 kn Class B, 29 for the 6 kn Class B.
The desktop tabs and layers are covered by unit and component tests. They
had not yet been checked in the running app at this date.
