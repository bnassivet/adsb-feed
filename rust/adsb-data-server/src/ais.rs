//! Recording AIS: raw `!AIVDM` lines from the AIS connector, decoded and
//! stored: ships and SAR aircraft in `ais_positions` / `ais_vessels`, base
//! stations and aids to navigation in `ais_stations`, safety text, binary and
//! link-management messages in `ais_messages`.
//!
//! Both writers use this module, the recorder here and an embedded desktop,
//! so they store identically. Lines are not retained and each one matters
//! (a type 5 arrives in two fragments), so they come through streams: the base
//! topic via `MqttSource::with_aux_stream`, and per-receiver topics
//! `<ais>/<id>` via `with_keyed_aux_stream`. Fragments are reassembled per
//! receiver, since sequence ids are only unique per source.
//!
//! A static list of message types (`ais_ignore_types`) is decoded, counted
//! as filtered, and not stored.
//!
//! Rows are batched and written once a second: per-row writes cost DuckDB
//! milliseconds each, and AIS bursts.

use adsb_data_engine::ais_parser::{AisAssembler, AisMessage, AisTypeFilter, msg_type_name};
use adsb_data_engine::{
    AisMessageRow, AisPositionRow, AisStationRow, AisVesselRow, SharedStorage, merge_station_rows,
    merge_vessel_rows,
};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::broadcast;
use tracing::{debug, info, warn};

/// How often decoded rows are written.
pub const FLUSH_INTERVAL: Duration = Duration::from_secs(1);

/// How often the per-type counts are logged.
pub const SUMMARY_INTERVAL: Duration = Duration::from_secs(300);

/// Messages decoded per type (index 0 holds the reserved types), filtered
/// and rejected, since start. Shared with `/metrics`; cheap to clone.
#[derive(Clone, Default)]
pub struct AisCounters(Arc<CounterCells>);

#[derive(Default)]
struct CounterCells {
    by_type: [AtomicU64; 28],
    filtered: AtomicU64,
    rejected: AtomicU64,
}

/// A copy of the counters at one moment.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AisCounts {
    /// `(type, count)` for every type 1-27, then 0 for the reserved ones.
    pub by_type: Vec<(u8, u64)>,
    pub filtered: u64,
    pub rejected: u64,
}

impl AisCounters {
    fn decoded(&self, msg_type: u8) {
        let i = if (1..=27).contains(&msg_type) {
            msg_type as usize
        } else {
            0
        };
        self.0.by_type[i].fetch_add(1, Ordering::Relaxed);
    }

    pub fn snapshot(&self) -> AisCounts {
        let mut by_type: Vec<(u8, u64)> = (1..=27u8)
            .map(|t| (t, self.0.by_type[t as usize].load(Ordering::Relaxed)))
            .collect();
        by_type.push((0, self.0.by_type[0].load(Ordering::Relaxed)));
        AisCounts {
            by_type,
            filtered: self.0.filtered.load(Ordering::Relaxed),
            rejected: self.0.rejected.load(Ordering::Relaxed),
        }
    }
}

impl AisCounts {
    /// One line for the log: the types heard, most frequent first.
    pub fn summary(&self) -> String {
        let mut heard: Vec<&(u8, u64)> = self.by_type.iter().filter(|(_, n)| *n > 0).collect();
        heard.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        let types: Vec<String> = heard
            .iter()
            .map(|(t, n)| format!("{t} {} x{n}", msg_type_name(*t)))
            .collect();
        format!(
            "{}; {} filtered, {} rejected",
            if types.is_empty() {
                "nothing decoded".to_string()
            } else {
                types.join(", ")
            },
            self.filtered,
            self.rejected
        )
    }
}

/// The AIS connector's line streams, as `MqttSource` hands them out.
pub struct AisStreams {
    /// Lines on the base AIS topic: recorded under `own_receiver`.
    pub base: broadcast::Receiver<Vec<u8>>,
    /// Lines on `<ais>/<receiver>`, with that receiver.
    pub keyed: broadcast::Receiver<(String, Vec<u8>)>,
    /// This recorder's receiver id, for lines on the base topic.
    pub own_receiver: String,
    /// Types decoded but not stored (`ais_ignore_types`).
    pub ignore: AisTypeFilter,
    /// Shared with `/metrics`.
    pub counters: AisCounters,
}

impl AisStreams {
    /// Spawns the recording task.
    pub fn spawn(self, storage: SharedStorage) -> tokio::task::JoinHandle<()> {
        tokio::spawn(persist_ais(storage, self))
    }
}

/// Rows waiting to be written, one list per table.
#[derive(Debug, Default, PartialEq)]
pub struct AisRows {
    pub positions: Vec<AisPositionRow>,
    pub vessels: Vec<AisVesselRow>,
    pub stations: Vec<AisStationRow>,
    pub messages: Vec<AisMessageRow>,
}

impl AisRows {
    pub fn is_empty(&self) -> bool {
        self.positions.is_empty()
            && self.vessels.is_empty()
            && self.stations.is_empty()
            && self.messages.is_empty()
    }
}

/// Decodes lines into rows waiting to be written. Pure: no storage, no clock
/// of its own, so the recording rules are tested without MQTT or DuckDB.
#[derive(Default)]
pub struct AisBatcher {
    assembler: AisAssembler,
    rows: AisRows,
    ignore: AisTypeFilter,
    pub counters: AisCounters,
    /// Lines that did not decode (bad checksum, malformed): counted, dropped.
    pub rejected: u64,
}

impl AisBatcher {
    pub fn new() -> Self {
        Self::default()
    }

    /// A batcher that leaves out `ignore`'s types and counts into `counters`.
    pub fn with(ignore: AisTypeFilter, counters: AisCounters) -> Self {
        Self {
            ignore,
            counters,
            ..Self::default()
        }
    }

    /// Feeds one MQTT payload (one or more lines) heard by `receiver` at
    /// `now_ms`. Returns how many messages completed and will be stored.
    pub fn push(&mut self, receiver: &str, payload: &[u8], now_ms: i64) -> usize {
        let text = String::from_utf8_lossy(payload);
        let mut decoded = 0;
        for line in text.split('\n').filter(|l| !l.trim().is_empty()) {
            match self.assembler.push(receiver, line, now_ms) {
                Ok(messages) => {
                    for m in messages {
                        if self.ignore.ignores(m.msg_type()) {
                            self.counters.0.filtered.fetch_add(1, Ordering::Relaxed);
                            continue;
                        }
                        self.counters.decoded(m.msg_type());
                        decoded += 1;
                        self.add(&m, receiver, now_ms);
                    }
                }
                Err(e) => {
                    self.rejected += 1;
                    self.counters.0.rejected.fetch_add(1, Ordering::Relaxed);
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
        let r = &mut self.rows;
        let rx = Some(receiver);
        match m {
            AisMessage::Position(p) => {
                r.vessels.push(AisVesselRow::from_position(p, now_ms));
                r.positions
                    .extend(AisPositionRow::from_report(p, now_ms, rx));
            }
            AisMessage::Static(s) => r.vessels.push(AisVesselRow::from_static(s, now_ms)),
            AisMessage::SarAircraft(s) => {
                r.vessels.push(AisVesselRow::from_sar(s, now_ms));
                r.positions.extend(AisPositionRow::from_sar(s, now_ms, rx));
            }
            AisMessage::BaseStation(b) => r
                .stations
                .push(AisStationRow::from_base_station(b, now_ms, rx)),
            AisMessage::AidToNavigation(a) => {
                r.stations.push(AisStationRow::from_aton(a, now_ms, rx))
            }
            AisMessage::SafetyText(_) | AisMessage::Binary(_) | AisMessage::Control(_) => {
                r.messages
                    .extend(AisMessageRow::from_message(m, now_ms, rx));
            }
            // Reserved types: counted, nothing to store.
            AisMessage::Other { .. } => {}
        }
    }

    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    /// The pending rows, vessels and stations folded to one per MMSI; leaves
    /// the batch empty.
    pub fn take(&mut self) -> AisRows {
        let rows = std::mem::take(&mut self.rows);
        AisRows {
            vessels: merge_vessel_rows(rows.vessels),
            stations: merge_station_rows(rows.stations),
            ..rows
        }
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
    let rows = batch.take();
    let guard = storage.read().await;
    let Some(s) = guard.as_ref() else {
        debug!(
            "AIS: storage unavailable, {} position(s) dropped",
            rows.positions.len()
        );
        return;
    };
    let n = rows.positions.len();
    if let Err(e) = s.insert_ais_positions(rows.positions).await {
        warn!("AIS: storing {n} position(s) failed: {e}");
    }
    if let Err(e) = s.upsert_ais_vessels(rows.vessels).await {
        warn!("AIS: storing vessels failed: {e}");
    }
    if let Err(e) = s.upsert_ais_stations(rows.stations).await {
        warn!("AIS: storing stations failed: {e}");
    }
    let n = rows.messages.len();
    if let Err(e) = s.insert_ais_messages(rows.messages).await {
        warn!("AIS: storing {n} message(s) failed: {e}");
    }
}

/// Records both streams until both close, flushing once a second and logging
/// the per-type counts every five minutes.
pub async fn persist_ais(storage: SharedStorage, mut streams: AisStreams) {
    if streams.ignore.is_empty() {
        info!("Recording AIS (receiver '{}')", streams.own_receiver);
    } else {
        info!(
            "Recording AIS (receiver '{}'), not storing types {:?}",
            streams.own_receiver,
            streams.ignore.types()
        );
    }
    let mut batch = AisBatcher::with(streams.ignore, streams.counters.clone());
    let mut tick = tokio::time::interval(FLUSH_INTERVAL);
    let mut summary = tokio::time::interval(SUMMARY_INTERVAL);
    summary.tick().await; // the first tick is immediate: nothing to say yet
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
            _ = summary.tick() => info!("AIS since start: {}", streams.counters.snapshot().summary()),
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

        let rows = b.take();
        let (pos, vessels) = (rows.positions, rows.vessels);
        assert_eq!(pos.len(), 1);
        assert_eq!(pos[0].receiver_id.as_deref(), Some("rx1"));
        assert_eq!(pos[0].timestamp_ms, 1_000);
        // One row per vessel: the type 1 ship and the type 5 one.
        assert_eq!(vessels.len(), 2);
        assert!(b.is_empty());
    }

    const TYPE4: &str = "!AIVDM,1,1,,A,403OviQuMGCqWrRO9>E6fE700@GO,0*4D";
    const TYPE9: &str = "!AIVDM,1,1,,B,91b55wi;hbOS@OdQAC062Ch2089h,0*30";
    const TYPE14: &str = "!AIVDM,1,1,,A,>5?Per18=HB1U:1@E=B0m<L,2*51";
    const TYPE21_1: &str = "!AIVDM,2,1,5,B,E1mg=5J1T4W0h97aRh6ba84<h2d;W:Te=eLvH50```q,0*46";
    const TYPE21_2: &str = "!AIVDM,2,2,5,B,:D44QDlp0C1DU00,2*36";
    const TYPE6: &str = "!AIVDM,1,1,,B,6B?n;be:cbapalgc;i6?Ow4,2*4A";

    #[test]
    fn every_kind_of_message_goes_to_its_table() {
        let mut b = AisBatcher::new();
        let lines = [TYPE1, TYPE4, TYPE9, TYPE14, TYPE21_1, TYPE21_2, TYPE6];
        let n: usize = lines.iter().map(|l| b.push("rx", l.as_bytes(), 7)).sum();
        assert_eq!(n, 6);
        let rows = b.take();

        // Ship + SAR aircraft positions, with the SAR altitude.
        let classes: Vec<Option<&str>> = rows
            .positions
            .iter()
            .map(|p| p.vessel_class.as_deref())
            .collect();
        assert_eq!(classes, vec![Some("A"), Some("SAR")]);
        assert_eq!(rows.positions[1].altitude_m, Some(303));
        assert_eq!(rows.vessels.len(), 2);

        // Base station and AtoN, one row each.
        let kinds: Vec<(&str, i64)> = rows
            .stations
            .iter()
            .map(|s| (s.kind.as_str(), s.mmsi))
            .collect();
        assert_eq!(kinds, vec![("base", 3_669_702), ("aton", 123_456_789)]);

        // Safety text and binary in ais_messages.
        let types: Vec<i32> = rows.messages.iter().map(|m| m.msg_type).collect();
        assert_eq!(types, vec![14, 6]);
        assert!(
            rows.messages
                .iter()
                .all(|m| m.receiver_id.as_deref() == Some("rx"))
        );

        let counts = b.counters.snapshot();
        let heard: Vec<(u8, u64)> = counts.by_type.into_iter().filter(|(_, n)| *n > 0).collect();
        assert_eq!(
            heard,
            vec![(1, 1), (4, 1), (6, 1), (9, 1), (14, 1), (21, 1)]
        );
    }

    #[test]
    fn ignored_types_are_counted_and_not_stored() {
        let ignore = AisTypeFilter::from_list(&[4, 14]).unwrap();
        let mut b = AisBatcher::with(ignore, AisCounters::default());
        for l in [TYPE1, TYPE4, TYPE14] {
            b.push("rx", l.as_bytes(), 7);
        }
        b.push("rx", b"!AIVDM,garbage*00", 7);
        let rows = b.take();
        assert_eq!(rows.positions.len(), 1);
        assert!(rows.stations.is_empty() && rows.messages.is_empty());
        let counts = b.counters.snapshot();
        assert_eq!((counts.filtered, counts.rejected), (2, 1));
        assert_eq!(
            counts.by_type[3],
            (4, 0),
            "ignored type 4 is not counted as stored"
        );
        assert_eq!(
            counts.summary(),
            "1 Position report (Class A) x1; 2 filtered, 1 rejected"
        );
    }

    #[test]
    fn counters_are_shared_between_clones() {
        let counters = AisCounters::default();
        let mut b = AisBatcher::with(AisTypeFilter::default(), counters.clone());
        b.push("rx", TYPE1.as_bytes(), 7);
        assert_eq!(counters.snapshot().by_type[0], (1, 1));
        assert_eq!(
            AisCounts::default().summary(),
            "nothing decoded; 0 filtered, 0 rejected"
        );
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
            ignore: AisTypeFilter::default(),
            counters: AisCounters::default(),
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
        drop(guard);

        // Stations and messages reach their tables through the same task.
        let (base_tx, base) = broadcast::channel(16);
        let (_keyed_tx, keyed) = broadcast::channel::<(String, Vec<u8>)>(16);
        let task = AisStreams {
            base,
            keyed,
            own_receiver: "recorder".into(),
            ignore: AisTypeFilter::default(),
            counters: AisCounters::default(),
        }
        .spawn(storage.clone());
        base_tx
            .send(format!("{TYPE4}\n{TYPE14}").into_bytes())
            .unwrap();
        drop(base_tx);
        drop(_keyed_tx);
        task.await.unwrap();
        let guard = storage.read().await;
        let s = guard.as_ref().unwrap();
        assert_eq!(s.query_ais_stations(0, i64::MAX).await.unwrap().len(), 1);
        let msgs = s.query_ais_messages(0, i64::MAX, None, 10).await.unwrap();
        assert_eq!(msgs[0].text.as_deref(), Some("RCVD YR TEST MSG"));
    }
}
