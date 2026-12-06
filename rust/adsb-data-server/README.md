# adsb-data-server

Headless ADS-B recorder. Consumes a live SBS-1 feed over MQTT, records it to
DuckDB, and exposes the result to other processes — no GUI, and no Apache
Pulsar required.

```
adsb-pulsar-client(s) ──MQTT──┐                                 ┌─► Quack share  SQL ATTACH (desktop, notebooks)
  (any arch)                  │                                 │
adsb-weather-server ──MQTT────┼──► adsb-data-server ──► DuckDB ─┼─► HTTP tool API  read-only JSON
adsb-opensky-server ──MQTT────┘      (aarch64 only)             └─► /metrics       Prometheus
```

It records, from one MQTT connection:

- **SBS-1 lines** from every feed, each under the receiver that heard it (see [Receivers](#receivers));
- **receiver locations**, announced retained by each feed, into the location history;
- **weather grids** from the weather service (`weather_snapshots`), one row per model hour;
- **OpenSky states and tracks** from the OpenSky service (`opensky_states`, `opensky_tracks`; `record_opensky`, on by default). They never go into `positions`: coverage and range stay the receivers' own.

The weather and OpenSky topics are derived from `mqtt_topic` by the same rules as
the services that publish them, unless set explicitly.

## Why this is a separate process

DuckDB takes an **exclusive file lock**, so exactly one process may own the
database. Keeping that constraint out of `adsb-pulsar-client` lets the feed
client stay a small binary that also runs on 32-bit nodes — where DuckDB cannot
go at all. A mixed fleet therefore runs the feed client everywhere and this
daemon only on `aarch64` nodes.

The ingest path is not implemented here. It lives in
`adsb_data_engine::ingest`, shared with the Tauri desktop app so the two cannot
drift; this crate supplies the headless wiring — a source, a `NoopSink`, and
the serving surfaces. The engine's [README](../adsb-data-engine/README.md) covers
the schema and the storage API.

## Run

```bash
cargo run -p adsb-data-server -- --config ./data-server.example.toml
```

Configuration layers, lowest to highest: struct defaults < TOML file <
environment variable < CLI flag. A file value is **not** overridden by a flag's
default — only by a flag the operator actually passes.


### What did this node actually load?

With four layers in play, `--print-config` answers it — it dumps the effective
configuration as TOML and exits, so a running edge device can be interrogated
without guessing:

```bash
adsb-data-server --config /etc/adsb/data-server.toml --print-config
```

Deploying on a Raspberry Pi (native `aarch64` build, systemd, fleet configuration):
[`../docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md). In a local stack, `make up` from
`adsb-feed/` renders this crate's config from `adsb-stack.toml` and starts it after the
broker.

## Receivers

One recorder serves several receivers. A feed with `per_receiver_topic` publishes to
`<mqtt_topic>/<source_id>`; the recorder subscribes to both `<mqtt_topic>` and
`<mqtt_topic>/+` and gives each receiver its own ingest pipeline, so two receivers'
fixes are never merged and every row is stored under the receiver that heard it. Lines
on the base topic belong to the recorder's own `source_id`.

Each receiver's position is a history of dated periods (`receiver_locations`, SCD2):
feeds announce theirs (retained), and at start-up the recorder records its own
`receiver_latitude` / `receiver_longitude` / `receiver_altitude_ft` (a no-op when the
position has not changed; a receiver with stored fixes but no history gets a first
period stretched back to its oldest fix). Read and edit it with the `receiver` subcommand, which works while the recorder
runs (when the file is locked, the change goes through the Quack share):

```bash
adsb-data-server --config data-server.toml receiver list
adsb-data-server --config data-server.toml receiver history --receiver pi-north
adsb-data-server --config data-server.toml receiver move --lat 47.1 --lon -1.6 --at 2026-10-01
adsb-data-server --config data-server.toml receiver correct --from 2026-10-01 --lat 47.1 --lon -1.6
adsb-data-server --config data-server.toml receiver remove --from 2026-10-01
```

`--receiver` defaults to this node's `source_id`; instants accept `now`, epoch
milliseconds, a date (midnight UTC) or RFC 3339. From `adsb-feed/`, `make receivers`,
`make receiver-history R=<id>` and `make receiver ARGS=...` wrap it.

## Serving surfaces

| Surface | Access | Notes |
|---|---|---|
| HTTP tool API, `http_port` (default 8787) on `http_bind` (default `127.0.0.1`) | read-only JSON, **no authentication** | `POST /tools/<name>`: storage stats, aircraft and flight summaries, trajectories, time distribution, heatmap, events, weather snapshots, scenarios, `lookupFlightInfo`. Shared with the desktop app and the agent, so all three answer identically. `http_port = 0` disables it; binding beyond loopback is a deliberate choice |
| `/metrics` | Prometheus text, same listener | `adsb_recorder_*`: row counts per table, database size, oldest/newest record, `storage_up`. Statistics are cached and refreshed in the background, so scrapes never contend with ingest |
| Quack share (`share`, `share_uri`, default port 9494) | full SQL, read **and write** | Off by default. The token grants write access to every table and the server terminates no TLS — homelab-grade on a trusted LAN only |

Mutating operations are deliberately absent from the HTTP surface.

`lookupFlightInfo` asks adsbdb.com for an aircraft's airframe and a callsign's route,
caches the answer in DuckDB (`aircraft_info`, `flight_routes`, `airports`), and serves
the cache afterwards.

### Share limits

The share runs in the recorder's own DuckDB instance, so a heavy client query competes
with recording. These settings bound it; all are optional, and the templates set them
for a Pi.

| Setting | Effect |
|---|---|
| `share_memory_limit` (e.g. `"384MB"`) | DuckDB `memory_limit` for the **whole instance**: keep it under the service's `MemoryMax`, so a query spills or fails instead of the recorder being OOM-killed |
| `share_max_connections` | `quack_server_max_connections`. Counts TCP connections, and a client opens one per CPU thread: a small cap locks out a second desktop. Usually left unset |
| `share_stream_buffer_bytes` | `quack_server_stream_buffer_bytes`, the per-stream buffer (capped by DuckDB at a quarter of `memory_limit`) |
| `share_max_query_seconds` (templates: 600) | Cancels any client query older than this. Without it, a query whose client was killed, lost its network or went to sleep runs to its end: Quack never stops it |

Keep `share_max_query_seconds` above the longest legitimate query, and above the desktop
SQL workbook's own 5-minute timeout, so the desktop reports its own timeout first.

## Maintenance

Every `checkpoint_secs` (default 300 s; 0 disables the whole loop) the daemon,
in this order:

1. **Quarantines impossible positions.** Fixes farther than 500 NM from
   the receiver that heard them, or unreachable from every
   neighbouring fix of the same aircraft at 1000 kt, move from `positions` to
   `rejected_positions` (kept, with reason, distance and implied speed). Each
   tick sweeps up to 60 s ago and re-covers the previous 10 min. The first tick
   after a start covers the whole history. The range test measures each fix from
   the receiver location period that covers it (see [Receivers](#receivers)), and
   falls back to the configured `receiver_latitude` / `receiver_longitude`; with
   neither, only the speed test runs. On open, speed rejects recorded before `implied_speed_kt`
   existed are moved back to `positions` to be re-judged.
2. **Prunes** to `retention_hours`, when set (rejected positions included).
3. **Checkpoints** the WAL.

## Build

```bash
cargo build -p adsb-data-server --release
```

Requires `aarch64` or `x86_64` — DuckDB does not support 32-bit ARM. No
`protoc` needed: this crate depends on `adsb-pulsar-client` with
`default-features = false, features = ["mqtt"]`, so the `pulsar` crate (and its
protobuf build step) is never pulled in.
