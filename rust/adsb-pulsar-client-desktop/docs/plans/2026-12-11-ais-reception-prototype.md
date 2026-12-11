# AIS reception prototype — `ais-connector`, `ais-sim`, recorder, desktop ships

## Context
A second RTL-SDR on the edge Pi will receive maritime AIS (161.975 / 162.025 MHz).
A decoder (AIS-catcher, default UDP output; rtl-ais also UDP) turns the radio
signal into NMEA `!AIVDM` sentences. We want the same chain the ADS-B side has:
**decoder → connector → MQTT → recorder (DuckDB) → desktop map**, plus a tiny
simulator so it all runs without a radio. Decisions taken with the user:
full chain to the desktop map; connector publishes **raw NMEA lines** (like the
feed publishes raw SBS-1); input is **UDP listen + TCP client**.

Branch: `feature/ais_handling_poc` (exists, empty). TDD, one red-green cycle per
commit, no Co-Authored-By, never push.

## Topics (one rule, mirrored in Rust + `render-config.py` — change both or neither)
`adsb/<stage>/sbs/raw` → `adsb/<stage>/ais/raw` (else `<topic>/ais`).
- lines: `<ais>` or `<ais>/<source_id>` (`per_receiver_topic`), QoS 0, not retained
- connector availability (retained `online`/last-will `offline`):
  `adsb/<stage>/ais/connector/<source_id>/availability` — **not** the receiver's
  availability topic, else an AIS crash would mark the ADS-B receiver offline.

## Refactors this implies (call out for approval)
1. `MqttForwarder` (`adsb-pulsar-client/src/forwarder/mqtt_forwarder.rs`): add
   builder methods `with_availability_topic(String)` and `without_announcement()`
   so the connector reuses it without clobbering `receiver/<id>` retained topics.
2. `MqttSource` (`adsb-pulsar-client/src/source/mqtt_source.rs`): add
   `with_keyed_aux_stream(prefix, cap) -> broadcast::Receiver<(String, Vec<u8>)>`
   (subscribes `<prefix>/+`, every payload, keyed by last level). Existing
   `with_keyed_aux` is latest-wins and `with_aux_stream` is exact-topic only, so
   neither can carry `ais/raw/<id>` lines without loss.
3. `Config::ais_topic()` in `adsb-pulsar-client/src/config.rs` next to
   `weather_topic()`/`opensky_topic()`, plus `mqtt_ais_topic` field (explicit wins).

## Step 1 — AIS decoder in `adsb-data-engine` (pure, std-only)
New `src/ais_parser.rs`, mirroring `sbs_parser.rs`, re-exported from `lib.rs`:
- `parse_sentence(line) -> Result<NmeaSentence, AisError>`: strips optional tag
  block `\…\`, checks `*hh` XOR checksum, splits fragment count/num/seq/channel/payload/fill.
- `AisAssembler` keyed by (receiver, channel, seq_id), drops stale partials after
  a few seconds → full payload bits.
- 6-bit de-armoring + bit reader; decode types **1/2/3** (Class A position),
  **5** (static/voyage, 2 fragments), **18** (Class B position), **19**
  (Class B extended), **24A/24B** (Class B static). Others → `AisMessage::Other(type)`.
- `AisMessage` enum → `AisPosition { mmsi, class, lat, lon, sog, cog, heading, nav_status, rot }`
  and `AisStatic { mmsi, name, callsign, ship_type, dim_*, destination, imo }`;
  "not available" sentinels (lat 91, lon 181, sog 102.3, heading 511) → `None`.
- Tests: known real-world sentences from public AIS references (types 1, 5 two-part, 18, 24A/B),
  bad checksum, fragment out of order, sentinel handling.

## Step 2 — `ais-sim` crate (`rust/ais-sim`), modelled on `adsb-load-sim`
Pure core + thin I/O, `clap` CLI/env (`AIS_SIM_*`), dev-dep on `adsb-data-engine`
for round-trip tests.
- `encode.rs`: bit writer, 6-bit armoring, fragmenting (>60 chars), checksum →
  `!AIVDM,n,i,seq,A|B,payload,fill*CS`. Encoders for 1, 5, 18, 24A, 24B.
- `scenario.rs`: TOML scenario of a few ships, **positioned by offset from the
  receiver** (`bearing_deg`, `distance_nm`) so no new location lands in the repo:
  ```toml
  [[ship]]  mmsi = 227000001  class = "A"  name = "SIM ATLANTIQUE"  callsign = "FSIM1"
  ship_type = 70  length_m = 180  beam_m = 28  destination = "SIM PORT"
  bearing_deg = 250  distance_nm = 12  sog_kn = 14.5  cog_deg = 320  nav_status = 0
  [[ship]]  mmsi = 227000002  class = "A"  nav_status = 1  sog_kn = 0  # at anchor
  [[ship]]  mmsi = 227000101  class = "B"  name = "SIM VOILIER"  sog_kn = 6 ...
  ```
  Optional `waypoints = [[brg, nm], …]` (loop) else constant course; `rot`.
  Default scenario `ais-sim/scenarios/demo.toml` (3 Class A incl. one anchored/moored, 2 Class B).
- `schedule.rs`: ITU-R M.1371 reporting intervals — A: 10 s (<14 kn), 6 s
  (14–23), 2 s (>23), 3 min anchored/moored; B: 30 s (>2 kn) / 3 min; statics
  (5, 24A/B) every 6 min and once at start. `--time-scale` multiplier for demos.
- `fleet.rs`: dead-reckoning step (reuse the geo `offset`/`bearing` approach from `adsb-load-sim/src/fleet.rs`; copy, the sim crates stay independent).
- Outputs: `--udp host:port` (sender, default `127.0.0.1:10110`, AIS-catcher-like)
  and/or `--tcp-listen port` (server, per-client stream like `adsb-load-sim/src/server.rs`). Alternate channels A/B.
- Tests: every encoded sentence round-trips through `ais_parser`; schedule rates;
  TCP server test like `adsb-load-sim/tests/server.rs`.

## Step 3 — `ais-connector` crate (`rust/ais-connector`), same design as `adsb-pulsar-client`
Depends on `adsb-pulsar-client` with `default-features=false, features=["mqtt","metrics"]`
(reuse `MessageForwarder`, `MqttForwarder`, `NoopForwarder`, `FileForwarder`,
`Backoff`, `metrics_export::Exporter`) — no Pulsar/protoc, Pi-friendly.
- `config.rs`: same pattern (clap `cfg_attr(cli)` + serde defaults, TOML <
  env < flags via `value_source`, `--config`, `--print-config`, `test_mode`,
  `validate()`). Fields: `source_id`, `input = udp|tcp`, `udp_bind`/`udp_port`
  (10110), `tcp_host`/`tcp_port`, `forwarders`, `mqtt_*`, `mqtt_ais_topic`,
  `per_receiver_topic`, `metrics_port` (0=off; stack uses 8792), timeouts, buffer size.
  `publish_topic()` / `availability_topic()`; builds an `MqttForwarder` via the
  refactor-1 builders.
- `input/`: `udp.rs` (one datagram may hold several lines; split, tolerate CRLF),
  `tcp.rs` (client with doubling backoff + read-timeout reconnect, as
  `client.rs::run_client_mode`; default read timeout much longer — AIS can be quiet for minutes).
- `connector.rs` `AisConnector`: line framing (`process_buffer` semantics incl.
  overflow), **checksum validation only** (bad lines counted and dropped), forward
  raw line to each forwarder with per-forwarder retry queue, `with_message_tap`,
  `shutdown` watch — same shape as `ADSBFeedClient`.
- `metrics`: `ais_feed_sentences_received_total`, `_sent_total`,
  `_checksum_errors_total`, `_errors_total`, `_reconnections_total`,
  `_last_sentence_seconds`, `adsb_build_info` via `Exporter`.
- Tests: `tests/common/mod.rs` with `MockAisTcp` + `send_udp()` helpers and
  `test_config_for_port`; flows: TCP receive/forward, UDP multi-line datagram,
  bad checksum dropped, disconnect/reconnect, shutdown, tap.

## Step 4 — recorder (`adsb-data-server`) + storage (`adsb-data-engine`)
- Schema in `SCHEMA_OBSERVED_SQL` (`adsb-data-engine/src/storage.rs`):
  `ais_positions(ts_ms, receiver_id, mmsi, class, msg_type, lat, lon, sog_kn, cog_deg, heading_deg, nav_status, rot)`
  and `ais_vessels(mmsi PK, name, callsign, ship_type, length_m, beam_m, destination, imo, class, first_seen_ms, last_seen_ms)` (upsert).
  New `src/storage/ais.rs` copying `storage/opensky.rs`: `insert_ais_positions`,
  `upsert_ais_vessels`, `query_ais_latest(since_ms)`. Row types in `types.rs`.
- Add both tables to `share.rs::OBSERVED_TABLES` (and its pinned length test),
  stats / retention prune / export lists, remote-view test.
- `adsb-data-server/src/ais.rs` copying `opensky.rs`: `AisStreams { base, keyed }`,
  `spawn(storage)`; per-receiver `AisAssembler`; batch inserts every ~1 s
  (not per row — see DuckDB per-row cost memory).
- `config.rs`: `record_ais` (default true), `mqtt_ais_topic`; `main.rs` wires
  `source.with_aux_stream(ais)` + `with_keyed_aux_stream(ais)`; `run_attributed` gains `ais`.

## Step 5 — desktop
Backend (`src-tauri/src/`):
- `ais.rs`: `relay(app, streams, alive_rx)` decodes lines (engine parser), keeps
  latest `VesselView` per MMSI (position + merged static), emits `adsb:ais` batch
  every 1 s; `get_ais_vessels` command for UI mounting between flushes.
- `bridge.rs` MQTT arm: subscribe AIS streams; embedded storage also records
  via `adsb_data_server::ais::AisStreams` (same gate as `records_opensky`).
- Register command + capability in `lib.rs` / `capabilities/default.json`.
Frontend (`src/`):
- `lib/ais.ts`: `Vessel` type, `mergeVessels`, `pruneVessels` (TTL 10 min; 3 min reports for anchored ships), nav-status labels, ship-type → category/colour.
- `lib/map-gl/layers/ships.ts` from `layers/receivers.ts`: canvas atlas with a
  hull icon (and a circle for no-heading/anchored), `IconLayer` billboard,
  `getAngle` via `screenHeading` (heading, else COG), Class A vs B styling, `tooltip`.
- `hooks/useAisVessels.ts` (`useTauriEvent("adsb:ais")`, ref for active flag, prune timer).
- **Two separate tabs for AIS objects** in the bottom tab bar (`components/ModeTabs.tsx`):
  `Live (n) | Analysis (n) | Live AIS (n) | Analysis AIS (n) | SQL`.
  Implemented like the existing SQL tab — an `aisTabs` prop and a
  `aisTab: "live" | "analysis" | null` state (`useLocalStorage("adsb-ais-tab", null)`)
  in `app/page.tsx` — **not** by widening `ActiveMode` (`lib/types.ts:287`), which
  drives aircraft filters and `isLive` in ~many places. Selecting an aircraft tab
  clears `aisTab`; selecting an AIS tab clears `sqlTabSelected`.
  - **Live AIS**: table area shows `components/ais/VesselTable.tsx` (MMSI, name,
    class A/B, nav status, SOG, COG/HDG, type, destination, last seen, receiver),
    reusing `components/data-grid/` like `AircraftTable`; row click selects +
    centres the ship.
  - **Analysis AIS**: `components/ais/AisAnalysisContent.tsx` — time-range picker
    + optional MMSI/name filter → **Load** from DB; vessel list with per-row remove
    and *Clear all*; selected vessels' tracks drawn as polylines with position dots.
    Backed by storage `query_ais_tracks(start_ms, end_ms, mmsi?, limit)` +
    `query_ais_vessels(start_ms, end_ms)` and Tauri commands
    `query_ais_tracks_history` / `query_ais_vessels_history` (pattern of
    `commands.rs::query_opensky_history_arrow`; works embedded and over Quack once
    tables are in `OBSERVED_TABLES`). Pure grouping in `lib/ais-analysis.ts`.
  - Map: ships layer shows live vessels while the Live AIS tab is active **or**
    the "Ships (AIS)" toggle in `SeaControls.tsx` is on (so ships can sit under
    aircraft work); Analysis AIS tab draws its loaded tracks (`lib/map-gl/layers/ship-tracks.ts`, PathLayer).
    Aircraft layers are unchanged by AIS tabs.
  - Click a ship → `VesselInfo.tsx` (pattern of `MetarInfo`) with static + voyage data.
- Tests: `lib/__tests__/ais.test.ts`, `lib/__tests__/ais-analysis.test.ts`,
  `lib/map-gl/__tests__/ships.test.ts` + `ship-tracks.test.ts`, hook test,
  `ModeTabs` tests for the two AIS tabs (counts, selection exclusivity with SQL),
  `VesselTable` / `AisAnalysisContent` component tests (mocked invoke);
  Rust storage tests for the two queries.

## Step 6 — stack wiring
- `adsb-stack-template.toml` `[ais]`: `enabled=false`, `input="udp"`, `udp_port=10110`,
  `tcp_host`, `tcp_port`, `metrics_port=8792`, `record=true`, `sim=false`,
  `sim_scenario="rust/ais-sim/scenarios/demo.toml"`, `sim_time_scale=1`, commented `topic`.
- `scripts/render-config.py`: `ais_topic()`, `render_ais()` → `.run/ais.toml`;
  recorder gets `record_ais` + `mqtt_ais_topic`. Tests in `scripts/tests/test_render_config.py`.
- `scripts/stack.sh`: `ais_enabled`, `start_ais`, `start_ais_sim` (centre from
  `[receiver]`), `ais)`/`stop-ais)`/`ais-status)` cases, names in `down`/`status`,
  port in `stack_ports`, doctor binary + duplicate checks, `load-config` disables `[ais]`.
  `desktop_live_env` passes the AIS topic. `scripts/tests/test_stack_ais.sh`.
- `Makefile`: `up-ais`, `down-ais`, `restart-ais`, `ais-status`, help lines.
- `rust/Cargo.toml` members += `ais-connector`, `ais-sim`.

## Step 7 — docs
`rust/ais-connector/README.md` and `docs/AIS.md`: second-dongle setup (give the
dongle a distinct serial with `rtl_eeprom -s AIS01`, start AIS-catcher with
`-d:AIS01 -u 127.0.0.1 10110`, or TCP output), topic layout, sim usage. Short
sections in adsb-feed CLAUDE.md (Transports) + DESIGN.md; update affected READMEs.
Then `graphify update .`.

## Verification
- `cd rust && cargo test --workspace && cargo clippy --workspace -- -D warnings && cargo fmt --all --check`
- Edge build: `cargo build -p ais-connector --no-default-features --features cli` (no protoc).
- `cd rust/adsb-pulsar-client-desktop && npm test && npm run lint && npx tsc --noEmit`
- `make test-scripts`
- End to end: set `[ais] enabled=true, sim=true`, `make up && make up-ais`;
  `mosquitto_sub -t 'adsb/dev/ais/#' -v` shows `!AIVDM` lines;
  `curl :8792/metrics` counters rise; DuckDB `SELECT count(*), count(DISTINCT mmsi) FROM ais_positions` = 5 ships;
  `make up-desktop`, open **Live AIS** tab: 5 vessels listed, ships moving/rotated on the map, anchored one stationary, click shows name/status;
  open **Analysis AIS**, load the last 15 min: tracks drawn per vessel, remove/clear works; aircraft Live/Analysis tabs behave as before.
- Real radio (later, on the Pi): AIS-catcher → UDP 10110 with `sim=false`.
