# Deploying the ADS-B edge stack to a Raspberry Pi

> **This document is about a deployed Raspberry Pi.** For running the stack on a
> development machine, use `make up` from the repo root — see `QUICKSTART.md` and
> the `run-adsb-stack` skill. The two are independent: the Pi path uses
> `/etc/adsb/*.toml` and systemd, the dev path uses `adsb-stack.toml` and `.run/`.

Two binaries, deployed independently:

| Binary | Role | Architecture |
|---|---|---|
| `adsb-pulsar-client` | dump1090 → MQTT (and optionally Pulsar) | any, incl. 32-bit ARM |
| `adsb-data-server` | MQTT → DuckDB, Quack sharing, query API | **aarch64 / x86_64 only** |

DuckDB has no 32-bit ARM support, so a Pi Zero or a Pi 3 on a 32-bit OS can run
the feed client only; storage must live on a 64-bit node. A mixed fleet is
therefore the normal case, not an edge case.

## Building the Pi artifacts

On an **Apple Silicon Mac this is not a cross-compile.** The host is `arm64`
and the Pi is `aarch64` — the same architecture — so a `--platform linux/arm64`
container builds *natively* under Docker's VM. There is no cross toolchain to
configure, and DuckDB's bundled C++ amalgamation compiles with the container's
own gcc.

```bash
cd rust
make feed-arm64      # ~19s,    2.1 MB
make server-arm64    # ~12 min, 50 MB (bundled DuckDB 2.0.1, statically linked)
make edge-arm64      # both
```

Measured on an M-series Mac, 16 CPUs / 7.7 GB Docker VM. Both artifacts were
verified as `ELF 64-bit LSB pie executable, ARM aarch64` and smoke-tested in an
`aarch64` Debian container: `adsb-data-server` opens DuckDB, creates the
database file and starts its MQTT source. The DuckDB 2.0.1 build was also run
on Debian bookworm (glibc 2.36) with Quack sharing on: it shares, and stops
sharing on exit.

The 50 MB is mostly DuckDB statically linked (38 MB on DuckDB 1.5.5) — budget for it on a small SD card. The
feed client, which a 32-bit node runs alone, stays at 2.1 MB.

### What does not work, and why

- **`cross` fails on Apple Silicon.** Its images are x86_64, and
  `rust-toolchain.toml` pins 1.92, so it tries `rustup toolchain add
  1.92-x86_64-unknown-linux-gnu` and rustup refuses a non-host toolchain.
- **Do not compile `adsb-data-server` on the Pi.** The bundled DuckDB build is
  heavy in both time and RAM; a Pi will thrash or OOM.
- **Parallelism must be capped, twice over, on an 8 GB Docker VM.** The release
  profile sets `codegen-units = 1` (right for a small, fast edge binary), so
  every parallel `rustc` holds a whole crate's codegen in one unit.
  - At the default job count, `arrow-cast` is SIGKILLed by the OOM killer.
  - At `-j 4`, the *C++* side fails instead: DuckDB's unity-build translation
    units (`ub_src_*.cpp`) each take GBs in `cc1plus` at `-O3`, and cc-rs
    reports the kill as a bare `exit status: 1` — no "Killed", no signal, which
    makes it read like a compile error rather than memory exhaustion.

  Hence `JOBS = 4` for the feed client and `SERVER_JOBS = 2` for the data
  server. Measured good at 2: peak ~1.1 GiB, 9m44s. Cap parallelism rather than
  weakening the profile — the profile is what keeps the shipped binary small.

### What CI proves for the Pi 3 fleet

The fleet is Raspberry Pi 3 (Cortex-A53) on Raspberry Pi OS bookworm, both
64-bit and 32-bit. Two jobs in `.github/workflows/ci.yml` build the feed client
(`cli,mqtt,metrics`, the same as `make feed-arm64`):

| Job | Runner | Target | Checks |
|---|---|---|---|
| `edge-arm64` | `ubuntu-24.04-arm` (native) | `aarch64-unknown-linux-gnu` | ELF aarch64, glibc ≤ 2.36, `--help` runs |
| `edge-armv7` | `ubuntu-latest` (cross) | `armv7-unknown-linux-gnueabihf` | ELF 32-bit EABI5 hard-float, glibc ≤ 2.36 |

The build host's CPU does not affect the binary: nothing sets
`target-cpu=native`, so the default baselines apply, and the A53 runs both.
**glibc is what decides compatibility.** Both jobs build inside
`rust:1.92-bookworm` (glibc 2.36), and `.github/scripts/check-glibc-ceiling.sh`
fails the job if the binary needs a newer symbol version. Building directly on
the Ubuntu 24.04 runner would link against 2.39, and the binary would then fail
on the Pi with `GLIBC_2.xx not found`.

The armv7 build is a plain cross-compile with no `cross` tool and no QEMU.
With these features the feed client has no C dependencies, so the only extra
piece is bookworm's `gcc-arm-linux-gnueabihf`, used as the linker. The arm64
job used to run under QEMU on an x86_64 runner and took about 14 minutes;
running natively, each job takes about a minute.

Not covered: running on real Pi 3 hardware with 1 GB of RAM, and ARMv6 boards
(Pi Zero/1), which would need `arm-unknown-linux-gnueabihf`.

### Feed client without Pulsar

Omitting Pulsar drops the `pulsar` crate and with it the **`protoc` build
requirement**, which is the main friction when building for the edge:

```bash
cargo build --release -p adsb-pulsar-client --no-default-features --features cli,mqtt
```

Verified: that dependency graph contains neither `pulsar` nor `prost`.

## Installing

```bash
make deploy PI_HOST=pi@raspberrypi.local
# then, on the Pi:
sudo bash /tmp/install-edge.sh
```

`install-edge.sh` detects the architecture and skips the data server on 32-bit
nodes. It is idempotent, and it **never overwrites an existing config** — a new
one lands as `*.toml.new` so an upgrade cannot silently change a running node's
settings.

Edit `/etc/adsb/feed.toml` (and `data-server.toml`) before starting — unless you
shipped rendered configs, below.

### Identities, and the stage convention

**`source_id` is an identity on a shared bus.** It is stamped onto every stored
record, and the MQTT client id derives from it: publishers use it verbatim,
subscribers append `-sub`. Two rules follow, and they pull in opposite
directions:

- A feed node and the recorder that stores its data **must share `source_id`**.
  The recorder stamps *its own* value onto every record, so a mismatch makes the
  data claim the wrong receiver. They do not collide on the broker because only
  one of them subscribes.
- Any *additional* subscriber — a desktop app, a second recorder — **must not**
  reuse it, or it takes an id already in use and the two evict each other in a
  reconnect loop.

Ids also carry the deployment **stage**, and the topic is scoped to match:

```
source_id  =  <site>-<stage>          e.g. pi-roof-prod
mqtt_topic =  adsb/<stage>/sbs/raw    e.g. adsb/prod/sbs/raw
```

The topic is the stronger guard of the two: distinct ids stop clients evicting
each other, but only a distinct topic stops a development feed writing into this
recorder's database. It is a convention, not enforcement — the clients have no
MQTT credentials, so nothing stops a misconfigured publisher.

### Shipping configs instead of editing on the Pi

`make deploy` sends the generic `*.example.toml` by default. For a fleet, author
one file per stage in `deploy/` and render it per node — the shared values
(`source_id`, topic, Quack token) are then written once and cannot drift:

```bash
cp deploy/fleet-template.toml deploy/prod.toml    # gitignored: hostnames + token
make render-fleet F=deploy/prod.toml
cd rust && make deploy PI_HOST=pi@pi4.lan CONFIG_DIR=../deploy/.rendered/pi4
```

`install_config` still refuses to overwrite a live `/etc/adsb/*.toml` — a new one
lands as `*.toml.new` — so this configures a *new* node and stages an upgrade for
an existing one. See `deploy/README.md`.

## The broker

Everything downstream of dump1090 goes through MQTT, so the node needs a broker:
`apt install mosquitto`, or the compose stack at `infrastructure/mqtt/`. It does
not have to run on the same node as the feed client — `mqtt_broker` is just an
address — but co-locating it with the recorder is the usual choice.

**Mosquitto 2.x ships closed.** With no `listener` directive its default
listener binds `localhost` and refuses remote anonymous clients, so a broker
installed from `apt` and left alone accepts the local feed client and **nothing
across the LAN** — the desktop app then sees no live aircraft with no error that
names the cause. Copy `infrastructure/mqtt/mosquitto.conf`, or at minimum:

```conf
listener 1883
allow_anonymous true    # LAN-local bus; see the warning below
persistence false
```

`allow_anonymous true` means anyone who can reach port 1883 can read the feed
and publish to it. That is acceptable on a trusted LAN and nowhere else — never
port-forward it.

**The clients cannot authenticate.** There is no `mqtt_username`/`mqtt_password`
in `Config`; `allow_anonymous false` therefore locks out the feed client and the
recorder along with everyone else. The isolation mechanism is the network, not
the broker: keep 1883 on a trusted segment, and put a proxy in front of it if
that is not enough. Adding credentials means adding the fields and passing them
through `MqttOptions::set_credentials` on both ends first.

`persistence false` is deliberate: the ADS-B feed is a live stream, so a
disconnected subscriber has missed nothing it can still use, and persistence
only costs SD-card writes. Durability is the recorder's job, in DuckDB.

### Start order, and what systemd does not guarantee

QoS 0 plus no persistence means **anything published before the recorder
subscribes is gone**. `adsb-data-server.service` carries
`After=mosquitto.service` and `adsb-pulsar-client.service` carries
`After=adsb-data-server.service`, so a boot brings them up in the right order.

`After=` is ordering only, not a dependency: it says "not before", never "only
if it worked". A recorder that starts and then crashes still lets the feed
start, and the feed will happily publish into a topic nobody is reading. That
is the intended posture for an edge node — the feed must not stop because
storage is broken — but it means **`systemctl is-active` on both units is not
proof that anything is being recorded.** Check `row_count`, as below.

The window is small in practice (the recorder subscribes within a second or
two of starting) and costs a few seconds of positions after a reboot. It is not
worth engineering away; it *is* worth knowing about before you go hunting for a
gap in the data at every restart.

### When two clients fight

The MQTT client id derives from `source_id`. Brokers evict an existing session
when a second client connects with the same id, so two nodes sharing a
`source_id` — or one node with a leftover process — knock each other off in a
loop. The feed client detects this and says so outright after a few short-lived
connections:

```
MQTT connection to localhost:1883 keeps dropping (2 times). Another client is
probably connected with the same id ('pi-roof') and evicting this one --
check for a second adsb-pulsar-client, or set a distinct mqtt_client_id.
```

Reconnects are paced by the client itself (100 ms doubling to 30 s), and the
attempt counter resets only after a connection has held for 30 s — an eviction
storm connects *successfully* every time, so resetting on connect would leave it
spinning. Set `mqtt_client_id` explicitly if one node must run two feed clients.

## Resource limits

The two units are deliberately not interchangeable:

| | `adsb-pulsar-client` | `adsb-data-server` |
|---|---|---|
| `MemoryMax` | 100M | **512M** |
| Why | parses lines, forwards bytes | DuckDB wants ≥125 MB **per thread** |

Copying the feed client's 100M to the data server gets it OOM-killed on its
first real query. This is the single most likely deployment mistake.

## Quack sharing

Off by default (`share = false`). Before enabling it:

- The `quack` extension is **not** statically linked into the bundled DuckDB
  build. First use downloads it from `extensions.duckdb.org`, so the host needs
  outbound network and a writable extension directory. The unit sets
  `HOME=/var/lib/adsb` for exactly this; a read-only home makes sharing report
  `Unavailable` rather than fail loudly.
- **A token grants full read *and* write** access to every table.
- The Quack server terminates **no TLS**. A client attaching to a remote daemon
  assumes HTTPS and needs `DISABLE_SSL true` without a reverse proxy — needing
  that flag is the signal your deployment is missing its proxy.

Treat it as homelab-grade on a trusted LAN. Never port-forward it.

### Limits for what clients run

A desktop's SQL tab runs free-form queries **on the recorder** (pushdown). The
recorder applies three settings before it starts serving
(`ShareLimits`, `share::start`), and enforces a fourth itself. Set them in `[nodes.recorder]` of
`fleet-template.toml` or in `[storage]` of `adsb-stack.toml`:

| Setting | DuckDB setting | Template | Why |
|---|---|---|---|
| `share_memory_limit` | `memory_limit` | `"384MB"` | Under `MemoryMax=512M`: a heavy query spills to `<db>.tmp` or fails with *Out of Memory* instead of the kernel killing the recorder. Bounds the **whole instance**, recording included. DuckDB's default is 80% of RAM, above `MemoryMax` on a Pi |
| `share_stream_buffer_bytes` | `quack_server_stream_buffer_bytes` | 32 MiB | Per-stream buffer (default 256 MiB, capped by DuckDB at a quarter of the memory limit) |
| `share_max_connections` | `quack_server_max_connections` | unset (1024) | Counts **TCP connections, not clients**. A client opens one per CPU thread for read-ahead and the server keeps idle ones 300 s: with a cap of 32, one 16-core desktop locked out the next. Leave unset unless measured |
| `share_max_query_seconds` | none: the recorder's own reaper (`share::Reaper`) | 600 | Cancels any client query older than this. A query whose desktop was killed, or quit while it ran, otherwise **runs to its end** on the recorder: measured still at 100% CPU 390 s later, past Quack's 300 s idle timeout and 60 s heartbeat lease. The desktop cancels its own queries when it quits cleanly; this covers the rest |

An invalid value (`share_memory_limit = "lots"`) leaves the database
**unshared**, with the reason in a WARN line; recording continues. An existing
`adsb-stack.toml` predates these keys (`make config` never overwrites): add them
by hand, or the recorder keeps DuckDB's defaults.

### Upgrading DuckDB (1.5.5 → 2.0.1)

The upgrade is one-way, and Quack does not work across the two versions
(`adsb-data-engine/docs/DESIGN.md` → DuckDB 2.0). On every node and desktop:

1. **Stop** the recorder and every desktop pointed at it. A clean stop
   checkpoints, so no WAL is left for the new version to replay.
2. **Back up** each database: the recorder's `db_path`, and on each desktop
   `adsb_history.db` and `adsb_local.db` under the app-data directory. These
   backups are the only way back: files that 2.0.1 creates cannot be opened by
   1.5.5, and nothing converts them back.
3. **Check** the backup copies before trusting them:
   `cargo run --release -p adsb-data-engine --example db_compat_probe -- <copy>`
   built on the old pin and on the new one; the two outputs must be identical.
4. **Deploy** the recorder and the desktops together. A remote desktop on the
   other version shows storage as unavailable until both sides match; it never
   falls back to its own file.
5. Any other Quack client (a `duckdb` CLI, notebooks, the webapp attaching the
   share) needs DuckDB 2.0.1 as well.
6. **Check the share token is at least 4 characters.** The 2.0.1 Quack server
   rejects shorter tokens, which 1.5.5 accepted. The recorder does not stop: it
   keeps recording, logs a WARN (`Quack server token must be at least 4
   characters long`), and serves nothing, so remote desktops cannot attach.
7. The 2.0.1 `adsb-data-server` binary is about 50 MB (38 MB before). Check
   the free space on small SD cards.

## Pointing a desktop at this node

The desktop has **two independent planes**, and a Pi deployment has to satisfy
both:

| Plane | Desktop setting | Serves from |
|---|---|---|
| Live aircraft | `[mqtt].host` = this node | the broker, port 1883 |
| History | `[remote].uri` = `quack:<host>:9494` + `token` | `adsb-data-server`, Quack sharing on |

Setting only the second is the common mistake: history loads, live map stays
empty. From the developer machine, `make remote` sets both — see
`QUICKSTART.md` topology 3 and the `run-adsb-stack` skill.

History over Quack additionally needs `share = true` in
`/etc/adsb/data-server.toml` (off by default, see above). The live plane needs
only a reachable broker.

## Verifying a node

```bash
systemctl status adsb-pulsar-client adsb-data-server
journalctl -u adsb-data-server -f

# Is data landing?
curl -s -X POST localhost:8787/tools/getStorageStats -d '{}' | python3 -m json.tool

# Watch the raw feed
mosquitto_sub -h localhost -t 'adsb/sbs/raw' -C 5

# ... and from ANOTHER machine, which is what the desktop actually does.
# Works locally but not remotely => the mosquitto listener is still localhost-only.
mosquitto_sub -h raspberrypi.local -t 'adsb/sbs/raw' -C 5
```

Watch RSS against `MemoryMax` for at least an hour of real traffic before
calling a node good.
