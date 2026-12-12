#!/usr/bin/env bash
# AIS on its own: `stack.sh ais` / `stop-ais` / `ais-status`, behind
# `make up-ais` / `down-ais` / `ais-status`, and what the desktop is told.
#
# A throwaway named stack and FAKE binaries (ADSB_BIN): nothing real starts.
#
#     bash scripts/tests/test_stack_ais.sh
set -uo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STACK_SH="$REPO/scripts/stack.sh"
NAME="aistest$$"
CONFIG="$REPO/adsb-stack-$NAME.toml"   # gitignored: adsb-stack-*.toml
RUN="$REPO/.run/$NAME"
FAKE_BIN="$(mktemp -d)"
fails=0

cleanup() {
  STACK="$NAME" ADSB_BIN="$FAKE_BIN" bash "$STACK_SH" stop-ais >/dev/null 2>&1
  rm -rf "$CONFIG" "$RUN" "$FAKE_BIN"
}
trap cleanup EXIT

check() { # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then
    printf '  ok    %s\n' "$1"
  else
    printf '  FAIL  %s\n        expected: %s\n        actual:   %s\n' "$1" "$2" "$3"
    fails=$((fails + 1))
  fi
}

# set_key <section> <key> <toml value>
set_key() {
  python3 - "$CONFIG" "$1" "$2" "$3" <<'PY'
import re, sys
path, section, key, value = sys.argv[1:5]
text = open(path).read()
head, sep, rest = text.partition(f"[{section}]")
assert sep, f"template has no [{section}] section"
body, nxt, tail = rest.partition("\n[")
body, n = re.subn(rf"(?m)^{key}\s*=.*$", f"{key} = {value}", body, count=1)
assert n == 1, f"[{section}] has no {key} key"
open(path, "w").write(head + sep + body + nxt + tail)
PY
}

sh_() { STACK="$NAME" ADSB_BIN="$FAKE_BIN" ADSB_CURL="$FAKE_BIN/curl" bash "$STACK_SH" "$@" 2>&1; }
exists() { [ -f "$1" ] && echo yes || echo no; }
wait_for() { for _ in $(seq 1 50); do grep -q "$2" "$1" 2>/dev/null && return; sleep 0.1; done; }
fake() { # fake <name>: reports its argv, then idles
  printf '#!/bin/sh\necho "argv: $*"\nexec sleep 60\n' > "$FAKE_BIN/$1"
  chmod +x "$FAKE_BIN/$1"
}

cp "$REPO/adsb-stack-template.toml" "$CONFIG"

echo "disabled in the config: refuses, starts nothing"
out="$(sh_ ais)"; rc=$?
check "exits non-zero" "1" "$([ "$rc" -ne 0 ] && echo 1 || echo 0)"
check "names the setting" "yes" "$(grep -q 'enabled' <<<"$out" && echo yes || echo no)"
check "no pid file" "no" "$(exists "$RUN/ais.pid")"

echo "enabled but not built: refuses with the build command"
set_key ais enabled true
out="$(sh_ ais)"; rc=$?
check "says to build" "yes" "$(grep -q 'make build' <<<"$out" && echo yes || echo no)"
check "no pid file" "no" "$(exists "$RUN/ais.pid")"

echo "enabled and built: the connector starts on the rendered config, no simulator"
fake ais-connector
out="$(sh_ ais)"; rc=$?
check "exits zero" "0" "$rc"
check "pid file written" "yes" "$(exists "$RUN/ais.pid")"
wait_for "$RUN/logs/ais.log" '^argv:'
check "started with the rendered config" "yes" \
  "$(grep -qx -- "argv: --config $RUN/ais.toml" "$RUN/logs/ais.log" && echo yes || echo no)"
check "no simulator" "no" "$(exists "$RUN/ais-sim.pid")"
sh_ stop-ais >/dev/null

echo "sim = true: the simulator plays to the connector's port, around the receiver"
set_key ais sim true
set_key ais udp_port 17110
set_key ais sim_time_scale 10
out="$(sh_ ais)"; rc=$?
check "simulator missing: says to build" "yes" "$(grep -q 'ais-sim' <<<"$out" && grep -q 'make build' <<<"$out" && echo yes || echo no)"
sh_ stop-ais >/dev/null
fake ais-sim
out="$(sh_ ais)"; rc=$?
check "exits zero" "0" "$rc"
check "simulator pid file" "yes" "$(exists "$RUN/ais-sim.pid")"
wait_for "$RUN/logs/ais-sim.log" '^argv:'
lat="$(STACK="$NAME" python3 -c "import tomllib;print(tomllib.load(open('$CONFIG','rb'))['receiver']['latitude'])")"
argv="$(grep '^argv:' "$RUN/logs/ais-sim.log")"
check "to the connector's UDP port" "yes" "$(grep -q -- '--udp 127.0.0.1:17110' <<<"$argv" && echo yes || echo no)"
check "centred on the receiver" "yes" "$(grep -q -- "--lat $lat " <<<"$argv" && echo yes || echo no)"
check "with the scenario, absolute" "yes" \
  "$(grep -q -- "--scenario $REPO/rust/ais-sim/scenarios/demo.toml" <<<"$argv" && echo yes || echo no)"
check "at the configured time scale" "yes" "$(grep -q -- '--time-scale 10' <<<"$argv" && echo yes || echo no)"
status="$(sh_ status)"
check "status lists both" "yes" \
  "$(grep -q 'ais ' <<<"$status" && grep -q 'ais-sim' <<<"$status" && echo yes || echo no)"

out="$(sh_ stop-ais)"; rc=$?
check "stop exits zero" "0" "$rc"
check "connector stopped" "no" "$(exists "$RUN/ais.pid")"
check "simulator stopped" "no" "$(exists "$RUN/ais-sim.pid")"

echo "ais-status reads the connector's metrics"
cat > "$FAKE_BIN/curl" <<'FAKE'
#!/bin/sh
for a in "$@"; do url="$a"; done
echo "$url" >> "$(dirname "$0")/api.log"
printf 'ais_feed_sentences_received_total 12\nais_feed_sentences_sent_total 12\nother_series 1\n'
FAKE
chmod +x "$FAKE_BIN/curl"
out="$(sh_ ais-status)"; rc=$?
check "exits zero" "0" "$rc"
check "asked this stack's metrics port" "yes" \
  "$(grep -qx 'http://127.0.0.1:8792/metrics' "$FAKE_BIN/api.log" && echo yes || echo no)"
check "shows the AIS counters only" "yes/no" \
  "$(grep -q 'sentences_received_total 12' <<<"$out" && echo yes || echo no)/$(grep -q other_series <<<"$out" && echo yes || echo no)"

echo "the desktop: derived topic not exported, recording off only when off"
env_out="$(sh_ desktop-env)"
check "no topic when it is derived" "no" "$(grep -q '^ADSB_MQTT_AIS_TOPIC=' <<<"$env_out" && echo yes || echo no)"
check "recording left at its default" "no" "$(grep -q '^ADSB_AIS_RECORD=' <<<"$env_out" && echo yes || echo no)"
set_key ais record false
env_out="$(sh_ desktop-env)"
check "record = false reaches the desktop" "yes" \
  "$(grep -qx 'ADSB_AIS_RECORD=false' <<<"$env_out" && echo yes || echo no)"
check "an empty ignore list is not exported" "no" \
  "$(grep -q '^ADSB_AIS_IGNORE_TYPES=' <<<"$env_out" && echo yes || echo no)"
set_key ais ignore_types "[4, 14]"
env_out="$(sh_ desktop-env)"
check "ignore_types reaches the desktop as a list" "yes" \
  "$(grep -qx 'ADSB_AIS_IGNORE_TYPES=4,14' <<<"$env_out" && echo yes || echo no)"

echo "doctor and ports know the connector"
# Captured first: `grep -q` quits at the first match, and under pipefail the
# SIGPIPE that kills doctor would read as "not found".
doc="$(STACK="$NAME" ADSB_BIN="$FAKE_BIN" bash "$STACK_SH" doctor 2>&1)"
check "metrics port is a stack port" "yes" \
  "$(grep -qE '(free|BUSY) +8792' <<<"$doc" && echo yes || echo no)"
check "doctor wants both binaries" "yes" \
  "$(grep -q 'ais-connector' <<<"$doc" && grep -q 'ais-sim' <<<"$doc" && echo yes || echo no)"

echo
if [ "$fails" -eq 0 ]; then echo "all AIS stack checks passed"; else echo "$fails check(s) failed"; exit 1; fi
