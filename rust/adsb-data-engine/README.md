# ADS-B Data Engine

Shared Rust library providing SBS-1 message parsing, the ingest path, DuckDB persistent storage, analytical queries and the SQL workbook for ADS-B aircraft tracking data.

Used by the [ADS-B Aircraft Tracker](../adsb-pulsar-client-desktop/) desktop app and by the headless recorder [`adsb-data-server`](../adsb-data-server/). Both run the same code on the data, so they cannot drift. Design notes and invariants: [docs/DESIGN.md](docs/DESIGN.md).

## Features

- **SBS-1 Parser** - Stateless parser for 22-field CSV messages from dump1090 (MSG types 1-8)
- **Shared ingest pipeline** - Parse → merge → throttle → persist, used by both the desktop and the recorder; only what happens to a flushed batch differs (`BatchSink`)
- **DuckDB Storage** - Embedded OLAP database: observed tables (what the receivers saw) and authored tables (what people wrote). See [Database Schema](#database-schema)
- **Incremental Flight Tracking** - Automatic flight segmentation based on configurable time gaps (default: 1 hour)
- **Arrow IPC Serialization** - Query results as Apache Arrow for efficient wire transfer (~4x smaller than JSON)
- **Analytical Queries** - Detection range by azimuth, hourly heatmaps, time distribution histograms, message-rate statistics, spatial bounding box queries
- **Receiver location history** - Each receiver's positions as dated periods (SCD2), checked by pure functions and swapped in one transaction
- **Import / Export** - Merge external databases with deduplication, live export without stopping writes
- **Live Sharing over Quack** - Expose the running database over DuckDB's client/server
  protocol so other DuckDB clients can `ATTACH` while recording continues, with limits that protect a Raspberry Pi
- **SQL Workbook** - Free-form SQL sessions (one connection and thread each), a guard that refuses writes, queued and cancellable jobs with a timeout, Arrow previews, and exports to CSV, Parquet, Arrow or Avro, embedded or over Quack
- **Graceful Degradation** - All storage operations return `Result`; callers can run without a database

## API Overview

### Parsing

```rust
use adsb_data_engine::{parse_sbs_message, AircraftPosition};

let line = "MSG,3,1,1,A1B2C3,1,2024/01/15,10:30:00.000,2024/01/15,10:30:00.000,,35000,,,45.5,-73.5,,,,,,0";
if let Some(position) = parse_sbs_message(line) {
    println!("{} at {}ft", position.hex_ident, position.altitude.unwrap_or(0.0));
}
```

### Storage

```rust
use adsb_data_engine::{StorageHandle, StorageConfig};

// Open or create a database
let config = StorageConfig {
    db_path: Some("adsb_history.db".into()),  // None for in-memory
    source_id: "my-receiver".into(),
    ..Default::default()
};
let storage = StorageHandle::open(config).await?;

// Insert a batch of positions
storage.insert_batch(&positions, "UTC").await?;

// Query trajectories, flight summaries, bounding boxes...
let stats = storage.get_stats().await?;
println!("{}  positions, {} flights", stats.position_count, stats.flight_count);
```

### Sharing the database over Quack

Embedded DuckDB holds an **exclusive file lock**, so while this crate owns the
database nothing else can read it. [Quack](https://duckdb.org/docs/current/quack/overview)
turns the running instance into an HTTP server that other DuckDB clients can
`ATTACH` to — **while recording continues**. The engine stays the sole owner and
the only writer; clients are just clients.

```rust
let info = storage.start_sharing().await?;
println!("ATTACH '{}' AS adsb (TOKEN '{}');", info.listen_uri, info.token);

// ... later
storage.stop_sharing().await?;
```

From any other DuckDB client:

```sql
ATTACH 'quack:localhost:9494' AS adsb (TOKEN '<token>');
SELECT count(*) FROM adsb.positions;
```

`ShareInfo.listen_uri` always names the port. DuckDB omits it when none was
requested (returning `quack:localhost`, with the resolved port only in
`listen_url`), which would leave a reader unable to tell which port is in use, so
the engine normalises it before returning.

See [`docs/quack_client_example.ipynb`](docs/quack_client_example.ipynb) for a worked
Python example that plots aircraft-per-day and flights-per-day off the live tables. It
resolves the token at run time — from `ADSB_SHARE_TOKEN`, or by prompting, accepting
either a bare token or the whole `ATTACH` statement the Share DB button copies — so no
token is ever stored in the notebook.

#### Getting the token

The token is what a client authenticates with. There are three ways to obtain one,
depending on whether you need to know it in advance:

| How | Token | When to use |
|-----|-------|-------------|
| **Desktop app** — click **Share DB** in the metrics bar | Generated fresh, shown in a dialog and copied as a ready-to-paste `ATTACH` | Interactive use. Note it changes on every start, so a saved notebook will not reconnect after a restart |
| **`ADSB_SHARE_TOKEN=<token>`** | Yours, pre-seeded | You want a stable token (a notebook you re-run, a scripted client) but still want a deliberate click before the database is exposed |
| **`ADSB_SHARE_AUTO_START=1`** (with `ADSB_SHARE_TOKEN`) | Yours | Headless or always-on: share as soon as storage opens, no click |

Environment variables read by the desktop app at startup:

| Variable | Default | Effect |
|----------|---------|--------|
| `ADSB_SHARE_AUTO_START` | off | Start sharing as soon as storage opens (`1`/`true`/`yes`/`on`) |
| `ADSB_SHARE_URI` | `quack:localhost` | Bind URI; port defaults to 9494 |
| `ADSB_SHARE_TOKEN` | generated | Use this token instead of a generated one. Blank generates one |
| `ADSB_SHARE_ALLOW_OTHER_HOSTNAME` | off | Permit a non-local bind |

A generated token is **rotated on every restart**, which drops any attached client.
Since `tauri dev` restarts the app on each code change, set `ADSB_SHARE_TOKEN` during
development to keep it stable and avoid re-pasting. (Editing docs no longer triggers a
restart — `.taurignore` in this crate excludes `docs/`, notebooks and markdown from the
Tauri dev watcher, which would otherwise rebuild the app because this crate is a path
dependency of it.)

Sharing stays **off** unless at least one variable is set or the UI toggle is used.
Embedding this crate directly? Set `StorageConfig.share` to a `ShareConfig`; the
environment variables above are the desktop app's way of populating it.

#### Two things to know

**The `quack` extension is fetched at runtime.** It is *not* statically linked into
the bundled DuckDB build, so the first use downloads it from `extensions.duckdb.org`.
Offline, `start_sharing` fails and `sharing_status` reports
`ShareStatus::Unavailable { reason }` — storage keeps working; sharing is never fatal.

**A token grants full read *and write* access to every table.** The server runs with
Quack's default permissive authorization; Quack's authorization hook is a SQL macro,
and macros cannot execute DML, so table-level rules are not expressible without
shipping a custom DuckDB extension. The server also does **no TLS** of its own, and
DuckDB refuses a non-local bind unless `ADSB_SHARE_ALLOW_OTHER_HOSTNAME` is set — anything
off-host should be fronted by a TLS-terminating reverse proxy. Treat the token as a credential.

#### Limits

`ShareConfig.limits` (`ShareLimits`) bounds what clients can cost the process that
shares. The recorder sets them from its `share_*` settings; every field is optional.

| Field | DuckDB setting | Why |
|-------|----------------|-----|
| `memory_limit` | `memory_limit` | Bounds the **whole instance**, recording included, so a heavy query spills or fails instead of the process being OOM-killed under systemd `MemoryMax` |
| `max_connections` | `quack_server_max_connections` | Counts **TCP connections**, not clients: one client opens one per CPU thread, so a small cap locks out a second desktop. Leave it unset unless you know your clients |
| `stream_buffer_bytes` | `quack_server_stream_buffer_bytes` | Per-stream buffer (default 256 MiB, capped at a quarter of `memory_limit`) |
| `max_query_seconds` | (none) | A **reaper** thread cancels any client query older than this. Nothing else ends a query whose client died or quit: Quack runs it to the end |

Keep client and server on the same DuckDB version: the Quack protocol can still
change between releases.

### SQL workbook

```rust
use adsb_data_engine::workbook::{JobOptions, SessionSource, WorkbookManager, no_events};

// Embedded: sessions clone the storage's connection. Remote: SessionSource::Remote(RemoteConfig).
// The second argument is where finished jobs are recorded (sql_query_history), if anywhere.
let manager = WorkbookManager::new(SessionSource::Local(storage.clone()), Some(storage.clone()), no_events());
let session = manager.open_session("Tab 1")?;
let job = manager.submit(&session.session_id, "SELECT count(*) FROM positions", JobOptions::default())?;
// Follow it through the event sink, or poll `manager.job(&job.job_id)`;
// `manager.cancel(&job.job_id)` stops it. Call `manager.shutdown()` before closing the database.
```

- **Guard** (`workbook::validate`): one statement per job; read queries, `EXPLAIN`,
  `CREATE TEMP TABLE|VIEW … AS`, read-only `PRAGMA`s and per-connection `SET` pass;
  writes, `ATTACH`, `COPY`, `INSTALL`, global settings and functions like
  `quack_query_by_name` are refused. It prevents mistakes; it is not a security boundary.
- **Sessions**: a dedicated OS thread per session runs its jobs in order. TEMP objects
  and settings survive between jobs. In remote mode each session has its own in-memory
  DuckDB that attaches the recorder, and a query that reads only remote tables is
  pushed down to it.
- **Jobs**: `DEFAULT_TIMEOUT` (5 min), a preview of `DEFAULT_MAX_ROWS` (10,000) rows as
  Arrow IPC, and the last `KEPT_FINISHED_JOBS` finished jobs kept per session. Stopping
  a remote job interrupts it and sends `quack_cancel`; a lost connection marks the
  session lost instead of hanging.
- **Exports** stream the result through Rust writers into `<path>.partial`, renamed
  once complete.
- **History and saved queries** (`record_sql_history`, `list_saved_sql_queries`, …)
  live in local tables, never on the recorder.

The locking rules and what happens when either end dies are in
[docs/DESIGN.md](docs/DESIGN.md).

### Key Types

| Type | Purpose |
|------|---------|
| `StorageHandle` | Thread-safe DuckDB wrapper (cloneable `Arc<Mutex>`) |
| `AircraftPosition` | Parsed SBS-1 message with optional fields |
| `StorageConfig` | Database path, source ID, gap threshold, optional sharing |
| `ShareConfig` | Quack bind URI, token, `auto_start`, `limits` |
| `ShareLimits` | Memory, connection, stream-buffer and query-time limits of a share |
| `ShareInfo` | Live server coordinates: `listen_uri`, `listen_url`, `token` |
| `ShareStatus` | `Off` / `Active(ShareInfo)` / `Unavailable { reason }` |
| `BboxQuery` | Spatial + temporal window query |
| `TrajectoryQuery` | Single aircraft path reconstruction |
| `FlightSummary` | Pre-computed flight segment stats |
| `StorageStats` | Row counts, DB size, timestamp bounds |
| `StatusEvent` | Operational audit trail entry |
| `EventOfInterest` | User/system annotation with spatial bounds |
| `IngestPipeline` / `BatchSink` | Shared ingest path; the sink decides what a flushed batch does |
| `LocationPeriod` | One dated position of a receiver (SCD2) |
| `RateStats` | Mean, σ, percentiles and histogram of a message rate |
| `workbook::WorkbookManager` | The open SQL sessions (at most 4) and job lookup by id |
| `workbook::JobInfo` | A job's state, timings, columns, row count and error |

## Database Schema

The main tables, with targeted indexes (`storage.rs` `SCHEMA_OBSERVED_SQL` / `SCHEMA_AUTHORED_SQL` is the full list):

| Table | Purpose | Key Columns |
|-------|---------|-------------|
| **positions** | Core fact table | hex_ident, lat, lon, altitude, timestamp_ms |
| **raw_messages** | SBS-1 audit trail | hex_ident, msg_type, raw_message, timestamp_ms |
| **flights** | Pre-computed segments | flight_id, hex_ident, flight_num, position_count, first/last_seen_ms |
| **status_events** | Operational log | event_type, status, detail, timestamp_ms |
| **rejected_positions** | Quarantined decode glitches, moved out of `positions` | positions' columns + reason, distance_nm, implied_speed_kt, rejected_at_ms |
| **events_of_interest** | User annotations | title, description, lat/lon, bbox, category |
| **scenarios** | Named simulation scenarios | id, name, description, origin, tags |
| **scenario_tracks** | Tracks within a scenario | scenario_id, hex_ident, callsign, waypoints_json, start_offset_s |
| **receivers** | Known receivers | source_id, name, first_seen_ms |
| **receiver_locations** | Receiver positions as dated periods (SCD2) | source_id, valid_from_ms, valid_to_ms, latitude, longitude, origin |
| **opensky_states** | OpenSky state vectors, never mixed into `positions` | time_position_s, callsign, latitude, longitude, altitude_ft |
| **opensky_tracks** | Flights fetched from OpenSky `/tracks` | callsign, start_time_s, end_time_s, path_json |
| **weather_snapshots** | Weather grids received over MQTT | source_id, valid_time_ms, model |
| **aircraft_info** / **flight_routes** / **airports** | Cache of web flight-info lookups | hex_ident / callsign / icao |
| **sql_query_history** | Finished SQL workbook jobs | session_title, sql, state, queue_ms, exec_ms, row_count |
| **sql_saved_queries** | Named SQL workbook queries | name, sql, updated_at_ms |

**Observed** tables (what receivers and services saw) are written by whoever records and
read through views in remote mode. **Authored** tables (events, scenarios, caches, the
SQL workbook's) are written by the user's own app and stay local in every mode; in
remote mode they live in `adsb_local.db`.

All timestamps are stored as UTC epoch milliseconds (`BIGINT`).

## Query Methods

### Spatial & Temporal
- `query_bbox` / `query_bbox_arrow` - Positions within a geographic and time window
- `get_trajectory` / `get_trajectories_batch_arrow` - Full flight path reconstruction
- `get_aircraft_summary` - Unique aircraft with aggregate stats
- `get_flight_summary` / `get_flight_summary_arrow` - Distinct flights from pre-computed table
- `get_range_preview` - What a time range holds, counted only (aircraft, flights, positions, raw messages, OpenSky states, tracks and track waypoints, first/last position): the desktop's DB History Browse step, one table per statement so it works over Quack

### Analytics
- `get_detection_range` - Signal range by 10-degree azimuth sectors (36 sectors, vectorized in SQL); leaves out decode glitches (speed test, and beyond `MAX_RECEPTION_RANGE_NM` = 500 NM)
- `get_hourly_heatmap` - Activity grid (day x hour) across positions, messages, and flights
- `get_time_distribution` - Histogram with selectable metric (Positions, Aircraft, RawMessages, Flights)
- `get_message_type_distribution` - Message counts by SBS-1 type
- `get_rate_stats` - Message rate over `raw_messages`, `positions` or `opensky_states`: zero-filled, offline runs excluded, with mean, σ, percentiles and histogram

### Receivers
- `register_receiver` / `list_receivers` - Known receivers
- `receiver_locations` / `location_at` - A receiver's periods, and where it was at a given time
- `apply_receiver_change` / `bootstrap_receiver_location` - Edit the periods in one transaction (run on the recorder in remote mode)

### OpenSky, weather and lookups
- `insert_opensky_states` / `query_opensky_states_range_arrow` / `upsert_opensky_track` / `find_opensky_track`
- `insert_weather_snapshot` / `get_weather_snapshot` / `query_weather_snapshots`
- `get_aircraft_info` / `get_flight_route` / `get_airport` and their `upsert_*`

### SQL workbook tables
- `record_sql_history` / `list_sql_history` / `delete_sql_history` / `clear_sql_history`
- `upsert_saved_sql_query` / `list_saved_sql_queries` / `delete_saved_sql_query`
- `clone_connection` - A new connection to the same database, for a workbook session

### Audit & Events
- `query_status_events` - Feed/storage lifecycle events
- CRUD for `events_of_interest` - Create, read, update, delete user annotations

### Maintenance
- `prune` - Delete data older than a threshold (positions, raw messages, rejected positions)
- `quarantine_positions` - Move impossible fixes (`out_of_range`, `implausible_speed`) from `positions` to `rejected_positions`; no-op in remote mode. `QuarantineCursor` runs it periodically for an ingest owner (the data server, or the desktop in embedded mode)
- `get_rejected_positions` - Quarantined fixes in a time range, newest first, with the total
- `checkpoint` - Flush WAL to disk
- `export_database` / `import_database` - Copy or merge databases
- `move_database_to_snapshot` - Archive current DB as timestamped snapshot

### Sharing
- `start_sharing` / `stop_sharing` - Expose or withdraw the database over Quack (idempotent); starting also applies `ShareLimits` and, with `max_query_seconds`, starts the reaper
- `sharing_status` - `Off` / `Active(ShareInfo)` / `Unavailable { reason }`

## Design Decisions

**Dual API surface** - Every query has a `*_sync()` method (direct, blocking) and an async wrapper using `tokio::spawn_blocking`. DuckDB's C FFI is synchronous; the async layer exists for scheduler fairness in Tokio runtimes.

**Incremental flight tracking** - Flights are computed on insert, not on query. An in-memory `HashMap<hex_ident, ActiveFlight>` tracks the latest flight per aircraft with O(1) gap detection. On open, the tracker is rebuilt from existing flight data.

**Arrow serialization** - Methods suffixed `_arrow` return `Vec<u8>` (Arrow IPC stream). The desktop app frontend decodes these with zero-copy typed array views for large result sets.

**Exact `duckdb` pin, and `arrow` coupled to it** - `duckdb` is pinned with `=` rather
than a caret. The `quack` extension is not statically linked and is autoinstalled at
runtime, and extension binaries are keyed to the *exact* DuckDB build, so version drift
invalidates the cached extension. `arrow` must track the major that `duckdb` depends on:
`Statement::query_arrow` returns duckdb's own `RecordBatch`, and a skew resolves both
arrow versions into the lockfile where the types fail to unify.

**Timezone handling** - The parser preserves the original SBS-1 string timestamp. The storage layer converts to UTC epoch milliseconds using a configurable timezone (supports "Local", "UTC", or any IANA name). The expected format is `YYYY/MM/DD HH:MM:SS.mmm` — note the **space**, not the comma that separates the two fields in a raw SBS-1 line. An unparseable timestamp falls back to the current time rather than failing the batch (one malformed line must not stop ingestion) and logs a throttled warning.

## Testing

```bash
cargo test -p adsb-data-engine                # All tests
cargo test -p adsb-data-engine sbs_parser     # Parser only
cargo test -p adsb-data-engine storage        # Storage only
cargo test -p adsb-data-engine workbook       # SQL workbook (guard, sessions, manager, exports)
cargo test -p adsb-data-engine --test workbook_remote   # Workbook over an in-process Quack server
```

| Module | Focus |
|--------|-------|
| sbs_parser | MSG subtypes, edge cases, heartbeat filtering |
| ingest | Merge, throttle and flush of the shared pipeline |
| storage | CRUD, incremental flights, import/export, analytics, rate statistics, receivers, OpenSky, Quack sharing and its limits |
| receiver_history | SCD2 period rules |
| geo | Haversine distance, bearing calculation, sector mapping |
| workbook | Guard (accepted / refused statements), FIFO sessions, cancellation, timeouts, exports read back |
| tests/workbook_remote.rs | Remote sessions through a freezable relay: frozen, restarted and unanswering servers |

Check the exit code, not only the summary: a DuckDB thread still alive when a test
binary exits can crash it after every test has passed.

## Dependencies

| Crate | Purpose |
|-------|---------|
| [duckdb](https://crates.io/crates/duckdb) =1.20001.0 | Embedded OLAP database, DuckDB v2.0.1 (statically linked; pinned exactly — see below) |
| [arrow](https://crates.io/crates/arrow) 60 | IPC serialization for query results (must track duckdb's major) |
| [chrono](https://crates.io/crates/chrono) + chrono-tz | Timezone-aware timestamp conversion |
| [tokio](https://crates.io/crates/tokio) | Async wrappers via `spawn_blocking` |
| [uuid](https://crates.io/crates/uuid) | Auto-generated event IDs |
| [thiserror](https://crates.io/crates/thiserror) | Typed error handling |
