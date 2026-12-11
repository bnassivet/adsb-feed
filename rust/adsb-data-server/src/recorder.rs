//! Wires a live SBS-1 source to the shared ingest pipeline.

use adsb_data_engine::{
    IngestConfig, IngestPipeline, LocationOrigin, NoopSink, QuarantineCursor, ReceiverPosition,
    SharedStorage, StorageConfig, StorageHandle,
};
use adsb_pulsar_client::source::MessageSource;
use adsb_pulsar_client::source::mqtt_source::{Announcement, KeyedPayloads, SourcedLine};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;
use tracing::{info, warn};

/// Configuration for a [`Recorder`].
#[derive(Debug, Clone)]
pub struct RecorderConfig {
    /// Where DuckDB writes. `None` is in-memory (tests).
    pub storage: StorageConfig,
    /// Timezone of the incoming dump1090 timestamps.
    pub dump1090_tz: String,
    /// How often to checkpoint DuckDB. `None` disables the maintenance loop.
    pub checkpoint_interval: Option<Duration>,
    /// Drop positions older than this on each maintenance tick. `None` keeps
    /// everything — the right default for an edge recorder whose whole purpose
    /// is history.
    pub retention: Option<Duration>,
    /// Receiver antenna (lat, lon). Each maintenance tick quarantines fixes
    /// beyond reception range of it; without one, only the speed test runs.
    pub receiver: Option<(f64, f64)>,
    /// Receiver antenna altitude in feet, stored with its location.
    pub receiver_altitude_ft: Option<f64>,
}

impl Default for RecorderConfig {
    fn default() -> Self {
        Self {
            storage: StorageConfig::default(),
            dump1090_tz: "Local".to_string(),
            checkpoint_interval: Some(Duration::from_secs(300)),
            retention: None,
            receiver: None,
            receiver_altitude_ft: None,
        }
    }
}

/// Owns the database and records whatever a [`MessageSource`] delivers.
pub struct Recorder {
    storage: SharedStorage,
    config: RecorderConfig,
}

impl Recorder {
    /// Opens the database and prepares to record.
    ///
    /// Opening is the point at which this process takes DuckDB's exclusive
    /// lock, so a failure here is fatal rather than degraded: unlike the
    /// desktop app, a recorder with no storage has no reason to exist.
    pub fn open(config: RecorderConfig) -> Result<Self, adsb_data_engine::StorageError> {
        let handle = StorageHandle::open(config.storage.clone())?;
        info!(
            "Opened database at {}",
            config
                .storage
                .db_path
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "<in-memory>".to_string())
        );
        if let Some((latitude, longitude)) = config.receiver {
            record_receiver_location(
                &handle,
                &config.storage.source_id,
                ReceiverPosition::new(latitude, longitude, config.receiver_altitude_ft),
            );
        }
        Ok(Self {
            storage: Arc::new(RwLock::new(Some(handle))),
            config,
        })
    }

    /// Handle to the shared storage, for the serving surfaces.
    pub fn storage(&self) -> SharedStorage {
        Arc::clone(&self.storage)
    }

    /// Runs the source and the ingest pipeline until the source ends.
    ///
    /// The pipeline uses [`NoopSink`]: a recorder has no second consumer for a
    /// flushed batch — it has already been persisted. The desktop app supplies
    /// an emit sink instead; that is the only difference between the two.
    pub async fn run(&self, source: impl MessageSource + 'static) -> anyhow::Result<()> {
        self.run_with_weather(source, None).await
    }

    /// As [`run`](Self::run), and also records weather snapshots.
    ///
    /// The caller supplies the channel, because only it still has the concrete
    /// `MqttSource`: `with_aux_topic` needs `&mut source` *before* the source is
    /// moved in here, and [`MessageSource`] deliberately knows nothing about
    /// auxiliary topics — the SBS path must stay exactly as it was.
    ///
    /// `None` is the recorder as it has always been, which is what keeps the
    /// existing tests a regression on this refactor.
    pub async fn run_with_weather(
        &self,
        mut source: impl MessageSource + 'static,
        weather: Option<tokio::sync::watch::Receiver<Option<Vec<u8>>>>,
    ) -> anyhow::Result<()> {
        let rx = source.subscribe(4096);

        let pipeline = IngestPipeline::new(
            self.storage(),
            IngestConfig {
                source_id: self.config.storage.source_id.clone(),
                attribute_source_id: false,
                dump1090_tz: self.config.dump1090_tz.clone(),
                flush_interval: Duration::from_millis(500),
            },
        );

        let ingest = tokio::spawn(async move { pipeline.run(rx, NoopSink).await });
        self.drive(source, vec![ingest], weather).await
    }

    /// Records several receivers through one source: each line is stored
    /// under the receiver whose topic it came on (see [`crate::receivers`]),
    /// and feeds' location announcements, when given, go into their
    /// receivers' location history.
    ///
    /// The plain [`run`](Self::run) path is untouched: a source that cannot
    /// attribute lines still records everything under this recorder's id.
    // One optional stream per bus service (weather, OpenSky, AIS), each wired by
    // main.rs; a bundle struct would only move the same list elsewhere.
    #[allow(clippy::too_many_arguments)]
    pub async fn run_attributed(
        &self,
        source: impl MessageSource + 'static,
        lines: tokio::sync::broadcast::Receiver<SourcedLine>,
        announcements: Option<tokio::sync::broadcast::Receiver<Announcement>>,
        weather: Option<tokio::sync::watch::Receiver<Option<Vec<u8>>>>,
        weather_grids: Option<tokio::sync::watch::Receiver<KeyedPayloads>>,
        opensky: Option<crate::opensky::OpenSkyStreams>,
        ais: Option<crate::ais::AisStreams>,
    ) -> anyhow::Result<()> {
        let mut tasks = vec![tokio::spawn(crate::receivers::demux(
            self.storage(),
            self.config.storage.source_id.clone(),
            self.config.dump1090_tz.clone(),
            lines,
        ))];
        if let Some(rx) = announcements {
            tasks.push(tokio::spawn(crate::receivers::record_announcements(
                self.storage(),
                rx,
            )));
        }
        // Every receiver's grid, from a weather service following several.
        if let Some(rx) = weather_grids {
            tasks.push(tokio::spawn(crate::weather::persist_weather_grids(
                self.storage(),
                rx,
            )));
        }
        // What the OpenSky service publishes, kept beside -- never in -- positions.
        if let Some(streams) = opensky {
            tasks.extend(streams.spawn(self.storage()));
        }
        // Ships from the AIS connector, in their own tables.
        if let Some(streams) = ais {
            tasks.push(streams.spawn(self.storage()));
        }
        self.drive(source, tasks, weather).await
    }

    /// Runs `source` to its end alongside `tasks`, maintenance and the
    /// weather recorder, then stops them all.
    async fn drive(
        &self,
        mut source: impl MessageSource + 'static,
        tasks: Vec<tokio::task::JoinHandle<()>>,
        weather: Option<tokio::sync::watch::Receiver<Option<Vec<u8>>>>,
    ) -> anyhow::Result<()> {
        info!("Recording from '{}' source", source.name());

        let maintenance = self.spawn_maintenance();
        // Rides the source's own MQTT connection, so this task only drains a
        // channel: it opens nothing and cannot take the feed down.
        let weather_task =
            weather.map(|rx| tokio::spawn(crate::weather::persist_weather(self.storage(), rx)));

        let result = source.run().await;
        for task in tasks {
            task.abort();
        }
        maintenance.abort();
        if let Some(task) = weather_task {
            task.abort();
        }

        result.map_err(Into::into)
    }

    /// Periodic `CHECKPOINT`, quarantine of impossible positions, and pruning
    /// when a retention window is set.
    ///
    /// Checkpointing matters more here than in the desktop app: an edge node
    /// can lose power without a clean shutdown, and an unbounded WAL is both
    /// slow to replay and awkward for anything reading the file over Quack.
    fn spawn_maintenance(&self) -> tokio::task::JoinHandle<()> {
        let Some(interval) = self.config.checkpoint_interval else {
            return tokio::spawn(async {});
        };
        let storage = self.storage();
        let retention = self.config.retention;
        let receiver = self.config.receiver;

        tokio::spawn(async move {
            let mut tick = tokio::time::interval(interval);
            tick.tick().await; // the first tick fires immediately; skip it
            let mut quarantine = QuarantineCursor::default();
            loop {
                tick.tick().await;
                let guard = storage.read().await;
                let Some(s) = guard.as_ref() else { continue };

                // The engine logs what it moved; only a failure is ours to report.
                if let Err(e) = quarantine.sweep(s, receiver, chrono_now_ms()).await {
                    warn!("Quarantine failed: {e}");
                }

                if let Some(window) = retention {
                    let cutoff = chrono_now_ms() - window.as_millis() as i64;
                    match s.prune(cutoff).await {
                        Ok(n) if n > 0 => info!("Pruned {n} rows older than retention"),
                        Ok(_) => {}
                        Err(e) => warn!("Prune failed: {e}"),
                    }
                }
                if let Err(e) = s.checkpoint().await {
                    warn!("Checkpoint failed: {e}");
                }
            }
        })
    }
}

/// Adds the configured location to this receiver's history (see
/// `StorageHandle::bootstrap_receiver_location_sync`).
///
/// Never fatal: a recorder with a mistyped location must still record. The
/// quarantine sweep keeps using the configured position as its fallback.
fn record_receiver_location(handle: &StorageHandle, source_id: &str, position: ReceiverPosition) {
    match handle.bootstrap_receiver_location_sync(source_id, position, chrono_now_ms()) {
        Ok(Some(history)) => {
            if let Some(first) = history
                .first()
                .filter(|p| p.origin == LocationOrigin::Backfill)
            {
                info!(
                    "Receiver '{source_id}' location recorded, back-filled to its oldest fix \
                     ({} ms); correct it with `receiver move` if it was elsewhere then",
                    first.valid_from_ms
                );
            } else {
                info!(
                    "Receiver '{source_id}' location recorded ({} period(s))",
                    history.len()
                );
            }
        }
        Ok(None) => {}
        Err(e) => warn!("Receiver location not recorded: {e}"),
    }
}

fn chrono_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use adsb_data_engine::{BboxQuery, RawMessageQuery};
    use adsb_pulsar_client::source::{MessageSource, SourceStatus};
    use tokio::sync::{broadcast, watch};

    const MSG3: &str = "MSG,3,1,1,A1B2C3,1,2024/01/15,10:30:00.000,2024/01/15,10:30:00.000,,35000,,,45.5017,-73.5673,,,,,,0";
    const MSG1: &str =
        "MSG,1,1,1,A1B2C3,1,2024/01/15,10:30:01.000,2024/01/15,10:30:01.000,AFR123 ,,,,,,,,,,,0";

    /// A source that replays canned lines then ends, standing in for MQTT.
    struct ScriptedSource {
        lines: Vec<&'static str>,
        tx: Option<broadcast::Sender<Vec<u8>>>,
        status: watch::Sender<SourceStatus>,
        status_rx: watch::Receiver<SourceStatus>,
    }

    impl ScriptedSource {
        fn new(lines: Vec<&'static str>) -> Self {
            let (status, status_rx) = watch::channel(SourceStatus::Disconnected);
            Self {
                lines,
                tx: None,
                status,
                status_rx,
            }
        }
    }

    #[async_trait::async_trait]
    impl MessageSource for ScriptedSource {
        fn subscribe(&mut self, capacity: usize) -> broadcast::Receiver<Vec<u8>> {
            let (tx, rx) = broadcast::channel(capacity);
            self.tx = Some(tx);
            rx
        }
        fn status(&self) -> watch::Receiver<SourceStatus> {
            self.status_rx.clone()
        }
        async fn run(&mut self) -> adsb_pulsar_client::error::Result<()> {
            let _ = self.status.send(SourceStatus::Connected);
            if let Some(tx) = &self.tx {
                for l in &self.lines {
                    let _ = tx.send(l.as_bytes().to_vec());
                }
            }
            // Let the pipeline flush before the source ends.
            tokio::time::sleep(Duration::from_millis(700)).await;
            Ok(())
        }
        fn shutdown(&self) {}
        fn name(&self) -> &str {
            "scripted"
        }
    }

    fn in_memory() -> RecorderConfig {
        RecorderConfig {
            storage: StorageConfig {
                db_path: None,
                source_id: "test-edge".to_string(),
                gap_threshold_ms: 3_600_000,
                share: None,
                remote: None,
            },
            dump1090_tz: "UTC".to_string(),
            checkpoint_interval: None,
            retention: None,
            receiver: None,
            receiver_altitude_ft: None,
        }
    }

    fn fix(hex: &str, lat: f64, lon: f64, ts: &str) -> adsb_data_engine::AircraftPosition {
        adsb_data_engine::AircraftPosition {
            hex_ident: hex.to_string(),
            callsign: None,
            altitude: Some(36000.0),
            ground_speed: None,
            track: None,
            latitude: Some(lat),
            longitude: Some(lon),
            vertical_rate: None,
            squawk: None,
            is_on_ground: None,
            timestamp: ts.to_string(),
            message_count: 0,
            position_timestamp: None,
            position_time_ms: None,
        }
    }

    #[tokio::test]
    async fn maintenance_quarantines_positions_beyond_reception_range() {
        let r = Recorder::open(RecorderConfig {
            checkpoint_interval: Some(Duration::from_millis(50)),
            receiver: Some((45.0, -73.0)),
            ..in_memory()
        })
        .expect("open");
        {
            let storage = r.storage();
            let guard = storage.read().await;
            let s = guard.as_ref().unwrap();
            // Old enough to be swept: a real track and a 2400 NM glitch pair.
            s.insert_batch_sync(
                &[
                    fix("Q1", 45.50, -73.0, "2024/01/15 10:00:00.000"),
                    fix("Q1", 83.721, 58.224, "2024/01/15 10:00:09.000"),
                    fix("Q1", 83.720, 58.214, "2024/01/15 10:00:09.900"),
                    fix("Q1", 45.52, -73.0, "2024/01/15 10:00:15.000"),
                ],
                "UTC",
            )
            .unwrap();
        }

        // The source idles ~700 ms: several maintenance ticks.
        r.run(ScriptedSource::new(vec![])).await.expect("run");

        let storage = r.storage();
        let guard = storage.read().await;
        let page = guard
            .as_ref()
            .unwrap()
            .get_rejected_positions_sync(Default::default())
            .unwrap();
        assert_eq!(page.total, 2, "the glitch pair, once each");
        assert!(page.rows.iter().all(|p| p.reason == "out_of_range"));
    }

    #[tokio::test]
    async fn an_attributed_run_records_each_receiver_and_its_announcement() {
        use adsb_pulsar_client::receiver_location::ReceiverLocationMessage;
        use adsb_pulsar_client::source::mqtt_source::{Announcement, SourcedLine};

        let r = Recorder::open(in_memory()).expect("open");
        let (lines_tx, lines_rx) = broadcast::channel(16);
        let (ann_tx, ann_rx) = broadcast::channel(16);
        lines_tx
            .send(SourcedLine {
                receiver: Some("pi-garden".into()),
                line: MSG3.as_bytes().to_vec(),
            })
            .unwrap();
        ann_tx
            .send(Announcement {
                receiver: "pi-garden".into(),
                payload: ReceiverLocationMessage {
                    latitude: 46.7,
                    longitude: -2.3,
                    altitude_ft: None,
                    since_ms: 1_000,
                }
                .to_json(),
            })
            .unwrap();

        // The scripted source idles ~700 ms, past the 500 ms flush.
        r.run_attributed(
            ScriptedSource::new(vec![]),
            lines_rx,
            Some(ann_rx),
            None,
            None,
            None,
            None,
        )
        .await
        .expect("run");

        let storage = r.storage();
        let guard = storage.read().await;
        let s = guard.as_ref().unwrap();
        let rx = s.list_receivers_sync().unwrap();
        assert_eq!(rx.len(), 1);
        assert_eq!(rx[0].source_id, "pi-garden");
        assert_eq!(rx[0].current.as_ref().unwrap().position.latitude, 46.7);
        let raw = s
            .query_raw_messages_sync(RawMessageQuery {
                hex_ident: "A1B2C3".to_string(),
                start_ms: 0,
                end_ms: i64::MAX,
            })
            .unwrap();
        assert_eq!(raw[0].source_id, "pi-garden");
        drop((lines_tx, ann_tx));
    }

    #[tokio::test]
    async fn an_attributed_run_records_what_opensky_publishes() {
        use crate::opensky::OpenSkyStreams;
        use adsb_opensky_server::states::{OpenSkyTrack, TrackMessage};

        let r = Recorder::open(in_memory()).expect("open");
        let (_lines_tx, lines_rx) = broadcast::channel(16);
        let (states_tx, states) = broadcast::channel(16);
        let (tracks_tx, tracks) = broadcast::channel(16);
        let track = TrackMessage::new(
            20_000_000,
            OpenSkyTrack {
                icao24: "3c6444".into(),
                callsign: None,
                start_time: 1_000,
                end_time: 9_000,
                path: vec![],
            },
        );
        tracks_tx.send(serde_json::to_vec(&track).unwrap()).unwrap();

        r.run_attributed(
            ScriptedSource::new(vec![]),
            lines_rx,
            None,
            None,
            None,
            Some(OpenSkyStreams { states, tracks }),
            None,
        )
        .await
        .expect("run");

        let storage = r.storage();
        let guard = storage.read().await;
        let found = guard
            .as_ref()
            .unwrap()
            .find_opensky_track_sync("3c6444", 5_000)
            .unwrap();
        assert_eq!(found.map(|t| t.end_time_s), Some(9_000));
        drop((states_tx, tracks_tx));
    }

    #[tokio::test]
    async fn opening_records_the_configured_receiver_location() {
        let r = Recorder::open(RecorderConfig {
            receiver: Some((46.7, -2.3)),
            receiver_altitude_ft: Some(20.0),
            ..in_memory()
        })
        .expect("open");
        let storage = r.storage();
        let guard = storage.read().await;
        let receivers = guard.as_ref().unwrap().list_receivers_sync().unwrap();
        assert_eq!(receivers.len(), 1);
        assert_eq!(receivers[0].source_id, in_memory().storage.source_id);
        let current = receivers[0].current.as_ref().expect("an open period");
        assert_eq!(current.position.latitude, 46.7);
        assert_eq!(current.position.altitude_ft, Some(20.0));
    }

    #[tokio::test]
    async fn an_unusable_receiver_location_does_not_stop_the_recorder() {
        let r = Recorder::open(RecorderConfig {
            receiver: Some((123.0, -2.3)),
            ..in_memory()
        })
        .expect("a bad location is logged, not fatal");
        let storage = r.storage();
        let guard = storage.read().await;
        assert!(
            guard
                .as_ref()
                .unwrap()
                .list_receivers_sync()
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn recorder_opens_storage() {
        let r = Recorder::open(in_memory()).expect("open");
        assert!(r.storage().read().await.is_some());
    }

    #[tokio::test]
    async fn recorder_persists_positions_from_a_source() {
        let r = Recorder::open(in_memory()).expect("open");
        r.run(ScriptedSource::new(vec![MSG3])).await.expect("run");

        let storage = r.storage();
        let guard = storage.read().await;
        let rows = guard
            .as_ref()
            .unwrap()
            .query_bbox_sync(BboxQuery {
                north: 90.0,
                south: -90.0,
                east: 180.0,
                west: -180.0,
                start_ms: None,
                end_ms: None,
                limit: 100,
            })
            .expect("query");
        assert_eq!(rows.len(), 1, "position was not recorded");
        assert_eq!(rows[0].hex_ident, "A1B2C3");
    }

    #[tokio::test]
    async fn recorder_merges_subtypes_like_the_desktop_app() {
        // Same invariant the desktop app relies on: MSG1's nulls must not
        // erase the position MSG3 established in the same flush window.
        let r = Recorder::open(in_memory()).expect("open");
        r.run(ScriptedSource::new(vec![MSG3, MSG1]))
            .await
            .expect("run");

        let storage = r.storage();
        let guard = storage.read().await;
        let rows = guard
            .as_ref()
            .unwrap()
            .query_bbox_sync(BboxQuery {
                north: 90.0,
                south: -90.0,
                east: 180.0,
                west: -180.0,
                start_ms: None,
                end_ms: None,
                limit: 100,
            })
            .expect("query");
        assert_eq!(rows.len(), 1, "subtypes must merge into one record");
        // A broken merge shows up here as either a missing row (the record
        // never had a position, so the bbox query cannot match it) or 0.0.
        assert!(
            (rows[0].latitude - 45.5017).abs() < 1e-6,
            "MSG1 erased the MSG3 position: lat={}",
            rows[0].latitude
        );
        assert_eq!(
            rows[0].callsign.as_deref().map(str::trim),
            Some("AFR123"),
            "callsign from MSG1 was lost"
        );
    }

    #[tokio::test]
    async fn a_recorder_with_a_weather_channel_records_both_feeds() {
        // The two feeds are independent: SBS arrives as broadcast lines and
        // weather as whole retained documents on a watch channel. Recording one
        // must not disturb the other.
        let r = Recorder::open(in_memory()).expect("open");
        let (weather_tx, weather_rx) = tokio::sync::watch::channel(None);

        let snapshot = adsb_weather_server::WeatherSnapshot {
            version: 1,
            source: "open-meteo".into(),
            attribution: "Weather data by Open-Meteo.com (CC BY 4.0)".into(),
            model: "best_match".into(),
            fetched_at_ms: 1_789_000_400_000,
            valid_time_ms: 1_789_000_000_000,
            grid: adsb_weather_server::GridSpec {
                lat0: 46.0,
                lon0: -3.0,
                dlat: 1.0,
                dlon: 1.0,
                nlat: 1,
                nlon: 1,
            },
            surface: adsb_weather_server::SurfaceFields {
                mslp_hpa: vec![Some(1013.2)],
                wind_speed_kt: vec![Some(8.0)],
                wind_dir_deg: vec![Some(270.0)],
            },
            levels: std::collections::BTreeMap::new(),
        };
        weather_tx
            .send(Some(serde_json::to_vec(&snapshot).unwrap()))
            .unwrap();

        r.run_with_weather(ScriptedSource::new(vec![MSG3]), Some(weather_rx))
            .await
            .expect("run");

        let storage = r.storage();
        let guard = storage.read().await;
        let s = guard.as_ref().unwrap();

        let positions = s
            .query_bbox_sync(BboxQuery {
                north: 90.0,
                south: -90.0,
                east: 180.0,
                west: -180.0,
                start_ms: None,
                end_ms: None,
                limit: 100,
            })
            .expect("query");
        assert_eq!(positions.len(), 1, "the SBS path must be untouched");

        let weather = s
            .query_weather_snapshots_sync(&adsb_data_engine::WeatherSnapshotQuery::default())
            .expect("query weather");
        assert_eq!(weather.len(), 1, "the weather snapshot was not recorded");
        assert_eq!(weather[0].valid_time_ms, 1_789_000_000_000);
    }

    #[tokio::test]
    async fn recorder_stamps_source_id_on_raw_records() {
        let r = Recorder::open(in_memory()).expect("open");
        r.run(ScriptedSource::new(vec![MSG3])).await.expect("run");

        let storage = r.storage();
        let guard = storage.read().await;
        let raw = guard
            .as_ref()
            .unwrap()
            .query_raw_messages_sync(RawMessageQuery {
                hex_ident: "A1B2C3".to_string(),
                start_ms: 0,
                end_ms: i64::MAX,
            })
            .expect("query raw");
        assert!(!raw.is_empty(), "raw message was not recorded");
        assert_eq!(raw[0].source_id, "test-edge");
    }
}
