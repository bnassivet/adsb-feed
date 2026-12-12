# ais-sim

A tiny AIS transmitter stand-in: a few Class A and Class B ships, base
stations, aids to navigation and SAR aircraft from a TOML scenario, sent as NMEA `!AIVDM` sentences over UDP (to `ais-connector`, like
AIS-catcher) and/or a TCP server. Scenario format, demo fleet and stack use:
[`docs/AIS.md`](../../docs/AIS.md).

- **Messages**: type 1 (Class A position), 5 (Class A static and voyage, two
  sentences), 18 (Class B position), 24A/24B (Class B static), 4 (base
  station, every 10 s, with the simulated UTC), 21 (aid to navigation, every
  3 min, virtual or off position), 9 (SAR aircraft, every 10 s) and 14 (a
  station's safety text, every 10 min). Encoders for 8 and 27 too. Channels
  alternate A/B. Sentences over 60 payload characters are split.
- **Rates** follow ITU-R M.1371. Class A: every 10 s below 14 kn, 6 s below
  23 kn, 2 s above, 3 min at anchor or moored at 3 kn or less. Class B: 30 s
  above 2 kn, else 3 min. Statics at start and every 6 min.
- **Positions are relative to a centre** (`--lat` / `--lon`): a ship starts
  at a bearing and distance, and waypoints are given the same way, so the
  scenario works for any receiver. A ship that belongs to one place can
  instead start at a fixed `latitude` / `longitude` (one pair or the other,
  never both). The header of `scenarios/demo.toml` documents every field.
- Every encoder is tested by decoding its output with the engine's own
  decoder (`adsb-data-engine` is a dev-dependency only).

```bash
# From rust/
cargo run -p ais-sim -- --lat 46.5 --lon -2.5                     # demo scenario, UDP 127.0.0.1:10110
cargo run -p ais-sim -- --lat 46.5 --lon -2.5 --time-scale 20 --duration-secs 60
cargo run -p ais-sim -- --lat 46.5 --lon -2.5 --udp "" --tcp-listen 10111
cargo run -p ais-sim -- --scenario my-fleet.toml --lat 46.5 --lon -2.5
```

Options also read `AIS_SIM_*` environment variables. `make up-ais` runs it,
centred on `[receiver]`, when `[ais] sim = true`.
