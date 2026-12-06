# ADS-B Pulsar Client (Rust)

High-performance ADS-B feed client written in Rust. Connects to a dump1090 TCP socket and fans
SBS-1 messages out to one or more pluggable forwarding backends simultaneously (MQTT, Apache
Pulsar, local file, or custom implementations).

The name predates the transport split: in the stack, the live path is **MQTT** (this client →
a broker → `adsb-data-server` and the desktop app), and Pulsar is an optional extra leg for
the Spark/Delta pipeline. The crate is also a library: the desktop app uses it with
`default-features = false, features = ["mqtt"]` to read dump1090 directly or subscribe to the
broker.

## Features

- ⚡ **High Performance**: Async/await with Tokio, ~50k msg/s on Raspberry Pi 4
- 🔌 **Pluggable Backends**: MQTT, Apache Pulsar, file output, or custom `MessageForwarder` implementations
- 🔀 **Multi-Forwarder Fan-out**: Forward to several backends simultaneously (e.g., MQTT + Pulsar + file)
- 📡 **Receiver identity on the bus**: per-receiver topics, a retained location announcement, and `online` / `offline` availability (last will)
- 🔄 **Independent Failure Handling**: Each backend has its own retry queue; one failure doesn't affect others
- 💾 **Per-Forwarder Retry Queue**: Prevents data loss during transient backend failures
- 🔒 **Type Safety**: Leverages Rust's type system for correctness
- 📊 **Comprehensive Metrics**: Throughput, error rates, queue sizes (lock-free atomics), optionally served to Prometheus
- 🎯 **Zero-Copy Operations**: Efficient memory usage with `bytes` crate
- 🛡️ **Graceful Shutdown**: Handles SIGINT/SIGTERM signals properly
- 💓 **Stale-connection detection**: dump1090 heartbeats and a read inactivity timeout trigger a reconnect
- 🧪 **Test Mode**: Run without any backend for development
- 📝 **Structured Logging**: Using `tracing` for performance and clarity

## Comparison with Python Version

| Feature | Python | Rust |
|---------|--------|------|
| Runtime | CPython GIL | Tokio async (multi-threaded) |
| Memory Safety | Runtime | Compile-time |
| Typical Throughput | ~10k msg/s | ~50k+ msg/s |
| Memory Usage | ~50-100 MB | ~10-20 MB |
| Binary Size | N/A (interpreter) | ~5 MB (stripped) |
| Startup Time | ~500ms | ~50ms |
| Dependencies | Python + libs | Single binary |

## Installation

### Prerequisites

- Rust 1.75+ ([install from rustup.rs](https://rustup.rs/))
- **Protocol Buffers compiler (`protoc`)** - Required only for the `pulsar` feature (on by default); see [Building without Pulsar](#mqtt-when---forwarder-mqtt)
- An MQTT broker (Mosquitto) for the usual deployment, or an Apache Pulsar broker for the Pulsar leg

#### Install Protocol Buffers Compiler

**macOS:**
```bash
# Using Homebrew
brew install protobuf

# Or using MacPorts
sudo port install protobuf3-cpp

# Or download pre-built binary from:
# https://github.com/protocolbuffers/protobuf/releases
```

**Linux (Debian/Ubuntu):**
```bash
sudo apt-get install protobuf-compiler
```

**Linux (RHEL/CentOS):**
```bash
sudo yum install protobuf-compiler
```

**Verify installation:**
```bash
protoc --version
# Should output: libprotoc 3.x.x or higher
```

### Build from Source

```bash
cd adsb-feed/rust/adsb-pulsar-client

# Development build
cargo build

# Production build (optimized)
cargo build --release

# The binary will be at:
# - Debug: target/debug/adsb-pulsar-client
# - Release: target/release/adsb-pulsar-client
```

### Install System-Wide

```bash
cargo install --path .
```

## Usage

### Basic Usage — MQTT

```bash
# Connect to dump1090 and publish to a local MQTT broker (no Pulsar)
adsb-pulsar-client \
  --forwarder mqtt \
  --source-id raspberry-pi-01 \
  --socket-host 192.168.1.100 \
  --socket-port 30003 \
  --mqtt-broker 127.0.0.1 \
  --mqtt-topic adsb/prod/sbs/raw
```

In the stack, `make up` from `adsb-feed/` renders this client's configuration from
`adsb-stack.toml` and starts it after the broker and the recorder.

### Pulsar (the CLI's default forwarder)

```bash
# Connect to dump1090 and forward to Apache Pulsar
adsb-pulsar-client \
  --source-id raspberry-pi-01 \
  --socket-host 192.168.1.100 \
  --socket-port 30003 \
  --pulsar-broker pulsar://pulsar.example.com:6650 \
  --pulsar-topic persistent://kradsb/adsb/sbs-topic
```

### Write to a Local File

```bash
# Forward to a timestamped SBS-1 file (no Pulsar needed)
adsb-pulsar-client \
  --forwarder file \
  --file-path /var/log/adsb/messages.sbs \
  --socket-host 192.168.1.100 \
  --socket-port 30003
```

### Forward to Multiple Backends Simultaneously

```bash
# Pulsar + local file at the same time
adsb-pulsar-client \
  --forwarder pulsar \
  --forwarder file \
  --file-path /var/log/adsb/messages.sbs \
  --socket-host 192.168.1.100 \
  --socket-port 30003 \
  --pulsar-broker pulsar://pulsar.example.com:6650 \
  --pulsar-topic persistent://kradsb/adsb/sbs-topic
```

### Test Mode (No Backend)

```bash
# Count messages from dump1090 without forwarding anywhere
adsb-pulsar-client \
  --socket-host 192.168.1.100 \
  --socket-port 30003 \
  --test-mode
```

### Using Environment Variables

```bash
export ADSB_SOURCE_ID=my-receiver
export ADSB_SOCKET_HOST=192.168.1.100
export ADSB_SOCKET_PORT=30003
export PULSAR_BROKER=pulsar://pulsar.example.com:6650
export PULSAR_TOPIC=persistent://kradsb/adsb/sbs-topic

adsb-pulsar-client
```

### Server Mode (Listen for Connections)

```bash
# Listen on 0.0.0.0:30003 for incoming dump1090 connections
adsb-pulsar-client \
  --socket-host 0.0.0.0 \
  --socket-port 30003 \
  --connection-mode server \
  --pulsar-broker pulsar://localhost:6650
```

## Configuration Options

### Forwarder Selection

| Option | Default | Description |
|--------|---------|-------------|
| `--forwarder` | `pulsar` | Backend to use: `pulsar`, `mqtt`, `file`, `noop`. Repeat for multiple backends. `feed.example.toml` and the stack use `["mqtt"]` |
| `--file-path` | `adsb_messages_<timestamp>.sbs` | Output file path (used when `--forwarder file`) |

### Source and Socket

| Option | Default | Description |
|--------|---------|-------------|
| `--source-id` | `kraspberryPi` | Unique identifier for this data source |
| `--socket-host` | `10.0.0.200` | dump1090 host address |
| `--socket-port` | `30003` | dump1090 SBS-1 port |
| `--connection-mode` | `client` | TCP mode: `client` (connect out) or `server` (accept in) |

The receiver's position (`receiver_latitude`, `receiver_longitude`, `receiver_altitude`) is set
in the TOML file only (no flag). With `--forwarder mqtt` it is announced, retained, so the
recorder can keep each receiver's location history.

### Pulsar (when `--forwarder pulsar`)

| Option | Default | Description |
|--------|---------|-------------|
| `--pulsar-broker` | `pulsar://localhost:6650` | Pulsar broker URL |
| `--pulsar-topic` | `persistent://kradsb/adsb/sbs-topic` | Pulsar topic name |
| `--pulsar-batch-delay-ms` | `100` | Batch delay before sending (ms) |
| `--pulsar-batch-max-messages` | `100` | Max messages per batch |

### MQTT (when `--forwarder mqtt`)

The MQTT hop is the lightweight LAN transport between this client and local
consumers (`adsb-data-server`, the desktop app). Selecting **only** `--forwarder mqtt`
yields a deployment with no Apache Pulsar at all.

| Option | Default | Environment Variable | Description |
|--------|---------|----------------------|-------------|
| `--mqtt-broker` | `localhost` | `ADSB_MQTT_BROKER` | MQTT broker hostname or IP |
| `--mqtt-port` | `1883` | `ADSB_MQTT_PORT` | MQTT broker port |
| `--mqtt-topic` | `adsb/sbs/raw` | `ADSB_MQTT_TOPIC` | Topic carrying raw SBS-1 lines |
| `--mqtt-client-id` | *(source-id)* | `ADSB_MQTT_CLIENT_ID` | MQTT client id. Must be unique per node — brokers evict an existing session when a second client connects with the same id. |
| `--mqtt-qos` | `0` | `ADSB_MQTT_QOS` | QoS level: `0`, `1` or `2` |
| `--mqtt-per-receiver-topic` | `false` | `ADSB_MQTT_PER_RECEIVER_TOPIC` | Publish to `<mqtt-topic>/<source-id>` instead of `<mqtt-topic>`, so a recorder that serves several receivers stores each line under the one that heard it. Off by default because a recorder older than this listens to `<mqtt-topic>` only |

Besides the SBS-1 lines, the MQTT forwarder publishes, retained, the receiver's location on
`adsb/<stage>/receiver/<source-id>` (for the usual `adsb/<stage>/sbs/raw`; otherwise
`<mqtt-topic>/receiver/<source-id>`), and `online` on `.../receiver/<source-id>/availability`,
with `offline` as its last will. The weather service and the recorder use them.

`--mqtt-topic` stays the **base** topic even with per-receiver topics: weather, OpenSky and
every subscription derive from it, so do not append the id to it.

```bash
# Publish to both Pulsar and MQTT
adsb-pulsar-client --forwarder pulsar --forwarder mqtt --mqtt-broker 127.0.0.1

# No-Pulsar deployment: MQTT only
adsb-pulsar-client --forwarder mqtt --mqtt-broker 127.0.0.1
```

**Building without Pulsar.** Pulsar support is a cargo feature. Omitting it removes
the `pulsar` crate — and with it the **`protoc` build requirement**, which is the
main friction when cross-compiling or building on a Raspberry Pi:

```bash
cargo build --release --no-default-features --features cli,mqtt
```

QoS defaults to 0 and publishing is non-blocking. The client fans out to each
forwarder in turn, so a wedged MQTT broker must never stall the socket read loop
or the Pulsar leg; a full outbound queue is reported as a send error rather than
awaited.

### Configuration file

All settings can live in a TOML file, layered under environment variables and
CLI flags: **defaults < TOML < env < flag**. A file value is *not* overridden by
a flag's default — only by a flag actually passed.

```bash
adsb-pulsar-client --config /etc/adsb/feed.toml
```

See `feed.example.toml`. `--config` defaults to `/etc/adsb/feed.toml`; a missing
file is not an error.

### What did this node actually load?

With four layers in play, `--print-config` answers it — it dumps the effective
configuration as TOML and exits, so a running edge device can be interrogated
without guessing:

```bash
adsb-pulsar-client --config /etc/adsb/feed.toml --print-config
```


### Buffer and Reliability

| Option | Default | Description |
|--------|---------|-------------|
| `--recv-buffer-size` | `65536` | Socket receive buffer (bytes) |
| `--socket-timeout-secs` | `30` | dump1090 connect timeout; also the MQTT keep-alive |
| `--socket-read-timeout-secs` | `75` | Reconnect when nothing at all is read for this long (0 disables) |
| `--heartbeat-timeout-secs` | `90` | Reconnect when no data line (heartbeats excluded) arrives for this long: 1.5× dump1090's 60 s heartbeat |
| `--heartbeat-pattern` | `,000000,` | What marks a dump1090 heartbeat line; empty counts every line as data |
| `--initial-retry-delay-secs` | `1` | Initial reconnect backoff delay |
| `--max-retry-delay-secs` | `60` | Maximum reconnect backoff delay |
| `--max-retry-queue-size` | `1000` | Max messages in per-forwarder retry queue |
| `--max-line-buffer-size` | `100000` | Max line buffer size (bytes) |

### Diagnostics

| Option | Default | Description |
|--------|---------|-------------|
| `--test-mode` | `false` | Count messages without forwarding to any backend |
| `--log-level` | `info` | Logging level: `trace`, `debug`, `info`, `warn`, `error` |
| `--log-sample-rate` | `100` | Log statistics every N messages |

## Performance Tuning

### For Maximum Throughput

```bash
adsb-pulsar-client \
  --recv-buffer-size 131072 \
  --pulsar-batch-delay-ms 50 \
  --pulsar-batch-max-messages 200 \
  --log-sample-rate 1000
```

### For Low Latency

```bash
adsb-pulsar-client \
  --pulsar-batch-delay-ms 10 \
  --pulsar-batch-max-messages 50
```

### For Constrained Devices (Raspberry Pi Zero)

```bash
adsb-pulsar-client \
  --recv-buffer-size 8192 \
  --max-retry-queue-size 100 \
  --max-line-buffer-size 10000
```

## Running as a Systemd Service

The unit [`adsb-pulsar-client.service`](adsb-pulsar-client.service) is in this directory. It
reads every setting from `/etc/adsb/feed.toml` (start from [`feed.example.toml`](feed.example.toml)),
and `/etc/adsb/feed.env` can override single values through their environment variables. It
starts after dump1090 and, when co-located, after `adsb-data-server`: MQTT here is QoS 0 with
no persistence, so lines published before the recorder subscribes are lost.

```bash
sudo cp adsb-pulsar-client.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now adsb-pulsar-client
sudo journalctl -u adsb-pulsar-client -f
```

## Building for Raspberry Pi

Pi builds are **native arm64 Docker builds** on Apple Silicon, plus an armv7 build for 32-bit
nodes, all from `adsb-feed/rust/`:

```bash
make feed-arm64          # MQTT + metrics, no Pulsar, no protoc (~2 MB)
make feed-arm64-pulsar   # with Pulsar (installs protoc in the container)
make feed-armv7          # 32-bit Raspberry Pi OS
```

The feed client runs on every node, 32-bit included; the recorder (`adsb-data-server`, DuckDB)
only on 64-bit ones. Installation, systemd and fleet configuration:
[`../docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md).

## Logging

The client uses structured logging with the `tracing` crate.

### Logging Levels

```bash
# Verbose debugging
RUST_LOG=debug adsb-pulsar-client [options]

# Production (default)
RUST_LOG=info adsb-pulsar-client [options]

# Minimal logging
RUST_LOG=error adsb-pulsar-client [options]

# Module-specific logging
RUST_LOG=adsb_pulsar_client=debug,pulsar=info adsb-pulsar-client [options]
```

## Metrics and Monitoring

The client logs periodic statistics:

```
Statistics: Messages: 15234, Errors: 2, Queue: 0, Throughput: 1523.4 msg/s, Sent: 3.45 MB, Received: 3.52 MB
```

### Prometheus Metrics

The `metrics` feature is on by default (the edge build names it explicitly). The endpoint is
off until a port is set:

| Option | Default | Environment Variable | Description |
|--------|---------|----------------------|-------------|
| `--metrics-port` | `0` (off) | `ADSB_METRICS_PORT` | Serve `/metrics` on this port; the stack uses 8790 |
| `--metrics-bind` | `127.0.0.1` | `ADSB_METRICS_BIND` | Address it binds |

`adsb_feed_messages_received_total` and `last_meaningful_message_seconds` tell whether data is
flowing better than a few seconds of row counts on a sparse receiver.

## Troubleshooting

### Connection Refused

```bash
# Verify dump1090 is running and listening
netstat -tlnp | grep 30003

# Test connection manually
telnet 192.168.1.100 30003
```

### Pulsar Connection Failed

```bash
# Verify Pulsar broker is accessible
curl http://pulsar-broker:8080/admin/v2/clusters

# Check topic exists
pulsar-admin topics list kradsb/adsb
```

### High Memory Usage

Reduce buffer sizes:

```bash
adsb-pulsar-client \
  --max-retry-queue-size 100 \
  --max-line-buffer-size 10000
```

### Messages Not Appearing in Pulsar

Enable debug logging:

```bash
RUST_LOG=debug adsb-pulsar-client [options]
```

## Development

All development follows TDD (Red → Green → Refactor). See [`docs/DESIGN.md`](docs/DESIGN.md) for
interface documentation and the custom forwarder guide.

### Run Tests

```bash
# All tests in this crate (unit + integration + doc-tests)
cargo test -p adsb-pulsar-client

# Verify the edge build (no Pulsar) still compiles and passes
cargo test -p adsb-pulsar-client --no-default-features --features cli,mqtt,metrics
```

### Format and Lint

```bash
cargo fmt --check
cargo clippy -- -D warnings
```

### Generate Documentation

```bash
cargo doc --no-deps --open
```

## Architecture

```
┌──────────────────┐
│    dump1090      │
│  (SBS-1 TCP)     │
└────────┬─────────┘
         │ raw bytes
         ▼
┌──────────────────────────────────────────────────────────┐
│                   ADSBFeedClient                         │
│                                                          │
│  TcpStream → LineBuffer (BytesMut) → forward_message()  │
│                                            │             │
│                                  ┌─────────┴──────────┐  │
│                                  │   Fan-out loop      │  │
│                                  └──┬──────────────┬───┘  │
│                                     │              │      │
│                    retry_queues[0]  │    retry_queues[N]  │
└─────────────────────────────────────┼──────────────┼──────┘
                                      ▼              ▼
                              Forwarder #0     Forwarder #N
                           (MqttForwarder)  (PulsarForwarder / FileForwarder / …)
                                      │              │
                                      ▼              ▼
                                MQTT broker     Apache Pulsar, /var/log/…
```

Each forwarder manages its own connection lifecycle and retry queue. A failure in one backend does
not affect message delivery to the others. See [`docs/DESIGN.md`](docs/DESIGN.md) for a full
interface reference and design rationale.

## License

MIT OR Apache-2.0

## Contributing

Contributions welcome! Please ensure:

1. Code is formatted with `cargo fmt`
2. All tests pass with `cargo test`
3. No clippy warnings with `cargo clippy`
4. Documentation is updated
