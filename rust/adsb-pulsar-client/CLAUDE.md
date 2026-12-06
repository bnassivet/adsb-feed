# CLAUDE.md - adsb-pulsar-client

Feed client and library: reads SBS-1 from dump1090 (TCP) and fans it out to forwarders (MQTT, Pulsar, file, noop). Despite the name, **MQTT is the live path**; Pulsar is an optional leg for Spark/Delta. Usage and every option: `README.md`. Design: `docs/DESIGN.md`. Workspace rules: `../CLAUDE.md`.

## Layout

- `client.rs`: `ADSBFeedClient`: read loop, line buffer, fan-out with one retry queue per forwarder, message tap (`broadcast`)
- `forwarder/`: `MessageForwarder` trait and its MQTT, Pulsar, file and noop implementations
- `source/`: live sources for consumers (`SocketSource`, `MqttSource` with aux topics/streams and receiver announcements)
- `config.rs`: one `Config` for the CLI, the TOML file and the library. It also derives every topic (`weather_topic`, `opensky_topic`, `receiver_announce_topic`, ...)
- `connection_monitor.rs` / `backoff.rs`: heartbeat and inactivity reconnects
- `metrics*.rs`: atomic counters, optional Prometheus endpoint
- `receiver_location.rs`: the retained location announcement

## Rules

- **Features**: `default = cli, pulsar, mqtt, metrics`. The edge build uses `--no-default-features --features cli,mqtt,metrics` (no Pulsar, no `protoc`). The desktop uses `default-features = false, features = ["mqtt"]` (no clap). Keep both building: `cargo test -p adsb-pulsar-client --no-default-features --features cli,mqtt,metrics`.
- **Config layers**: defaults < TOML < env < flag. A new setting also goes in `feed.example.toml`, `adsb-stack-template.toml` and `scripts/render-config.py`.
- **Topic rules live in two places**: `Config` here and `render-config.py`. Change both or neither. `mqtt_topic` is the *base* even with `mqtt_per_receiver_topic`.
- **Fan-out never blocks**: MQTT is QoS 0 and non-blocking, and a full queue is a send error, not an await. A slow sink must not stall the read loop or another forwarder.
- **MQTT client ids must be unique per node**: the feed uses `source_id`, and subscribers take `<id>-sub`.
- **Tests**: TDD, with `tests/common` (`MockDump1090`, `test_config_for_port`) and `Config::test_mode` for runs without a backend.
