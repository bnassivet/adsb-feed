# ais-connector

Forwards maritime AIS sentences from a decoder (AIS-catcher, rtl-ais) to MQTT:
the AIS counterpart of `adsb-pulsar-client`. Setup, topics, storage and the
desktop side: [`docs/AIS.md`](../../docs/AIS.md).

- **Input**: UDP listen (default `0.0.0.0:10110`, AIS-catcher's `-u`) or TCP
  client to a decoder's NMEA server, reconnecting with doubling backoff.
- **Checks, does not decode**: each `!AIVDM` / `!AIVDO` line's checksum is
  verified (an NMEA 4.0 tag block is kept). Bad lines are counted and dropped.
  Decoding happens where the data is used: `adsb-data-engine::ais_parser`.
- **Drops configured message types** (`--drop-types 17,20`, file key
  `drop_types`, stack key `[ais] connector_drop_types`) before MQTT, without
  decoding: the type is read from the first payload character, and the later
  fragments of a dropped message go with it. Counted as
  `ais_feed_lines_filtered_total`. A type outside 1-27 is refused at startup.
- **Publishes the raw line**, QoS 0, not retained, on the AIS topic derived from
  the feed topic (`adsb/<stage>/sbs/raw` → `adsb/<stage>/ais/raw`, plus
  `/<source_id>` with `--mqtt-per-receiver-topic true`). Retained `online` /
  last-will `offline` on `adsb/<stage>/ais/connector/<source_id>/availability`.
- **Its MQTT client id is `<source_id>-ais`**, so it can share the feed's
  `source_id` without the two evicting each other.
- Reuses the feed client's forwarders (`mqtt`, `file`, `noop`), backoff and
  Prometheus exporter, built without Pulsar: no protoc, small enough for a Pi.

## Run

```bash
# From rust/
cargo run -p ais-connector -- --source-id rx1-dev --mqtt-broker localhost
cargo run -p ais-connector -- --input tcp --tcp-host 127.0.0.1 --tcp-port 10110
cargo run -p ais-connector -- --test-mode --log-level debug     # no broker needed
cargo run -p ais-connector -- --config .run/ais.toml --print-config
```

The stack renders `.run/ais.toml` from `[ais]` and starts it with
`make up-ais`.

## Configuration

TOML file (`--config`, default `/etc/adsb/ais.toml`, `AIS_CONNECTOR_CONFIG`) <
environment (`AIS_*`) < flags. Unknown keys in the file are refused.

| Key | Default | |
|---|---|---|
| `source_id` | `kraspberryPi` | receiver id, shared with the feed |
| `input` | `udp` | `udp` or `tcp` |
| `udp_bind` / `udp_port` | `0.0.0.0` / `10110` | |
| `tcp_host` / `tcp_port` | `127.0.0.1` / `10110` | |
| `forwarders` | `["mqtt"]` | `mqtt`, `file`, `noop` |
| `mqtt_broker` / `mqtt_port` | `localhost` / `1883` | |
| `mqtt_topic` | `adsb/sbs/raw` | the **feed** topic; the AIS topic derives from it |
| `mqtt_ais_topic` | derived | explicit AIS topic |
| `mqtt_per_receiver_topic` | `false` | append `/<source_id>` |
| `metrics_port` / `metrics_bind` | `0` (off) / `127.0.0.1` | `ais_feed_*` series on `/metrics` |
| `read_timeout_secs` | `600` | TCP: reconnect after this long silent (AIS can be quiet for minutes) |

`cargo run -p ais-connector -- --help` lists the rest.

## Metrics

`ais_feed_sentences_received_total`, `ais_feed_sentences_sent_total`,
`ais_feed_checksum_errors_total`, `ais_feed_invalid_lines_total`,
`ais_feed_errors_total`, `ais_feed_reconnections_total`,
`ais_feed_bytes_received_total`, `ais_feed_retry_queue_messages`,
`ais_feed_last_sentence_timestamp_seconds`, `ais_feed_start_time_seconds`, and
`adsb_build_info{service="ais-connector"}`. `make ais-status` prints them.
