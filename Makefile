# ADS-B stack -- single entry point.
#
# Configuration lives in adsb-stack.toml. Local state (rendered configs, PIDs,
# logs, the dev database) lives in .run/, which is gitignored and safe to delete.
#
# Build and Pi-deployment targets are DELEGATED to rust/Makefile rather than
# duplicated, so the Docker arm64 logic and its job caps stay in one place.

RUST := $(CURDIR)/rust

# Which stack. Unset means adsb-stack.toml and .run/, exactly as before, so
# nothing that predates named stacks needs renaming:
#
#   make up                 adsb-stack.toml        .run/
#   make up STACK=prod      adsb-stack-prod.toml   .run/prod/
#
# Two stacks run in parallel as long as their configs choose different ports;
# `make doctor STACK=...` reports collisions. The desktop app is the exception
# -- single-instance across all stacks, and it says so if you try.
STACK ?=
SH := STACK=$(STACK) $(CURDIR)/scripts/stack.sh

.DEFAULT_GOAL := help

.PHONY: help
help:
	@echo "Run the stack:  (add STACK=<name> for a second, parallel stack)"
	@echo "  make doctor       preflight: binaries, docker, ports, skills"
	@echo "  make up           broker -> recorder -> feed"
	@echo "  make up-agents    ... plus the AI agents (:8000, :8300)"
	@echo "  make up-desktop   ... plus the desktop app (backgrounded)"
	@echo "  make remote       desktop only, attached to [remote] in adsb-stack.toml"
	@echo "  make client       desktop + agents only, no local broker/feed/recorder"
	@echo "  make down         stop everything the stack started"
	@echo "  make down-desktop stop just the desktop app"
	@echo "  make down-agents  stop just the AI agents"
	@echo "  make restart-agents  restart (or start) just the AI agents"
	@echo "  make up-weather   start just the weather service ([weather] enabled = true)"
	@echo "  make down-weather stop just the weather service"
	@echo "  make restart-weather  pick up an edited [weather]"
	@echo "Load testing:  (separate stack adsb-stack-load.toml; docs/LOAD_TEST.md)"
	@echo "  make load-config  create the load stack config (ports +10000, stage 'load')"
	@echo "  make up-load      stack + desktop, fed by 2000 simulated aircraft"
	@echo "                    (LOAD_AIRCRAFT=4000 LOAD_PROFILE=ramp|churn|cluster to vary)"
	@echo "  make load-status  processes + the generator's current lines/s"
	@echo "  make load-report  summary per aircraft count (SINCE=10m, SAVE=1)"
	@echo "  make restart-load restart just the generator after editing [load]"
	@echo "  make down-load    stop the load stack"
	@echo "  make receivers        receivers recorded, and where each one is now"
	@echo "  make receiver-history [R=id]  one receiver's dated locations"
	@echo "  make receiver ARGS=\"move --lat .. --lon .. --at ..\"  record a (back-dated) move"
	@echo "  make weather-status   what the weather service is doing (control API)"
	@echo "  make weather-enable   resume fetching weather (persisted)"
	@echo "  make weather-disable  pause fetching; the last grid stays on the map"
	@echo "  make up-opensky   start just the OpenSky gap filler ([opensky] enabled = true)"
	@echo "  make down-opensky stop just the OpenSky service"
	@echo "  make restart-opensky  pick up an edited [opensky]"
	@echo "  make opensky-status   what the OpenSky service is doing and spending"
	@echo "  make opensky-credits  OpenSky credits spent per hour, last 24 h"
	@echo "  make opensky-enable / opensky-disable  resume / pause polling"
	@echo "  make up-ais       start just AIS ([ais] enabled = true): ais-connector, + ais-sim if sim = true"
	@echo "  make down-ais     stop the connector and the simulator"
	@echo "  make restart-ais  pick up an edited [ais]"
	@echo "  make ais-status   the connector's counters"
	@echo "  make reap         kill orphans still holding the stack's ports"
	@echo "  make status       what is running"
	@echo "  make logs         tail all logs (make logs N=feed for one)"
	@echo "  make verify       confirm rows are actually being recorded"
	@echo "  make monitoring   Prometheus :9090 + Grafana :3000 (no Pulsar)"
	@echo "  make down-monitoring  stop them"
	@echo "  make render       regenerate .run/*.toml from adsb-stack.toml"
	@echo "  make paths        which config and state dir this STACK resolves to"
	@echo "  make tauri-config the desktop's tauri -c override for this STACK"
	@echo "  make desktop-env  the environment the desktop is launched with"
	@echo "  make render-fleet F=deploy/prod.toml   render per-node fleet configs"
	@echo ""
	@echo "Build:"
	@echo "  make build        cargo build --release (host)"
	@echo "  make edge-arm64   Raspberry Pi artifacts   (delegated to rust/)"
	@echo "  make feed-arm64 / feed-armv7 / server-arm64   one artifact each"
	@echo "  make deploy       ship them to a Pi         (delegated to rust/)"
	@echo "  make ci           the full local gate (tooling tests + rust/)"
	@echo "  make test-scripts just the shell/Python tooling tests"
	@echo ""
	@echo "Setup (once per checkout):"
	@echo "  make config       create adsb-stack.toml from the template"
	@echo "  make skills       symlink skills/ into .claude/"

# --- running ---------------------------------------------------------------

.PHONY: config
config: ; @$(SH) config

.PHONY: doctor up up-agents down status logs verify render paths tauri-config desktop-env
paths:   ; @$(SH) paths
tauri-config: ; @$(SH) tauri-config
desktop-env:  ; @$(SH) desktop-env
doctor:  ; @$(SH) doctor
up:      ; @$(SH) up
up-agents: ; @$(SH) up --agents
down:    ; @$(SH) down
status:  ; @$(SH) status
verify:  ; @$(SH) verify
render:  ; @$(SH) render
logs:    ; @$(SH) logs $(N)

# Backgrounded with a PID file like every other process, so `make down` can
# actually stop it. It used to run in the foreground for its output, but that
# left `tauri dev` -- a tree of next dev, cargo and the app binary -- with no
# way to be stopped except Ctrl-C, and any other exit orphaned a dev server
# squatting on :3000 that failed the next launch with EADDRINUSE.
.PHONY: up-desktop
up-desktop: up
	@$(SH) desktop

.PHONY: down-desktop
down-desktop:
	@$(SH) stop-desktop

# The two AI agents on their own, without restarting the stack: after changing
# agent code or [agents] (read once, at startup). restart-agents also starts
# them when they are down. A recipe, not prerequisites, so -j cannot run the
# start before the stop. (`up-agents` is the whole stack plus the agents.)
.PHONY: down-agents restart-agents
down-agents:    ; @$(SH) stop-agents
restart-agents: ; @$(SH) stop-agents && $(SH) agents

# The weather service on its own. `make up` already starts it when
# [weather].enabled is true and `make down` always stops it; these change it
# without restarting the stack. [weather] is read once at startup, so an edit
# needs `restart-weather`. A recipe rather than prerequisites, so -j cannot run
# the start before the stop.
.PHONY: up-weather down-weather restart-weather
up-weather:      ; @$(SH) weather
down-weather:    ; @$(SH) stop-weather
restart-weather: ; @$(SH) stop-weather && $(SH) weather

# Runtime control of a running weather service, through its control API. A
# disable is persisted (state_path) and survives restart-weather.
# Receivers and their location history (SCD2). R=<id> picks a receiver
# (default: this stack's own); anything else goes through ARGS, e.g.
#   make receiver ARGS="move --lat 46.7 --lon -2.3 --at 2026-10-01"
.PHONY: receivers receiver-history receiver
receivers:        ; @$(SH) receiver list
receiver-history: ; @$(SH) receiver history $(if $(R),--receiver $(R))
receiver:         ; @$(SH) receiver $(ARGS)

.PHONY: weather-status weather-enable weather-disable
weather-status:  ; @$(SH) weather-status
weather-enable:  ; @$(SH) weather-enable
weather-disable: ; @$(SH) weather-disable

# The OpenSky gap filler, on its own. `make up` starts it when [opensky].enabled
# is true and `make down` always stops it. It polls nothing until a desktop
# sends a watch list, so running it costs no credits by itself.
.PHONY: up-opensky down-opensky restart-opensky
up-opensky:      ; @$(SH) opensky
down-opensky:    ; @$(SH) stop-opensky
restart-opensky: ; @$(SH) stop-opensky && $(SH) opensky

# AIS from a second RTL-SDR, on its own. `make up` starts it when [ais].enabled
# is true. docs/AIS.md.
.PHONY: up-ais down-ais restart-ais ais-status
up-ais:      ; @$(SH) ais
down-ais:    ; @$(SH) stop-ais
restart-ais: ; @$(SH) stop-ais && $(SH) ais
ais-status:  ; @$(SH) ais-status

.PHONY: opensky-status opensky-credits opensky-enable opensky-disable
opensky-status:  ; @$(SH) opensky-status
opensky-credits: ; @$(SH) opensky-credits
opensky-enable:  ; @$(SH) opensky-enable
opensky-disable: ; @$(SH) opensky-disable

.PHONY: reap
reap: ; @$(SH) reap

# The three-node topology: this machine is a pure client of a fleet elsewhere.
# Unlike `remote`, it also starts the agents and backgrounds the desktop with a
# PID file, so `make down` can stop the whole thing.
.PHONY: client
client: ; @$(SH) client

# Fleet configs for deployed nodes -- a different lifecycle from the dev stack:
# see deploy/README.md. F defaults to the conventional prod fleet.
.PHONY: render-fleet
render-fleet: F ?= deploy/prod.toml
render-fleet:
	@python3 scripts/render-config.py --fleet $(F)

# Desktop against a data server elsewhere -- no local feed or recorder.
#
# Two independent planes, and BOTH have to be pointed at the remote node:
#   history -> ADSB_REMOTE_URI (Quack ATTACH), seeded on FIRST launch only;
#              afterwards the stored setting wins -- Settings -> History Storage.
#   live    -> ADSB_SOURCE_KIND=mqtt + the broker, applied on EVERY launch.
# Setting only the first is the failure this target used to have: history loads
# from the Pi while the live map stays empty, because source_kind defaulted to
# `socket` against a 127.0.0.1:30003 with nothing behind it.
.PHONY: remote
remote:
	@test -f adsb-stack.toml || { echo "adsb-stack.toml not found -- run: make config" >&2; exit 1; }; \
	get() { python3 -c "import tomllib,sys;print(tomllib.load(open('adsb-stack.toml','rb'))[sys.argv[1]][sys.argv[2]])" "$$1" "$$2"; }; \
	uri=$$(get remote uri); tok=$$(get remote token); \
	mh=$$(get mqtt host); mp=$$(get mqtt port); mt=$$(get mqtt topic); \
	if [ -z "$$uri" ]; then echo "Set [remote].uri in adsb-stack.toml first." >&2; exit 1; fi; \
	case "$$mh" in localhost|127.0.0.1) \
	  echo "Note: mqtt.host is $$mh, so the live feed will be read locally." >&2; \
	  echo "      Point it at the remote node for live aircraft over the LAN." >&2;; \
	esac; \
	echo "Attaching the desktop to $$uri (live feed: mqtt://$$mh:$$mp/$$mt)"; \
	cd rust/adsb-pulsar-client-desktop && \
	  ADSB_REMOTE_URI="$$uri" ADSB_REMOTE_TOKEN="$$tok" \
	  ADSB_SOURCE_KIND=mqtt ADSB_MQTT_BROKER="$$mh" ADSB_MQTT_PORT="$$mp" ADSB_MQTT_TOPIC="$$mt" \
	  npm run tauri dev

# --- setup and build -------------------------------------------------------

.PHONY: skills
skills: ; @$(CURDIR)/scripts/install-skills.sh install

.PHONY: build
build: ; @cd $(RUST) && cargo build --release

# Load testing: a separate stack (adsb-stack-load.toml, .run/load/) whose mock
# receiver is rust/adsb-load-sim -- 2000 simulated aircraft by default, through
# the whole path (socket -> feed -> MQTT -> recorder + desktop -> DuckDB -> UI).
# Never the dev database. One run's fleet from the command line:
#   make up-load LOAD_AIRCRAFT=4000 LOAD_PROFILE=ramp
# Command-line variables reach the recipe's environment, and stack.sh lets
# LOAD_* there beat [load]. See docs/LOAD_TEST.md.
LOAD_STACK ?= load
LSH := STACK=$(LOAD_STACK) $(CURDIR)/scripts/stack.sh

.PHONY: load-config up-load down-load restart-load load-status load-report
load-config:  ; @$(LSH) load-config
up-load:      ; @$(LSH) up && $(LSH) desktop
down-load:    ; @$(LSH) down
restart-load: ; @$(LSH) stop-mock && $(LSH) mock
# One row per aircraft count from the generator log and the desktop's
# perf.jsonl, then the run over time. SINCE=10m keeps the tail; SLICE=1m sets
# the time rows (default 2m); SAVE=1 writes docs/load-results/ (never over an
# existing report: a second run on the same day becomes -2).
load-report:
	@python3 scripts/load-report.py --run .run/$(LOAD_STACK) $(if $(SINCE),--since $(SINCE)) $(if $(SLICE),--slice $(SLICE)) $(if $(SAVE),--save)

# The generator's latest once-a-second line: aircraft, lines/s, blocked_ms.
load-status:
	@$(LSH) status
	@echo "Generator:"; grep 'lines/s' .run/$(LOAD_STACK)/logs/mock.log 2>/dev/null | tail -n 1 | sed 's/^/  /' \
	  || echo "  no output yet (.run/$(LOAD_STACK)/logs/mock.log)"

.PHONY: edge-arm64 feed-arm64 server-arm64 feed-armv7 deploy
edge-arm64 feed-arm64 server-arm64 feed-armv7 deploy:
	@$(MAKE) -C $(RUST) $@

# The shell/Python tooling has its own tests. Stdlib unittest, no pytest, so it
# runs from a bare checkout the same way `make render` does.
.PHONY: test-scripts
test-scripts:
	@python3 scripts/tests/test_render_config.py
	@python3 scripts/tests/test_load_report.py
	@bash scripts/tests/test_stack_paths.sh
	@bash scripts/tests/test_stack_weather.sh
	@bash scripts/tests/test_stack_opensky.sh
	@bash scripts/tests/test_stack_ais.sh
	@bash scripts/tests/test_stack_agents.sh
	@bash scripts/tests/test_stack_inspector.sh
	@bash scripts/tests/test_stack_metrics.sh
	@bash scripts/tests/test_stack_load.sh

# Prometheus + Grafana, WITHOUT the Pulsar analytics leg -- that is behind a
# compose profile, so this no longer drags a standalone broker in just to look
# at a graph.
#
# Not keyed by STACK: one Prometheus scrapes every stack, and which stack a
# target belongs to is a label in infrastructure/prometheus/prometheus.yml.
.PHONY: monitoring
monitoring:
	@docker compose -f infrastructure/docker-compose.yml up -d prometheus grafana
	@echo "  Prometheus  http://localhost:9090/targets"
	@echo "  Grafana     http://localhost:3000  (admin/admin)"
	@echo ""
	@echo "  On a Raspberry Pi, add -f infrastructure/docker-compose.pi.yml:"
	@echo "  Prometheus joins the host network, so the services stay on loopback."

.PHONY: down-monitoring
down-monitoring:
	@docker compose -f infrastructure/docker-compose.yml down

# The full gate: the tooling tests, then the Rust workspace gate in rust/.
.PHONY: ci
ci: test-scripts
	@$(MAKE) -C $(RUST) ci
