//! Recording ships: raw `!AIVDM` lines from the AIS connector, decoded and
//! stored in `ais_positions` / `ais_vessels`.
//!
//! Both writers use this module, the recorder here and an embedded desktop,
//! so they store identically. Lines are not retained and each one matters
//! (a type 5 arrives in two fragments), so they come through streams: the base
//! topic via `MqttSource::with_aux_stream`, and per-receiver topics
//! `<ais>/<id>` via `with_keyed_aux_stream`. Fragments are reassembled per
//! receiver, since sequence ids are only unique per source.
//!
//! Rows are batched and written once a second: per-row writes cost DuckDB
//! milliseconds each, and AIS bursts.

use adsb_data_engine::ais_parser::{AisAssembler, AisMessage};
use adsb_data_engine::{AisPositionRow, AisVesselRow, SharedStorage, merge_vessel_rows};
use std::time::Duration;
use tokio::sync::broadcast;
use tracing::{debug, info, warn};

/// How often decoded rows are written.
pub const FLUSH_INTERVAL: Duration = Duration::from_secs(1);

/// The AIS connector's line streams, as `MqttSource` hands them out.
pub struct AisStreams {
    /// Lines on the base AIS topic: recorded under `own_receiver`.
    pub base: broadcast::Receiver<Vec<u8>>,
    /// Lines on `<ais>/<receiver>`, with that receiver.
    pub keyed: broadcast::Receiver<(String, Vec<u8>)>,
    /// This recorder's receiver id, for lines on the base topic.
    pub own_receiver: String,
}

impl AisStreams {
    /// Spawns the recording task.
    pub fn spawn(self, storage: SharedStorage) -> tokio::task::JoinHandle<()> {
        tokio::spawn(persist_ais(storage, self))
    }
}

/// Decodes lines into rows waiting to be written. Pure: no storage, no clock
/// of its own, so the recording rules are tested without MQTT or DuckDB.
#[derive(Default)]
pub struct AisBatcher {
    assembler: AisAssembler,
    positions: Vec<AisPositionRow>,
    vessels: Vec<AisVesselRow>,
    /// Lines that did not decode (bad checksum, malformed): counted, dropped.
    pub rejected: u64,
}

impl AisBatcher {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds one MQTT payload (one or more lines) heard by `receiver` at
    /// `now_ms`. Returns how many messages completed.
    pub fn push(&mut self, receiver: &str, payload: &[u8], now_ms: i64) -> usize {
        let text = String::from_utf8_lossy(payload);
        let mut decoded = 0;
        for line in text.split('\n').filter(|l| !l.trim().is_empty()) {
            match self.assembler.push(receiver, line, now_ms) {
                Ok(messages) => {
                    for m in messages {
                        decoded += 1;
                        self.add(&m, receiver, now_ms);
                    }
                }
                Err(e) => {
                    self.rejected += 1;
                    debug!(
                        "AIS line from {receiver} not decoded ({e}): {}",
                        line.trim()
                    );
                }
            }
        }
        decoded
    }

    fn add(&mut self, m: &AisMessage, receiver: &str, now_ms: i64) {
        match m {
            AisMessage::Position(p) => {
                self.vessels.push(AisVesselRow::from_position(p, now_ms));
                if let Some(row) = AisPositionRow::from_report(p, now_ms, Some(receiver)) {
                    self.positions.push(row);
                }
            }
            AisMessage::Static(s) => self.vessels.push(AisVesselRow::from_static(s, now_ms)),
            AisMessage::Other { .. } => {}
        }
    }

    pub fn is_empty(&self) -> bool {
        self.positions.is_empty() && self.vessels.is_empty()
    }

    /// The pending rows, vessels folded to one per MMSI; leaves the batch empty.
    pub fn take(&mut self) -> (Vec<AisPositionRow>, Vec<AisVesselRow>) {
        (
            std::mem::take(&mut self.positions),
            merge_vessel_rows(std::mem::take(&mut self.vessels)),
        )
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Writes a batch; a failure is logged and the batch dropped, never retried
/// forever against a broken database.
pub async fn flush(storage: &SharedStorage, batch: &mut AisBatcher) {
    if batch.is_empty() {
        return;
    }
    let (positions, vessels) = batch.take();
    let guard = storage.read().await;
    let Some(s) = guard.as_ref() else {
        debug!(
            "AIS: storage unavailable, {} position(s) dropped",
            positions.len()
        );
        return;
    };
    let n = positions.len();
    if let Err(e) = s.insert_ais_positions(positions).await {
        warn!("AIS: storing {n} position(s) failed: {e}");
    }
    if let Err(e) = s.upsert_ais_vessels(vessels).await {
        warn!("AIS: storing vessels failed: {e}");
    }
}

/// Records both streams until both close, flushing once a second.
pub async fn persist_ais(storage: SharedStorage, mut streams: AisStreams) {
    info!("Recording AIS (receiver '{}')", streams.own_receiver);
    let mut batch = AisBatcher::new();
    let mut tick = tokio::time::interval(FLUSH_INTERVAL);
    let (mut base_open, mut keyed_open) = (true, true);
    while base_open || keyed_open {
        tokio::select! {
            r = streams.base.recv(), if base_open => match r {
                Ok(p) => { batch.push(&streams.own_receiver, &p, now_ms()); }
                Err(broadcast::error::RecvError::Lagged(n)) =>
                    warn!("AIS recorder fell behind: {n} payload(s) not stored"),
                Err(broadcast::error::RecvError::Closed) => base_open = false,
            },
            r = streams.keyed.recv(), if keyed_open => match r {
                Ok((receiver, p)) => { batch.push(&receiver, &p, now_ms()); }
                Err(broadcast::error::RecvError::Lagged(n)) =>
                    warn!("AIS recorder fell behind: {n} payload(s) not stored"),
                Err(broadcast::error::RecvError::Closed) => keyed_open = false,
            },
            _ = tick.tick() => flush(&storage, &mut batch).await,
        }
    }
    flush(&storage, &mut batch).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use adsb_data_engine::{StorageConfig, StorageHandle};
    use std::sync::Arc;
    use tokio::sync::RwLock;

    const TYPE1: &str = "!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C";
    const TYPE5_1: &str =
        "!AIVDM,2,1,1,A,55?MbV02;H;s<HtKR20EHE:0@T4@Dn2222222216L961O5Gf0NSQEp6ClRp8,0*1C";
    const TYPE5_2: &str = "!AIVDM,2,2,1,A,88888888880,2*25";

    #[test]
    fn batcher_decodes_positions_and_reassembles_statics_per_receiver() {
        let mut b = AisBatcher::new();
        assert_eq!(b.push("rx1", TYPE1.as_bytes(), 1_000), 1);
        // The two halves of a type 5 from different receivers never pair.
        assert_eq!(b.push("rx1", TYPE5_1.as_bytes(), 1_000), 0);
        assert_eq!(b.push("rx2", TYPE5_2.as_bytes(), 1_000), 0);
        assert_eq!(b.push("rx1", TYPE5_2.as_bytes(), 1_100), 1);
        assert_eq!(b.push("rx1", b"!AIVDM,garbage*00", 1_100), 0);
        assert_eq!(b.rejected, 1);

        let (pos, vessels) = b.take();
        assert_eq!(pos.len(), 1);
        assert_eq!(pos[0].receiver_id.as_deref(), Some("rx1"));
        assert_eq!(pos[0].timestamp_ms, 1_000);
        // One row per vessel: the type 1 ship and the type 5 one.
        assert_eq!(vessels.len(), 2);
        assert!(b.is_empty());
    }

    #[test]
    fn several_lines_in_one_payload_are_all_read() {
        let mut b = AisBatcher::new();
        let payload = format!("{TYPE5_1}\r\n{TYPE5_2}\r\n{TYPE1}\r\n");
        assert_eq!(b.push("rx", payload.as_bytes(), 5), 2);
    }

    #[tokio::test]
    async fn streams_are_recorded_under_their_receivers() {
        let storage: SharedStorage = Arc::new(RwLock::new(Some(
            StorageHandle::open(StorageConfig::default()).unwrap(),
        )));
        let (base_tx, base) = broadcast::channel(16);
        let (keyed_tx, keyed) = broadcast::channel(16);
        let task = AisStreams {
            base,
            keyed,
            own_receiver: "recorder".into(),
        }
        .spawn(storage.clone());

        base_tx.send(TYPE1.as_bytes().to_vec()).unwrap();
        keyed_tx
            .send(("pi-b".into(), TYPE5_1.as_bytes().to_vec()))
            .unwrap();
        keyed_tx
            .send(("pi-b".into(), TYPE5_2.as_bytes().to_vec()))
            .unwrap();
        drop(base_tx);
        drop(keyed_tx);
        task.await.unwrap(); // both closed: final flush, then exit

        let guard = storage.read().await;
        let s = guard.as_ref().unwrap();
        let tracks = s.query_ais_tracks(0, i64::MAX, None, 10).await.unwrap();
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].receiver_id.as_deref(), Some("recorder"));
        let vessels = s.query_ais_vessels(0, i64::MAX).await.unwrap();
        let names: Vec<Option<String>> = vessels.iter().map(|v| v.name.clone()).collect();
        assert!(names.contains(&Some("EVER DIADEM".into())), "{names:?}");
    }
}
