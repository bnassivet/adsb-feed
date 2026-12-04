---
name: run-adsb-stack
description: Configure, launch, verify and stop the local ADS-B stack (MQTT broker, feed client, data server, desktop app, AI agents), including the separate load-test stack with 2000 simulated aircraft. Use when asked to run, start, bring up, launch, restart, stop, or smoke-test the stack or the system end to end, to check whether data is flowing, to point the desktop app at a remote data server on a Raspberry Pi, or to load test / stress test the desktop UI ("run 2000 aircraft", "test the UI under load", "start the load stack", "run L1"/"L3", "find where the map stops keeping up") and report the results.
---

# Running the ADS-B stack

The no-Pulsar path is four processes joined by an **MQTT broker**:
`adsb-pulsar-client` (dump1090 → MQTT), `adsb-data-server` (MQTT → DuckDB,
served over Quack), and the desktop app. Two optional Python agents add chat and
simulated flights.

The broker is the whole point: it decouples the receiver's machine from the UI's,
and lets the recorder keep working with the app closed. Apache Pulsar is **not**
in this path — it is an optional extra fan-out leg for Spark/Delta, enabled with
`pulsar.enabled = true`, never a replacement for MQTT.

**All paths below are relative to the repo root (`adsb-feed/`).**

## First: is the stack already configured?

```bash
make doctor
```

Checks the config file, binaries, the Docker daemon, port availability, skill
links, and — when agents are enabled — the LLM endpoint. Fix whatever it reports
before `make up`.

**If it reports `MISSING adsb-stack.toml`**, this is a fresh checkout:

```bash
make config     # copies adsb-stack-template.toml -> adsb-stack.toml
```

`adsb-stack.toml` is gitignored — the machine's own copy, like a `.env`. It
never exists in a fresh clone, and `make config` refuses to overwrite one that
does, so it is always safe to run.

**Then set `[receiver]` before starting anything.** The latitude/longitude are
the map centre, the origin the mock feed orbits, and the reference for
detection-range analysis; the template ships someone else's coordinates. Also
change `storage.share_token` if the port will be reachable by anyone else.

## Run it

```bash
make up          # broker -> recorder -> feed
make status      # what is running
make verify      # PROVES data is being recorded, not just that processes exist
make logs N=feed # tail one process; omit N for all
make down        # stops EVERYTHING it started, including the desktop
```

| Also | |
|---|---|
| `make up-desktop` | stack + the desktop app, backgrounded (`make logs N=desktop`) |
| `make down-desktop` | stop just the desktop |
| `make down-agents` / `make restart-agents` | stop just the AI agents / restart them (or start them alone) after agent code or `[agents]` changes |
| `make up-weather` | start just the weather service — refuses unless `[weather] enabled = true`, and says `make build` if the binary is missing |
| `make down-weather` / `make restart-weather` | stop it / pick up an edited `[weather]`, which is only read at startup |
| `make weather-status` / `weather-enable` / `weather-disable` | ask a running weather service what it is doing, or pause/resume fetching through its control API. A disable persists across restarts (`state_path`), and the last grid stays on the map. The API is browsable at `http://127.0.0.1:8789/swagger-ui/` |
| `make up-agents` | stack + adsb-agent and adsb-simulation-agent |
| `make reap` | kill whatever still holds the stack's ports (orphans) |
| `make remote` | desktop only, pointed at a data server elsewhere |
| `make client` | desktop **+ agents** only, no local broker/feed/recorder |
| `make render-fleet F=deploy/prod.toml` | render per-node configs for deployed Pis |
| `make up-load` | the **load-test stack**: 2000 simulated aircraft through the real path — see "Load testing" below |

`make verify` samples `row_count` twice six seconds apart and fails if it has
not moved. That distinction matters: every process can be "running" while
nothing is recorded — see the ordering gotcha below.

Add the desktop with `make up-desktop`, or the agents with `make up-agents`.

## Running two stacks at once

`STACK` selects one. Unset, everything resolves as it always has —
`adsb-stack.toml` and `.run/` — so nothing needs renaming.

```bash
make up                      # adsb-stack.toml      -> .run/
make config STACK=prod       # creates adsb-stack-prod.toml
make up     STACK=prod       # adsb-stack-prod.toml -> .run/prod/
make paths  STACK=prod       # which files does this resolve to?
```

Everything mutable is keyed by the name: rendered configs, PID files, logs, the
database and the docker compose project. **Ports are not** — they come from each
stack's own config, which is where you can see and choose them. So a second
stack needs its own `mqtt.port`, `storage.http_port`, `dump1090.port`,
`agents.*_port`; `make doctor STACK=<name>` reports the collisions.

Two things worth knowing:

- **A stack whose `mqtt.host` is not local starts no broker** and `down` will not
  stop one. That is what makes a client stack safe to run beside a full one.
- **The desktop app can run twice**, but a second instance needs four things
  separated, not just a port. `[desktop].dev_port` is the one you set; the rest
  follow from it and from `agents.agent_port`:

  | | Why |
  |---|---|
  | `[desktop].dev_port` | :3200 is pinned in `tauri.conf.json` and `package.json` (3200, not 3000: Grafana owns that) |
  | CSP `connect-src` | pins the agent's port — a different one is **blocked**, with only a console message |
  | `NEXT_PUBLIC_AGENT_URL` | two frontend call sites used to hardcode :8000 |
  | `ADSB_STACK` | the app's own DuckDB and settings move to `<app-data>/<stack>/` |

  `make up-desktop STACK=<name>` sets all four. Inspect what it will pass with
  `make tauri-config STACK=<name>`; the default stack prints nothing, meaning it
  runs the committed configuration unchanged.

  A named stack builds into `rust/target-desktop-<name>`, so the two do not
  serialise on cargo's build lock or recompile each other on every switch. The
  **first** run for a stack therefore builds from scratch, DuckDB included —
  roughly ten minutes and several GB. It says so before it starts.

  This is a **development** capability. `NEXT_PUBLIC_*` is baked in at
  `next build` time, so a bundled app keeps whatever agent URL and CSP it was
  built with.

## Load testing (`STACK=load`)

A separate named stack whose mock receiver is `rust/adsb-load-sim` instead of
the 6-aircraft Python mock: 2000 seeded aircraft (~11.6k SBS lines/s) through
the **whole** path, so ingest, the DuckDB flush and rendering are measured
together. Full guide, scenarios and criteria: `docs/LOAD_TEST.md`.

**First run** (each step is idempotent):

```bash
make build                  # builds adsb-load-sim with the workspace
make load-config            # adsb-stack-load.toml: ports +10000, stage "load",
                            # weather/OpenSky/Pulsar/agents off. Never overwrites.
make doctor STACK=load      # must report no port collision with dev
```

**Launch, check, measure, stop:**

```bash
make up-load                # broker -> recorder -> generator -> feed -> desktop
make load-status            # processes + latest "aircraft=2000 lines/s=11602 blocked_ms=0"
make verify STACK=load      # rows growing (reliable here: ~11k lines/s)
make load-report            # one row per aircraft count, PASS/FAIL, knee
make load-report SINCE=10m SAVE=1   # last 10 min -> docs/load-results/<date>-<profile>-<n>.md
make down-load
```

One-off fleet without editing the file: `make up-load LOAD_AIRCRAFT=4000
LOAD_PROFILE=ramp` (also `LOAD_SEED`, `LOAD_STEP_SECS`, `LOAD_CHURN_PCT`,
`LOAD_RATE_SCALE`). After editing `[load]` in `adsb-stack-load.toml`:
`make restart-load` (generator only).

**It is really loaded, not just running, when:** `load-status` shows lines/s ≈
5.8 × aircraft with `blocked_ms` near 0; `make verify STACK=load` passes; the
desktop's perf overlay (bottom left; Ctrl+Alt+P) shows ~2000 live and `lagged 0`.

**Scenarios by name** — when asked to "run L3", do exactly this, wait the
length, then `make load-report SINCE=<length> SAVE=1` and `make down-load`:

| ID | Command | Length |
|---|---|---|
| L1 baseline | `make up-load` | 10m |
| L2 line trails | L1, then switch the map's trajectory style to *line* | 10m |
| L3 knee | `make up-load LOAD_PROFILE=ramp LOAD_AIRCRAFT=4000` | 10m |
| L4 interaction | L1 + the checklist in `docs/LOAD_TEST.md` (needs a person at the UI) | 10m |
| L5 soak | `make up-load LOAD_PROFILE=churn` | 60m |
| L6 restart | after L5: `make down-desktop STACK=load && make up-desktop STACK=load` | — |
| L7 labels | `make up-load LOAD_PROFILE=cluster` | 10m |

The desktop numbers come from the **perf overlay**, which records only while it
is on. A load stack opens with it on; a stored "off" (Ctrl+Alt+P) wins, and then
`load-report` says *no samples in perf.jsonl*. Report what the table says — the
knee row and its failed criteria — and do not claim a UI result for L2/L4/L7
without someone having looked at the screen.

## Live feed and history are two independent planes

This trips people up, so check both when the app looks half-broken:

| Plane | Comes from | Selected by | Env precedence |
|---|---|---|---|
| **Live aircraft** | the broker, or dump1090 directly | `source_kind` = `mqtt` \| `socket` | env wins on **every** launch |
| **History / DB panel** | local DuckDB, or a remote one over Quack | storage mode = embedded \| remote | env seeds the **first** launch only |

They are configured separately and can disagree. An empty live map with a
working DB History panel means the history plane is pointed at the remote node
and the live plane is not.

`make up-desktop` does not choose the source. Locally the desktop reads
dump1090 on `:30003` directly — the same socket the feed client uses, one hop
less for the same data. The MQTT path is still exercised, by the recorder, which
is what `make verify` proves.

It **does** pass this stack's broker, port and topic (`make desktop-env` shows
them), because the app otherwise keeps whatever topic it stored last. A store
from before topics carried a stage subscribes to `adsb/sbs/raw` and derives
`adsb/weather/grid` from it — the map stays empty and the weather layer says
*waiting for the weather service* while the service publishes happily to
`adsb/dev/weather/grid`. If a desktop launched by hand shows that, check its
log for `Subscribed to MQTT topic`.

To put the desktop itself on the broker:

```bash
cd rust/adsb-pulsar-client-desktop
ADSB_SOURCE_KIND=mqtt ADSB_MQTT_BROKER=localhost npm run tauri dev
```

or set **Settings → Connection → Feed Source** to *MQTT subscription*.

## Configuration

**Edit `adsb-stack.toml`. Nothing else.** `make render` expands it into
`.run/feed.toml` and `.run/data-server.toml`, which carry a DO-NOT-EDIT header
because the next render overwrites them.

Three files, one direction of flow:

| File | Tracked? | Who edits it |
|---|---|---|
| `adsb-stack-template.toml` | yes | only when adding a setting everyone should get |
| `adsb-stack.toml` | **no** | you, freely — it is this machine's config |
| `.run/*.toml` | no | nobody; generated |

The file exists because `source_id` and the MQTT broker/port/topic are needed by
*both* binaries. Kept in two hand-edited files they drift, and the failure is
silent — a feed publishing to one topic while the recorder subscribes to another
looks healthy from both sides and records nothing.

Useful switches:

| Want | Set |
|---|---|
| No real receiver attached | `dump1090.mock = true` (6 aircraft orbiting your coordinates) |
| Also feed Spark/Delta | `pulsar.enabled = true` (needs `infrastructure/docker-compose.yml`) |
| Let other tools query the DB | `storage.share = true` (already the default) |
| Chat and simulated flights | `agents.enabled = true` |

To confirm a change actually reached a binary:

```bash
./rust/target/release/adsb-pulsar-client --config .run/feed.toml --print-config
```

## Identity: the one config mistake that looks like a network fault

A subscriber's MQTT client id is `<source_id>-sub`; a publisher's is `<source_id>`.
Brokers evict an existing session when a second client arrives with the same id,
so two processes sharing one identity knock each other off in a loop.

| Process | `source_id` | Client id |
|---|---|---|
| feed (publisher) | `pi-roof-prod` | `pi-roof-prod` |
| recorder (subscriber) | `pi-roof-prod` — **same, deliberately** | `pi-roof-prod-sub` |
| desktop (subscriber) | `mac-desktop-prod` — **must differ** | `mac-desktop-prod-sub` |

The feed and recorder *must* match: the recorder stamps its own `source_id` onto
every stored record, so a mismatch misattributes the data. A desktop must *not*
match, because it would collide with the recorder.

Ids also carry a **stage** (`-dev` / `-prod`) and the topic is
`adsb/<stage>/sbs/raw`, so a dev stack and a deployed fleet can share a LAN. The
topic is the stronger guard: distinct ids stop eviction, but only a distinct
topic stops a dev feed writing into the prod recorder's database. `make doctor`
warns when an id has no stage, when the topic disagrees with it, or when this
machine's id looks like the remote node's.

## Fleet config for deployed nodes

Deployed Pis do **not** use `adsb-stack.toml` — they use `/etc/adsb/*.toml` and
systemd. Those are authored in `deploy/`, one file per stage, rendered per node:

```bash
cp deploy/fleet-template.toml deploy/prod.toml   # gitignored
make render-fleet F=deploy/prod.toml             # -> deploy/.rendered/<node>/
cd rust && make deploy PI_HOST=pi@pi3.lan CONFIG_DIR=../deploy/.rendered/pi3
```

One file renders both nodes because `source_id`, the topic and the Quack token
have to agree across hosts and every mismatch is silent. Without `CONFIG_DIR`,
`make deploy` ships the generic `*.example.toml` and you edit `/etc/adsb` by
hand on the Pi. See `deploy/README.md`.

## Desktop against a real Raspberry Pi

Nothing runs locally — no broker, no feed, no recorder. **Both planes have to be
pointed at the Pi**: set `[remote].uri` (e.g. `quack:raspberrypi.local:9494`) and
`[remote].token` for history, and `[mqtt].host` to the Pi's hostname for the live
feed. Then:

```bash
make remote
```

`make remote` exports `ADSB_REMOTE_URI`/`ADSB_REMOTE_TOKEN` for history *and*
`ADSB_SOURCE_KIND=mqtt` plus the broker address for the live feed, and warns if
`mqtt.host` is still `localhost`. It used to export only the first, which is why
the "history works, live map empty" symptom below exists at all.

**The environment seeds the storage mode on first launch only.** After anything
is stored, the Settings UI wins — so if the app has run before, change it in
**Settings → History Storage** rather than expecting `make remote` to override.
That precedence is deliberate: the other way round, a leftover env var would
make the settings toggle appear dead. The live source has **no** such rule; the
environment wins every launch.

In remote mode the desktop stops recording its own history and uses a separate
local file (`adsb_local.db`) for scenarios and events of interest. The embedded
`adsb_history.db` is untouched, so switching back restores it.

## Verify without the GUI

The desktop GUI is **not drivable on macOS** — `tauri-driver` is Linux/Windows
only, and `screencapture` fails without Screen Recording permission. So check
the data plane over HTTP instead:

```bash
curl -s -X POST localhost:8787/tools/getStorageStats \
  -H 'Content-Type: application/json' -d '{}' | python3 -m json.tool

# Read a remote daemon exactly as the desktop does
cargo run -p adsb-data-engine --example remote_probe -- quack:host:9494 TOKEN
```

For verifying the desktop app itself, use the **`run-adsb-desktop`** skill —
it covers the mock feed, the merge assertions and cleanup of test rows.

## Gotchas

- **Start order is a correctness requirement.** MQTT here is QoS 0 with
  `persistence false`, so anything published before the recorder subscribes is
  gone. `make up` waits for `Subscribed to MQTT topic` in the recorder's log and
  warns if it does not appear. Never start the feed first.
- **`make down` only kills what the stack started** (PID files in `.run/`). Your
  own hand-started processes survive — and conversely, `down` will not clean up
  something you launched yourself. It *reports* anything still holding a stack
  port so you are not left guessing why the next `up` fails; `make reap` clears
  those deliberately.
- **Everything is started as a process-group leader, and stopped by group.**
  `uv run python -m adsb_agent` forks python, and `npm run tauri dev` is a tree
  of next dev, cargo and the app binary. Signalling only the recorded pid
  orphans the children, still holding their ports — which is how a stale dev
  server ends up squatting on :3200 and failing the next launch with
  `EADDRINUSE`. If you add a process to `stack.sh`, start it through `start()`;
  do not background it yourself.
- **The desktop is backgrounded, not foreground.** `make up-desktop` returns
  immediately; watch it with `make logs N=desktop` and stop it with `make down`
  or `make down-desktop`. It used to run in the foreground, which left Ctrl-C as
  the only way to stop it and orphaned the tree on any other exit.
- **Grafana owns :3000; the desktop moved to :3200.** They used to collide, and
  could not both run. `make doctor` warns if a config still says 3000 — an
  existing `adsb-stack.toml` is gitignored, so it keeps whatever it had.
- **The desktop runs its own tool server, serving its own storage.** With the
  stack up, the data server already holds `storage.http_port` (8787), so the
  desktop uses `agents.desktop_tool_port` (8788) -- `make up-desktop` exports it.
  Pointed at the same port, whichever starts second fails to bind and its agent
  history tools are silently disabled, with only a WARN in the log. The two
  serve *different* databases: 8787 is what the daemon recorded, 8788 is the
  desktop's own history.
- **Duplicate processes are silently destructive.** Two `adsb-pulsar-client`s
  share one MQTT client id (derived from `source_id`), and brokers evict an
  existing session when a second client arrives with the same id — so they kick
  each other in a loop. `make doctor` counts them; `make reap` clears them.
- **A remote data server does not imply a remote live feed.** They are separate
  settings with different precedence rules (see the table above). `make remote`
  and `make client` set both; anything launched by hand sets neither.
- **The agent's tool server defaults to :8787**, which in the all-local stack
  quietly resolves to the *data server's* API rather than the desktop's. On a
  client machine there is no data server, so every agent data tool fails with
  connection-refused. `make client` exports
  `ADSB_AGENT_TOOL_SERVER_URL=http://127.0.0.1:8788` for exactly this.
- **The Quack token is printed at startup** when `share_token` is unset —
  DuckDB generates one and that log line is the only way to learn it. Grep
  `.run/logs/data-server.log` for `token:`.
- **`.run/` is disposable.** Rendered configs, PIDs, logs and the dev database.
  Delete it freely; `make up` rebuilds everything except the database.
- **Two things need doing once per checkout**: `make config` and `make skills`.
  Both are safe to re-run — neither overwrites anything.
- **A new setting must be added to the template too.** Adding it only to
  `adsb-stack.toml` means it exists on one machine and nowhere else, and the
  next person's `make config` will not produce it.
- **The load stack's first `make up-load` builds a desktop from scratch** into
  `rust/target-desktop-load` (~10 min, several GB). Say so before starting it;
  a quiet log there is compiling, not hung.
- **Load numbers next to a running dev stack are polluted**: both share CPU and
  GPU. Running both is allowed (separate ports); for numbers worth keeping, stop
  dev first.
- **`blocked_ms` rising in `load-status`** means the *feed* cannot keep up with
  the generator, not the desktop. Check it before blaming the UI.
- **Load aircraft are `F0xxxx` / `LDnnnn`.** Selecting one may trigger a
  flight-info lookup that finds nothing — expected, not a fault. Never point a
  load stack at the dev broker or database; `make paths STACK=load` shows what
  it resolves to.
- **Memory is not in the report** (WebKit exposes no JS heap). For the soak,
  sample the desktop's RSS: `ps -o rss= -p "$(pgrep -f 'target-desktop-load.*adsb-pulsar-client-desktop' | head -1)"`.
- **The agents need an LLM** (LM Studio on :1234 by default). They start without
  one and fail on first use; `make doctor` reports it when agents are enabled.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `make verify` says no new rows | Check `.run/logs/feed.log` for `Statistics: Recv: 0` — the feed is not receiving. With `dump1090.mock = false`, is dump1090 actually running on the configured port? |
| Feed running, recorder idle | Topic mismatch. Both files come from `adsb-stack.toml`, so this means `.run/` is stale: `make render`. |
| `query api not responding` in status | The recorder died. `make logs N=data-server`. A DuckDB lock error means another process holds the database. |
| `MISSING adsb-data-server` from doctor | `make build` |
| `error: adsb-stack.toml not found` | `make config` |
| A setting works here but not on another machine | It was added to `adsb-stack.toml` but not to `adsb-stack-template.toml`. `diff` them. |
| `failed to bind 127.0.0.1:8787 (agent history tools disabled)` in the desktop log | The data server owns that port. Launch via `make up-desktop`, which sets `ADSB_AGENT_TOOL_SERVER_PORT` from `agents.desktop_tool_port`. |
| Quack sharing reports `Unavailable` | The `quack` extension is downloaded on first use; needs outbound network and a writable `HOME`. |
| `EADDRINUSE :::3200` from `make up-desktop` | A previous desktop tree was orphaned. `make reap`, then retry. |
| `make down` says stopped but a port is still held | Something outside the stack owns it — `down` lists what. `make reap` if you want it gone. |
| `MQTT connection ... lost: Connection closed by peer abruptly`, repeatedly | Two clients sharing an MQTT id are evicting each other. After a few short-lived connections the log says so outright and names the id. Almost always a leftover process: `make doctor` (it counts duplicates), then `make reap`. |
| DB History panel works, live map empty | Only the history plane is pointed at the remote node. Set `[mqtt].host` to the Pi and relaunch with `make remote`, or switch **Settings → Connection → Feed Source** to MQTT. |
| Desktop shows no aircraft but `make verify` passes | The recorder is receiving and the desktop is not — they use different planes. Check the desktop's `source_kind`; with `mqtt`, check it reached the broker (`.run/logs/desktop.log`). |
| Agents "do not start": process alive, port not listening, **zero-byte log** | MLflow is down. Both agents resolve their tracing experiment at import time and retry a refused connection with backoff, so they hang before writing a line. `make doctor` reports it; start MLflow, or set `agents.mlflow_uri = ""`. |
| Agent ignores a setting in `rust/adsb-agent/.env` | `stack.sh` exports `ADSB_AGENT_*` from `[agents]`, and **environment beats `.env`** in pydantic-settings. Anything the stack config covers (`llm_base_url`, `mlflow_uri`, the ports, the tool-server and sim-agent URLs) must be changed in the stack file, not the `.env`. |
| Chat fails with `400 No models loaded ... use 'lms load'` | The LLM endpoint is up but no model is *loaded* — `/v1/models` lists **downloaded** ones, so reachability alone looks fine. `make doctor` now distinguishes the two. |
| Chat fails with a model-not-found style error | The id must match the endpoint. `agents.llm_base_url` should be the **MLflow AI Gateway** (`http://localhost:5010/gateway/mlflow/v1`), which resolves the short endpoint name (`gemma-4-12b-qat`) and loads on demand. Pointed straight at LM Studio you need the full id (`google/gemma-4-12b-qat`) *and* a model already loaded. |
| Agent chat works but every data tool errors | On a client machine, the agent is still pointed at :8787 where nothing listens. Launch via `make client`, which sets `ADSB_AGENT_TOOL_SERVER_URL`. |
| Reconnect storm right after adding a second machine | Two subscribers sharing `<source_id>-sub`. Give the desktop its own `receiver.id` — see Identity above. |
| `Another next dev server is already running` from `make up-desktop STACK=...` | Next 16 permits one dev server **per dist dir**, not per port — it flocks `<distDir>/dev/lock`. `stack.sh` sets `NEXT_DIST_DIR=.next-<stack>`; this error means it was launched by hand without it. |
| Desktop starts but its history is empty and the log says `Storage init failed` | Its `<app-data>/<stack>/` directory could not be created, or `ADSB_STACK` was rejected. A stack name must be `[A-Za-z0-9_-]+` — anything else falls back to the default stack with a warning. |
| Second desktop's chat answers with the *other* stack's aircraft | It was launched by hand without `NEXT_PUBLIC_AGENT_URL`, so the frontend fell back to `:8000`. Use `make up-desktop STACK=...`, which sets it. |
| Port 1883 busy but no broker | A system mosquitto is running: `brew services stop mosquitto`, or point `mqtt.host` at it and skip the container. |

## Files

| File | Role |
|---|---|
| `adsb-stack-template.toml` | Tracked template; `make config` copies it |
| `adsb-stack.toml` | This machine's config — the one file to edit. Gitignored |
| `scripts/render-config.py` | Expands it into `.run/*.toml` |
| `scripts/stack.sh` | Process supervision (PID files in `.run/`) |
| `Makefile` | Entry point; delegates build/deploy to `rust/Makefile` |
| `scripts/install-skills.sh` | Links `skills/` into `.claude/` |
| `deploy/fleet-template.toml` | Tracked template for a deployed fleet |
| `deploy/README.md` | The stage convention and the id rules, in full |
| `scripts/tests/test_render_config.py` | `make test-scripts` — stdlib unittest, no pytest |

## Verification status

Confirmed in the session that authored this: `doctor`, `up`, `status`, `verify`
(row_count 36 → 72 → 192), `down`, `render`, Makefile delegation to `rust/`, and
that `down` leaves foreign processes on :8000 untouched. `make up-desktop` and
`make remote` start the app correctly but their UI cannot be verified from a
shell on macOS.

`make remote`'s environment export was verified separately with `npm` stubbed:
it emits `ADSB_SOURCE_KIND=mqtt`, the broker host/port/topic and the remote
URI/token together, and prints the `mqtt.host is localhost` warning. Whether the
app then renders remote aircraft is the part that needs a human with a Pi.
