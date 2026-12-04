//! The `adsb:message` payload, encoded once and measured.
//!
//! At 2000 aircraft a flush is ~0.7 MB of JSON, so its size is a load-test
//! number worth reporting -- but serializing a second time just to count bytes
//! would double the cost of the hottest event the app emits. Encoding to a
//! `RawValue` gives the size for free and Tauri passes it through verbatim.

use adsb_data_engine::AircraftPosition;
use serde_json::value::RawValue;
use std::sync::atomic::{AtomicU64, Ordering};

/// Size of the most recent `adsb:message` payload.
#[derive(Debug, Default)]
pub struct EmitStats {
    last_payload_bytes: AtomicU64,
}

impl EmitStats {
    pub fn last_payload_bytes(&self) -> u64 {
        self.last_payload_bytes.load(Ordering::Relaxed)
    }
}

/// The batch as the JSON the webview receives, recording its size.
pub fn encode_batch(
    batch: &[AircraftPosition],
    stats: &EmitStats,
) -> serde_json::Result<Box<RawValue>> {
    let raw = serde_json::value::to_raw_value(batch)?;
    stats
        .last_payload_bytes
        .store(raw.get().len() as u64, Ordering::Relaxed);
    Ok(raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use adsb_data_engine::parse_sbs_message;

    fn batch() -> Vec<AircraftPosition> {
        let line = "MSG,3,1,1,F00001,1,2026/12/03,12:00:00.000,2026/12/03,12:00:00.000,,35000,,,46.71791,-2.33717,,,0,0,0,0";
        vec![parse_sbs_message(line).unwrap(); 3]
    }

    #[test]
    fn the_encoding_is_exactly_what_serde_would_emit() {
        let b = batch();
        let raw = encode_batch(&b, &EmitStats::default()).unwrap();
        assert_eq!(raw.get(), serde_json::to_string(&b).unwrap());
    }

    #[test]
    fn the_payload_size_is_recorded() {
        let (b, stats) = (batch(), EmitStats::default());
        let raw = encode_batch(&b, &stats).unwrap();
        assert_eq!(stats.last_payload_bytes(), raw.get().len() as u64);
        assert!(stats.last_payload_bytes() > 100);
    }
}
