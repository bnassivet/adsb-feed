#!/usr/bin/env bash
# Start, stop and inspect the local ADS-B stack.
#
# Everything is configured from adsb-stack.toml -- edit that, not the rendered
# files in .run/. PIDs and logs live in .run/ too, which is gitignored.
#
# Deliberately kills only PIDs it started. A broad `pkill -f adsb` would catch
# a developer's own hand-started process, which is exactly the sort of thing
# that makes people distrust tooling like this.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE="$REPO/adsb-stack-template.toml"
# ADSB_BIN exists for the tooling tests, which run a fake binary.
BIN="${ADSB_BIN:-$REPO/rust/target/release}"
# ADSB_CURL likewise: the tests answer the weather control API with a fake.
CURL="${ADSB_CURL:-curl}"
MOCK="$REPO/skills/run-adsb-desktop/mock_dump1090.py"
COMPOSE="$REPO/infrastructure/mqtt/docker-compose.yml"

# ---------------------------------------------------------------------------
# Which stack?
# ---------------------------------------------------------------------------
#
# $STACK selects one. Unset, everything resolves exactly as it always has --
# adsb-stack.toml and .run/ -- so nothing that predates named stacks breaks and
# no file needs renaming.
#
#   (unset)   adsb-stack.toml         .run/          project adsb-mqtt
#   prod      adsb-stack-prod.toml    .run/prod/     project adsb-mqtt-prod
#   a/path.toml   that file           .run/path/     project adsb-mqtt-path
#
# Everything mutable is keyed by that name: rendered configs, PID files, logs,
# the dev database and the docker compose project. Two stacks that shared any
# of them would not be independent -- `down` on one would stop the other's
# processes, and both would record into a single DuckDB file.
#
# Ports are NOT keyed here: they come from each stack's own config, which is
# where a person can see and choose them. `doctor` reports the collisions.
STACK_SEL="${STACK:-}"
case "$STACK_SEL" in
  "")
    STACK="$REPO/adsb-stack.toml"
    STACK_NAME="default"
    RUN="$REPO/.run"
    ;;
  */*|*.toml)
    # A path. Key the run directory off its stem so .run/ still means something.
    case "$STACK_SEL" in
      /*) STACK="$STACK_SEL" ;;
      *)  STACK="$REPO/$STACK_SEL" ;;
    esac
    STACK_NAME="$(basename "$STACK")"; STACK_NAME="${STACK_NAME%.toml}"
    STACK_NAME="${STACK_NAME#adsb-stack-}"
    RUN="$REPO/.run/$STACK_NAME"
    ;;
  *)
    STACK="$REPO/adsb-stack-$STACK_SEL.toml"
    STACK_NAME="$STACK_SEL"
    RUN="$REPO/.run/$STACK_NAME"
    ;;
esac
LOGS="$RUN/logs"

# Compose project name. Without a distinct one, `docker compose up` on the
# second stack ADOPTS the first stack's container rather than starting another
# -- it matches on project + service, so it would look like success and quietly
# give you one broker shared by two stacks.
if [ "$STACK_NAME" = "default" ]; then
  COMPOSE_PROJECT="adsb-mqtt"
else
  COMPOSE_PROJECT="adsb-mqtt-$STACK_NAME"
fi

mkdir -p "$RUN" "$LOGS"

# ---------------------------------------------------------------------------
# Reading adsb-stack.toml
# ---------------------------------------------------------------------------

# cfg <section> <key> [default] -- one value out of the stack file.
cfg() {
  python3 - "$STACK" "$1" "$2" "${3-}" <<'PY'
import sys, tomllib
path, section, key, default = sys.argv[1:5]
try:
    with open(path, "rb") as fh:
        v = tomllib.load(fh).get(section, {}).get(key, default)
except FileNotFoundError:
    v = default
print("true" if v is True else "false" if v is False else v)
PY
}

# Every command that reads the config funnels through this, so a missing file
# always produces the same one-line fix rather than a tomllib traceback.
require_config() {
  [ -f "$STACK" ] && return 0
  cat >&2 <<MSG
error: adsb-stack.toml not found.

  It is gitignored -- your machine's copy, like a .env. Create it with:

      make config

MSG
  exit 1
}

port_busy() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
pidfile()   { echo "$RUN/$1.pid"; }

running() { # running <name>
  local f; f="$(pidfile "$1")"
  [ -f "$f" ] && kill -0 "$(cat "$f")" 2>/dev/null
}

# Start a command as its own process-group LEADER, so stopping it later takes
# its children with it.
#
# Why this matters: `uv run python -m adsb_agent` forks python, and
# `npm run tauri dev` is a whole tree (next dev, cargo, the app binary).
# Signalling only the pid we recorded orphans the children, still holding their
# ports -- which is how a stale dev server ends up squatting on :3200 and
# failing the next launch with EADDRINUSE.
#
# perl is invoked DIRECTLY, never through a shell function. Wrapped in a
# function, `f cmd &` makes $! a bash subshell sitting in *our* process group,
# so the recorded pid is not the leader and `kill -- -$pid` would signal the
# caller's own group. As a simple command, bash execs perl in the background
# child, so $! is perl's pid, setpgrp makes it the leader, and the exec'd tree
# inherits it. macOS has no setsid(1); perl is the portable stand-in.
start() { # start <name> <command...>
  local name="$1"; shift
  if running "$name"; then
    echo "  already running: $name (pid $(cat "$(pidfile "$name")"))"
    return 0
  fi
  perl -e 'setpgrp(0,0); exec @ARGV or die "exec: $!"' "$@" \
    > "$LOGS/$name.log" 2>&1 &
  local pid=$!
  echo "$pid" > "$(pidfile "$name")"
  echo "  started $name (pid $pid) -> ${LOGS#"$REPO"/}/$name.log"
}

stop() { # stop <name>
  local f; f="$(pidfile "$1")"
  [ -f "$f" ] || return 0
  local pid; pid="$(cat "$f")"

  if kill -0 "$pid" 2>/dev/null; then
    # Only signal the group when the pid really is its leader. If start() ever
    # failed to make one, `kill -- -$pid` would hit whatever group it landed in
    # -- possibly ours -- so fall back to the single process instead.
    local pgid; pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')"
    local target="$pid"
    [ "$pgid" = "$pid" ] && target="-$pid"

    # SIGTERM first, not SIGKILL: the data server checkpoints its WAL on the
    # way out, and an unclean stop leaves one that is slow to replay next boot.
    kill -TERM "$target" 2>/dev/null
    for _ in $(seq 1 60); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -0 "$pid" 2>/dev/null && kill -KILL "$target" 2>/dev/null
    echo "  stopped $1"
  fi
  rm -f "$f"
}

# Ports the stack is expected to own, for orphan reporting.
stack_ports() {
  # Every port comes from THIS stack's config, so `reap` and `down` only ever
  # name ports this stack claims -- never a sibling stack's.
  owns_broker && echo "$(cfg mqtt port 1883)"
  echo "$(cfg dump1090 port 30003) $(cfg storage http_port 8787)"
  echo "$(desktop_tool_port) $(desktop_dev_port)"
  [ "$(metrics_feed_port)" != "0" ] && echo "$(metrics_feed_port)"
  [ "$(cfg agents enabled false)" = "true" ] && \
    echo "$(cfg agents agent_port 8000) $(cfg agents sim_agent_port 8300)"
  # The weather control API exists only while the service does.
  weather_enabled && [ "$(cfg weather http_port 8789)" != "0" ] && \
    echo "$(cfg weather http_port 8789)"
  # Same for the OpenSky service.
  opensky_enabled && [ "$(cfg opensky http_port 8791)" != "0" ] && \
    echo "$(cfg opensky http_port 8791)"
  # And the AIS connector's /metrics.
  ais_enabled && [ "$(cfg ais metrics_port 8792)" != "0" ] && \
    echo "$(cfg ais metrics_port 8792)"
}

render() { python3 "$REPO/scripts/render-config.py" "$STACK" "$RUN"; }

# Every compose call goes through this: the project name and the published port
# are what keep two stacks' brokers apart.
compose() {
  MQTT_CONTAINER="$COMPOSE_PROJECT" MQTT_PORT="$(cfg mqtt port 1883)" \
    docker compose -p "$COMPOSE_PROJECT" -f "$COMPOSE" "$@"
}

# The agents' environment. Until this existed, agents.agent_port,
# sim_agent_port and llm_base_url were read ONLY for doctor's port check and
# never passed to anything -- changing them in the config did nothing, which
# also made two stacks' agents collide on 8000/8300 with no way to separate
# them. The pydantic settings prefixes are ADSB_AGENT_ and ADSB_SIM_AGENT_.
agent_env() {
  ap="$(cfg agents agent_port 8000)"
  sp="$(cfg agents sim_agent_port 8300)"
  ml="$(cfg agents mlflow_uri http://localhost:5010)"
  printf '%s\n' \
    "ADSB_AGENT_MLFLOW_TRACKING_URI=$ml" \
    "ADSB_AGENT_PORT=$ap" \
    "ADSB_AGENT_LLM_BASE_URL=$(cfg agents llm_base_url http://localhost:1234/v1)" \
    "ADSB_AGENT_SIMULATION_AGENT_URL=http://127.0.0.1:$sp" \
    "ADSB_AGENT_TOOL_SERVER_URL=http://127.0.0.1:$(desktop_tool_port)"
}
sim_agent_env() {
  printf '%s\n' \
    "ADSB_SIM_AGENT_PORT=$(cfg agents sim_agent_port 8300)" \
    "ADSB_SIM_AGENT_MLFLOW_TRACKING_URI=$(cfg agents mlflow_uri http://localhost:5010)"
}

# Both agents, sim-agent first: the chat agent proxies generateSimulatedTrajectory
# to it. Shared by `up --agents`, `client` and `agents`.
start_agents() {
  echo "Agents:"
  # shellcheck disable=SC2046  # word splitting is the point: one VAR=x per line
  start sim-agent env $(sim_agent_env) \
    sh -c "cd '$REPO/rust/adsb-simulation-agent' && exec uv run python -m adsb_simulation_agent"
  # shellcheck disable=SC2046
  start agent env $(agent_env) \
    sh -c "cd '$REPO/rust/adsb-agent' && exec uv run python -m adsb_agent"
}

# The desktop is single-instance, for now.
#
# Two would need more than a free port: the Next dev server is pinned to :3200
# in both tauri.conf.json (devUrl) and package.json, and -- the harder half --
# both instances would resolve the same Tauri app-data directory from the same
# bundle identifier, so they would share one settings store and one DuckDB
# file. DuckDB takes an exclusive lock, so the second would silently lose its
# history and run real-time-only. Fixable with `tauri dev -c` overrides for the
# identifier and the port; until then, refuse clearly rather than half-work.
# --- the desktop app -------------------------------------------------------
#
# Two instances can run at once, one per stack. Four things had to be separated
# for that to be safe; three are set here, and the fourth -- the app's DuckDB
# and settings directory -- is ADSB_STACK, handled inside the app itself:
#
#   dev port   :3200 is pinned in tauri.conf.json and package.json
#   CSP        connect-src pins the agent's port; a different one is BLOCKED
#              with nothing but a console message to show for it
#   agent URL  two frontend call sites used to hardcode :8000, so a second
#              window would have queried the FIRST stack's data

desktop_dev_port() { cfg desktop dev_port 3200; }

# The feed client's Prometheus port; 0 disables it. Every other service serves
# /metrics on a port it already has, so this is the only one to track.
#
# A helper rather than a repeated `cfg` call because TWO lists want it --
# stack_ports and doctor -- and those two are maintained separately. They have
# already drifted once (doctor lists the agent ports unconditionally,
# stack_ports only when agents are enabled); a third copy would not help.
metrics_feed_port() { cfg metrics feed_port 0; }

# The desktop's own tool server. [desktop].tool_port supersedes
# [agents].desktop_tool_port, which described the desktop but lived under the
# Python agents; the old key still works so existing configs keep running.
desktop_tool_port() {
  p="$(cfg desktop tool_port "")"
  if [ -n "$p" ]; then echo "$p"; else cfg agents desktop_tool_port 8788; fi
}

agent_base_url() { echo "http://localhost:$(cfg agents agent_port 8000)"; }

# Config merged over tauri.conf.json for this instance. Empty for a stack that
# wants the committed ports, which then runs the plain `npm run tauri dev`.
tauri_config_override() {
  dev="$(desktop_dev_port)"
  ap="$(cfg agents agent_port 8000)"
  # Must match tauri.conf.json and package.json EXACTLY. If it does not, the
  # default stack runs the committed config while this believes it is running
  # the configured one -- and the difference shows up only as a dev server on
  # the wrong port.
  if [ "$dev" = "3200" ] && [ "$ap" = "8000" ]; then return 0; fi
  python3 "$REPO/scripts/tauri-dev-config.py" "$dev" "$ap"
}

# Named stacks build into their own target dir. Sharing one would serialise the
# two instances on cargo's build lock AND recompile the app crate on every
# switch, because each passes a different `tauri -c`.
desktop_target_dir() {
  if [ "$STACK_NAME" = "default" ]; then
    echo "$REPO/rust/target"
  else
    echo "$REPO/rust/target-desktop-$STACK_NAME"
  fi
}

# Start the desktop with everything this stack needs. Any extra env pairs the
# caller wants (remote mode, live source) are passed as arguments.
# Frontend settings from [desktop], one VAR=value per line. Printed by
# `desktop-env` too, so keep secrets (the CARTO key) out of it.
#
# copilotkit_inspector = false turns off CopilotKit's dev inspector, the app's
# only third-party traffic in dev (cdn.copilotkit.ai feeds, Google Fonts, promo
# videos). Exported only when off: at the default the variable stays unset, so
# a value in the shell or the desktop's .env.local still applies.
desktop_frontend_env() {
  [ "$(cfg desktop copilotkit_inspector true)" = "false" ] && \
    echo "NEXT_PUBLIC_COPILOTKIT_DISABLE_INSPECTOR=true"
  # A load stack opens with the perf overlay on (Ctrl+Alt+P still toggles it,
  # and a stored choice wins), so a run records perf.jsonl without a click.
  [ "$(cfg dump1090 mock_kind basic)" = "load" ] && \
    echo "NEXT_PUBLIC_ADSB_PERF_OVERLAY=on"
  return 0
}

# Non-secret settings read by the desktop's Rust side, one VAR=value per line;
# printed by `desktop-env` too. radar_cleanup_on_start is exported only when
# off, so the default (clean up old radar frames at start) needs no variable.
desktop_backend_env() {
  [ "$(cfg desktop radar_cleanup_on_start true)" = "false" ] && \
    echo "ADSB_RADAR_CLEANUP_ON_START=false"
  # The perf overlay's samples, beside this stack's other logs, where
  # `make load-report` reads them. Written only while the overlay is on.
  echo "ADSB_PERF_LOG=$LOGS/perf.jsonl"
  return 0
}

start_desktop() { # start_desktop [VAR=value ...]
  dev="$(desktop_dev_port)"
  if port_busy "$dev"; then
    echo "Refusing: :$dev is already in use (this stack's desktop dev server)." >&2
    echo "Either this stack's desktop is already running -- 'make down-desktop" >&2
    echo "STACK=$STACK_NAME' -- or another stack was given the same desktop.dev_port." >&2
    return 1
  fi

  target="$(desktop_target_dir)"
  if [ "$STACK_NAME" != "default" ] && [ ! -d "$target" ]; then
    echo "  first run for stack '$STACK_NAME': building into $(basename "$target")."
    echo "  This compiles the whole tree including DuckDB -- expect ~10 minutes"
    echo "  and several GB. Later runs reuse it."
  fi

  cfg_json="$(tauri_config_override)"
  # Next 16 permits one dev server per dist dir: it flocks <distDir>/dev/lock
  # and refuses a second whatever port it is given. A dist dir per stack is
  # needed regardless -- two dev servers sharing one .next would fight over the
  # same build output.
  dist=".next"
  [ "$STACK_NAME" = "default" ] || dist=".next-$STACK_NAME"

  # Empty for the default stack, NOT the literal "default": that is this
  # script's own label for the unnamed stack, and the app would take it as a
  # name and put the database in a `default/` subdirectory -- abandoning the
  # history of every install that predates named stacks. The app rejects
  # "default" as well; belt and braces, because the two ends must agree.
  stack_env=""
  [ "$STACK_NAME" = "default" ] || stack_env="$STACK_NAME"

  set -- "$@" \
    "ADSB_STACK=$stack_env" \
    "ADSB_AGENT_TOOL_SERVER_PORT=$(desktop_tool_port)" \
    "NEXT_PUBLIC_AGENT_URL=$(agent_base_url)" \
    "NEXT_DIST_DIR=$dist" \
    "CARGO_TARGET_DIR=$target"

  # shellcheck disable=SC2046  # word splitting is the point: one VAR=x per line
  set -- "$@" $(desktop_frontend_env) $(desktop_backend_env)

  # Only when set: an empty value would override a key exported in the shell
  # or kept in the desktop's .env.local.
  carto_key="$(cfg desktop carto_api_key "")"
  [ -z "$carto_key" ] || set -- "$@" "NEXT_PUBLIC_CARTO_API_KEY=$carto_key"

  # OpenAIP airspaces: read by Rust (get_airspaces), not the webview, so no
  # NEXT_PUBLIC_ prefix and the key never reaches the JS bundle.
  openaip_key="$(cfg desktop openaip_api_key "")"
  [ -z "$openaip_key" ] || set -- "$@" "ADSB_OPENAIP_API_KEY=$openaip_key"
  openaip_countries="$(cfg desktop openaip_countries "")"
  [ -z "$openaip_countries" ] || set -- "$@" "ADSB_OPENAIP_COUNTRIES=$openaip_countries"

  # Météo-France radar: also read by Rust only (get_radar).
  mf_key="$(cfg desktop meteofrance_api_key "")"
  [ -z "$mf_key" ] || set -- "$@" "ADSB_METEOFRANCE_API_KEY=$mf_key"

  if [ -n "$cfg_json" ]; then
    CFG_JSON="$cfg_json" start desktop env "$@" "TAURI_DEV_CONFIG=$cfg_json" \
      sh -c "cd '$REPO/rust/adsb-pulsar-client-desktop' && exec npx tauri dev -c \"\$TAURI_DEV_CONFIG\""
  else
    start desktop env "$@" \
      sh -c "cd '$REPO/rust/adsb-pulsar-client-desktop' && exec npm run tauri dev"
  fi
}

# Does this stack run its own broker? A config pointing at a broker elsewhere
# (a Pi, another stack) must not start a local container -- and must not have
# `down` stop someone else's.
owns_broker() {
  case "$(cfg mqtt host localhost)" in
    localhost|127.0.0.1|0.0.0.0) return 0 ;;
    *) return 1 ;;
  esac
}

# The weather service is opt-in: it needs outbound internet and spends a
# rate-limited third-party quota. See [weather] in the template.
weather_enabled() { [ "$(cfg weather enabled false)" = "true" ]; }

# The OpenSky gap filler is opt-in too: outbound internet, and a daily credit
# allowance tied to an OpenSky account. See [opensky] in the template.
opensky_enabled() { [ "$(cfg opensky enabled false)" = "true" ]; }

# Starts the OpenSky service with its credentials in the ENVIRONMENT, never on
# a command line (where `ps` shows them) nor in the rendered .run/opensky.toml.
# A subshell, so the exports end with it. Empty values are not exported: an
# empty export would mask credentials set in the caller's shell.
start_opensky() {
  (
    id="$(cfg opensky client_id "")"
    secret="$(cfg opensky client_secret "")"
    file="$(cfg opensky credentials_file "")"
    [ -z "$id" ] || export ADSB_OPENSKY_CLIENT_ID="$id"
    [ -z "$secret" ] || export ADSB_OPENSKY_CLIENT_SECRET="$secret"
    if [ -n "$file" ]; then
      case "$file" in /*) ;; *) file="$REPO/$file" ;; esac
      export ADSB_OPENSKY_CREDENTIALS_FILE="$file"
    fi
    start opensky "$BIN/adsb-opensky-server" --config "$RUN/opensky.toml"
  )
}

# AIS from a second dongle is opt-in: it needs the radio and a decoder, or
# [ais] sim = true. See [ais] in the template and docs/AIS.md.
ais_enabled() { [ "$(cfg ais enabled false)" = "true" ]; }

# The connector, then (sim = true) the simulator playing to its UDP port,
# centred on this stack's receiver. Connector first: UDP has no backlog, so a
# simulator started first loses its opening statics.
start_ais() {
  if [ ! -x "$BIN/ais-connector" ]; then
    echo "  ais-connector is not built ($BIN/ais-connector). Run: make build" >&2
    return 1
  fi
  start ais "$BIN/ais-connector" --config "$RUN/ais.toml"
  [ "$(cfg ais sim false)" = "true" ] || return 0
  if [ ! -x "$BIN/ais-sim" ]; then
    echo "  ais-sim is not built ($BIN/ais-sim). Run: make build" >&2
    return 1
  fi
  local scenario; scenario="$(cfg ais sim_scenario rust/ais-sim/scenarios/demo.toml)"
  case "$scenario" in /*) ;; *) scenario="$REPO/$scenario" ;; esac
  start ais-sim "$BIN/ais-sim" \
    --scenario "$scenario" \
    --lat "$(cfg receiver latitude 46.717915)" \
    --lon "$(cfg receiver longitude -2.33716964)" \
    --udp "127.0.0.1:$(cfg ais udp_port 10110)" \
    --time-scale "$(cfg ais sim_time_scale 1)"
}

# Whether this stack gives the OpenSky service any credentials, from the stack
# file or the caller's environment. Anonymous works, at a tenth of the budget.
opensky_has_credentials() {
  [ -n "$(cfg opensky credentials_file "")" ] && return 0
  [ -n "$(cfg opensky client_id "")" ] && [ -n "$(cfg opensky client_secret "")" ] && return 0
  [ -n "${ADSB_OPENSKY_CREDENTIALS_FILE-}" ] && return 0
  [ -n "${ADSB_OPENSKY_CLIENT_ID-}" ] && [ -n "${ADSB_OPENSKY_CLIENT_SECRET-}" ]
}

# The desktop's live-plane broker and topic, from THIS stack, one VAR=value per
# line. Env beats the app's stored settings on every launch; without these a
# desktop keeps whatever topic it stored last -- one from before topics carried
# a stage, say -- and reads a topic nobody publishes to. Weather shows it first:
# the weather topic is derived from the feed topic, so the layer waits forever.
#
# Not ADSB_SOURCE_KIND: exporting it would override Settings -> Feed Source on
# every launch and make that toggle look dead. `client` adds it explicitly.
desktop_live_env() {
  # ...except on a load stack. There the point is the whole path, and a fresh
  # store's socket default (:30003) would be the DEV mock: a load test showing
  # six aircraft. Nobody flips Feed Source by hand on a load run.
  [ "$(cfg dump1090 mock_kind basic)" = "load" ] && echo "ADSB_SOURCE_KIND=mqtt"
  echo "ADSB_MQTT_BROKER=$(cfg mqtt host localhost)"
  echo "ADSB_MQTT_PORT=$(cfg mqtt port 1883)"
  echo "ADSB_MQTT_TOPIC=$(cfg mqtt topic adsb/sbs/raw)"
  # Only an EXPLICIT weather topic. Unset, the desktop derives it from the feed
  # topic by the same rule render-config.py uses; a copy here would be a third.
  local wt; wt="$(cfg weather topic "")"
  [ -z "$wt" ] || echo "ADSB_MQTT_WEATHER_TOPIC=$wt"
  # The weather service's control API, for the desktop's "Fetch weather"
  # switch. Same host as the broker: the service runs beside it. A desktop on
  # another machine also needs [weather] http_bind opened on that host.
  echo "ADSB_WEATHER_API_URL=http://$(cfg mqtt host localhost):$(cfg weather http_port 8789)"
  # The OpenSky service, likewise: its topic only when explicit, and its
  # control API, which the desktop sends its watch list to.
  local ot; ot="$(cfg opensky topic "")"
  [ -z "$ot" ] || echo "ADSB_MQTT_OPENSKY_TOPIC=$ot"
  echo "ADSB_OPENSKY_API_URL=http://$(cfg mqtt host localhost):$(cfg opensky http_port 8791)"
  # An embedded desktop records OpenSky too; only "off" is worth exporting.
  [ "$(cfg opensky record true)" != "false" ] || echo "ADSB_OPENSKY_RECORD=false"
  # Ships: the topic only when explicit, and recording only when turned off.
  local at; at="$(cfg ais topic "")"
  [ -z "$at" ] || echo "ADSB_MQTT_AIS_TOPIC=$at"
  [ "$(cfg ais record true)" != "false" ] || echo "ADSB_AIS_RECORD=false"
  # Types neither shown nor recorded, as "4,8" (validated by render-config).
  local ai; ai="$(cfg ais ignore_types "")"
  ai="${ai//[][ ]/}"
  [ -z "$ai" ] || echo "ADSB_AIS_IGNORE_TYPES=$ai"
}

# The stand-in receiver for [dump1090] mock = true. It must listen where THIS
# stack's feed will look and fly around this stack's receiver -- both from its
# own config. `mock_kind` picks the 6-aircraft Python mock or the load
# generator; LOAD_* already in the environment win over [load], so one run can
# change the fleet without editing the file.
start_mock() {
  local kind; kind="$(cfg dump1090 mock_kind basic)"
  set -- \
    "MOCK_PORT=$(cfg dump1090 port 30003)" \
    "MOCK_HOST=$(cfg dump1090 host 127.0.0.1)" \
    "MOCK_RX_LAT=$(cfg receiver latitude 46.717915)" \
    "MOCK_RX_LON=$(cfg receiver longitude -2.33716964)"
  case "$kind" in
    basic) start mock env "$@" python3 "$MOCK" ;;
    load)
      if [ ! -x "$BIN/adsb-load-sim" ]; then
        echo "  adsb-load-sim is not built ($BIN/adsb-load-sim). Run: make build" >&2
        return 1
      fi
      start mock env "$@" \
        "LOAD_AIRCRAFT=${LOAD_AIRCRAFT:-$(cfg load aircraft 2000)}" \
        "LOAD_PROFILE=${LOAD_PROFILE:-$(cfg load profile steady)}" \
        "LOAD_STEP_SECS=${LOAD_STEP_SECS:-$(cfg load step_secs 120)}" \
        "LOAD_CHURN_PCT=${LOAD_CHURN_PCT:-$(cfg load churn_pct 10.0)}" \
        "LOAD_SEED=${LOAD_SEED:-$(cfg load seed 1)}" \
        "LOAD_RADIUS_NM=${LOAD_RADIUS_NM:-$(cfg load radius_nm 150.0)}" \
        "LOAD_RATE_SCALE=${LOAD_RATE_SCALE:-$(cfg load rate_scale 1.0)}" \
        "$BIN/adsb-load-sim"
      ;;
    *)
      echo "  error: [dump1090] mock_kind = \"$kind\"; expected \"basic\" or \"load\"" >&2
      return 1
      ;;
  esac
}

# ---------------------------------------------------------------------------

case "${1:-help}" in

tauri-config)
  # The `tauri dev -c` override this stack would use; empty when it wants the
  # committed configuration. Exists so the tests can assert it, and so
  # `make tauri-config STACK=prod` shows what the desktop is actually launched
  # with -- a CSP or port problem is invisible otherwise.
  tauri_config_override
  ;;

desktop-env)
  # The live-plane environment the desktop is launched with. Same reason as
  # tauri-config: testable, and `make desktop-env` answers "which topic will
  # the app actually subscribe to?"
  require_config
  desktop_live_env
  desktop_frontend_env
  desktop_backend_env
  ;;

paths)
  # Where this stack's state lives. Exists so the tests can assert the layout,
  # and so `make paths STACK=prod` answers "which files am I actually using?"
  printf 'name %s\nconfig %s\nrun %s\nlogs %s\nproject %s\n' \
    "$STACK_NAME" "$STACK" "$RUN" "$LOGS" "$COMPOSE_PROJECT"
  ;;

config)
  if [ -f "$STACK" ]; then
    # Never clobber: this file holds a real receiver location and a token
    # someone chose. Same rule as install-edge.sh on the Pi.
    echo "adsb-stack.toml already exists -- leaving it alone."
    echo "Compare against the template with:  diff adsb-stack-template.toml adsb-stack.toml"
    exit 0
  fi
  # Rewrite the leading block rather than copying it: the template opens with
  # "TEMPLATE -- copy me, do not edit me", which is exactly wrong for the file
  # you are meant to edit. Everything from the first section header down is
  # copied verbatim.
  python3 - "$TEMPLATE" "$STACK" "$(basename "$STACK")" <<'PY'
import sys
template, dest, name = sys.argv[1:4]
body = open(template, encoding="utf-8").read()
head, _, rest = body.partition("\n[")
open(dest, "w", encoding="utf-8").write(
    f"""# {name} -- THIS MACHINE's configuration. Edit freely.
#
# Gitignored, for the same reasons a .env is: host-specific paths, a receiver
# location and a Quack token. Copied from adsb-stack-template.toml, which is
# the tracked one -- a new setting belongs THERE too, or it exists here and
# nowhere else.
#
# `make render` expands this into the per-binary configs the Rust loaders read.
# Those are derived: never edit them.
#
# One file rather than two because source_id and the MQTT broker/port/topic are
# needed by *both* binaries. Kept in two hand-edited files they drift, and the
# failure is silent -- a feed publishing to one topic while the recorder
# subscribes to another looks healthy from both sides and records nothing.

[""" + rest
)
PY
  echo "Created $(basename "$STACK") from the template."
  echo "Edit [receiver] with your antenna's real position, then: make up${STACK_SEL:+ STACK=$STACK_SEL}"
  if [ "$STACK_NAME" != "default" ]; then
    echo
    echo "This is a SECOND stack. To run it alongside the first, give it its own"
    echo "ports in [mqtt], [storage] and [agents] -- 'make doctor STACK=$STACK_NAME'"
    echo "reports the collisions. Its state is separate already (${RUN#"$REPO"/})."
  fi
  ;;

render) require_config; render ;;

mock)
  # The mock receiver alone: `make restart-load` after editing [load].
  require_config
  if [ "$(cfg dump1090 mock true)" != "true" ]; then
    echo "[dump1090] mock is false in $(basename "$STACK"): this stack reads a real dump1090." >&2
    exit 1
  fi
  echo "Mock receiver:"
  start_mock || exit 1
  ;;

stop-mock) stop mock ;;

load-config)
  # A stack for load tests: config from the template, then everything a load
  # run must not share with dev moved out of the way -- ports (+10000), the
  # stage in topic and receiver id, and the optional services off so they
  # neither compete for CPU nor spend API quota on 2000 fake aircraft.
  if [ -f "$STACK" ]; then
    echo "$(basename "$STACK") already exists -- leaving it alone."
    exit 0
  fi
  bash "$0" config >/dev/null || exit 1
  python3 - "$STACK" "$TEMPLATE" <<'PY'
import re, sys, tomllib
path, template = sys.argv[1:3]
tpl = tomllib.load(open(template, "rb"))
text = open(path, encoding="utf-8").read()

def put(section, key, literal):
    global text
    m = re.search(rf"(?m)^\[{re.escape(section)}\]\n", text)
    assert m, f"no [{section}] in {path}"
    end = text.find("\n[", m.end())
    end = len(text) if end < 0 else end + 1
    body = text[m.end():end]
    body, n = re.subn(rf"(?m)^{re.escape(key)}\s*=.*$", f"{key} = {literal}", body, count=1)
    if n == 0:
        body = body.rstrip("\n") + f"\n{key} = {literal}\n\n"
    text = text[:m.end()] + body + text[end:]

for section, key in [("dump1090", "port"), ("mqtt", "port"), ("storage", "http_port"),
                     ("metrics", "feed_port"), ("desktop", "dev_port"), ("desktop", "tool_port"),
                     ("agents", "agent_port"), ("agents", "sim_agent_port"),
                     ("weather", "http_port"), ("opensky", "http_port")]:
    put(section, key, str(tpl[section][key] + 10000))

rid = tpl["receiver"]["id"]
put("receiver", "id", '"%s-load"' % (rid[: -len("-dev")] if rid.endswith("-dev") else rid))
put("mqtt", "topic", '"adsb/load/sbs/raw"')
put("dump1090", "mock", "true")
put("dump1090", "mock_kind", '"load"')
for section in ("weather", "opensky", "ais", "pulsar", "agents"):
    put(section, "enabled", "false")
open(path, "w", encoding="utf-8").write(text)
PY
  echo "Created $(basename "$STACK") for load tests (ports +10000, stage 'load', mock_kind = \"load\")."
  echo "Next: make build && make up-load    -- see docs/LOAD_TEST.md"
  ;;

receiver)
  # Read or edit receivers' location history through this stack's recorder
  # config. Works while the recorder runs: it goes through the Quack share.
  #   stack.sh receiver list | history [--receiver ID] | move --lat .. --lon .. --at ..
  require_config
  render >/dev/null
  shift
  exec "$BIN/adsb-data-server" --config "$RUN/data-server.toml" receiver "$@"
  ;;

doctor)
  rc=0
  echo "Stack: $STACK_NAME ($(basename "$STACK"), state in ${RUN#"$REPO"/})"
  echo "Config:"
  if [ -f "$STACK" ]; then
    echo "  ok      $(basename "$STACK")"
  else
    echo "  MISSING adsb-stack.toml -- run: make config"
    rc=1
  fi

  # Identity hygiene. All warnings, never failures: a single-node experiment
  # has no reason to carry a stage, and this must not block `make up`.
  #
  # The collision these guard against is silent and looks like a network fault.
  # Subscribers take the MQTT client id `<source_id>-sub`, so a desktop reusing
  # the recorder's source_id evicts it in a loop -- killing recording and the
  # live map together. See deploy/README.md.
  if [ -f "$STACK" ]; then
    echo "Identity:"
    id="$(cfg receiver id "")"
    topic="$(cfg mqtt topic "")"
    remote_uri="$(cfg remote uri "")"
    stage="${id##*-}"
    case "$stage" in
      dev|prod|staging|test|load)
        if [ "${topic#*/}" = "$topic" ] || [ "${topic#*"$stage"}" = "$topic" ]; then
          echo "  WARN    receiver.id is '$id' but mqtt.topic is '$topic' --"
          echo "          the stage should appear in both: adsb/$stage/sbs/raw"
        else
          echo "  ok      $id on $topic"
        fi
        ;;
      *)
        echo "  WARN    receiver.id '$id' has no stage suffix (-dev / -prod)."
        echo "          Two stacks on one LAN will evict each other. See deploy/README.md"
        ;;
    esac
    if [ -n "$remote_uri" ]; then
      # quack:host:port -> host -> short name. A desktop whose id matches the
      # remote node's is the exact case above.
      rhost="$(printf %s "$remote_uri" | cut -d: -f2)"
      if [ "${id%%-*}" = "${rhost%%.*}" ]; then
        echo "  WARN    receiver.id '$id' looks like the remote node '$rhost'."
        echo "          Give this client its own id or it will evict the recorder."
      fi
    fi
  fi

  echo "Binaries:"
  # The weather binary is only required when the service is enabled: a checkout
  # built before it existed must not start failing doctor.
  bins="adsb-pulsar-client adsb-data-server"
  weather_enabled && bins="$bins adsb-weather-server"
  opensky_enabled && bins="$bins adsb-opensky-server"
  ais_enabled && bins="$bins ais-connector"
  ais_enabled && [ "$(cfg ais sim false)" = "true" ] && bins="$bins ais-sim"
  for b in $bins; do
    if [ -x "$BIN/$b" ]; then echo "  ok      $b"
    else echo "  MISSING $b -- run: make build"; rc=1; fi
  done

  echo "Docker:"
  if docker info >/dev/null 2>&1; then echo "  ok      daemon running"
  else echo "  MISSING docker daemon -- needed for the MQTT broker"; rc=1; fi

  echo "Ports:"
  # The desktop moved to :3200 so Grafana can keep :3000 -- they used to
  # collide, and could not both run. A config still saying 3000 is warned
  # about below.
  #
  # ONE list, shared with `down` and `reap`: see stack_ports(). A port this
  # stack claims is exactly the port doctor should check, and two hand-kept
  # copies drift -- this one had never checked the weather control API at all,
  # and listed the agent ports even on a stack with agents disabled.
  #
  # stack_ports() also owns the rule that the MQTT port is only OURS to bind
  # when the broker is local: with a broker on a Pi, a local :1883 belongs to
  # something else, and reporting it BUSY is a false alarm that sends people
  # hunting a conflict they do not have.
  for p in $(stack_ports); do
    if port_busy "$p"; then echo "  BUSY    $p"; else echo "  free    $p"; fi
  done
  # adsb-stack.toml is gitignored, so an existing one still says 3000 and keeps
  # colliding with Grafana exactly as it always did. It is not broken -- the
  # override path handles it -- but nothing else would ever mention it.
  if [ "$(desktop_dev_port)" = "3000" ]; then
    echo "  WARN    [desktop] dev_port is 3000, which Grafana owns"
    echo "          (infrastructure/docker-compose.yml). The new default is"
    echo "          3200 -- see adsb-stack-template.toml."
  fi
  owns_broker || echo "  remote  $(cfg mqtt host) mqtt -- no local broker for this stack"

  # Duplicate feeds share one MQTT client id and evict each other in a loop.
  # That storm produced 567k reconnects and a 144 MB log before it was noticed,
  # so it is worth naming rather than leaving to be discovered.
  echo "Duplicates:"
  for proc in adsb-pulsar-client adsb-data-server adsb-weather-server adsb-opensky-server ais-connector; do
    # macOS pgrep has no -c; count lines instead.
    n=$(pgrep -f "target/release/$proc " 2>/dev/null | wc -l | tr -d " ")
    if [ "$n" -gt 1 ]; then
      echo "  DUPLICATE $n x $proc running -- they share an MQTT client id and will"
      echo "            evict each other in a reconnect loop. Fix: make reap"
      rc=1
    else
      echo "  ok        $proc x$n"
    fi
  done

  if [ -f "$STACK" ] && weather_enabled; then
    echo "Weather:"
    wid="$(cfg receiver id "")"
    wtopic="$(cfg weather topic "")"
    wstage="${wid##*-}"
    if [ -z "$wtopic" ]; then
      echo "  ok      topic derived from mqtt.topic ($(cfg mqtt topic ""))"
    else
      case "$wstage" in
        dev|prod|staging|test|load)
          if [ "${wtopic#*"$wstage"}" = "$wtopic" ]; then
            echo "  WARN    weather.topic '$wtopic' does not carry the stage '$wstage' --"
            echo "          a dev service could publish into a prod desktop"
          else
            echo "  ok      $wtopic"
          fi
          ;;
        *) echo "  ok      $wtopic" ;;
      esac
    fi
    # The site root, not the forecast endpoint: a health check must not spend
    # the daily quota. Warning only -- the service runs on its cached grid.
    if curl -s -m 5 -o /dev/null https://api.open-meteo.com/ 2>/dev/null; then
      echo "  ok      api.open-meteo.com reachable"
    else
      echo "  WARN    no route to api.open-meteo.com -- the service will publish its"
      echo "          cached grid, if any, and keep retrying"
    fi
    echo "  info    estimated Open-Meteo calls/day are logged at startup: make logs N=weather"
  fi

  if [ -f "$STACK" ] && opensky_enabled; then
    echo "OpenSky:"
    if opensky_has_credentials; then
      echo "  ok      credentials configured (never rendered; passed as environment)"
    else
      echo "  WARN    no credentials: anonymous access, 400 credits a day and no"
      echo "          track backfill. Set [opensky] client_id + client_secret, or"
      echo "          credentials_file (OpenSky account page -> API client)"
    fi
    # Reachability only: the token endpoint's realm page, which costs nothing.
    if curl -s -m 5 -o /dev/null https://auth.opensky-network.org/ 2>/dev/null; then
      echo "  ok      auth.opensky-network.org reachable"
    else
      echo "  WARN    no route to auth.opensky-network.org -- polls will fail and retry"
    fi
    echo "  info    the poll interval follows the credit budget: make logs N=opensky"
  fi

  echo "Skills:"
  "$REPO/scripts/install-skills.sh" status 2>&1 | sed 's/^/  /'

  if [ "$(cfg agents enabled false)" = "true" ]; then
    echo "Agents:"
    llm="$(cfg agents llm_base_url)"
    # `/models` is not universal: LM Studio serves it, the MLflow AI Gateway
    # 404s on it. So separate "no HTTP answer at all" (curl exit 7) from "an
    # answer, just not that route" -- treating a 404 as a dead endpoint would
    # condemn the gateway, which is the endpoint we actually use.
    code="$(curl -s -m 3 -o /dev/null -w '%{http_code}' "$llm/models" 2>/dev/null)"
    rc=$?
    if [ $rc -ne 0 ] && [ "$code" = "000" ]; then
      echo "  MISSING LLM at $llm -- nothing answering. The agents will start"
      echo "          but every chat turn will fail."
    elif [ "$code" = "200" ]; then
      # Reachable is not usable. LM Studio's /v1/models lists every DOWNLOADED
      # model whether or not one is loaded, so this used to print "ok" while
      # every turn failed with 400 "No models loaded".
      loaded="$(curl -s -m 3 "${llm%/v1}/api/v0/models" 2>/dev/null \
        | python3 -c 'import json,sys
try:
    ms = json.load(sys.stdin).get("data", [])
except Exception:
    sys.exit(1)
print(",".join(m["id"] for m in ms if m.get("state") == "loaded"))' 2>/dev/null)"
      if [ $? -ne 0 ]; then
        echo "  ok      LLM endpoint at $llm (loaded-model state not reported)"
      elif [ -n "$loaded" ]; then
        echo "  ok      LLM at $llm -- loaded: $loaded"
      else
        echo "  MISSING no model LOADED at $llm. It answers and lists downloaded"
        echo "          models, which is why this used to look fine. Load one"
        echo "          ('lms load <id>'), or point agents.llm_base_url at the"
        echo "          MLflow gateway, which loads on demand."
      fi
    else
      # An HTTP answer, just not /models -- the gateway's shape.
      echo "  ok      LLM endpoint at $llm (no /models route; HTTP $code)"
    fi

    # MLflow is worth its own line because the failure is far worse than the
    # LLM's. Both agents resolve their tracing experiment at IMPORT time, and
    # a refused connection is retried by urllib3 six times with backoff -- so
    # the agent never binds its port and never writes a single log line. It
    # presents as "the agents are not starting", with a zero-byte log and no
    # mention of MLflow anywhere.
    ml="$(cfg agents mlflow_uri http://localhost:5010)"
    if curl -s -m 3 -o /dev/null "$ml/health" 2>/dev/null; then
      echo "  ok      MLflow at $ml"
    else
      echo "  MISSING MLflow at $ml -- the agents will HANG at startup, not"
      echo "          degrade: no port, no log output. Start it, or set"
      echo "          agents.mlflow_uri to an empty string to skip tracing."
    fi
  fi
  exit $rc
  ;;

up)
  require_config
  render
  echo "Broker:"
  if owns_broker; then
    compose up -d 2>&1 | sed 's/^/  /'
  else
    echo "  skipped -- mqtt.host is $(cfg mqtt host localhost), not this machine"
  fi

  # The recorder must be subscribed BEFORE the feed publishes. MQTT here is
  # QoS 0 with persistence off, so anything sent while nobody is subscribed is
  # gone -- the feed would look healthy and nothing would be recorded.
  echo "Recorder:"
  start data-server "$BIN/adsb-data-server" --config "$RUN/data-server.toml"
  for _ in $(seq 1 40); do
    grep -q "Subscribed to MQTT topic" "$LOGS/data-server.log" 2>/dev/null && break
    sleep 0.25
  done
  grep -q "Subscribed to MQTT topic" "$LOGS/data-server.log" 2>/dev/null \
    || echo "  WARNING: recorder has not subscribed yet; early messages may be lost"

  if [ "$(cfg dump1090 mock true)" = "true" ]; then
    echo "Mock receiver:"
    start_mock || exit 1
    sleep 1
  fi

  echo "Feed:"
  start feed "$BIN/adsb-pulsar-client" --config "$RUN/feed.toml"

  if weather_enabled; then
    echo "Weather:"
    # Unlike the feed, start order does not matter here: the snapshot is a
    # retained message, so a subscriber that arrives later still receives it.
    start weather "$BIN/adsb-weather-server" --config "$RUN/weather.toml"
  fi

  if opensky_enabled; then
    echo "OpenSky:"
    # It polls nothing until a desktop sends a watch list, so starting it
    # costs no credits.
    start_opensky
  fi

  if ais_enabled; then
    echo "AIS:"
    # After the recorder: lines are QoS 0 and not retained, so ships heard
    # before it subscribed are not recorded.
    start_ais || echo "  AIS skipped -- the rest of the stack is up"
  fi

  if [ "${2-}" = "--agents" ] || [ "$(cfg agents enabled false)" = "true" ]; then
    start_agents
  fi

  echo
  echo "Up. 'make status' to check, 'make verify' to confirm data is flowing."
  ;;

desktop)
  require_config
  echo "Desktop:"
  # Backgrounded with a PID file like everything else, so `down` can stop it.
  # `tauri dev` is a process tree -- next dev, cargo, the app binary -- which
  # is why start/stop work on process groups.
  # shellcheck disable=SC2046  # word splitting is the point: one VAR=x per line
  start_desktop $(desktop_live_env) || exit 1
  echo "  watch it with: make logs N=desktop"
  ;;

client)
  # Pure client: the desktop attached to a data server elsewhere, plus the
  # agents. No broker, no feed, no recorder -- `up --agents` starts all three
  # unconditionally, and `make remote` starts no agents, so neither fits.
  require_config
  uri="$(cfg remote uri "")"
  [ -n "$uri" ] || { echo "Set [remote].uri in adsb-stack.toml first." >&2; exit 1; }
  tok="$(cfg remote token "")"
  mh="$(cfg mqtt host localhost)"
  mp="$(cfg mqtt port 1883)"
  mt="$(cfg mqtt topic adsb/sbs/raw)"

  case "$mh" in
    localhost|127.0.0.1)
      echo "Note: mqtt.host is $mh, so the live feed will be read locally." >&2
      echo "      Point it at the remote node for live aircraft over the LAN." >&2;;
  esac

  echo "Desktop (remote: $uri, live: mqtt://$mh:$mp/$mt):"
  # Both planes, explicitly. History is seeded on FIRST launch only; the live
  # source is applied every launch. See QUICKSTART.md topology 4. Unlike
  # `desktop`, a client forces the MQTT source: it has no dump1090 to read.
  # shellcheck disable=SC2046  # word splitting is the point: one VAR=x per line
  start_desktop \
    "ADSB_REMOTE_URI=$uri" "ADSB_REMOTE_TOKEN=$tok" \
    "ADSB_SOURCE_KIND=mqtt" $(desktop_live_env) || exit 1

  # The agent defaults its tool server to :8787, which in the all-local stack
  # resolves to the data server. There is no data server on this machine, so
  # without agent_env's tool-server URL every one of its data tools fails with
  # connection-refused.
  start_agents

  echo
  echo "Client up. 'make logs N=desktop' to watch it, 'make down' to stop."
  ;;

stop-desktop)
  echo "Desktop:"
  stop desktop
  ;;

agents)
  # The two AI agents on their own -- to pick up agent code or [agents] edits
  # (both are read once, at startup) without restarting the stack. Whether or
  # not [agents].enabled is set: `make up-agents` starts them regardless too.
  require_config
  start_agents
  echo "  watch them with: make logs N=agent  (or N=sim-agent)"
  ;;

stop-agents)
  echo "Agents:"
  stop agent
  stop sim-agent
  ;;

weather)
  # The weather service on its own. `up` already starts it when enabled; this
  # is for picking up an edited [weather] (it is read once, at startup) or
  # bringing it back after `stop-weather`, without touching the rest.
  require_config
  if ! weather_enabled; then
    echo "error: [weather] enabled = false in ${STACK#"$REPO"/}." >&2
    echo "  Off by default: it needs outbound internet and spends a rate-limited" >&2
    echo "  Open-Meteo quota. Set enabled = true there, then run this again." >&2
    exit 1
  fi
  if [ ! -x "$BIN/adsb-weather-server" ]; then
    echo "error: $BIN/adsb-weather-server is not built -- run: make build" >&2
    exit 1
  fi
  render
  echo "Weather:"
  # Not fatal: the service retries the broker with backoff, and the snapshot is
  # retained, so it publishes whenever the broker does appear.
  if owns_broker && ! port_busy "$(cfg mqtt port 1883)"; then
    echo "  note: no broker on :$(cfg mqtt port 1883) yet -- it will retry until one is up (make up)"
  fi
  start weather "$BIN/adsb-weather-server" --config "$RUN/weather.toml"
  echo "  watch it with: make logs N=weather"
  ;;

opensky)
  # The OpenSky service on its own, e.g. after editing [opensky].
  require_config
  if ! opensky_enabled; then
    echo "error: [opensky] enabled = false in ${STACK#"$REPO"/}." >&2
    echo "  Off by default: it needs outbound internet and spends an OpenSky" >&2
    echo "  account's daily credits. Set enabled = true there, then run this again." >&2
    exit 1
  fi
  if [ ! -x "$BIN/adsb-opensky-server" ]; then
    echo "error: $BIN/adsb-opensky-server is not built -- run: make build" >&2
    exit 1
  fi
  render
  echo "OpenSky:"
  if owns_broker && ! port_busy "$(cfg mqtt port 1883)"; then
    echo "  note: no broker on :$(cfg mqtt port 1883) yet -- it will retry until one is up (make up)"
  fi
  start_opensky
  echo "  watch it with: make logs N=opensky"
  ;;

stop-opensky)
  echo "OpenSky:"
  stop opensky
  ;;

ais)
  # AIS on its own: the connector, and the simulator when [ais] sim = true.
  require_config
  if ! ais_enabled; then
    echo "error: [ais] enabled = false in ${STACK#"$REPO"/}." >&2
    echo "  Off by default: it needs a second RTL-SDR and a decoder (docs/AIS.md)," >&2
    echo "  or sim = true. Set enabled = true there, then run this again." >&2
    exit 1
  fi
  if [ ! -x "$BIN/ais-connector" ]; then
    echo "error: $BIN/ais-connector is not built -- run: make build" >&2
    exit 1
  fi
  render
  echo "AIS:"
  if owns_broker && ! port_busy "$(cfg mqtt port 1883)"; then
    echo "  note: no broker on :$(cfg mqtt port 1883) yet -- it will retry until one is up (make up)"
  fi
  start_ais || exit 1
  echo "  watch it with: make logs N=ais"
  ;;

stop-ais)
  echo "AIS:"
  # Producer first.
  stop ais-sim
  stop ais
  ;;

ais-status)
  require_config
  port="$(cfg ais metrics_port 8792)"
  if [ "$port" = "0" ]; then
    echo "error: the connector serves no metrics ([ais] metrics_port = 0)." >&2
    exit 1
  fi
  url="http://127.0.0.1:$port/metrics"
  if ! body="$("$CURL" -s -m 3 "$url")" || [ -z "$body" ]; then
    echo "error: no metrics on $url -- is the connector running? (make up-ais)" >&2
    exit 1
  fi
  grep '^ais_feed_' <<<"$body"
  ;;

opensky-status|opensky-credits|opensky-enable|opensky-disable)
  require_config
  port="$(cfg opensky http_port 8791)"
  if [ "$port" = "0" ]; then
    echo "error: the OpenSky control API is disabled ([opensky] http_port = 0)." >&2
    exit 1
  fi
  url="http://127.0.0.1:$port"
  json='content-type: application/json'
  case "$1" in
    opensky-status)  args=("$url/v1/status") ;;
    opensky-credits) args=("$url/v1/credits") ;;
    opensky-enable)  args=(-X PUT -H "$json" -d '{"enabled":true}' "$url/v1/enabled") ;;
    opensky-disable) args=(-X PUT -H "$json" -d '{"enabled":false}' "$url/v1/enabled") ;;
  esac
  if ! reply="$("$CURL" -sS --max-time 5 -w '\n%{http_code}' "${args[@]}" 2>&1)"; then
    echo "error: no OpenSky control API on $url -- is the service running? (make up-opensky)" >&2
    echo "  $reply" >&2
    exit 1
  fi
  code="${reply##*$'\n'}"
  body="${reply%$'\n'*}"
  printf '%s\n' "$body" | python3 -m json.tool 2>/dev/null || printf '%s\n' "$body"
  case "$code" in
    2??) case "$1" in opensky-enable|opensky-disable)
           echo "accepted -- the service reports what it did in: make opensky-status" ;; esac ;;
    *)   echo "error: HTTP $code from $url" >&2; exit 1 ;;
  esac
  ;;

stop-weather)
  # Whether or not [weather] is enabled now: it may have been started before
  # enabled was turned off -- the same reason `down` always stops it.
  echo "Weather:"
  stop weather
  ;;

weather-status|weather-enable|weather-disable)
  # Runtime control through the service's own API, always on 127.0.0.1: this
  # script runs where the stack runs. An enable/disable reply only says the
  # setting was accepted; weather-status shows what the service did about it.
  require_config
  port="$(cfg weather http_port 8789)"
  if [ "$port" = "0" ]; then
    echo "error: the weather control API is disabled ([weather] http_port = 0)." >&2
    exit 1
  fi
  url="http://127.0.0.1:$port"
  json='content-type: application/json'
  case "$1" in
    weather-status)  args=("$url/v1/status") ;;
    weather-enable)  args=(-X PUT -H "$json" -d '{"enabled":true}' "$url/v1/enabled") ;;
    weather-disable) args=(-X PUT -H "$json" -d '{"enabled":false}' "$url/v1/enabled") ;;
  esac
  # Keep the HTTP status: a 500 (the setting could not be saved) is not the
  # same problem as nothing listening.
  if ! reply="$("$CURL" -sS --max-time 5 -w '\n%{http_code}' "${args[@]}" 2>&1)"; then
    echo "error: no weather control API on $url -- is the weather service running? (make up-weather)" >&2
    echo "  $reply" >&2
    exit 1
  fi
  code="${reply##*$'\n'}"
  body="${reply%$'\n'*}"
  printf '%s\n' "$body" | python3 -m json.tool 2>/dev/null || printf '%s\n' "$body"
  case "$code" in
    2??) [ "$1" = weather-status ] || \
           echo "accepted -- the service reports what it did in: make weather-status" ;;
    *)   echo "error: HTTP $code from $url" >&2; exit 1 ;;
  esac
  ;;

down)
  # Reverse of start order: producers first, so the recorder sees the tail.
  # weather is stopped whether or not it is enabled now: it may have been
  # started before [weather].enabled was turned off.
  for n in desktop agent sim-agent weather opensky ais-sim ais feed mock data-server; do stop "$n"; done
  echo "Broker:"
  if owns_broker; then
    compose down 2>&1 | sed 's/^/  /'
  else
    echo "  skipped -- not ours to stop (mqtt.host is $(cfg mqtt host localhost))"
  fi

  # Report anything still holding a stack port that we did not start. Killing
  # it is deliberately NOT automatic -- it may be the developer's own process --
  # but leaving them guessing why the next `up` fails is worse.
  orphans=""
  for p in $(stack_ports); do
    port_busy "$p" && orphans="$orphans $p"
  done
  if [ -n "$orphans" ]; then
    echo "Still in use (not started by this stack):"
    for p in $orphans; do
      printf "  :%-6s %s\n" "$p" "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN 2>/dev/null | awk 'NR==2{print $1" pid "$2}')"
    done
    echo "  Clear them with: make reap"
  fi
  ;;

reap)
  # Last resort for orphans a previous run left behind -- typically a `tauri
  # dev` tree killed with Ctrl-C, whose next dev server keeps :3200 and makes
  # the next `make up-desktop` fail with EADDRINUSE.
  require_config
  found=0
  for p in $(stack_ports); do
    pids="$(lsof -nP -tiTCP:"$p" -sTCP:LISTEN 2>/dev/null)"
    for pid in $pids; do
      echo "  killing $(ps -p "$pid" -o comm= 2>/dev/null) (pid $pid) on :$p"
      kill -TERM -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
      found=1
    done
  done
  [ "$found" = 1 ] || echo "  nothing listening on the stack's ports"
  ;;

status)
  require_config
  http="$(cfg storage http_port 8787)"
  for n in data-server feed mock weather opensky ais ais-sim desktop agent sim-agent; do
    if running "$n"; then
      printf "  %-12s running (pid %s)\n" "$n" "$(cat "$(pidfile "$n")")"
    else
      printf "  %-12s stopped\n" "$n"
    fi
  done
  printf "  %-12s " "broker"
  bport="$(cfg mqtt port 1883)"
  port_busy "$bport" && echo "listening on $bport" || echo "not listening on $bport"
  printf "  %-12s " "query api"
  curl -s -m 3 -X POST "localhost:$http/tools/getStorageStats" \
    -H 'Content-Type: application/json' -d '{}' 2>/dev/null | grep -q '"ok":true' \
    && echo "responding on $http" || echo "not responding on $http"
  ;;

logs)
  if [ -n "${2-}" ]; then tail -f "$LOGS/$2.log"; else tail -f "$LOGS"/*.log; fi
  ;;

verify)
  require_config
  http="$(cfg storage http_port 8787)"
  echo "Sampling $http twice, 6s apart..."
  read_rows() {
    curl -s -m 5 -X POST "localhost:$http/tools/getStorageStats" \
      -H 'Content-Type: application/json' -d '{}' 2>/dev/null \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["row_count"])' 2>/dev/null
  }
  a="$(read_rows)"; sleep 6; b="$(read_rows)"
  if [ -z "$a" ] || [ -z "$b" ]; then
    echo "FAIL: query API not answering -- is the stack up?" >&2; exit 1
  fi
  echo "  row_count: $a -> $b"
  if [ "$b" -gt "$a" ]; then
    echo "PASS: rows are being recorded"
  else
    echo "FAIL: no new rows. Check .run/logs/feed.log and data-server.log" >&2; exit 1
  fi
  ;;

*)
  cat <<USAGE
usage: stack.sh <command>

  config    create adsb-stack.toml from the template (never overwrites)
  render    regenerate .run/*.toml from adsb-stack.toml
  doctor    preflight: binaries, docker, ports, skills, LLM
  up        broker -> recorder -> feed (add --agents for the AI agents)
  desktop      start the desktop app (backgrounded; make logs N=desktop)
  desktop-env  the environment the desktop is launched with (MQTT, frontend)
  client       desktop + agents ONLY, attached to [remote] -- no local stack
  stop-desktop stop just the desktop app
  agents       start just the two AI agents
  stop-agents  stop just the two AI agents
  weather      start just the weather service (needs [weather] enabled = true)
  stop-weather stop just the weather service
  weather-status   what the weather service is doing (its control API)
  weather-enable   resume fetching weather (persisted)
  weather-disable  pause fetching; the last grid stays published
  opensky      start just the OpenSky gap filler (needs [opensky] enabled = true)
  stop-opensky stop just the OpenSky service
  opensky-status   what the OpenSky service is doing and spending
  opensky-credits  OpenSky credits spent per hour, last 24 h
  opensky-enable   resume polling OpenSky (in memory only)
  opensky-disable  pause polling OpenSky
  ais          start just AIS: the connector, and ais-sim when [ais] sim = true
  stop-ais     stop the connector and the simulator
  ais-status   the connector's counters (its /metrics)
  down      stop everything this script started
  reap      kill whatever still holds the stack's ports (orphans)
  status    what is running
  logs [n]  tail one process, or all
  verify    confirm rows are actually being recorded

Config: adsb-stack.toml (gitignored; from adsb-stack-template.toml)
State:  .run/
USAGE
  ;;
esac
