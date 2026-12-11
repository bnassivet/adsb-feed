//! AIS connector: the AIS twin of `adsb-pulsar-client`.
//!
//! An AIS decoder (AIS-catcher, rtl-ais) listening on a second RTL-SDR emits
//! NMEA `!AIVDM` sentences. This connector receives them over **UDP** (the
//! decoders' default) or as a **TCP client**, checks each sentence's checksum,
//! and forwards the valid ones, unchanged, to its forwarders: MQTT on
//! `adsb/<stage>/ais/raw[/<source_id>]`, like the feed forwards raw SBS-1.
//! Decoding is left to consumers (`adsb_data_engine::ais_parser`).
//!
//! Same shape as `ADSBFeedClient`: per-forwarder retry queues, a message tap
//! for tests, a shutdown watch, a Prometheus `/metrics` endpoint.

pub mod config;
pub mod connector;
pub mod error;
pub mod metrics;
pub mod metrics_server;
pub mod nmea;

pub use config::{Config, InputKind};
pub use connector::AisConnector;
pub use error::{ConnectorError, Result};
pub use metrics::AisMetrics;
