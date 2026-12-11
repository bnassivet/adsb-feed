# Quickstart

Everything is configured from **`adsb-stack.toml`** and driven from the
**`Makefile`**. Run `make` on its own to list targets.

The stack is four processes joined by an **MQTT broker**: `adsb-pulsar-client`
reads dump1090 and publishes raw SBS-1 to a topic; `adsb-data-server` subscribes
and records to DuckDB; the desktop app displays. The broker is what lets the
receiver live on a different machine from the UI, and what lets the recorder
keep working when the app is closed. No Apache Pulsar is involved — that stays
an optional extra leg for the Spark/Delta pipeline. Design detail:
[`rust/adsb-pulsar-client-desktop/docs/DESIGN.md` §27](rust/adsb-pulsar-client-desktop/docs/DESIGN.md#message-sources--the-mqtt-broker).

```bash
make config    # once: copy adsb-stack-template.toml -> adsb-stack.toml
make skills    # once: link skills/ into .claude/
make build     # cargo build --release
make doctor    # check config, binaries, docker, ports before starting anything
```

`adsb-stack.toml` is **gitignored** — it is your machine's copy, like a `.env`.
It holds your antenna's real position, local paths and a Quack token, none of
which belong in someone else's checkout. `adsb-stack-template.toml` is the
tracked version; edit that only when adding a setting everyone should get.
`make config` never overwrites an existing file.

Set your antenna's real position in `[receiver]` before anything else — it is
the map centre, the origin for the mock feed, the reference for
detection-range analysis, and what the recorder measures against when it
quarantines decode glitches beyond 500 NM (a wrong position quarantines real
traffic; the rows stay in `rejected_positions`). The desktop keeps its own copy
in Settings → Receiver Location, used by its embedded-mode sweep and the radar.
Keep the two the same.

## 1. All-local development

No receiver and no Pulsar needed — `dump1090.mock = true` is the default, which
starts six simulated aircraft orbiting the coordinates in `[receiver]`.

```bash
make up          # broker -> data server -> feed
make verify      # confirms rows are actually being recorded
make up-desktop  # ... and the desktop app (backgrounded)
make logs N=desktop
make down        # stops everything, desktop included
```

`make reap` clears orphans if a previous run left something holding a port.

**A second stack in parallel.** `STACK=<name>` selects one; unset behaves exactly
as above, so nothing needs renaming.

```bash
make config STACK=prod   # creates adsb-stack-prod.toml
make up     STACK=prod   # its own .run/prod/, database, logs and broker
make paths  STACK=prod   # which files am I actually using?
```

Rendered configs, PIDs, logs, the database and the docker compose project are
all keyed by the name. **Ports are not** — set them in the second stack's own
`[mqtt]`, `[storage]`, `[dump1090]` and `[agents]`, and `make doctor STACK=prod`
reports what still collides.

The desktop app can run twice — set `[desktop].dev_port` and
`[desktop].tool_port` (`:3200` and `:8788` are the defaults) and the rest
follows. Each instance keeps its **own DuckDB and
settings** in `<app-data>/<stack>/`, so dev and prod history never mix, and talks
to its own stack's agent. A named stack builds into `rust/target-desktop-<name>`,
so the first run compiles from scratch (~10 min, several GB) and says so.

With a real receiver, set `dump1090.mock = false` and point `[dump1090]` at it.

**The desktop reads dump1090 directly here, not through the broker.** Its
`source_kind` defaults to `socket`, and locally that is the same `:30003` the
feed client uses — one hop less for the same data. The MQTT path is still
exercised by the recorder, which is what `make verify` checks. To put the
desktop on the broker too, launch it with
`ADSB_SOURCE_KIND=mqtt ADSB_MQTT_BROKER=localhost npm run tauri dev`, or set it
in **Settings → Connection → Feed Source**.

## 2. With the AI agents

Chat, voice and simulated trajectories. Needs an LLM endpoint — LM Studio on
`:1234` by default, configured at `agents.llm_base_url`.

```bash
make up-agents   # adds adsb-agent (:8000) and adsb-simulation-agent (:8300)
```

## 3. Desktop against a Raspberry Pi

The Pi records; this machine only displays. Nothing runs locally — no broker, no
feed, no recorder.

**Two independent planes both have to point at the Pi**, and forgetting the
second is the classic misconfiguration: history loads fine while the live map
stays empty.

| Plane | Setting | Applied |
|---|---|---|
| History | `[remote].uri` + `token` → Quack `ATTACH` | first launch only |
| Live feed | `[mqtt].host` → the Pi's broker | every launch |

Set `[remote].uri` (e.g. `quack:raspberrypi.local:9494`), `[remote].token`, and
`[mqtt].host` to the Pi's hostname, then:

```bash
make remote
```

`make remote` exports both — `ADSB_REMOTE_URI` for history and
`ADSB_SOURCE_KIND=mqtt` plus the broker address for the live feed. It warns if
`mqtt.host` is still `localhost`, which would read a feed that is not there.

The storage mode is seeded on **first launch only**; afterwards change it in
**Settings → History Storage**. The live source has no such rule — the
environment wins every launch.

To set the Pi up in the first place, see `rust/docs/DEPLOYMENT.md` — that path
uses `make edge-arm64`, `make deploy` and `install-edge.sh` with systemd, and is
independent of the local tooling here.

## 4. Dev and prod side by side

The common pairing: the all-local dev stack for development, and a prod stack
that is a **client** of the Pi fleet. Both at once, on this machine.

```bash
# once
make config STACK=prod          # -> adsb-stack-prod.toml (gitignored)
$EDITOR adsb-stack-prod.toml    # the Pi's hostname, the Quack token, and
                                # ports that differ from the dev stack's

# every day
make up-desktop                 # dev:  local broker, feed, recorder, desktop
make client STACK=prod          # prod: desktop + agents against the Pi fleet

make status ; make status STACK=prod
make down   ; make down   STACK=prod
```

Give the prod stack its own ports — nothing derives them:

| | dev | prod |
|---|---|---|
| `[desktop].dev_port` / `tool_port` | 3200 / 8788 | 3210 / 8798 |
| `[agents].agent_port` / `sim_agent_port` | 8000 / 8300 | 8010 / 8310 |
| `[storage].http_port` | 8787 | 8797 |
| `[receiver].id` | `<host>-dev` | `<host>-prod` — and **not** the fleet's id |

Each window shows its stage as a badge in the top bar — blue for `dev`, amber
for `prod`. It is read from `receiver.id`'s suffix, so an id without one shows
no badge; `make doctor` warns about that.

`make doctor STACK=prod` reports what still collides. The two desktops keep
separate history (`<app-data>/prod/`), separate settings, and each talks to its
own stack's agent.

## 5. Split fleet: feed Pi → recorder Pi → this desktop

The receiver and the recorder on separate machines, with this Mac as a pure
client. Nothing runs locally — no broker, no feed, no recorder.

```
[Pi 3, armv7]                   [Pi 4, aarch64]                  [macOS]
dump1090 → adsb-pulsar-client ──MQTT──→ mosquitto → adsb-data-server
                                  :1883                    ↓  ↓
                                            :1883 (live) ──┘  └── :9494 (history)
                                                     ↓              ↓
                                                    this desktop + agents
```

**Fleet config lives in `deploy/`**, not in `adsb-stack.toml` — deployed nodes
have a different lifecycle from the dev stack (`/etc/adsb` and systemd, versus
`.run/` and `stack.sh`). One authored file per stage renders both nodes:

```bash
cp deploy/fleet-template.toml deploy/prod.toml   # gitignored, like adsb-stack.toml
$EDITOR deploy/prod.toml                          # hostnames, site id, token
make render-fleet F=deploy/prod.toml              # -> deploy/.rendered/<node>/

cd rust
make feed-armv7 && make deploy TARGET_DIR=target-linux-armv7 \
    PI_HOST=pi@pi3.lan CONFIG_DIR=../deploy/.rendered/pi3
make edge-arm64 && make deploy PI_HOST=pi@pi4.lan CONFIG_DIR=../deploy/.rendered/pi4
# then on each Pi:  sudo bash /tmp/install-edge.sh
```

Then point this machine at it in `adsb-stack.toml` — **both planes**, and give
the client its **own** `receiver.id`:

```toml
[receiver]
id = "mac-desktop-prod"        # NOT the fleet's id -- see below
[dump1090]
mock = false
[mqtt]
host = "pi4.lan"               # live plane
topic = "adsb/prod/sbs/raw"
[remote]
uri = "quack:pi4.lan:9494"     # history plane
token = "<the fleet's share_token>"
```

```bash
make client      # desktop + agents, nothing else
```

**Why the client needs its own id.** A subscriber's MQTT client id is
`<receiver.id>-sub`. The Pi 4's recorder already holds `pi-roof-prod-sub`, so a
desktop reusing the fleet's id would take the same one and the two would evict
each other in a loop — killing recording and the live map together, with only a
reconnect storm in the logs to show for it. `make doctor` warns about this and
about a stage that disagrees between `receiver.id` and `mqtt.topic`.

See `deploy/README.md` for the full convention and `rust/docs/DEPLOYMENT.md` for
the node setup, including configuring mosquitto (`apt install` alone leaves it
listening on localhost only).

## 6. Weather layer

Winds aloft and mean-sea-level pressure around the receiver, drawn on the map as
wind barbs and/or animated particles, with the wind each selected aircraft is
flying through. Data comes
from Open-Meteo; design detail in `DESIGN.md` → Weather Layer.

```toml
[weather]
enabled = true     # off by default: needs outbound internet
```

```bash
make up                  # ... starts adsb-weather-server after the feed
make logs N=weather      # logs its Open-Meteo calls/day estimate (~6,700 by default)
make restart-weather     # after editing [weather]; down-weather / up-weather run it alone
```

**Several receivers?** The service also fetches a grid around every other
receiver online on the bus (`follow_receivers`, at most `max_receivers`, shared
grid points paid for once) and publishes each on
`adsb/<stage>/weather/grid/<receiver.id>`. The recorder stores each under its
receiver, and the desktop draws the grid of the receiver picked in its header.
`make logs N=weather` shows which receivers have a grid and the calls/day for
all of them.

**The desktop must be on the MQTT source** — weather travels on the broker
connection, so a socket session has no weather layer (the controls say so).
`make up-desktop` passes this stack's broker and topic (`make desktop-env`) but
does not change the source; launch with `ADSB_SOURCE_KIND=mqtt scripts/stack.sh
desktop`, or set **Settings → Connection → Feed Source** to MQTT. A desktop
launched *without* `make` keeps the topic it stored last; if that predates the
stage in topic names it subscribes to `adsb/weather/grid` and the layer waits
forever — its log line `Subscribed to MQTT topic` shows which. Then press Start, open **Map Layers → Weather** in the left panel,
tick **Winds aloft** and pick a level. **Barbs** and **Particles** switch the two
displays independently; particles are off by default.

**Pausing the service.** Fetching can be paused without stopping anything, to
save the Open-Meteo quota for instance. The last grid stays on the map (badged
stale as it ages), and a pause survives restarts.

```bash
make weather-status      # what it is doing: up to date, retrying, rate limited, paused
make weather-disable     # pause fetching; make weather-enable resumes it
```

The desktop's **Fetch weather** switch, under **Winds aloft**, does the same and
shows the service's status line; it settles only once the service confirms. Both
use the service's control API on `127.0.0.1:8789` (`[weather] http_port`),
browsable at `http://127.0.0.1:8789/swagger-ui/` (OpenAPI document:
`/v1/openapi.json`). A
desktop on another machine needs `http_bind = "0.0.0.0"` in that node's
`[weather]` — the API has no authentication, so only on a trusted LAN.

Check the bus without the app:

```bash
docker exec adsb-mqtt mosquitto_sub -t adsb/dev/weather/grid -C 1 | head -c 300
docker exec adsb-mqtt mosquitto_sub -t 'adsb/dev/weather/+' -v -C 3 | cut -c 1-200   # grid, status, availability
```

The snapshot is **retained**, so a subscriber that arrives later gets it at once,
and it is republished whenever the broker restarts. The free tier is
non-commercial and capped at 10,000 calls/day, 5,000/hour and 600/minute,
counted per grid point: shrinking `spacing_deg` or `refresh_minutes` raises the
count fast, and the service warns above 8,000 a day. It paces its requests under
the per-minute limit, and when it does hit a limit it waits for that limit's
window to pass instead of retrying into it — `make weather-status` says which. The last good grid is kept in `.run/weather-cache.json`, and the
layer is badged **stale** once it is more than three hours old.

## 7. Map layers

The other map layers need nothing from the stack: they are in the desktop's left panel under
**Map Layers**, all off by default. Two of them need a free key in `adsb-stack.toml`, read when
the desktop starts:

```toml
[desktop]
openaip_api_key = "…"       # Airspaces: openaip.net profile → API clients
openaip_countries = "FR"    # countries to download
meteofrance_api_key = "…"   # Rain radar: Données Publiques Radar, validity -1
```

`make down-desktop` then `make up-desktop` after editing. Keys are
never printed by `make desktop-env`. Every endpoint the layers use is in
[`docs/map-layers-external-endpoints.svg`](docs/map-layers-external-endpoints.svg).

## 8. Several receivers, one recorder

Each feed names itself in its MQTT topic, and one recorder keeps every row
attributed to the receiver that heard it, plus where each receiver was and
since when.

```
[pi-garden] feed ──→ adsb/prod/sbs/raw/pi-garden-prod ─┐
[pi-roof]   feed ──→ adsb/prod/sbs/raw/pi-roof-prod  ──┼→ broker → adsb-data-server → DuckDB
                     adsb/prod/receiver/<id> (retained) ┘          (both receivers)
```

1. **Update every recorder first.** A recorder older than this subscribes to the
   base topic only and would record nothing from a feed that names itself.
2. Turn it on for the feeds: `[mqtt] per_receiver_topic = true` in
   `adsb-stack.toml` (on in the template), or `[broker] per_receiver_topic =
   true` in a fleet file, then `make render` / `make render-fleet`.
3. Give each feed its own `receiver.id` / site, and its antenna's position. Each
   feed announces that position, retained, on connect; the recorder records it.

Then:

```bash
make receivers                 # every receiver, and where it is now
make receiver-history R=pi-garden-prod
# the antenna moved on 1 October, but its config was only edited today:
make receiver ARGS="move --receiver pi-garden-prod --lat 46.72 --lon -2.34 --at 2026-10-01"
```

The desktop shows a **Receiver** selector once the database holds two, takes the
location from the database (Settings is the fallback), and edits the history
under Settings → Location History. Design: `DESIGN.md` → Receivers & Location
History.

**Moving one antenna** needs none of this: edit `[receiver]` and restart the
recorder (`make restart`, or `systemctl restart adsb-data-server`). A new period
opens from that moment, and data recorded before keeps the old position.

## 9. OpenSky gap filling

The receiver has blind spots. `adsb-opensky-server` fills them from the OpenSky
Network: select an aircraft the receiver is losing, or draw an area over a blind
sector, and OpenSky's positions appear beside your own tracks — hollow, dashed,
violet. **Nothing from OpenSky is recorded**: the database stays what your
antenna heard. Design detail in `DESIGN.md` → OpenSky Gap Filling.

```toml
[opensky]
enabled = true
client_id = "you-api-client"      # OpenSky account page -> API client
client_secret = "..."             # or: credentials_file = "credentials.json"
feeder = true                     # 8000 credits a day; false = 4000 (not feeding)
# daily_credits = 6000            # any other allowance, overriding feeder
```

```bash
make up                  # ... starts adsb-opensky-server (it polls nothing yet)
make opensky-status      # what it is doing, credits used in the last 24 h
make opensky-credits     # credits per hour, last 24 h
make restart-opensky     # after editing [opensky]
```

The credentials never reach `.run/opensky.toml`: `make up` passes them to the
process as environment variables (`ADSB_OPENSKY_CLIENT_ID`,
`ADSB_OPENSKY_CLIENT_SECRET`, `ADSB_OPENSKY_CREDENTIALS_FILE`, which also work
exported in your shell). Without any it runs anonymously: 400 credits a day and
no track backfill.

In the desktop (MQTT source, like weather): **Map Layers → OpenSky → Fill gaps
from OpenSky**.
- **Gaps only** (default): a selected aircraft is asked of OpenSky once the
  receiver has had no position for it for 20 s, and followed until 5 minutes
  after the loss or 250 NM from the receiver. **Always** shows both side by side.
  The same switch applies to recorded OpenSky positions in history (**Include
  OpenSky positions** / **Include OpenSky flights**). Gaps only draws them only
  where the receiver lost the aircraft.
- **Draw area**: two clicks on the map. Aircraft show while they are inside it.
  An area up to 25 square degrees costs 1 credit a poll; up to 100, 2.
- **Fill gaps (OpenSky)** in the details panel draws OpenSky's track of the
  flight since departure (4 credits; needs credentials).

The poll interval follows the budget, not a setting: one credit a poll on a
feeder's 8,000 credits a day is one poll every ~12 s (4,000: ~24 s). OpenSky's
replies say how many credits are left, never which allowance the account has,
which is why `feeder` exists. The bottom bar counts the credits spent in the
last 24 h (amber from 70 %, red from 90 %); the DB History panel's OpenSky
Credits section charts them per hour, with OpenSky's own remaining count. Close the desktop and the service stops
polling within a minute: the watch list is a lease the desktop renews.

## 9b. AIS ships (second dongle, or simulated)

A second RTL-SDR on 162 MHz receives maritime AIS. `ais-connector` forwards the
decoder's NMEA lines to the broker, the recorder stores them in `ais_positions`
/ `ais_vessels`, and the desktop shows them in two tabs, **Live AIS** and
**Analysis AIS**. Without a radio, `ais-sim` plays five ships around
`[receiver]`:

```toml
[ais]
enabled = true
sim = true          # false with a real decoder: AIS-catcher -d:AIS01 -u 127.0.0.1 10110
```

```bash
make build && make up      # starts AIS after the recorder
make ais-status            # the connector's counters
make up-ais / down-ais     # AIS on its own
```

Live ships need the MQTT live source, like weather. Dongle serials, the
decoder, topics and storage: [docs/AIS.md](docs/AIS.md).

## 10. Load testing (2000 simulated aircraft)

A separate stack whose mock receiver is `rust/adsb-load-sim`: 2000 seeded
aircraft, ~11.6k SBS lines/s, through the whole path (feed, MQTT, recorder,
desktop, DuckDB). Its own ports (+10000), database and logs; never the dev one.

```bash
make build && make load-config   # once
make up-load                     # LOAD_AIRCRAFT=4000 LOAD_PROFILE=ramp|churn|cluster to vary
make load-status                 # generator: aircraft, lines/s, blocked_ms
make load-report                 # per aircraft count: fps, event-to-paint, flush, lag
make down-load
```

The desktop opens with a perf overlay (Ctrl+Alt+P) that records to
`.run/load/logs/perf.jsonl`. Scenarios, criteria and how to read the report:
`docs/LOAD_TEST.md`.

## Where things are

| Path | What |
|---|---|
| `adsb-stack-template.toml` | Tracked template; `make config` copies it |
| `adsb-stack.toml` | Your local config — the only file you edit. Gitignored |
| `.run/` | Rendered configs, PID files, logs, dev database. Disposable, gitignored |
| `.run/logs/*.log` | Per-process output (`make logs N=feed`) |
| `skills/` | Agent skills, symlinked into `.claude/` by `make skills` |
| `deploy/fleet-template.toml` | Tracked template for a deployed fleet |
| `deploy/<stage>.toml` | Your fleet: hostnames, ids, Quack token. Gitignored |
| `deploy/.rendered/` | Per-node configs `make deploy` ships. Derived, gitignored |

## Ports

| Port | Service |
|---|---|
| 1883 | MQTT broker |
| 30003 | dump1090 (real or mock) |
| 8787 | Data server query API |
| 8788 | Desktop tool server — separate port so it does not collide with 8787 |
| 3210 / 8798 | A second stack's desktop (`[desktop].dev_port` / `tool_port`) |
| 8010 / 8310 | A second stack's agents |
| 8797 / 9495 | A second stack's data server and Quack |
| 9494 | Quack (DuckDB over HTTP) |
| 3200 | Desktop dev server (`[desktop].dev_port`) |
| 3000 | Grafana (`make monitoring`) |
| 8790 | Feed client `/metrics` (`[metrics].feed_port`) |
| 40003 / 11883 / 18787 / 13200 | The load stack's generator, broker, data server, desktop (`make load-config`: every port +10000) |
| 8789 | Weather service control API (`[weather].http_port`) |
| 8791 | OpenSky service control API (`[opensky].http_port`) |
| 8792 | AIS connector `/metrics` (`[ais].metrics_port`) |
| 10110/udp | AIS sentences from the decoder or `ais-sim` (`[ais].udp_port`) |
| 9090 | Prometheus (`make monitoring`) |
| 8000 / 8300 | adsb-agent / adsb-simulation-agent |

Nothing derives a second stack's ports — set them in that stack's own config
and let `make doctor STACK=<name>` tell you what still collides. The values
above are only the convention this repo's examples use.
