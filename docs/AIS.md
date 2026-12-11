# AIS: ships from a second RTL-SDR

A prototype of the same chain the ADS-B side has, for maritime AIS
(161.975 / 162.025 MHz):

```
2nd RTL-SDR → AIS-catcher → ais-connector → MQTT → adsb-data-server → DuckDB
  (162 MHz)    (decoder)     (UDP or TCP)    │      (ais_positions,     │
                                              │       ais_vessels)      │ Quack
                                              └──────→ desktop ←────────┘
                                                       (Live AIS / Analysis AIS)
```

- **ais-connector** (`rust/ais-connector`) is to AIS what `adsb-pulsar-client`
  is to dump1090: it takes NMEA `!AIVDM` / `!AIVDO` lines from a decoder,
  checks each checksum, and publishes the raw line to MQTT. It decodes nothing;
  bad lines are counted and dropped.
- **ais-sim** (`rust/ais-sim`) stands in for the radio: a few Class A and
  Class B ships, from a TOML scenario, sending position and static reports at
  the ITU-R M.1371 rates.
- **The recorder and the desktop decode** with the engine's decoder
  (`adsb-data-engine/src/ais_parser.rs`: types 1/2/3, 5, 18, 19, 24A/B,
  multi-sentence reassembly).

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

Two observed tables, beside `positions`. AIS data never goes into the
aircraft tables.

| Table | Rows |
|---|---|
| `ais_positions` | one per position report: time, receiver, MMSI, class, message type, lat/lon, SOG, COG, heading, nav status, ROT. Pruned with `[storage] retention_hours` |
| `ais_vessels` | one per MMSI: name, call sign, IMO, ship type, dimensions, draught, destination, ETA, first/last seen. Upserted: a message only fills the fields it carries |

Both are listed in `OBSERVED_TABLES`, so a remote desktop reads them over Quack
like any other observed table. `[ais] record = false` (recorder:
`record_ais`, embedded desktop: `ADSB_AIS_RECORD=false`) keeps AIS display-only.

## Desktop

Two tabs beside Live / Analysis. Like the SQL tab, they change what the bottom
area shows and leave the aircraft mode alone:

- **Live AIS**: every ship heard. Click a row to select the ship and fly to it.
  The map draws hulls pointing along the heading (else the course), round
  markers for ships at anchor, moored or stopped, and colours by ship type.
  Positions older than 10 minutes fade. Click a ship for its details.
- **Analysis AIS**: load recorded tracks for a time window, optionally for one
  name, call sign or MMSI. Loading adds to what is shown. Remove tracks one at
  a time or with *Clear all*.

The *Ships (AIS)* switch (Filters → Sea) keeps the live ships on the map under
any tab. Live ships need the MQTT live source (`source_kind = mqtt`).

## Checking it

```bash
make ais-status                                              # received / sent / checksum errors
docker exec adsb-mosquitto mosquitto_sub -t 'adsb/+/ais/#' -v    # the lines themselves
```

## Limits of the prototype

- Only position and static/voyage messages are decoded. Base stations,
  aids to navigation, safety and binary messages are counted as "other" and
  dropped.
- No fleet (`deploy/fleet-template.toml`) support yet: the connector is
  configured from `adsb-stack.toml` only.
- No ship labels and no track legs on the map.
