#!/usr/bin/env bash
# The load stack: `stack.sh load-config`, the load generator as the stack's mock
# receiver (`mock` / `stop-mock`), and a desktop forced onto MQTT. Behind
# `make load-config`, `up-load`, `restart-load`, `down-load`.
#
# Runs against a throwaway named stack and a FAKE generator (ADSB_BIN), so it
# starts nothing real.
#
#     bash scripts/tests/test_stack_load.sh
set -uo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STACK_SH="$REPO/scripts/stack.sh"
NAME="loadtest$$"
CONFIG="$REPO/adsb-stack-$NAME.toml"   # gitignored: adsb-stack-*.toml
RUN="$REPO/.run/$NAME"
FAKE_BIN="$(mktemp -d)"
fails=0

cleanup() {
  STACK="$NAME" ADSB_BIN="$FAKE_BIN" bash "$STACK_SH" stop-mock >/dev/null 2>&1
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

sh_() { STACK="$NAME" ADSB_BIN="$FAKE_BIN" bash "$STACK_SH" "$@" 2>&1; }
get() { # get <section> <key> -- from the generated config
  python3 -c 'import sys,tomllib; print(tomllib.load(open(sys.argv[1],"rb")).get(sys.argv[2],{}).get(sys.argv[3],""))' \
    "$CONFIG" "$1" "$2"
}
tget() { # tget <section> <key> -- from the template
  python3 -c 'import sys,tomllib; print(tomllib.load(open(sys.argv[1],"rb")).get(sys.argv[2],{}).get(sys.argv[3],""))' \
    "$REPO/adsb-stack-template.toml" "$1" "$2"
}
pid_file_exists() { [ -f "$RUN/mock.pid" ] && echo yes || echo no; }

echo "template: the load generator is opt-in"
check "[dump1090] mock_kind defaults to basic" "basic" "$(tget dump1090 mock_kind)"
check "[load] aircraft defaults to 2000" "2000" "$(tget load aircraft)"

echo "load-config: a stack that cannot touch dev"
out="$(sh_ load-config)"; rc=$?
check "exits zero" "0" "$rc"
check "config created" "yes" "$([ -f "$CONFIG" ] && echo yes || echo no)"
check "mock_kind is load" "load" "$(get dump1090 mock_kind)"
check "mock is on" "True" "$(get dump1090 mock)"
for sk in "dump1090 port" "mqtt port" "storage http_port" "metrics feed_port" \
          "desktop dev_port" "desktop tool_port" "agents agent_port" \
          "agents sim_agent_port" "weather http_port" "opensky http_port"; do
  # shellcheck disable=SC2086  # two words on purpose
  check "$sk differs from the template" "yes" "$([ "$(get $sk)" != "$(tget $sk)" ] && echo yes || echo no)"
done
check "topic carries the load stage" "adsb/load/sbs/raw" "$(get mqtt topic)"
check "receiver id carries the load stage" "yes" "$([[ "$(get receiver id)" == *-load ]] && echo yes || echo no)"
for s in weather opensky pulsar agents; do
  check "$s disabled" "False" "$(get $s enabled)"
done
check "doctor-clean ports: rendered" "yes" "$(sh_ render >/dev/null && [ -f "$RUN/feed.toml" ] && echo yes || echo no)"

out="$(sh_ doctor)"
check "doctor knows the load stage" "no" "$(grep -q 'no stage suffix' <<<"$out" && echo yes || echo no)"
check "doctor sees the stage in the topic" "yes" "$(grep -q "ok .*-load on adsb/load/sbs/raw" <<<"$out" && echo yes || echo no)"

out="$(sh_ load-config)"
check "never overwrites" "yes" "$(grep -q 'already exists' <<<"$out" && echo yes || echo no)"

echo "desktop: forced onto the broker, so the load goes through MQTT"
out="$(sh_ desktop-env)"
check "ADSB_SOURCE_KIND=mqtt" "yes" "$(grep -qx 'ADSB_SOURCE_KIND=mqtt' <<<"$out" && echo yes || echo no)"
check "this stack's broker port" "yes" "$(grep -qx "ADSB_MQTT_PORT=$(get mqtt port)" <<<"$out" && echo yes || echo no)"
check "the perf overlay starts on" "yes" "$(grep -qx 'NEXT_PUBLIC_ADSB_PERF_OVERLAY=on' <<<"$out" && echo yes || echo no)"
check "perf samples go to this stack's logs" "yes" "$(grep -qx "ADSB_PERF_LOG=$RUN/logs/perf.jsonl" <<<"$out" && echo yes || echo no)"

echo "mock with mock_kind = load, not built: refuses with the build command"
out="$(sh_ mock)"; rc=$?
check "exits non-zero" "1" "$([ "$rc" -ne 0 ] && echo 1 || echo 0)"
check "says to build" "yes" "$(grep -q 'make build' <<<"$out" && echo yes || echo no)"
check "no pid file" "no" "$(pid_file_exists)"

echo "mock with mock_kind = load, built: starts the generator with this stack's values"
cat > "$FAKE_BIN/adsb-load-sim" <<'FAKE'
#!/bin/sh
env | grep -E '^(MOCK|LOAD)_' | sort
echo "fake-load-sim-ready"
exec sleep 60
FAKE
chmod +x "$FAKE_BIN/adsb-load-sim"
logged() { grep -q "fake-load-sim-ready" "$RUN/logs/mock.log" 2>/dev/null; }

out="$(sh_ mock)"; rc=$?
check "exits zero" "0" "$rc"
check "pid file written" "yes" "$(pid_file_exists)"
for _ in $(seq 1 50); do logged && break; sleep 0.1; done
log="$(cat "$RUN/logs/mock.log" 2>/dev/null)"
check "listens on this stack's dump1090 port" "yes" "$(grep -qx "MOCK_PORT=$(get dump1090 port)" <<<"$log" && echo yes || echo no)"
check "aircraft from [load]" "yes" "$(grep -qx 'LOAD_AIRCRAFT=2000' <<<"$log" && echo yes || echo no)"
check "profile from [load]" "yes" "$(grep -qx 'LOAD_PROFILE=steady' <<<"$log" && echo yes || echo no)"

out="$(sh_ stop-mock)"; rc=$?
check "stop exits zero" "0" "$rc"
check "pid file removed" "no" "$(pid_file_exists)"

echo "LOAD_* in the environment beats [load] (make up-load LOAD_AIRCRAFT=...)"
rm -f "$RUN/logs/mock.log"
out="$(LOAD_AIRCRAFT=4000 LOAD_PROFILE=ramp sh_ mock)"
for _ in $(seq 1 50); do logged && break; sleep 0.1; done
log="$(cat "$RUN/logs/mock.log" 2>/dev/null)"
check "aircraft overridden" "yes" "$(grep -qx 'LOAD_AIRCRAFT=4000' <<<"$log" && echo yes || echo no)"
check "profile overridden" "yes" "$(grep -qx 'LOAD_PROFILE=ramp' <<<"$log" && echo yes || echo no)"
sh_ stop-mock >/dev/null

echo "an unknown mock_kind is an error, not a silent fallback"
python3 - "$CONFIG" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read().replace('mock_kind = "load"', 'mock_kind = "lots"', 1)
open(p, "w").write(s)
PY
out="$(sh_ mock)"; rc=$?
check "exits non-zero" "1" "$([ "$rc" -ne 0 ] && echo 1 || echo 0)"
check "names the setting" "yes" "$(grep -q 'mock_kind' <<<"$out" && echo yes || echo no)"
check "no pid file" "no" "$(pid_file_exists)"

echo
if [ "$fails" -eq 0 ]; then echo "all load-stack checks passed"; else echo "$fails load-stack check(s) FAILED"; exit 1; fi
