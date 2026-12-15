# adsb-data-engine — Design Document

## Purpose

`adsb-data-engine` is a shared Rust library that provides two capabilities to the ADS-B desktop application:

1. **SBS-1 message parsing** — decoding the CSV-based BaseStation format emitted by dump1090
2. **Persistent storage and query** — writing parsed aircraft positions to a local DuckDB database and answering historical queries from the frontend

It is a workspace crate consumed by the Tauri backend (`adsb-pulsar-client-desktop/src-tauri`). It has no Tauri or async dependency itself; async ergonomics are provided through thin wrappers using `tokio::task::spawn_blocking`.

---

## Module Map

```
adsb-data-engine/src/
├── lib.rs         Public re-exports (the crate's surface area)
├── error.rs       StorageError enum
├── types.rs       Domain types — queries and results
├── sbs_parser.rs  SBS-1 CSV parser
├── geo.rs         Geodesic math (haversine, bearing, sectors)
├── share.rs       Quack server — expose the DB to other DuckDB clients;
│                  ShareLimits, and the Reaper that cancels over-long queries
├── storage.rs     DuckDB backend — schema, inserts, queries
└── workbook/      SQL workbook — free-form queries (guard, session, manager, export)
```

> **Sharing the live database.** Embedded DuckDB holds an exclusive file lock, so
> nothing else can read the database while the engine owns it. `share.rs` wraps
> `quack_serve()` so other DuckDB clients can `ATTACH` over HTTP *while recording
> continues* — the engine stays the sole owner and sole writer.
> [`quack_client_example.ipynb`](quack_client_example.ipynb) is a worked example:
> it attaches from a plain Python DuckDB session and plots aircraft-per-day and
> flights-per-day histograms straight off the live tables.

---

## SBS-1 Parser (`sbs_parser.rs`)

### Message Format

SBS-1 (BaseStation) is a 22-field comma-separated text format emitted by dump1090 over TCP:

```
MSG,<tx_type>,<session>,<aircraft>,<hex_ident>,<flight>,<date_gen>,<time_gen>,<date_log>,<time_log>,<callsign>,<altitude>,<ground_speed>,<track>,<lat>,<lon>,<vertical_rate>,<squawk>,<alert>,<emergency>,<spi>,<is_on_ground>
```

Field indices used by the parser:

| Index | Field | Notes |
|-------|-------|-------|
| 0 | Message type | Must be `"MSG"` |
| 1 | Transmission type | 1–8; determines which fields are populated |
| 4 | Hex ident | ICAO 24-bit address (6 hex chars) |
| 6 | Date generated | `YYYY/MM/DD` |
| 7 | Time generated | `HH:MM:SS.mmm` |
| 10 | Callsign | |
| 11 | Altitude | feet |
| 12 | Ground speed | knots |
| 13 | Track | heading degrees |
| 14 | Latitude | |
| 15 | Longitude | |
| 16 | Vertical rate | feet/min |
| 17 | Squawk | 4-digit octal |
| 21 | Is on ground | `"-1"` / `"0"` / `"1"` |

### Public Functions

```rust
/// Parse a full SBS-1 line into a structured AircraftPosition.
pub fn parse_sbs_message(line: &str) -> Option<AircraftPosition>

/// Lightweight extraction: returns (hex_ident, msg_type_string, transmission_type).
pub fn parse_sbs_raw_fields(line: &str) -> Option<(String, String, Option<u8>)>

/// Extract the timestamp string "YYYY/MM/DD HH:MM:SS.mmm" from fields 6+7.
pub fn extract_sbs_timestamp(line: &str) -> Option<String>
```

### Filtering Rules

All three functions apply the same guard rules:

- Lines that do not start with `MSG,` are silently skipped
- Lines with fewer than 22 fields are silently skipped
- Empty hex ident → skip
- Hex ident `"000000"` → skip (receiver heartbeat, not an aircraft)

Missing optional fields (e.g., no position in a MSG type 1) are represented as `None` in the parsed struct — never as zero or an error.

---

## Geodesic Math (`geo.rs`)

Pure Rust reference implementations of geodetic computations. These are used in tests and available for future Rust-side analysis. The production detection-range query runs these computations inside DuckDB SQL for vectorized execution.

```rust
pub fn haversine_nm(lat1, lon1, lat2, lon2) -> f64
pub fn initial_bearing_deg(lat1, lon1, lat2, lon2) -> f64
pub fn bearing_to_sector(bearing_deg: f64) -> usize  // 0..35, each covers 10°
```

`bearing_to_sector` maps bearings to 36 equal sectors where sector 0 covers North ([355°, 5°)).

---

## Storage Backend (`storage.rs`)

### Architecture

```
StorageHandle          (Arc<Mutex<Storage>>, Clone-able)
  └── Storage
       └── conn: duckdb::Connection   (not Send — protected by Mutex)
```

`StorageHandle` is the public handle. It is `Clone` and `Send + Sync`. All callers share the same underlying `Connection` through the `Arc<Mutex<>>`. This ensures serialized access, which is required because `duckdb::Connection` is not thread-safe.

### Database Schema

The tables are created on first open, in two groups that differ in **who owns
them** — which is what decides whether they exist locally at all:

| Group | Tables | Created |
|-------|--------|---------|
| **Observed** — recorded from a feed | `positions`, `raw_messages`, `flights`, `status_events`, `weather_snapshots`, `rejected_positions` | Embedded mode only. In remote mode the daemon owns them and `share::remote_view_sql` creates views of the same names over its attached catalog, so every query works unchanged. Listed in `share::OBSERVED_TABLES`; **a new observed table must be added there too**, or remote clients silently see nothing. |
| **Authored** — written by whoever uses the app | `events_of_interest`, `scenarios`, `scenario_tracks` | Always, in both modes. They are the user's, not the receiver's. |

There is **no migration framework**: `CREATE TABLE IF NOT EXISTS`, re-executed on
every open, is most of the story. Adding a table is safe and additive. A column
can be added the same way, idempotently, with `ALTER TABLE … ADD COLUMN IF NOT
EXISTS` right after the `CREATE` (first done for
`rejected_positions.implied_speed_kt`). Rows written before the column existed
hold `NULL`, so the code must either accept that or repair it on open, as
`REQUEUE_UNSPEEDED_REJECTS_SQL` does. Renaming or dropping a column still has no
path. In remote mode the ALTER runs on the daemon, never through a view. `storage.rs` (`SCHEMA_OBSERVED_SQL`, `SCHEMA_AUTHORED_SQL`)
is the source of truth; the two oldest tables and the newest are shown here.

```sql
-- Parsed aircraft positions (primary query target)
CREATE TABLE IF NOT EXISTS positions (
    hex_ident      TEXT    NOT NULL,
    callsign       TEXT,
    latitude       DOUBLE,
    longitude      DOUBLE,
    altitude       DOUBLE,
    ground_speed   DOUBLE,
    track          DOUBLE,
    vertical_rate  DOUBLE,
    squawk         TEXT,
    is_on_ground   BOOLEAN,
    timestamp_ms   BIGINT  NOT NULL,
    source_id      TEXT
);
CREATE INDEX IF NOT EXISTS idx_positions_ts     ON positions (timestamp_ms);
CREATE INDEX IF NOT EXISTS idx_positions_hex_ts ON positions (hex_ident, timestamp_ms);

-- Raw SBS-1 messages for audit and replay
CREATE TABLE IF NOT EXISTS raw_messages (
    hex_ident         TEXT   NOT NULL,
    msg_type          TEXT,
    transmission_type INTEGER,
    timestamp_ms      BIGINT NOT NULL,
    raw_message       TEXT   NOT NULL,
    source_id         TEXT
);
CREATE INDEX IF NOT EXISTS idx_raw_msgs_ts     ON raw_messages (timestamp_ms);
CREATE INDEX IF NOT EXISTS idx_raw_msgs_hex_ts ON raw_messages (hex_ident, timestamp_ms);

-- Weather grids, one row per model hour: metadata plus the payload verbatim
CREATE TABLE IF NOT EXISTS weather_snapshots (
    source_id       TEXT    NOT NULL,
    valid_time_ms   BIGINT  NOT NULL,   -- the model hour; half the identity
    fetched_at_ms   BIGINT  NOT NULL,   -- when the service called the provider
    received_at_ms  BIGINT  NOT NULL,   -- the only clock this process owns
    source          TEXT    NOT NULL,
    model           TEXT    NOT NULL,
    version         INTEGER NOT NULL,
    lat0 DOUBLE NOT NULL, lon0 DOUBLE NOT NULL,
    dlat DOUBLE NOT NULL, dlon DOUBLE NOT NULL,
    nlat INTEGER NOT NULL, nlon INTEGER NOT NULL,
    levels          TEXT    NOT NULL,   -- ascending, comma-separated
    payload         TEXT    NOT NULL    -- the snapshot JSON AS RECEIVED
);
CREATE INDEX IF NOT EXISTS idx_weather_snapshots_src_valid
    ON weather_snapshots (source_id, valid_time_ms);
```

All timestamps are stored as `BIGINT` UTC epoch milliseconds. Conversion from SBS-1 timestamp strings happens at insert time.

`weather_snapshots` has no uniqueness constraint even though
`(source_id, valid_time_ms)` is its natural key. Inserts dedupe with an
anti-join instead: the weather topic is **retained**, so the broker re-delivers
on every reconnect and duplicates are the ordinary case — and with no migration
path, a key committed as a `PRIMARY KEY` today could never be widened. `payload`
is stored as received rather than re-serialised, so a replay is byte-identical
to what was published. The retention window deliberately does not prune this
table.

### API Convention — Sync vs Async

The library exposes every operation at two levels:

| Level | Naming | Usage |
|-------|--------|-------|
| Synchronous | `method_name_sync()` | Call directly from a blocking context |
| Async wrapper | `method_name()` | Calls `tokio::task::spawn_blocking` internally; for use from async Tauri commands |

This layering keeps the library free of `async fn` in its core logic while being convenient to call from an async runtime.

### Write Path

The Tauri bridge buffers incoming `AircraftPosition` and `RawSbsRecord` structs in memory and flushes them to DuckDB every 500 ms:

```
SBS-1 TCP stream
  → parse_sbs_message / parse_sbs_raw_fields
  → HashMap<hex_ident, AircraftPosition> (in-memory buffer)
  → every 500 ms: insert_batch() + insert_raw_batch()
  → DuckDB positions + raw_messages tables
```

Inserts use DuckDB's `Appender` API for efficient bulk loading. Failure is non-fatal; the bridge logs a warning and continues.

### Timestamp Resolution

```rust
fn parse_timestamp_to_ms(timestamp: &str, tz: &str) -> i64
```

SBS-1 timestamps are wall-clock strings without timezone information. The `tz` parameter controls interpretation:

| Value | Behaviour |
|-------|-----------|
| `"UTC"` | Interpret as UTC |
| `"Local"` | Interpret as the machine's local timezone |
| IANA string (e.g. `"Europe/Paris"`) | Resolve via `chrono-tz` |
| Unknown IANA string | Warn and fall back to Local |

The stored value is always UTC epoch milliseconds regardless of input timezone.

### Query Operations

| Method | Input | Output | Description |
|--------|-------|--------|-------------|
| `query_bbox` | `BboxQuery` | `Vec<PositionRecord>` | Positions within a geographic bounding box, optional time window, configurable limit. Only rows with non-NULL lat/lon are returned. |
| `query_bbox_arrow` | `BboxQuery` | `Vec<u8>` (IPC) | Same as `query_bbox` but returns Arrow IPC bytes (see [Arrow IPC Helper](#arrow-ipc-helper)). |
| `get_trajectory` | `TrajectoryQuery` | `Vec<PositionRecord>` | All positions for a single aircraft by hex ident, ordered by timestamp. |
| `get_trajectories_batch_arrow` | `Vec<(TrajectoryQuery, flight_id)>` | `Vec<u8>` (IPC) | Batch trajectory query — executes multiple queries, concatenates results into a single IPC stream with a `flight_id` column to tag each query's rows. |
| `get_aircraft_summary` | `start_ms?, end_ms?` | `Vec<AircraftSummary>` | Per-aircraft aggregates: position count, first/last seen, altitude range. |
| `get_flight_summary` | `FlightSummaryQuery` | `Vec<FlightSummary>` | Per-flight statistics from the `flights` table (hex_ident, flight_num, flight_id, callsign, position_count, first/last seen, altitude range). |
| `get_flight_summary_arrow` | `FlightSummaryQuery` | `Vec<u8>` (IPC) | Same as `get_flight_summary` but returns Arrow IPC bytes. |
| `get_time_distribution` | `TimeDistributionQuery` | `Vec<TimeDistributionBucket>` | Histogram over time: divides the range into N equal buckets. The `metric` field selects what to count — `Positions` (default, `COUNT(*)` on `positions`), `Aircraft` (`COUNT(DISTINCT hex_ident)` on `positions`), or `RawMessages` (`COUNT(*)` on `raw_messages`). |
| `get_detection_range` | `DetectionRangeQuery` | `Vec<DetectionRangeSector>` | Max detection range by bearing sector (see below). Always returns 36 sectors. |
| `get_hourly_heatmap` | `HourlyHeatmapQuery` | `Vec<HourlyHeatmapCell>` | Activity grid: distinct aircraft count and message count per (calendar day × hour). |
| `get_stats` | — | `StorageStats` | Row counts, database file size, oldest/newest timestamps. |
| `prune` | `older_than_ms: i64` | `u64` (deleted count) | Delete positions, raw messages and rejected positions older than the given timestamp. |
| `quarantine_positions` | `receiver: Option<(f64, f64)>, from_ms, to_ms` | `u64` (moved count) | Move impossible fixes in the window from `positions` to `rejected_positions`, in one transaction. `out_of_range` (farther than `MAX_RECEPTION_RANGE_NM` from the receiver; skipped without one) is classified first, then `implausible_speed` among in-range fixes only, recording `implied_speed_kt`. Neighbours up to 10 min outside the window are consulted. No-op in remote mode. See the desktop DESIGN.md → Quarantined positions. |
| `get_rejected_positions` | `RejectedPositionQuery` | `RejectedPositionPage` | Quarantined fixes in a time range, newest first (default 500, cap 5000), with the range's total. |
| `query_raw_messages` | `RawMessageQuery` | `Vec<RawSbsRecord>` | Raw SBS-1 lines for a specific aircraft and time window, oldest first, every match (no row cap: the details panel lists a whole flight). |
| `get_raw_messages_arrow` | `RawMessageQuery` | `Vec<u8>` (IPC) | Same as `query_raw_messages` but returns Arrow IPC bytes. |
| `get_raw_message_count` | `start_ms?, end_ms?` | `u64` | Count raw messages in optional time window. |
| `get_range_preview` | `start_ms, end_ms` | `RangePreview` | What a range holds, counted only: flights overlapping it (the flight list's rule) and distinct aircraft among them, positions with first/last time, raw messages, OpenSky states, tracks and the waypoints those tracks carry (0 without those tables). Each `COUNT(*)` costs what its `WHERE` scans: row groups outside the range are skipped by their zone maps (min/max), not by the ART indexes, which DuckDB never uses for ranges. One `COUNT` statement per table, since in remote mode several Quack-backed views in one statement fail with *"Multiple streaming scans"*. `storage/range_preview.rs`; the desktop DB History panel's Browse step. |
| `checkpoint` | — | `()` | Flush the WAL to disk (`CHECKPOINT`). Called before releasing the connection or exporting. |
| `export_database` | `target_path: PathBuf` | `()` | Copy both tables to a new DuckDB file via `ATTACH` + `CREATE TABLE AS` + `DETACH`. Runs within the active connection — recording continues uninterrupted. Overwrites target if it exists; creates parent directories as needed. |

### Free Functions

| Function | Parameters | Returns | Description |
|----------|-----------|---------|-------------|
| `move_database_to_snapshot` | `db_path: &Path, snapshot_path: &Path` | `Result<(), StorageError>` | Rename a closed database file (and its WAL if present) to a snapshot path. Creates parent directories for the snapshot. The DuckDB connection **must be closed** before calling — this is a file-level operation, not a connection-level one. Used by the Tauri `swap_database` command for zero-loss database rotation. |

### Detection Range Query (Advanced)

The detection range query computes the maximum range at which aircraft were observed from a receiver position, broken down by compass bearing in 10° sectors.

The computation is done **entirely in SQL** using trigonometric functions, rather than fetching all positions and computing in Rust:

```sql
WITH bearing_distance AS (
    SELECT
        degrees(atan2(
            sin(radians(longitude - ?)) * cos(radians(latitude)),
            cos(radians(?)) * sin(radians(latitude)) -
            sin(radians(?)) * cos(radians(latitude)) * cos(radians(longitude - ?))
        )) % 360 AS bearing_deg,
        acos(LEAST(1.0,
            sin(radians(?)) * sin(radians(latitude)) +
            cos(radians(?)) * cos(radians(latitude)) * cos(radians(longitude - ?))
        )) * 3440.065 AS distance_nm,
        altitude
    FROM positions
    WHERE latitude IS NOT NULL AND longitude IS NOT NULL ...
),
sectors AS (
    SELECT
        CAST(((bearing_deg + 5) % 360) / 10 AS INTEGER) AS sector_idx,
        MAX(distance_nm) AS max_distance_nm,
        COUNT(*) AS position_count,
        MIN(altitude) AS min_altitude,
        MAX(altitude) AS max_altitude
    FROM bearing_distance
    GROUP BY sector_idx
)
```

Missing sectors are filled with zero-distance entries in Rust after the query, so the result is always exactly 36 sectors (indices 0–35, where sector 0 = North, each covering 10°).

This design minimises the amount of data crossing the `Mutex` boundary (at most 36 rows) even when the `positions` table contains millions of rows.

The SQL above is the original shape. The current query also leaves out decode
glitches: a fix none of its aircraft's two neighbours on each side can reach at
`PLAUSIBLE_MAX_SPEED_KT` (`plausible_fix_sql`), and anything beyond
`MAX_RECEPTION_RANGE_NM` (500 NM) from the receiver. The second rule catches
glitch bursts whose fixes vouch for each other. The quarantine sweep uses the
same SQL builders to move such fixes out of `positions` for good.

### Arrow IPC Helper

Query methods with an `_arrow` suffix return `Vec<u8>` containing an Apache Arrow IPC stream instead of deserialized Rust structs. This leverages DuckDB's native `query_arrow()` which returns `RecordBatch` objects — zero-copy views into DuckDB's columnar storage.

All Arrow methods share a common private helper:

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

The writer is lazily initialized from the first batch's schema, which handles the empty-result case (zero batches → empty `Vec<u8>`). Each `_arrow_sync` method simply prepares its SQL, calls `stmt.query_arrow(params)`, and passes the result iterator to `write_arrow_ipc`.

The batch trajectory variant (`get_trajectories_batch_arrow_sync`) is special: it executes multiple queries and injects a `flight_id` column into each `RecordBatch` before writing, so the frontend can partition results by flight.

**Performance**: Arrow IPC avoids the `query_map()` → `Vec<T>` → serde JSON serialization chain. On the browser side, `tableFromIPC()` creates typed array views over the IPC buffer with no per-row object allocation. Measured improvements: ~4x smaller wire size, ~5x faster browser parsing.

---

## Error Handling

```rust
#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("DuckDB error: {0}")]
    DuckDb(#[from] duckdb::Error),

    #[error("Query error: {0}")]
    Query(String),

    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
}
```

All public methods return `Result<T, StorageError>`. The Tauri command layer maps these to string errors returned to the frontend.

---

## Graceful Degradation

The Tauri `AppState` holds `storage: SharedStorage` (`Arc<RwLock<Option<StorageHandle>>>`). The storage is `None` when DuckDB fails to open (e.g., disk full, permission error) or when the user explicitly releases the connection for external tool access. In either case, all storage-backed Tauri commands return `"Storage not available"`. The application continues to operate in real-time-only mode — live aircraft tracks are still visible, historical queries are disabled. A released connection can be reclaimed at runtime using the retained `StorageConfig`.

---

## Configuration

```rust
pub struct StorageConfig {
    /// Path to the DuckDB database file.
    /// None opens an in-memory database (used in tests).
    pub db_path: Option<String>,

    /// Source identifier stamped on every inserted row.
    pub source_id: String,
}
```

The database file location is controlled by the Tauri app. By default it is placed in the platform-specific app data directory (resolved via `tauri::api::path::app_data_dir`).

---

## Testing Strategy

The crate ships approximately 113 tests across all modules, following TDD conventions.

### Parser Tests (`sbs_parser.rs`)

- One test per MSG transmission type (1–8) verifying field extraction
- Edge cases: empty hex ident, `"000000"` heartbeat, missing coordinates, invalid numbers
- Whitespace trimming, boolean field parsing (`"-1"` / `"0"` / `"1"`)

### Geodesic Tests (`geo.rs`)

- Haversine validated against the known JFK→LHR distance (~2999 NM)
- Cardinal bearings (N, E, S, W) tested exactly
- Sector boundary conditions including the 355°–5° wrap-around at North

### Storage Tests (`storage.rs`)

All storage tests use in-memory DuckDB (`db_path: None`) for speed and isolation:

- Batch insert and retrieval round-trip
- Timezone conversion (UTC, Local, `"Europe/Paris"`)
- Bounding box queries with and without time windows
- NULL coordinate filtering (positions without lat/lon excluded from bbox results)
- Single-aircraft trajectory retrieval and ordering
- Aircraft summary aggregation
- Pruning old records
- Time distribution bucketing
- Detection range sector assignment, max distance tracking, altitude ranges
- Hourly heatmap day/hour grouping
- Raw message insert and query
- `Arc` cloning — two handles sharing the same connection
- `source_id` propagation
- Checkpoint on in-memory and file-backed databases
- Export to tempfile: creates valid copy with both tables and correct row counts
- Export overwrites existing target, creates parent directories
- Original database still functional after export
- Arrow IPC: `get_flight_summary_arrow`, `query_bbox_arrow`, `get_raw_messages_arrow`, and `get_trajectories_batch_arrow` return valid IPC streams with correct column counts and row data

---

## Dependency Summary

| Dependency | Version | Role |
|------------|---------|------|
| `duckdb` | =1.20001.0 (DuckDB 2.0.1, bundled) | Embedded OLAP database; statically linked, no system dependency. Pinned exactly, see [DuckDB 2.0](#duckdb-20) |
| `arrow` | 60 (tracks duckdb's major) | Arrow IPC serialization (`StreamWriter`, `RecordBatch`) for `_arrow` query variants |
| `tokio` | workspace | Async runtime for `spawn_blocking` wrappers |
| `serde` / `serde_json` | workspace | Serialization of types for Tauri IPC |
| `chrono` / `chrono-tz` | workspace | Timezone-aware timestamp parsing |
| `tracing` | workspace | Structured logging |
| `thiserror` | workspace | Error type derivation |

DuckDB is statically linked (`features = ["bundled"]`). No system-level DuckDB installation is required.

---

## Data Flow Diagram

```
dump1090 TCP stream (SBS-1 text)
          │
          ▼
   parse_sbs_message()          parse_sbs_raw_fields()
   AircraftPosition              RawSbsRecord
          │                            │
          └────────────┬───────────────┘
                       │  (buffered 500 ms in bridge.rs)
                       ▼
              StorageHandle::insert_batch()
              StorageHandle::insert_raw_batch()
                       │
                       ▼
              DuckDB (positions + raw_messages)
                       │
          ┌────────────┼────────────────────────────┐
          ▼            ▼                            ▼
    query_bbox   get_trajectory          get_detection_range
    get_hourly_heatmap                  get_time_distribution
    get_aircraft_summary                get_stats / prune
    get_flight_summary                  checkpoint / export_database
    get_range_preview
    *_arrow variants (IPC bytes)        move_database_to_snapshot
          │
          ▼
   Tauri commands → Frontend (React / Next.js)
```


---

## Ingest pipeline (`src/ingest.rs`)

The parse → merge → throttle → persist path that turns a stream of raw SBS-1 lines into
`AircraftPosition` batches.

It lives in the data engine rather than in any one consumer because **two** processes need
it and they must not drift: the Tauri desktop app and the headless `adsb-data-server` daemon
on the Raspberry Pi. The only thing the two disagree about is what to do with a flushed
batch — the desktop emits it to the webview, the daemon has already persisted it and
discards it — so that single difference is abstracted behind `BatchSink`.

```
broadcast::Receiver<Vec<u8>>          IngestPipeline
   raw SBS-1 lines          ─────►  parse ─► merge by hex_ident ─► flush every 500ms
                                                                      │
                                                    ┌─────────────────┴──────────────┐
                                                    ▼                                ▼
                                          DuckDB insert_batch                  BatchSink
                                          + insert_raw_batch            EmitSink  |  NoopSink
                                          (gated, non-fatal)            desktop   |  daemon
```

| Item | Purpose |
|------|---------|
| `IngestPipeline` | Owns the buffers and the flush loop; `run(rx, sink)` until the channel closes |
| `IngestConfig` | `source_id`, `dump1090_tz`, `flush_interval` |
| `BatchSink` | Receives each flushed batch. `NoopSink` provided for headless use |
| `SharedStorage` | `Arc<RwLock<Option<StorageHandle>>>` — `None` means writes are silently skipped |
| `merge_into_buffer` | Field-preserving merge across SBS-1 message subtypes |

### Why the buffer merges rather than inserts

SBS-1 splits one aircraft's state across message subtypes: MSG1 carries the callsign, MSG3
the position, MSG4 the speed. A blind `HashMap::insert` would overwrite a MSG3's
latitude/longitude with the `None`s of a MSG1 arriving later in the same flush window.
`merge_into_buffer` keeps the best-known state per aircraft — which is why it is the most
test-covered function in the module.

### Design notes

- **Persistence is non-fatal and gated.** `record_positions` / `record_raw` are
  caller-owned `AtomicBool`s so a UI can toggle recording at runtime, and a `None` storage
  handle (released or unavailable) silently drops the batch. The live feed must never stall
  on the recorder.
- **The sink is not gated by the recording toggles.** They gate DuckDB writes only; the
  live UI feed continues regardless.
- **Raw records are captured before position parsing**, so a line that fails to parse into a
  position is still recoverable from the archive.
- **Every raw record carries `source_id`.** The desktop previously wrote an empty string,
  which makes receivers indistinguishable in a multi-node fleet.


---

## Remote mode (`StorageConfig::remote`)

`StorageHandle::open` has two modes, chosen by explicit configuration:

| Mode | `remote` | Observed tables | Authored tables |
|---|---|---|---|
| Embedded | `None` | local, owned by this process | local |
| Remote | `Some(..)` | **views** over an attached daemon's catalog | local |

*Observed* means `positions`, `raw_messages`, `flights`, `status_events`,
`weather_snapshots`, `rejected_positions` — data recorded from a live feed. *Authored* means `events_of_interest`, `scenarios`,
`scenario_tracks` — written by whoever is using the app, so they stay local in
both modes.

### The view trick

Remote mode runs:

```sql
ATTACH 'quack:pi.lan:9494' AS edge (TYPE quack, TOKEN '…', DISABLE_SSL true);
CREATE OR REPLACE VIEW positions AS SELECT * FROM edge.positions;   -- and the rest
```

Because the views take the **same names** the queries already use, the entire
read path works against a remote daemon **unmodified**. No query routing layer,
no per-table dispatch, no changes to any of the existing query SQL.

`SCHEMA_OBSERVED_SQL` is deliberately *not* executed in remote mode: if the real
tables existed, the views could not take those names, and dropping them to make
room would destroy a user's local history. For the same reason the desktop app
uses a **separate file** (`adsb_local.db`) in remote mode and leaves
`adsb_history.db` untouched.

### Ingest bootstrap is skipped

`bootstrap_flights_sync` INSERTs into `flights` by scanning `positions`. Against
an attached catalog that is a write to tables the daemon owns — and Quack
rejects it outright:

```
Not implemented Error: Multiple streaming scans or streaming scans + CTAS /
insert in the same query are not currently supported
```

The flight tracker is likewise only consulted when assigning `flight_id` during
`insert_batch`, which a remote client never performs. Both are skipped when
`remote.is_some()`. This is the design doc's "server is the sole write
authority" constraint showing up as a runtime error rather than a rule.

### TLS posture

The Quack server terminates no TLS, but the *client* defaults `DISABLE_SSL` to
false for any non-local URI — i.e. it assumes HTTPS. `attach_sql` therefore sets
`DISABLE_SSL true` for remote hosts. Needing that flag is the signal that a
deployment is missing its reverse proxy. A token also grants full read **and**
write on every table, so this is homelab-grade on a trusted LAN.

### Verifying it

`cargo run -p adsb-data-engine --example remote_probe -- quack:host:9494 TOKEN`
opens storage in remote mode, reads through the views and confirms the local
authored tables are still reachable.

## DuckDB 2.0

Pinned at DuckDB 2.0.1 (`duckdb =1.20001.0`, `arrow` 60) since December 2026,
from 1.5.5. Measured during the migration (phase 0 of
`adsb-pulsar-client-desktop/docs/plans/2026-12-05-sql-workbook.md`); each
finding is pinned by a test or reproduced by a probe.

### Storage: forward-only

| Check | Result |
|---|---|
| 2.0.1 reads files written by 1.4.4 and 1.5.5 | identical per-column fingerprint (`storage_compat`, and `db_compat_probe` on copies of real files from March, July and November 2026) |
| The engine opens such a file, migrates the schema, queries, writes, checkpoints | works; the header stays at storage version **64** |
| A file *created* by 2.0.1 | storage version **999**; DuckDB 1.5.5 refuses to open it |

So an existing database is not converted by the upgrade, and anything 2.0.1
creates (a new stack, `export_database`, the remote-mode `adsb_local.db`) is
unreadable by an older DuckDB. Going back means restoring the backup taken
before the upgrade. Converting an old file to the 2.0 format would be a
separate, deliberate copy.

The fixture behind `tests/storage_compat.rs` (`tests/fixtures/compat_v1_5_5.db.gz`)
is synthetic data written by 1.5.5 with `examples/make_compat_fixture.rs`, and
its expected fingerprint is what 1.5.5 read from it. Never regenerate either
with a newer DuckDB: the test would then compare the new version with itself.
For a future upgrade, check real databases with
`examples/db_compat_probe.rs` built against the old and the new pin, on
copies (it opens read-only), and diff the outputs. `examples/engine_open_probe.rs`
then opens a copy the way the app does and writes to it.

### Quack: versions and pushdown

**Client and server must run the same DuckDB.** A 1.5.5 client cannot attach a
2.0.1 server (deserialization error) and a 2.0.1 client cannot attach a 1.5.5
one (HTTP 500). Measured with `examples/quack_serve_probe.rs` against
`remote_probe` built on each version.

**Remote pushdown** (`tests/quack_pushdown.rs`):

| Query | 2.0.1 |
|---|---|
| Join of tables named through the attached catalog (`edge.positions JOIN edge.flights`), or unqualified after `USE edge` | pushed to the server as one query (`Quack Query` in `EXPLAIN`) |
| The same join through the local shadowing views of remote mode | not pushed down: *Multiple streaming scans … not supported* |
| One remote table joined with a local temp table | works |
| Pushdown disabled (`SET disabled_optimizers = 'remote_pushdown'`) | one remote table works, a join fails |
| `SELECT * FROM (<join>) LIMIT n` | pushed down, limit included |
| `COPY (<remote join>) TO file` | not supported; `COPY` of one remote table works |
| Temp table created through `quack_query_by_name` | persists across calls of the same client |

The views are why remote mode still cannot join two observed tables: a query
that wants the pushdown must name the remote catalog itself.

**Two queries do: `get_detection_range` and `get_hourly_heatmap`.** The first
joins `positions`, `receiver_locations` and `flights`, the second `positions`,
`raw_messages` and `flights`. Through the views both failed, and the desktop's
radar and heatmap were silently empty in remote mode. They now take their table
names from `observed_tables(is_remote)` (`edge.` remote, nothing embedded), so
the server runs each whole and only the aggregated rows travel (30 days on the
real recorder: 138 ms and 53 ms).

**A pushed-down statement drops its bound parameters** (*"Values were not
provided for the following parameters"*). Both queries therefore write their
values into the SQL: times as integers, the fallback position checked finite,
the receiver id quoted (`receivers::sql_text`). Tests pin the quoting and the
refusal of a non-finite position, and `a_remote_client_gets_detection_range_and_heatmap_over_quack`
compares remote with embedded. `examples/load_timing_probe.rs` times every
DB History Load query over Quack.

### Quack: closing

Measured with `examples/quack_shutdown_probe.rs` (one process per scenario):

| Closing order | 1.5.5 | 2.0.1 |
|---|---|---|
| Client first, then the serving database | clean | clean |
| Serving database first, client still attached | closing the client **aborts its process** | closing the client **blocks forever** |
| `quack_stop`, then the serving database, then the client | clean | clean |

`Storage::drop` therefore calls `quack_stop` when sharing is active, so every
way storage closes (daemon shutdown, release, swap, mode change) stops the
server before the connection goes (`closing_a_shared_database_lets_attached_clients_close`).
A client whose server vanished without stopping (crash, network loss) is not
covered by this.

One upstream defect remains: a 2.0.1 server that ran `quack_query_by_name` for
a client keeps that session even after the client closes and after
`quack_stop`. Destroying the server's instance then trips the debug-build
assertion `allocation_count == 0` and aborts the process; release builds only
leak at shutdown. The Quack round-trip test leaks its daemon
(`std::mem::forget`) until this is fixed upstream.

---

## SQL workbook (`src/workbook/`)

Free-form SQL sessions with asynchronous jobs, used by the desktop's SQL
panel. It has no Tauri dependency, so the agent can reuse it. What the user
sees, the Tauri side and the measurements are in the desktop's
`docs/DESIGN.md` → SQL Workbook. This section keeps the engine's invariants.

| Module | Role |
|---|---|
| `guard.rs` | One statement, classified by DuckDB (`json_serialize_sql`), plus a function blacklist. Not a security boundary: a Quack token is read-write |
| `session.rs` | A session: one connection, one thread, a FIFO of jobs, preview (`LIMIT N + 1` pushed in remote mode), stop, timeout |
| `manager.rs` | Up to four sessions, events, history rows, `shutdown` |
| `export.rs` | `stream_arrow` to CSV, Parquet, Arrow or Avro writers, through `<path>.partial` |

**Invariants of `session.rs`.** Each is pinned by a test in
`tests/workbook_remote.rs`, run through a TCP relay that can freeze or
"restart" the server:

- **No network call under the job table's lock.** `quack_cancel` waits as
  long as the server does, and a frozen server never answers. Only the local
  interrupt, which never blocks, is sent under the lock.
- **A late cancel cannot reach the next job.** The cancel holds the control
  connection's lock from its check to its answer, and the session's thread
  takes that lock (`Stopper::gate`) before starting a job.
- **"Running" means the thread executes the job** (`Shared::current`), not
  that its state says so. A job given up on keeps being cancelled until the
  thread lets go, so a server that wakes up still gets the cancel.
- **`close()` waits `CLOSE_GRACE` (3 s) at most.** A job still running then
  ends cancelled ("the server did not answer"), and its thread is left to
  end with the network wait. `wait_abandoned` lets an orderly shutdown wait
  for that thread.
- **A remote session can be lost.** It happens when a job fails on a
  connection error (server restarted: "Invalid connection id"; server
  unreachable), or when a stop is unanswered after `STOP_GRACE` (5 s). That
  job carries `session_lost`, and later submissions fail with `SessionLost`.
- **A final state is final.** `Shared::update` ignores a job already ended,
  so a thread returning late changes nothing and writes no second history
  row.
- **A failed remote job is followed by a ROLLBACK on the server.** A query
  stopped at the wrong moment can leave the session's connection *on the
  server* inside an aborted transaction, and every later job then fails with
  "Current transaction is aborted (please ROLLBACK)". A local ROLLBACK does
  not reach it, so it runs through `quack_query_by_name`; with nothing open,
  it fails harmlessly. Seen only under load (CI, or two copies of the suite
  at once: about one run in three), so its test is a stress loop of stops at
  varying moments.
- **Freeze tests wait for the server to run the query**, not just for
  `Running`: the thread can hold the job before the query reaches the
  server, and a local interrupt then ends it without the frozen server ever
  being involved.

**Nested columns in exports** (lists, structs, maps: `SHOW ALL TABLES`,
`list()`, `struct_pack()`). Each writer handles them its own way:
- **CSV** has no nested values, and arrow-csv refuses them. `nested_as_text`
  writes them as DuckDB text (`[a, b]`, `{x: 1}`, `{k: 1}`), the same as
  DuckDB's own `COPY ... TO` CSV. NULL stays an empty cell. The job's
  `columns` still report the query's types.
- **Parquet** is written with `set_coerce_types(true)`. DuckDB names a list's
  item `l` and a map's entries `entries`; the spec names are `list.element`
  and `key_value`, and strict readers want those.
- **Arrow IPC and Avro** keep them native.

A viewer that flattens arrays into columns named by index (`0`, `1`, …)
merges two list columns of one row into the same keys. `SHOW ALL TABLES`
then shows the column types where the names belong. The file is correct;
read it with DuckDB, pyarrow or fastavro to check.

**Tests and DuckDB threads.** A test that leaves DuckDB threads running at
exit (a forgotten session, a server still serving) **crashes the test
process with SIGSEGV after every test has passed**. Thaw the relay, end the
jobs, and close in order: the client before the server. Check the binary's
exit code, not only "test result: ok".

### The reaper (`share::Reaper`)

Quack runs a query whose client died or quit to its end: still running 390 s
later, past its idle and heartbeat timeouts. With
`ShareLimits::max_query_seconds` set, sharing starts a thread that, every
quarter of the limit (between 0.2 s and 15 s):
- reads `quack_active_connections()` (`query_started_at` is UTC);
- cancels every query older than the limit.

`quack_cancel` takes an attached catalog, so the reaper attaches the server
to itself (`quack_reaper`) and skips its own connection.

It is stopped before `quack_stop`, in `stop_sharing_sync` and in
`Storage::drop`. A reaper that cannot start fails the share, as a rejected
`memory_limit` does.

