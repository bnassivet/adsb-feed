# AIS: ships from a second RTL-SDR

A prototype of the same chain the ADS-B side has, for maritime AIS
(161.975 / 162.025 MHz):

```
2nd RTL-SDR → AIS-catcher → ais-connector → MQTT → adsb-data-server → DuckDB
  (162 MHz)    (decoder)     (UDP or TCP)    │      (ais_positions,     │
                             drop_types      │       ais_vessels,       │ Quack
                                              │       ais_stations,      │
                                              │       ais_messages)      │
                                              └──────→ desktop ←────────┘
                                                       (Live AIS / Analysis AIS)
```

- **ais-connector** (`rust/ais-connector`) is to AIS what `adsb-pulsar-client`
  is to dump1090: it takes NMEA `!AIVDM` / `!AIVDO` lines from a decoder,
  checks each checksum, and publishes the raw line to MQTT. It decodes nothing;
  bad lines are counted and dropped, and so are the message types listed in
  `connector_drop_types` (see [Filtering message types](#filtering-message-types)).
- **ais-sim** (`rust/ais-sim`) stands in for the radio: Class A and Class B
  ships, base stations, aids to navigation and SAR aircraft from a TOML
  scenario, at the ITU-R M.1371 rates.
- **The recorder and the desktop decode** with the engine's decoder
  (`adsb-data-engine/src/ais_parser.rs`): every message type, 1 to 27, with
  multi-sentence reassembly. See [Message types](#message-types).

## Message types

| Types | What | Decoded into | Stored in | Desktop |
|---|---|---|---|---|
| 1, 2, 3 | Class A position | `Position` | `ais_positions` | Ships |
| 18, 19 | Class B position (19 also names the vessel) | `Position` (+ `Static`) | `ais_positions` (+ `ais_vessels`) | Ships |
| 27 | Long-range position (satellite), 1/10′ and whole knots, no class | `Position`, class None | `ais_positions`, `vessel_class` NULL | Ships (keeps a known class) |
| 5, 24A/B | Static and voyage data | `Static` | `ais_vessels` | Ships |
| 9 | SAR aircraft: position and altitude | `SarAircraft` | `ais_positions` + `ais_vessels`, class `SAR`, `altitude_m` | Ships (an aircraft glyph) |
| 4, 11 | Base station: surveyed position and UTC clock | `BaseStation` | `ais_stations` (`kind = 'base'`) | Stations & AtoN, map |
| 21 | Aid to navigation: type, name (with extension), virtual, off position | `AidToNavigation` | `ais_stations` (`kind = 'aton'`) | Stations & AtoN, map |
| 12, 14 | Safety text, addressed / broadcast | `SafetyText` | `ais_messages` | Messages |
| 6, 8, 25, 26 | Binary: addressing and application id (DAC/FI), payload as hex | `Binary` | `ais_messages` | Messages |
| 7, 13, 10, 15, 16, 17, 20, 22, 23 | Acknowledgements, inquiries, interrogation, assigned mode, DGNSS, link and channel management, group assignment | `Control` | `ais_messages` (`details_json`) | Messages |
| 0, 28-63 | Reserved | `Other` | not stored, counted | Types |

Base stations report every 10 s, so types 4/11 update `ais_stations` instead
of filling `ais_messages`.

The decoder is home made and differentially tested against the `nmea-parser`
crate (a dev-dependency only, `adsb-data-engine/tests/ais_oracle.rs`).
Where the two disagree the spec decides: `nmea-parser` 0.11 reads the type 27
speed and course from the wrong offset, the type 25/26 application id at the
wrong offset, and the type 21 off-position flag from bit 243; the test lists
these as known and checks our values against ITU-R M.1371.

## Quick start without a radio

In `adsb-stack.toml`:

```toml
[ais]
enabled = true
sim = true
sim_time_scale = 10   # optional: play the scenario 10x faster
```

```bash
make build
make up          # starts AIS after the recorder when [ais] enabled = true
make up-desktop  # then open the "Live AIS" tab
```

`make up-ais` / `down-ais` / `restart-ais` start and stop AIS on its own,
`make ais-status` prints the connector's counters, `make logs N=ais` /
`N=ais-sim` tails them.

The demo scenario (`rust/ais-sim/scenarios/demo.toml`) places five ships
around `[receiver]` by bearing and distance, so no position is written in the
repo (a ship can also be given a fixed `latitude` / `longitude`, see below):

| MMSI | Class | Ship | What it does |
|---|---|---|---|
| 227000001 | A | cargo, 14.5 kn | constant course, reports every 6 s |
| 227000002 | A | tanker at anchor | nav status 1, reports every 3 min |
| 227000003 | A | ferry, 21 kn | loops through waypoints, every 6 s |
| 227000101 | B | sailing yacht, 6 kn | waypoints, every 30 s |
| 227000102 | B | fishing boat, 1.5 kn | every 3 min |

Static reports (type 5 for Class A, 24A/24B for Class B) go out at start and
every 6 minutes.

### Writing a scenario

```toml
[[ship]]
mmsi = 227000001          # 1..=999999999, unique
class = "A"               # "A" or "B"
name = "SIM ATLANTIQUE"
callsign = "FSIM1"
imo = 9876543             # optional; sent by Class A only
ship_type = 70            # AIS type: 30 fishing, 36 sailing, 60 passenger, 70 cargo, 80 tanker...
length_m = 180
beam_m = 28
draught_m = 9.4           # sent by Class A only
destination = "SIM PORT"  # sent by Class A only
bearing_deg = 250         # start, from the receiver...
distance_nm = 12          # ...or a fixed latitude = / longitude = instead
sog_kn = 14.5
cog_deg = 335
nav_status = 0            # 0 under way, 1 at anchor, 5 moored, 7 fishing, 8 sailing...
rot_deg_min = 0
waypoints = [[240, 10], [250, 14]]   # optional loop, as [bearing, nm] from the receiver
```

Stations and SAR aircraft have their own tables, placed the same way:

```toml
[[station]]
mmsi = 2275000            # 00MIDxxxx: a base station
kind = "base"             # type 4 every 10 s
bearing_deg = 80
distance_nm = 3
safety_text = "SECURITE SIM EXERCISE"   # optional: a type 14 every 10 min

[[station]]
mmsi = 992271001          # 99MIDxxxx: an aid to navigation
kind = "aton"             # type 21 every 3 min
name = "SIM CARDINAL N"   # up to 34 characters
aid_type = 20             # 20-23 cardinal, 24 port, 25 starboard, 28 isolated danger...
virtual_aid = false
off_position = false
bearing_deg = 265
distance_nm = 8

[[sar]]
mmsi = 111227001          # 111MIDxxx: a SAR aircraft, type 9 every 10 s
altitude_m = 300
sog_kn = 90
bearing_deg = 250
distance_nm = 9
waypoints = [[250, 9], [240, 12], [260, 14]]
```

Unknown keys are refused, so a typo fails loudly. Class B messages carry no
navigational status, so `nav_status` only affects Class A; a moored Class B
boat is one with `sog_kn = 0`. The scenario file's header lists every field. `ais-sim --help` lists the
command-line options (`--udp`, `--tcp-listen`, `--time-scale`,
`--duration-secs`).

## With a real radio

ADS-B already uses one dongle; AIS needs a second, tuned around 162 MHz.

1. **Give each dongle its own serial**, so each program opens the right one
   whatever the USB order. With only the new dongle plugged in:

   ```bash
   rtl_eeprom -s AIS01     # then unplug and replug it
   ```

   Do the same for the ADS-B dongle (`rtl_eeprom -s ADSB01`) and point the
   ADS-B decoder at its serial (dump1090-fa `--device-index ADSB01`, readsb
   `--device ADSB01`).

2. **Run AIS-catcher** on that dongle, sending NMEA over UDP to the
   connector's port (one sentence per datagram; the connector also accepts
   several lines per datagram):

   ```bash
   AIS-catcher -d:AIS01 -u 127.0.0.1 10110
   ```

   Check the gain and PPM correction for your dongle (`-gr`, `-p`) in
   AIS-catcher's documentation. A decoder that serves NMEA over TCP instead
   works too: set `input = "tcp"` with `tcp_host` / `tcp_port`.

3. **Enable it** in `adsb-stack.toml` with `[ais] enabled = true` (and
   `sim = false`), then `make up-ais`.

On the Pi the connector is built like the feed client. It has no Pulsar and no
DuckDB, so it needs no protoc: `cargo build --release -p ais-connector`.

## Topics

The AIS topic derives from the feed topic by one rule, implemented in
`Config::ais_topic` (Rust) and `ais_topic()` (`scripts/render-config.py`).
Change both or neither.

| Topic | What | QoS / retained |
|---|---|---|
| `adsb/<stage>/ais/raw` | raw NMEA lines | 0, not retained |
| `adsb/<stage>/ais/raw/<source_id>` | the same with `[mqtt] per_receiver_topic` | 0, not retained |
| `adsb/<stage>/ais/connector/<source_id>/availability` | `online`, last will `offline` | retained |

A feed topic that does not end in `/sbs/raw` gets an `/ais` sibling instead.
`[ais] topic` overrides the derived topic everywhere.

- **The connector has its own availability topic**, not the receiver's. An AIS
  crash must not mark the ADS-B receiver offline.
- **Its MQTT client id is `<source_id>-ais`**, never the feed's id. Two clients
  with one id evict each other in a reconnect loop.
- **Lines are not retained, and UDP has no backlog.** Start order matters: a
  recorder that is not subscribed yet, or a connector that is not bound yet,
  loses what was sent before. `make up` starts the recorder first, then the
  connector, then the simulator.

## Storage

Four observed tables, beside `positions`. AIS data never goes into the
aircraft tables.

| Table | Rows |
|---|---|
| `ais_positions` | one per position report: time, receiver, MMSI, class (`A`, `B`, `SAR`, NULL for type 27), message type, lat/lon, SOG, COG, heading, nav status, ROT, `altitude_m` (SAR). Pruned with `[storage] retention_hours` |
| `ais_vessels` | one per MMSI: name, call sign, IMO, ship type, dimensions, draught, destination, ETA, first/last seen. Upserted: a message only fills the fields it carries |
| `ais_stations` | one per MMSI: kind (`base`/`aton`), name, aid type, position, virtual, off position, fix device, size, the station's last UTC, first/last seen. Upserted like vessels; kept on prune |
| `ais_messages` | one per text, binary or link-management message: time, receiver, type, MMSI, destination, DAC/FI, text, payload hex, and the whole decoded message as `details_json`. Pruned with `retention_hours` |

All four are listed in `OBSERVED_TABLES`, so a remote desktop reads them over
Quack like any other observed table. A database from before this change is
migrated on open: `ais_positions.vessel_class` becomes nullable and
`altitude_m` is added. DuckDB cannot ALTER a table that has indexes, so the
migration drops them, alters, and rebuilds them, in one transaction, and only
when the old shape is found. `[ais] record = false` (recorder:
`record_ais`, embedded desktop: `ADSB_AIS_RECORD=false`) keeps AIS display-only.

## Desktop

Two tabs beside Live / Analysis. Like the SQL tab, they change what the bottom
area shows and leave the aircraft mode alone:

- **Live AIS**, four views:
  - *Ships*: every ship and SAR aircraft heard. Click a row to select the
    ship and fly to it. The map draws hulls pointing along the heading (else
    the course), round markers for ships at anchor, moored or stopped, and
    colours by ship type. SAR aircraft are a yellow aircraft labelled with
    their altitude, kept as an icon in the 3D view. Positions older than 10
    minutes fade. Click a ship for its details.
  - *Stations & AtoN*: base stations (a blue square on the map) and aids to
    navigation (a diamond coloured by what it marks: cardinal yellow, port red,
    starboard green..., hollow when virtual, red when off position).
  - *Messages*: the last 500 text, binary and link-management messages.
  - *Types*: messages received per type since start, how many were filtered
    by `ignore_types`, and how many did not decode.
- **Analysis AIS**: *Tracks* loads recorded tracks for a time window,
  optionally for one name, call sign or MMSI. Loading adds to what is shown.
  Remove tracks one at a time or with *Clear all*. *Messages* loads the
  recorded `ais_messages` of a window.

Filters → Sea has *Ships (AIS)*, *AIS stations* and *Aids to navigation*
switches, which keep each on the map under any tab. Live AIS needs the MQTT
live source (`source_kind = mqtt`).

## Filtering message types

Two static lists in `[ais]`, for two different jobs:

| Setting | Where it acts | Effect |
|---|---|---|
| `connector_drop_types = [17]` | `ais-connector`, before MQTT (`drop_types`) | never on the bus; no subscriber sees them. Counted as `ais_feed_lines_filtered_total` |
| `ignore_types = [14]` | the recorder (`ais_ignore_types`) and the desktop (`ADSB_AIS_IGNORE_TYPES`) | on the bus and decoded, but not stored and not shown. Counted as `adsb_recorder_ais_filtered_total` and in the Types view |

Types are 1 to 27; anything else stops `make render`. The connector does not
decode: it reads the type from the first payload character of the first
fragment and follows the message's channel and sequence id so its later
fragments go too (forgotten after the last fragment or 5 s). The recorder
logs a per-type summary every 5 minutes and exports
`adsb_recorder_ais_messages_total{type}` on `/metrics`.

## Checking it

```bash
make ais-status                                              # received / sent / filtered / checksum errors
docker exec adsb-mosquitto mosquitto_sub -t 'adsb/+/ais/#' -v    # the lines themselves
```

## Limits of the prototype

- Binary messages are decoded to their envelope only (addressing, DAC/FI);
  application payloads (IMO 289 meteorological and hydrographic data, area
  notices, ...) stay as hex in `ais_messages.payload_hex`.
- No fleet (`deploy/fleet-template.toml`) support yet: the connector is
  configured from `adsb-stack.toml` only.
- No track legs on the map.
