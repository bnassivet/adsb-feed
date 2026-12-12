# Cover all AIS message types (1–27): decode, store, display, filter

## Context

`adsb-data-engine/src/ais_parser.rs` decodes only types 1/2/3, 5, 18, 19, 24.
Everything else becomes `AisMessage::Other`, which the recorder (`adsb-data-server/src/ais.rs`)
and the desktop (`src-tauri/src/ais.rs`) drop. As a result, base stations, aids to navigation,
SAR aircraft, long-range positions, safety text and binary messages are invisible, and
docs/AIS.md → "Limits of the prototype" says so. The goal is to decode all 27 ITU-R M.1371
types, store what adds to the picture, and show stations, AtoNs, SAR aircraft and safety text in
the desktop. Two static config lists filter types: one in the connector (before MQTT), one in the
recorder and desktop (after decoding).

Decisions taken with the user:
- Scope: decode, store and display.
- Binary (6/8/25/26): decode the envelope (DAC/FI, addressing). The payload stays as hex.
- Filtering: two separate lists, `[ais] connector_drop_types` and `[ais] ignore_types`.
- Decoder: stays home made. Neither public crate covers all 27 types (`nmea-parser` 0.11 lacks
  6/7/8, `ais` 0.12 lacks 22/23/25/26), and neither documents per-source fragment keying.
  `nmea-parser` becomes a **dev-dependency of adsb-data-engine only**, used as a test oracle.

Branch `feature/ais-all-message-types`. One red-green-refactor cycle per commit, no
Co-Authored-By trailer, commit only (no push). First commit: this plan as
`rust/adsb-pulsar-client-desktop/docs/plans/2026-12-11-ais-all-message-types.md`.

## 1. Decoder: `adsb-data-engine/src/ais_parser.rs`

Extend `AisMessage`. Keep `Position` / `Static` as they are, so existing consumers compile. Add:

| Variant | Types | Fields (None = not available) |
|---|---|---|
| `Position` (existing) | 1/2/3, 18, 19, **27** | 27: lat/lon at 1/10′ (18/17 bits), integer SOG/COG, nav status, `position_latency` |
| `SarAircraft` | 9 | altitude_m (4095 → None, 4094 = "≥4094"), SOG (integer kn), lat/lon, COG, utc_second, assigned |
| `BaseStation` | 4, 11 | UTC year…second (validated), accuracy, lat/lon, EPFD; `is_response` for 11 |
| `AidToNavigation` | 21 | aid_type (0–31) + `aid_type_name()`, name + name extension (variable length, 272–360 bits), lat/lon, dimensions, EPFD, utc_second, off_position, virtual_aid |
| `SafetyText` | 12, 14 | seq, dest_mmsi (12 only), retransmit, text (variable, sixbit) |
| `Binary` | 6, 8, 25, 26 | addressed/structured flags, dest_mmsi, dac, fi, `payload_hex`. Type 26 drops its trailing 20-bit radio status. Types 25/26 without `structured` have no DAC/FI |
| `Control { kind: ControlKind }` | 7/13, 15, 16, 17, 20, 22, 23 | `Ack{dests:[(mmsi,seq)]}`, `Interrogation{…}`, `AssignedMode{…}`, `Dgnss{lat,lon,payload_hex}`, `DataLinkMgmt{slots}`, `ChannelMgmt{channels, area or addressed}`, `GroupAssignment{area, station_type, ship_type, interval, quiet}` |
| `Other` | 0, 28–63, bad 24 part | unchanged |

- **Class of type 27.** Type 27 does not say whether the sender is Class A or B. Change
  `AisPosition.class` to `Option<VesselClass>`, None for 27. Add `VesselClass::Sar` → `"SAR"`,
  used by type 9 rows. Fix the few `match` sites.
- `msg_type()`, `mmsi()` cover every variant.
- `need()` minimums follow the spec's shortest legal length. Variable-length types (8, 12, 14, 21,
  25, 26, 15, 16, 20) read only the fields their length holds, so a short message keeps fewer
  fields instead of failing. This matches the existing `Bits` "reads past end are zero" rule, but
  a length-gated field returns `None` rather than zero.
- Add `bits_hex(start, end)` and `text_to_end(start)` helpers on `Bits`.
- **Tests (red first).** Use one reference sentence per type from the gpsd AIVDM notes and pyais
  docs, with values cross-checked as the existing tests do. For each type check the decoded
  fields, the "not available" sentinels and a truncated-payload case. Also check that a
  two-fragment type 8 / 21 reassembles. The test `other_types_are_reported_not_rejected` becomes
  "types 28–63 are Other".
- **Oracle cross-check** (`adsb-data-engine/tests/ais_oracle.rs`, `nmea-parser = "0.11"` under
  `[dev-dependencies]`). Run a corpus of sentences, one or more per type, through both decoders
  and compare the shared fields (MMSI, lat/lon to 1e-6, SOG/COG, heading, names, dimensions,
  AtoN type, SAR altitude, base-station UTC). Types the crate lacks (6/7/8) are listed as skipped
  on purpose. A field the two disagree on is investigated against the spec, not changed to match
  the crate (its changelog shows past type 26/27 offset bugs). Check that the crate's
  dependencies (bitvec, chrono, hashbrown) don't conflict with the workspace in `Cargo.lock`, and
  that the release binaries' dependency trees do not change (`cargo tree -e normal -p
  adsb-data-server`).
- **Encoders for round trips.** Add `type4`, `type9`, `type21`, `type14`, `type8`, `type27`
  builders to `ais-sim/src/encode.rs`, next to `type1`, `type5`, `type18`, `type24a`. Each one
  round-trips through the real decoder, like `type1_round_trips`.

**Type filter helper**, also in `ais_parser.rs`: `AisTypeFilter` (a set of `u8` that rejects
anything outside 1..=27, `from_list`, `from_csv`, `ignores(msg_type)`). The recorder and the
desktop share it.

## 2. Storage: `adsb-data-engine/src/storage.rs` + `storage/ais.rs` + `types.rs`

Schema, all `IF NOT EXISTS`. DuckDB files are forward-only, so changes are additive (ALTERs, no
rebuild):
- `ais_positions`: add `altitude_m INTEGER` (SAR), and `ALTER COLUMN vessel_class DROP NOT NULL`
  (type 27). Write a migration test that opens a database created with the old schema.
- `ais_stations` (new, one row per MMSI, upserted with `COALESCE` like `ais_vessels`): `mmsi PK,
  kind ('base'|'aton'), name, aid_type, latitude, longitude, virtual_aid, off_position, epfd,
  to_bow/stern/port/starboard, last_utc_ms, first_seen_ms, last_seen_ms`. Kept on prune, like
  vessels.
- `ais_messages` (new, time series, pruned with `retention_hours`): `timestamp_ms, receiver_id,
  msg_type, mmsi, dest_mmsi, dac, fi, text, payload_hex, details_json` (the decoded message as
  serde JSON). Holds 6/7/8/12/13/14/15/16/17/20/22/23/25/26. It does **not** hold 4/11, since a
  base station reports every 10 s and goes to `ais_stations`.
- Type 9 → `ais_positions` (class `SAR`, altitude) + `ais_vessels` (class `SAR`). Type 27 →
  `ais_positions` with msg_type 27. Its vessel row leaves `vessel_class` None, so the COALESCE
  upsert keeps a known class.
- Add both new tables to `OBSERVED_TABLES` (`share.rs`), the export list (`storage.rs` ~4049),
  the prune (`storage.rs` ~1827) and the table-list test (~5008).
- New rows `AisStationRow`, `AisMessageRow` with `from_*` builders. Add
  `insert_ais_messages_sync` (Appender), `upsert_ais_stations_sync`, `query_ais_stations_sync`,
  `query_ais_messages_sync(start, end, types, limit)`, plus async wrappers that use the existing
  `blocking!` macro.
- Tests follow the existing ones in `storage/ais.rs`. Upsert keeps omitted fields (the
  full-row-update-wipes-fields trap). Prune drops messages and keeps stations.

## 3. Recorder: `adsb-data-server/src/ais.rs` + `config.rs`

- `AisBatcher::add` routes each new variant to positions, vessels, stations or messages, and
  `flush` writes all four.
- Per-type counters `decoded_by_type: [u64; 64]` plus `filtered: u64`. Log a one-line summary at
  `info` every 5 min. Extend `metrics_export.rs` with `adsb_ais_messages_total{type}` /
  `adsb_ais_filtered_total`, following the weather/opensky projections there.
- Config `ais_ignore_types: Vec<u8>` (`overlay!` like `record_ais`), validated through
  `AisTypeFilter`. A filtered message is counted and neither stored nor counted as decoded.
- Tests: the batcher routes a type 4/9/14/21/8 line to the right table, and an ignored type is
  counted and not stored. Config layering test for the new key.

## 4. Connector filter: `ais-connector`

- `Config.drop_types: Vec<u8>`, default empty. The config is `deny_unknown_fields`, so
  `render_ais` must emit exactly this key; pin it in `test_render_config.py`.
- `nmea.rs`: add `TypeGate`. The connector does not decode, so for fragment 1 it reads the type
  from the first payload character (6 bits). It remembers `(channel, seq_id)` of a dropped
  multi-fragment message so fragments 2..n go too, and forgets after the last fragment or 5 s.
  The connector does not depend on the engine, so this is pure and tested on its own: single
  dropped, single kept, multi-fragment dropped as a whole, interleaved sequence ids, stale entry
  expiry.
- New metric `ais_feed_lines_filtered_total` in `metrics.rs`, shown by `make ais-status`.

## 5. Config plumbing

- `adsb-stack-template.toml` `[ais]`: add `connector_drop_types = []` and `ignore_types = []`,
  with comments listing the type numbers (for example drop 4 when a nearby base station floods,
  or ignore 6/7/13 channel noise).
- `scripts/render-config.py`: `render_ais` emits `drop_types`. The recorder render emits
  `ais_ignore_types`. Both refuse values outside 1..=27. Tests go in `test_render_config.py`.
- `scripts/stack.sh`: export `ADSB_AIS_IGNORE_TYPES=4,8` to the desktop when the list is not
  empty, next to `ADSB_AIS_RECORD` (~line 505).
- Desktop `bridge.rs` reads the env var with `AisTypeFilter::from_csv` and passes it to both the
  `VesselBook` and the embedded recorder's `AisBatcher`.

## 6. Desktop backend: `src-tauri/src/ais.rs`, `commands.rs`

- `VesselBook`:
  - Type 9 goes in as a vessel with class `SAR` and `altitude_m`; add `altitude_m` to
    `VesselView`.
  - Type 27 updates position and keeps the known class.
  - New `stations: HashMap<u32, StationView>` (base + AtoN, merged like vessels, dirty set, TTL
    30 min).
  - New `messages: VecDeque<AisMessageView>` ring (last 500 of text, binary and control).
  - New `counts_by_type` + `filtered`.
- The relay emits `adsb:ais-stations` (dirty stations) and `adsb:ais-messages` (new messages)
  beside `adsb:ais`, once a second.
- Commands `get_ais_stations`, `get_ais_messages`, `get_ais_stats`,
  `query_ais_stations_history`, `query_ais_messages_history`. Register them, and add permissions
  in `capabilities/default.json`.
- Unit tests in `ais.rs`, like `position_and_static_merge_into_one_vessel`: SAR becomes a vessel
  with altitude, a station merge, the message ring is capped, and the filter skips and counts.

## 7. Desktop frontend

- `src/lib/ais.ts`: add types `Station`, `AisMessageView`, `AisStats`. `vessel_class` becomes
  nullable and `altitude_m` optional. Add helpers `aidTypeLabel`, `msgTypeLabel(1..27)`,
  `epfdLabel`. Commands go in the `commands-ais` wrappers. Tests: `ais.test.ts`,
  `commands-ais.test.ts`.
- `useAisVessels.ts`: also subscribe to `adsb:ais-stations` / `adsb:ais-messages`, using
  `useTauriEvent` and a ref for changing props (the stale-closure lesson). Alternatively, add a
  sibling `useAisStations` hook; prefer the sibling if `useAisVessels` grows past one concern.
- Map (pure builders in `src/lib/map-gl/layers/`, tested like `ships.test.ts`):
  - `ais-stations.ts` (new): base station is a square. An AtoN is a diamond: hollow when virtual,
    red when off position, coloured by cardinal/lateral family from aid_type.
  - `ships.ts`: draw SAR aircraft with an aircraft glyph, labelled with altitude.
  - `MapGlInner.tsx` only wires them in.
- Filters → Sea: add *AIS stations* and *Aids to navigation* switches beside *Ships (AIS)*.
- Live AIS tab: add a segmented control with *Ships* / *Stations & AtoN* / *Messages* (safety
  text, binary DAC/FI, control) / *Types* (counts per type, filtered count). It is a view inside
  the existing tab, not a new `ActiveMode`. Analysis AIS gets a *Messages* list over
  `query_ais_messages_history` for the loaded window.
- Component tests in `components/ais/__tests__/`. Assertions wait for readiness, never click a
  disabled button (the user-event lesson).

## 8. Simulator (so the whole chain runs without a radio)

`ais-sim` scenario: add optional `[[station]]` (base, AtoN incl. virtual) and a `[[sar]]`
aircraft, plus an occasional type 14 safety broadcast. `demo.toml` gets one of each, placed by
bearing and distance from the receiver (no coordinates in the repo). The scenario stays
`deny_unknown_fields`. Add round-trip tests in `ais-sim/tests/output.rs`.

## 9. Docs (before proposing the final commit)

- docs/AIS.md:
  - Add a type table with what is stored where, and a filters section.
  - Replace the first bullet under "Limits of the prototype". Application payloads of binary
    messages (IMO 1/31 meteo…) are the new limit.
- Desktop `docs/DESIGN.md` → AIS Ships: cover the new tables, events, tab views and map layers.
- `rust/CLAUDE.md`: update the ais-connector row (`drop_types`, `TypeGate`).
  `adsb-feed/CLAUDE.md`: update the AIS paragraph (new tables, both filter lists).
- READMEs touched (ais-connector, ais-sim, desktop): verify against the code, with no test
  counts.
- Run `graphify update .` after the code changes.

## Verification

```bash
# Rust, from adsb-feed/rust/
cargo test -p adsb-data-engine ais          # decoder + storage
cargo test -p adsb-data-server ais
cargo test -p ais-connector -p ais-sim
cargo test --workspace && cargo clippy --workspace -- -D warnings && cargo fmt --all --check
# check the binary exit code, not just "test result: ok" (DuckDB teardown SIGSEGV trap)

# Python render
cd adsb-feed && uv run pytest scripts/tests/test_render_config.py   # or the existing runner

# Frontend, from adsb-pulsar-client-desktop/
npm test && npm run lint && npx tsc --noEmit   # tsc: compare the error count with main
```

End to end:
1. In `adsb-stack.toml` set `[ais] enabled=true, sim=true`.
2. Run `make up && make up-desktop`.
3. In the Live AIS tab, check the Ships / Stations & AtoN / Messages / Types views. The map shows
   the base station, the AtoN (and the virtual one) and the SAR aircraft with altitude.
4. Run `duckdb` over Quack, or the SQL tab: `SELECT msg_type, count(*) FROM ais_messages GROUP BY
   1`, plus `ais_stations` and `ais_positions WHERE vessel_class='SAR'`.
5. Set `ignore_types=[14]` and run `make restart-ais` plus a desktop restart. Type 14 disappears
   from Messages and from `ais_messages`, and the Types view counts it as filtered.
6. Set `connector_drop_types=[21]` and run `make restart-ais`. `make ais-status` shows filtered
   lines, the AtoN stops updating, and `mosquitto_sub -t 'adsb/+/ais/#'` shows no type 21 lines.
