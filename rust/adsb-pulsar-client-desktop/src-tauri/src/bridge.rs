//! Bridge between the adsb-pulsar-client library and Tauri.
//!
//! Spawns the feed client as a background task and relays messages
//! to the frontend via Tauri events, with throttling to prevent
//! overwhelming the webview.

use crate::emit_payload::{EmitStats, encode_batch};
use crate::state::{
    ConnectionStatus, FeedHandle, SharedConnectionStatus, SharedStorage, StatusResponse,
};
use crate::weather::{SharedWeather, SharedWeatherService, relay_weather, relay_weather_service};
use adsb_data_engine::{
    AircraftPosition, BatchSink, IngestConfig, IngestPipeline, IngestStats, IngestStatsSnapshot,
    RawSbsRecord, RawWatch, StatusEvent, StatusEventStatus, StatusEventType,
};
use adsb_opensky_server::status::OpenSkyTopics;
use adsb_pulsar_client::forwarder::NoopForwarder;
use adsb_pulsar_client::source::mqtt_source::MqttSource;
use adsb_pulsar_client::source::socket_source::SocketSource;
use adsb_pulsar_client::source::{Liveness, LivenessPolicy, MessageSource, SourceStatus};
use adsb_pulsar_client::{Config, Metrics, SourceKind};
use adsb_weather_server::status::WeatherTopics;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::{AppHandle, Emitter};
use tokio::sync::{RwLock, broadcast};
use tokio::time::{Duration, Instant, interval};
use tracing::{error, info, warn};

/// Records status lifecycle events to DuckDB.
///
/// Non-fatal: failures are logged, never propagated. Wraps `SharedStorage`
/// so it gracefully handles released/unavailable storage.
#[derive(Clone)]
pub(crate) struct StatusEventRecorder {
    storage: SharedStorage,
}

impl StatusEventRecorder {
    pub fn new(storage: SharedStorage) -> Self {
        Self { storage }
    }

    /// Record a status event. Non-blocking, non-fatal.
    pub async fn record(&self, event: StatusEvent) {
        let guard = self.storage.read().await;
        if let Some(ref s) = *guard
            && let Err(e) = s.insert_status_event(event).await
        {
            warn!("Status event record failed: {e}");
        }
    }
}

/// Starts the feed client and background relay tasks.
///
/// Returns a `FeedHandle` that can be used to stop the feed
/// and read metrics.
#[allow(clippy::too_many_arguments)]
pub fn start_feed(
    app: AppHandle,
    config: Config,
    storage: SharedStorage,
    record_positions: Arc<AtomicBool>,
    record_raw: Arc<AtomicBool>,
    raw_watch: RawWatch,
    recorder: StatusEventRecorder,
    connection_status: SharedConnectionStatus,
    weather_state: SharedWeather,
    weather_service: SharedWeatherService,
    receiver_weather: crate::weather::SharedReceiverWeather,
    opensky: crate::opensky::OpenSkyShared,
    ais_book: crate::ais::SharedVesselBook,
    storage_mode: crate::storage_mode::StorageMode,
) -> Result<FeedHandle, String> {
    let test_mode = config.test_mode;
    let dump1090_tz = config.dump1090_tz.clone();
    let source_id = config.source_id.clone();
    let source_kind = config.source_kind;
    // Thresholds must follow the source: a broker subscription has no TCP read
    // timeout, so reusing the socket numbers would make the status light lie.
    let liveness = config.liveness_policy();

    // The desktop consumes the feed rather than republishing it, so a socket
    // source carries a NoopForwarder; an MQTT source has no forwarders at all.
    // A socket source owns the feed client and therefore its counters, which
    // the metrics bar reads. An MQTT subscriber has no socket of its own to
    // report on, so it gets a fresh (zeroed) handle rather than a wrong one.
    let mut weather_rx = None;
    let mut service_rx = None;
    let mut receiver_weather_rx = None;
    let mut opensky_rx = None;
    let mut opensky_streams = None;
    let mut ais_rx = None;
    let mut ais_streams = None;
    let (mut source, metrics): (Box<dyn MessageSource>, Metrics) = match source_kind {
        SourceKind::Socket => {
            let s = SocketSource::with_forwarders(config, vec![Box::new(NoopForwarder)])
                .map_err(|e| e.to_string())?;
            let m = s.metrics();
            (Box::new(s), m)
        }
        SourceKind::Mqtt => {
            let mut s = MqttSource::new(&config);
            // Weather rides the same broker connection. Only an MQTT source has
            // one, so a socket session has no weather layer at all.
            // The service's status and availability are siblings of the grid
            // topic, derived by the rule the service itself uses.
            let topics = WeatherTopics::from_grid_topic(&config.weather_topic());
            // Each receiver's own grid, one level below the shared one.
            receiver_weather_rx = Some(s.with_keyed_aux(topics.grid.clone()));
            weather_rx = Some(s.with_aux_topic(topics.grid));
            service_rx = Some((
                s.with_aux_topic(topics.status),
                s.with_aux_topic(topics.availability),
            ));
            // OpenSky polls and the service's status ride the same connection.
            // Shown only: the relay never reaches the ingest pipeline.
            let os = OpenSkyTopics::from_states_topic(&config.opensky_topic());
            // Recorded too, with this app's own database: every poll and
            // fetched track, as streams so none is lost to "latest wins".
            if crate::opensky::records_opensky(
                &storage_mode,
                std::env::var("ADSB_OPENSKY_RECORD").ok().as_deref(),
            ) {
                opensky_streams = Some(adsb_data_server::opensky::OpenSkyStreams {
                    states: s.with_aux_stream(os.states.clone(), 64),
                    tracks: s.with_aux_stream(os.tracks.clone(), 64),
                });
            }
            opensky_rx = Some(crate::opensky::OpenSkyReceivers {
                states: s.with_aux_topic(os.states),
                status: s.with_aux_topic(os.status),
                availability: s.with_aux_topic(os.availability),
            });
            // Ships from ais-connector: raw AIS lines on the base topic and per
            // receiver one level below. Shown always; recorded like OpenSky.
            let ais_topic = config.ais_topic();
            let ais_ignore =
                crate::ais::ignore_filter(std::env::var("ADSB_AIS_IGNORE_TYPES").ok().as_deref());
            if crate::ais::records_ais(
                &storage_mode,
                std::env::var("ADSB_AIS_RECORD").ok().as_deref(),
            ) {
                ais_streams = Some(adsb_data_server::ais::AisStreams {
                    base: s.with_aux_stream(ais_topic.clone(), 1024),
                    keyed: s.with_keyed_aux_stream(ais_topic.clone(), 1024),
                    own_receiver: source_id.clone(),
                    ignore: ais_ignore,
                    counters: adsb_data_server::ais::AisCounters::default(),
                });
            }
            ais_rx = Some(crate::ais::AisReceivers {
                base: s.with_aux_stream(ais_topic.clone(), 1024),
                keyed: s.with_keyed_aux_stream(ais_topic, 1024),
                own_receiver: source_id.clone(),
                ignore: ais_ignore,
            });
            (Box::new(s), Metrics::new())
        }
    };

    let message_rx = source.subscribe(4096);
    let transport_status = source.status();
    let metrics_for_relay = metrics.clone();

    // The metrics bar's three rates, all counted by the shared ingest pipeline
    // so they are correct whichever source feeds it (an MQTT session's base
    // counters are a zeroed handle). hits/s >= msgs/s >= pos/s.
    // hits/s: every line received, parsed or not.
    let lines_received = Arc::new(AtomicU64::new(0));
    let lines_received_for_relay = lines_received.clone();
    let lines_received_for_handle = lines_received.clone();
    // msgs/s: MSG lines merged into an aircraft (MSG1-7; MSG8 is not merged).
    let messages_parsed = Arc::new(AtomicU64::new(0));
    let messages_parsed_for_relay = messages_parsed.clone();
    let messages_parsed_for_metrics = messages_parsed.clone();
    let messages_parsed_for_handle = messages_parsed.clone();
    // pos/s: merged lines carrying a lat/lon fix.
    let positions_parsed = Arc::new(AtomicU64::new(0));
    let positions_parsed_for_relay = positions_parsed.clone();
    let positions_parsed_for_handle = positions_parsed.clone();
    // Load-test numbers: where each flush's time goes, lines lost to lag, and
    // the size of what the webview has to parse. Reported on adsb:metrics.
    let ingest_stats = Arc::new(IngestStats::default());
    let ingest_stats_for_relay = Arc::clone(&ingest_stats);
    let emit_stats = Arc::new(EmitStats::default());
    let emit_stats_for_relay = Arc::clone(&emit_stats);

    // Shared state for last message time (for socket watchdog)
    let last_message_time = Arc::new(RwLock::new(Instant::now()));
    let last_message_time_watchdog = last_message_time.clone();

    // Use a oneshot channel to signal shutdown from outside the task
    let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
    let stop_tx = Arc::new(tokio::sync::Mutex::new(Some(stop_tx)));

    // Alive signal: when client_task exits (for any reason), alive_tx is dropped.
    // Background tasks (metrics, watchdog) receive watch::RecvError on their next
    // changed() call and break their loops — no zombie tasks emitting stale status.
    let (alive_tx, alive_rx_metrics) = tokio::sync::watch::channel(true);
    let alive_rx_watchdog = alive_tx.subscribe();
    let alive_rx_weather = alive_tx.subscribe();
    let alive_rx_service = alive_tx.subscribe();
    let alive_rx_receiver_weather = alive_tx.subscribe();
    let alive_rx_opensky = alive_tx.subscribe();
    let alive_rx_ais = alive_tx.subscribe();
    let app_for_ais = app.clone();
    let app_for_opensky = app.clone();
    let app_for_receiver_weather = app.clone();

    let app_for_weather = app.clone();
    let app_for_service = app.clone();
    let app_for_client = app.clone();
    let app_for_messages = app.clone();
    let app_for_metrics = app.clone();
    let app_for_watchdog = app.clone();

    let recorder_client = recorder.clone();
    let recorder_watchdog = recorder;

    let connection_status_client = connection_status.clone();
    let connection_status_watchdog = connection_status;

    // Task 1: Run the feed client
    let client_task = tokio::spawn(async move {
        // alive_tx is moved here: dropping this task drops alive_tx,
        // which signals metrics_task and watchdog_task to stop.
        let _alive_tx = alive_tx;

        // Emit connecting status
        let connecting_status = StatusResponse {
            is_running: true,
            socket_status: ConnectionStatus::Connecting,
            pulsar_status: if test_mode {
                ConnectionStatus::Disconnected
            } else {
                ConnectionStatus::Connecting
            },
        };
        if let Ok(mut guard) = connection_status_client.lock() {
            *guard = connecting_status.clone();
        }
        let _ = app_for_client.emit("adsb:status", connecting_status);
        recorder_client
            .record(StatusEvent::now(
                StatusEventType::Feed,
                StatusEventStatus::Connecting,
            ))
            .await;

        // Run client with shutdown signal
        tokio::select! {
            result = source.run() => {
                match result {
                    Ok(()) => {
                        info!("Feed client stopped normally");
                        recorder_client
                            .record(StatusEvent::now(
                                StatusEventType::Feed,
                                StatusEventStatus::Stopped,
                            ))
                            .await;
                    }
                    Err(e) => {
                        error!("Feed client error: {}", e);
                        recorder_client
                            .record(
                                StatusEvent::now(
                                    StatusEventType::Feed,
                                    StatusEventStatus::Error,
                                )
                                .with_detail(e.to_string()),
                            )
                            .await;
                        let _ = app_for_client.emit("adsb:error", serde_json::json!({
                            "message": e.to_string()
                        }));
                    }
                }
            }
            _ = &mut stop_rx => {
                info!("Feed client received stop signal");
                source.shutdown();
                // Give the client a moment to clean up
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }

        let _ = app_for_client.emit("adsb:stopped", serde_json::json!({}));
        let stopped_status = StatusResponse {
            is_running: false,
            socket_status: ConnectionStatus::Disconnected,
            pulsar_status: ConnectionStatus::Disconnected,
        };
        if let Ok(mut guard) = connection_status_client.lock() {
            *guard = stopped_status.clone();
        }
        let _ = app_for_client.emit("adsb:status", stopped_status);
        recorder_client
            .record(StatusEvent::now(
                StatusEventType::Socket,
                StatusEventStatus::Disconnected,
            ))
            .await;
        // _alive_tx is dropped here, signaling background tasks to exit
    });

    // Cloned before Task 2 takes ownership: the weather relay records to the
    // same database in embedded mode, and `relay_messages` keeps the original.
    let storage_for_weather = Arc::clone(&storage);
    // And OpenSky's polls and tracks, in their own tables, when recorded.
    let storage_for_opensky = Arc::clone(&storage);
    let storage_for_ais = Arc::clone(&storage);

    // Task 2: Relay messages to frontend (throttled) + persist to DuckDB
    let message_task = tokio::spawn(async move {
        relay_messages(
            app_for_messages,
            message_rx,
            last_message_time,
            storage,
            dump1090_tz,
            source_id,
            lines_received_for_relay,
            messages_parsed_for_relay,
            positions_parsed_for_relay,
            record_positions,
            record_raw,
            raw_watch,
            ingest_stats_for_relay,
            emit_stats_for_relay,
        )
        .await;
    });

    // Task 3: Relay metrics to frontend
    let metrics_task = tokio::spawn(async move {
        relay_metrics(
            app_for_metrics,
            metrics_for_relay,
            lines_received,
            messages_parsed_for_metrics,
            positions_parsed,
            ingest_stats,
            emit_stats,
            alive_rx_metrics,
        )
        .await;
    });

    // Task 4: Socket watchdog - monitor message activity and emit periodic status
    let watchdog_task = tokio::spawn(async move {
        socket_watchdog(
            app_for_watchdog,
            last_message_time_watchdog,
            test_mode,
            connection_status_watchdog,
            liveness,
            transport_status,
            alive_rx_watchdog,
            recorder_watchdog,
        )
        .await;
    });

    let shutdown_fn = Box::new(move || {
        let stop_tx = stop_tx.clone();
        tokio::spawn(async move {
            if let Some(tx) = stop_tx.lock().await.take() {
                let _ = tx.send(());
            }
        });
    });

    // Task 5 (MQTT only): weather snapshots from the aux topic. Tied to the same
    // alive signal, so it ends with the feed like the tasks above.
    let weather_task = weather_rx.map(|rx| {
        tokio::spawn(relay_weather(
            app_for_weather,
            rx,
            weather_state,
            storage_for_weather,
            storage_mode,
            alive_rx_weather,
        ))
    });

    // Task 6 (MQTT only): the weather service's status and availability. The
    // only writer of the service view; the enable/disable command never is.
    let service_task = service_rx.map(|(status, availability)| {
        tokio::spawn(relay_weather_service(
            app_for_service,
            status,
            availability,
            weather_service,
            alive_rx_service,
        ))
    });

    // Task 7 (MQTT only): every receiver's grid, for the selected receiver.
    let receiver_weather_task = receiver_weather_rx.map(|rx| {
        tokio::spawn(crate::weather::relay_receiver_weather(
            app_for_receiver_weather,
            rx,
            receiver_weather,
            alive_rx_receiver_weather,
        ))
    });

    // Task 8 (MQTT only): OpenSky polls and service status. Display only.
    let opensky_task = opensky_rx.map(|rx| {
        tokio::spawn(crate::opensky::relay(
            app_for_opensky,
            rx,
            opensky,
            alive_rx_opensky,
        ))
    });

    let mut task_handles = vec![client_task, message_task, metrics_task, watchdog_task];
    task_handles.extend(opensky_task);
    if let Some(streams) = opensky_streams {
        info!("Recording OpenSky polls and tracks into this app's database");
        task_handles.extend(streams.spawn(Arc::clone(&storage_for_opensky)));
    }
    // Task 9 (MQTT only): ships, shown and, in embedded mode, recorded.
    if let Some(rx) = ais_rx {
        task_handles.push(tokio::spawn(crate::ais::relay(
            app_for_ais,
            rx,
            ais_book,
            alive_rx_ais,
        )));
    }
    if let Some(streams) = ais_streams {
        info!("Recording AIS ships into this app's database");
        task_handles.push(streams.spawn(storage_for_ais));
    }
    task_handles.extend(receiver_weather_task);
    task_handles.extend(weather_task);
    task_handles.extend(service_task);

    Ok(FeedHandle {
        metrics,
        lines_received: lines_received_for_handle,
        messages_parsed: messages_parsed_for_handle,
        positions_parsed: positions_parsed_for_handle,
        shutdown_fn,
        task_handles,
    })
}

/// [`BatchSink`] that forwards each flushed batch to the webview.
///
/// This is the *only* thing the desktop app does differently from the headless
/// `adsb-data-server` daemon; everything else in the ingest path is shared via
/// [`IngestPipeline`] so the two cannot drift.
struct EmitSink {
    app: AppHandle,
    stats: Arc<EmitStats>,
}

impl BatchSink for EmitSink {
    fn on_positions(&self, batch: &[AircraftPosition]) {
        // Encoded once: the RawValue is both the payload and its measured size.
        match encode_batch(batch, &self.stats) {
            Ok(raw) => {
                let _ = self.app.emit("adsb:message", &*raw);
            }
            Err(e) => warn!("adsb:message not encoded: {e}"),
        }
    }

    /// The watched aircraft's raw lines, for the details panel's Messages table.
    fn on_raw(&self, batch: &[RawSbsRecord]) {
        let _ = self.app.emit("adsb:raw-messages", batch);
    }
}

/// Relays parsed SBS messages to the frontend, throttled to ~2 updates/sec.
///
/// Thin wrapper over the shared [`IngestPipeline`]: it supplies the Tauri
/// emit sink and the caller-owned toggles/counters, and the engine does the
/// parsing, per-aircraft merging, throttling and DuckDB persistence.
#[allow(clippy::too_many_arguments)]
async fn relay_messages(
    app: AppHandle,
    rx: broadcast::Receiver<Vec<u8>>,
    last_message_time: Arc<RwLock<Instant>>,
    storage: SharedStorage,
    dump1090_tz: String,
    source_id: String,
    lines_received: Arc<AtomicU64>,
    messages_parsed: Arc<AtomicU64>,
    positions_parsed: Arc<AtomicU64>,
    record_positions: Arc<AtomicBool>,
    record_raw: Arc<AtomicBool>,
    raw_watch: RawWatch,
    ingest_stats: Arc<IngestStats>,
    emit_stats: Arc<EmitStats>,
) {
    let pipeline = IngestPipeline::new(
        storage,
        IngestConfig {
            source_id,
            attribute_source_id: false,
            dump1090_tz,
            flush_interval: Duration::from_millis(500),
        },
    )
    .with_last_message_time(last_message_time)
    .with_lines_received(lines_received)
    .with_messages_parsed(messages_parsed)
    .with_positions_parsed(positions_parsed)
    .with_record_positions(record_positions)
    .with_record_raw(record_raw)
    .with_raw_watch(raw_watch)
    .with_stats(ingest_stats);

    pipeline
        .run(
            rx,
            EmitSink {
                app,
                stats: emit_stats,
            },
        )
        .await;
}

/// Extended metrics snapshot with bridge-level counters.
#[derive(Debug, Clone, serde::Serialize)]
pub struct DesktopMetrics {
    #[serde(flatten)]
    pub base: adsb_pulsar_client::MetricsSnapshot,
    /// Every line received, parsed or not (pre-throttle) — hits/s.
    /// The three rate counters are counted by the ingest pipeline, so unlike
    /// `base` they are populated for an MQTT source too (an MQTT session's
    /// `base` is a zeroed handle).
    pub lines_received: u64,
    /// MSG lines merged into an aircraft, MSG1–7 (pre-throttle) — msgs/s.
    pub messages_parsed: u64,
    /// Merged lines carrying a latitude/longitude fix (pre-throttle) — pos/s.
    pub positions_parsed: u64,
    /// Flush timings and lagged lines from the ingest pipeline (load tests).
    #[serde(flatten)]
    pub ingest: IngestStatsSnapshot,
    /// Bytes of the most recent `adsb:message` payload.
    pub last_emit_payload_bytes: u64,
}

/// Emits metrics snapshots to the frontend every second.
///
/// Exits when the client task stops (alive_rx sender dropped) or when
/// the app handle is no longer valid.
#[allow(clippy::too_many_arguments)]
async fn relay_metrics(
    app: AppHandle,
    metrics: Metrics,
    lines_received: Arc<AtomicU64>,
    messages_parsed: Arc<AtomicU64>,
    positions_parsed: Arc<AtomicU64>,
    ingest_stats: Arc<IngestStats>,
    emit_stats: Arc<EmitStats>,
    mut alive_rx: tokio::sync::watch::Receiver<bool>,
) {
    let mut tick = interval(Duration::from_secs(1));

    loop {
        tokio::select! {
            _ = tick.tick() => {
                let desktop_metrics = DesktopMetrics {
                    base: metrics.snapshot(),
                    lines_received: lines_received.load(Ordering::Relaxed),
                    messages_parsed: messages_parsed.load(Ordering::Relaxed),
                    positions_parsed: positions_parsed.load(Ordering::Relaxed),
                    // The window max covers exactly this second's flushes.
                    ingest: ingest_stats.take_window(),
                    last_emit_payload_bytes: emit_stats.last_payload_bytes(),
                };
                if app.emit("adsb:metrics", &desktop_metrics).is_err() {
                    break;
                }
            }
            // alive_rx.changed() resolves when alive_tx is dropped (client task exited)
            _ = alive_rx.changed() => { break; }
        }
    }
}

/// Socket watchdog — monitors message activity and emits periodic status.
///
/// Emits a status event to the frontend every 60 seconds (heartbeat) and
/// immediately on any status transition. Thresholds are derived from the
/// configured `socket_read_timeout_secs`:
///
/// - **Connected**: message received within `read_timeout + 10s`
/// - **Degraded**: no message for `read_timeout + 10s`
/// - **ConnectionLost**: no message for `read_timeout + 30s`
///
/// If a message arrives again after Degraded/ConnectionLost the status
/// switches back to Connected automatically.
///
/// Exits cleanly when the client task stops (alive_rx sender dropped).
#[allow(clippy::too_many_arguments)]
async fn socket_watchdog(
    app: AppHandle,
    last_message_time: Arc<RwLock<Instant>>,
    test_mode: bool,
    connection_status: SharedConnectionStatus,
    liveness: LivenessPolicy,
    transport_status: tokio::sync::watch::Receiver<SourceStatus>,
    mut alive_rx: tokio::sync::watch::Receiver<bool>,
    recorder: StatusEventRecorder,
) {
    info!(
        "Feed watchdog started: degraded after {}s, connection lost after {}s",
        liveness.degraded_after.as_secs(),
        liveness.lost_after.as_secs(),
    );

    let mut check_tick = interval(Duration::from_secs(5));
    let mut heartbeat_tick = interval(Duration::from_secs(60));
    let mut current_status = ConnectionStatus::Connecting;

    let pulsar_status = if test_mode {
        ConnectionStatus::Disconnected
    } else {
        ConnectionStatus::Connected
    };

    // Allow initial connection time before first evaluation
    tokio::time::sleep(Duration::from_secs(2)).await;

    loop {
        tokio::select! {
            // Check status every 5 seconds
            _ = check_tick.tick() => {
                let elapsed = last_message_time.read().await.elapsed();
                let transport = *transport_status.borrow();

                let new_status = match liveness.resolve(transport, elapsed) {
                    Liveness::Connecting => ConnectionStatus::Connecting,
                    Liveness::Healthy => ConnectionStatus::Connected,
                    Liveness::Degraded => ConnectionStatus::Degraded,
                    Liveness::Lost => ConnectionStatus::ConnectionLost,
                };

                // Emit only on transition
                if new_status != current_status {
                    info!(
                        "Socket status: {:?} -> {:?} (no message for {:.0}s)",
                        current_status, new_status, elapsed.as_secs_f64()
                    );

                    let event_status = match &new_status {
                        ConnectionStatus::Connected => StatusEventStatus::Connected,
                        ConnectionStatus::Degraded => StatusEventStatus::Degraded,
                        ConnectionStatus::ConnectionLost => StatusEventStatus::ConnectionLost,
                        _ => StatusEventStatus::Disconnected,
                    };
                    recorder
                        .record(
                            StatusEvent::now(StatusEventType::Socket, event_status)
                                .with_detail(format!(
                                    "no message for {:.0}s",
                                    elapsed.as_secs_f64()
                                )),
                        )
                        .await;

                    current_status = new_status.clone();

                    let status = StatusResponse {
                        is_running: true,
                        socket_status: new_status,
                        pulsar_status: pulsar_status.clone(),
                    };
                    if let Ok(mut guard) = connection_status.lock() {
                        *guard = status.clone();
                    }
                    if app.emit("adsb:status", &status).is_err() {
                        break;
                    }
                }
            }
            // Heartbeat: emit current status every 60 seconds
            _ = heartbeat_tick.tick() => {
                let elapsed = last_message_time.read().await.elapsed();
                info!(
                    "Socket heartbeat: {:?} (last message {:.0}s ago)",
                    current_status, elapsed.as_secs_f64()
                );
                let status = StatusResponse {
                    is_running: true,
                    socket_status: current_status.clone(),
                    pulsar_status: pulsar_status.clone(),
                };
                if let Ok(mut guard) = connection_status.lock() {
                    *guard = status.clone();
                }
                if app.emit("adsb:status", &status).is_err() {
                    break;
                }
            }
            // Client task exited: alive_tx dropped, stop watchdog
            _ = alive_rx.changed() => { break; }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The TS `MetricsSnapshot` reads the three rate counters at the top level
    /// of the `adsb:metrics` payload, beside the flattened base counters.
    #[test]
    fn desktop_metrics_serializes_the_three_rate_counters() {
        let m = DesktopMetrics {
            base: adsb_pulsar_client::Metrics::new().snapshot(),
            lines_received: 30,
            messages_parsed: 20,
            positions_parsed: 10,
            ingest: Default::default(),
            last_emit_payload_bytes: 0,
        };
        let json = serde_json::to_value(&m).unwrap();
        assert_eq!(json["lines_received"], 30);
        assert_eq!(json["messages_parsed"], 20);
        assert_eq!(json["positions_parsed"], 10);
        assert!(json.get("messages_sent").is_some(), "base stays flattened");
    }

    /// Load-test numbers ride the same 1 s event, flat like the rest, so the
    /// perf overlay reads them beside the rates.
    #[test]
    fn desktop_metrics_carries_flush_stats_and_payload_size() {
        let m = DesktopMetrics {
            base: adsb_pulsar_client::Metrics::new().snapshot(),
            lines_received: 0,
            messages_parsed: 0,
            positions_parsed: 0,
            ingest: adsb_data_engine::ingest::IngestStatsSnapshot {
                lines_lagged_total: 7,
                flushes_total: 3,
                last_batch_size: 2000,
                last_persist_ms: 120.5,
                last_raw_persist_ms: 40.0,
                last_sink_ms: 9.25,
                last_queue_wait_ms: 0.5,
                max_flush_ms: 300.0,
                max_persist_ms: 140.0,
            },
            last_emit_payload_bytes: 700_000,
        };
        let json = serde_json::to_value(&m).unwrap();
        assert_eq!(json["lines_lagged_total"], 7);
        assert_eq!(json["last_batch_size"], 2000);
        assert_eq!(json["last_persist_ms"], 120.5);
        assert_eq!(json["last_raw_persist_ms"], 40.0);
        assert_eq!(json["last_sink_ms"], 9.25);
        assert_eq!(json["max_flush_ms"], 300.0);
        assert_eq!(json["max_persist_ms"], 140.0);
        assert_eq!(json["last_queue_wait_ms"], 0.5);
        assert_eq!(json["last_emit_payload_bytes"], 700_000);
    }
}
