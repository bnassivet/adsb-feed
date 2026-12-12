//! Tauri commands for the ADS-B desktop app.
//!
//! These commands are invoked from the Next.js frontend via `invoke()`.

use crate::bridge;
use crate::state::{
    AppState, ConnectionStatus, RecordingState, StatusResponse, StorageAvailability,
};
use crate::storage_mode::StorageMode;
use adsb_data_engine::{
    AircraftSummary, BboxQuery, CreateEventOfInterest, CreateScenario, CreateScenarioTrack,
    DetectionRangeQuery, DetectionRangeSector, EventOfInterest, EventOfInterestQuery,
    FlightSummary, FlightSummaryQuery, HourlyHeatmapCell, HourlyHeatmapQuery, ImportPreview,
    ImportResult, MessageTypeBucket, PositionRecord, RateStats, RateStatsQuery, RawMessageQuery,
    RawSbsRecord, Scenario, ScenarioTrack, ScenarioWithTracks, ShareInfo, ShareStatus, StatusEvent,
    StatusEventQuery, StatusEventStatus, StatusEventType, StorageHandle, StorageStats,
    TimeDistributionBucket, TimeDistributionQuery, TrajectoryQuery, UpdateEventOfInterest,
    UpdateScenario, UpdateScenarioTrack,
};
use adsb_opensky_server::api_client::ApiClient as OsClient;
use adsb_pulsar_client::Config;
use adsb_weather_server::WeatherSnapshot;
use adsb_weather_server::api_client::ApiClient;
use tauri_plugin_store::StoreExt;

use crate::weather::{WeatherAvailability, WeatherServiceView};

use crate::bridge::DesktopMetrics;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use tauri::{Emitter, Manager, State, ipc::Response};
use tracing::info;

/// Starts the ADS-B feed client with the current configuration.
#[tauri::command]
pub async fn start_feed(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    // Check if already running. If a handle exists but all its tasks have already
    // finished (e.g. the client crashed with a fatal error), treat it as a stale
    // handle and clean it up so the feed can be restarted.
    {
        let handle = state.feed_handle.lock().map_err(|e| e.to_string())?;
        if let Some(ref h) = *handle {
            let all_done = h.task_handles.iter().all(|t| t.is_finished());
            if !all_done {
                return Err("Feed is already running".to_string());
            }
            // else: stale handle — fall through to clean it up below
        }
    }
    // Remove stale handle (no-op if None)
    {
        let mut handle = state.feed_handle.lock().map_err(|e| e.to_string())?;
        handle.take();
    }

    let config = { state.config.lock().map_err(|e| e.to_string())?.clone() };

    let recorder = bridge::StatusEventRecorder::new(Arc::clone(&state.storage));
    let feed_handle = bridge::start_feed(
        app,
        config,
        Arc::clone(&state.storage),
        state.record_positions.clone(),
        state.record_raw.clone(),
        Arc::clone(&state.raw_watch),
        recorder,
        Arc::clone(&state.connection_status),
        Arc::clone(&state.weather),
        Arc::clone(&state.weather_service),
        Arc::clone(&state.receiver_weather),
        state.opensky.clone(),
        Arc::clone(&state.ais),
        // Cloned out of the mutex rather than held across the call: the mode is
        // a small value and start_feed does real work.
        state
            .storage_mode
            .lock()
            .map(|m| m.clone())
            .unwrap_or_default(),
    )?;

    // Record feed started event (non-fatal)
    {
        let guard = state.storage.read().await;
        if let Some(ref s) = *guard {
            let _ = s
                .insert_status_event(StatusEvent::now(
                    StatusEventType::Feed,
                    StatusEventStatus::Started,
                ))
                .await;
        }
    }

    // Note: connection_status is now updated by the bridge tasks (client_task sets
    // Connecting on start, watchdog syncs on every status transition, client_task
    // sets Disconnected on stop). No manual update needed here.

    // Store the handle
    {
        let mut handle = state.feed_handle.lock().map_err(|e| e.to_string())?;
        *handle = Some(feed_handle);
    }

    Ok(())
}

/// Stops the running ADS-B feed client.
#[tauri::command]
pub async fn stop_feed(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let feed_handle = {
        let mut handle = state.feed_handle.lock().map_err(|e| e.to_string())?;
        handle.take()
    };

    if let Some(handle) = feed_handle {
        // Signal the client to shut down gracefully
        (handle.shutdown_fn)();

        // Abort all background tasks immediately. This is safe because stop_feed
        // emits the final status event itself (below), so we don't need to wait
        // for client_task to emit it. The alive signal in bridge.rs would also
        // cascade to watchdog/metrics, but abort() gives immediate cleanup.
        for task in handle.task_handles {
            task.abort();
        }
    }

    // Build the final "stopped" status
    let status = StatusResponse {
        is_running: false,
        socket_status: ConnectionStatus::Disconnected,
        pulsar_status: ConnectionStatus::Disconnected,
    };

    // Update in-memory state
    {
        let mut connection_status = state.connection_status.lock().map_err(|e| e.to_string())?;
        *connection_status = status.clone();
    }

    // Emit event directly so the frontend updates immediately, even though
    // the aborted client_task never reached its own adsb:status emission.
    let _ = app.emit("adsb:status", &status);

    // Record feed stopped event (non-fatal)
    {
        let guard = state.storage.read().await;
        if let Some(ref s) = *guard {
            let _ = s
                .insert_status_event(StatusEvent::now(
                    StatusEventType::Feed,
                    StatusEventStatus::Stopped,
                ))
                .await;
        }
    }

    Ok(())
}

/// Returns the current connection status.
#[tauri::command]
pub fn get_status(state: State<'_, AppState>) -> Result<StatusResponse, String> {
    let status = state.connection_status.lock().map_err(|e| e.to_string())?;
    Ok(status.clone())
}

/// The last good weather snapshot, for a UI that mounts after it arrived.
///
/// Snapshots are pushed as `adsb:weather` events, but a retained grid can land
/// before the map has subscribed, and is otherwise not seen again until the
/// next hourly fetch.
/// List the weather snapshots on disk, newest first, **without** payloads.
///
/// Distinct from [`get_weather_snapshot`], which answers "what is the weather
/// *now*" from the live MQTT relay. This one answers "what weather do we have
/// *recorded*" — in remote mode, from the daemon's table through the view.
///
/// Metadata only: a snapshot is ~16 KB, so listing a day of them whole would be
/// several hundred KB a caller almost never wants.
#[tauri::command]
pub async fn get_weather_history(
    query: adsb_data_engine::WeatherSnapshotQuery,
    state: State<'_, AppState>,
) -> Result<Vec<adsb_data_engine::WeatherSnapshotMeta>, String> {
    adsb_data_server::tool_service::get_weather_snapshots(&state.storage, query).await
}

/// One recorded snapshot, with its payload verbatim.
///
/// `None` for a model hour that was never recorded — absent is not an error,
/// and the caller must be able to tell it apart from unavailable storage.
///
/// Called fully qualified: a `use` of the service function would collide with
/// [`get_weather_snapshot`] above.
#[tauri::command]
pub async fn get_weather_at(
    key: adsb_data_engine::WeatherSnapshotKey,
    state: State<'_, AppState>,
) -> Result<Option<adsb_data_engine::WeatherSnapshotRecord>, String> {
    adsb_data_server::tool_service::get_weather_snapshot(&state.storage, key).await
}

#[tauri::command]
pub fn get_weather_snapshot(state: State<'_, AppState>) -> Result<Option<WeatherSnapshot>, String> {
    let held = state.weather.read().map_err(|e| e.to_string())?;
    Ok(held.clone())
}

/// Whether the weather layer can have data, and if not, why.
#[tauri::command]
pub fn get_weather_availability(state: State<'_, AppState>) -> Result<WeatherAvailability, String> {
    let source_kind = state.config.lock().map_err(|e| e.to_string())?.source_kind;
    let has_snapshot = state.weather.read().map_err(|e| e.to_string())?.is_some();
    Ok(crate::weather::availability(source_kind, has_snapshot))
}

/// What the weather service last reported over MQTT: its status, and whether
/// it is online. The query side -- the "Fetch weather" switch reads this.
/// Every receiver's latest grid, by receiver id. Pushed as
/// `adsb:weather-receiver` events; this answers a late-mounting UI.
#[tauri::command]
pub fn get_receiver_weather_snapshots(
    state: State<'_, AppState>,
) -> Result<std::collections::BTreeMap<String, WeatherSnapshot>, String> {
    let held = state.receiver_weather.read().map_err(|e| e.to_string())?;
    Ok(held.clone())
}

#[tauri::command]
pub fn get_weather_service(state: State<'_, AppState>) -> Result<WeatherServiceView, String> {
    let view = state.weather_service.read().map_err(|e| e.to_string())?;
    Ok(view.clone())
}

/// Asks the weather service to enable or disable fetching: the command side.
///
/// Resolves once the service has accepted and persisted the setting. It
/// deliberately changes nothing the desktop shows: the service reports the
/// outcome on its status topic, and that is the only thing the UI reads.
#[tauri::command]
pub async fn set_weather_service_enabled(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let url = {
        let config = state.config.lock().map_err(|e| e.to_string())?;
        crate::weather::weather_api_url(&config)
    };
    let client = ApiClient::new(url).map_err(|e| e.to_string())?;
    client
        .set_enabled(enabled)
        .await
        .map_err(|e| e.to_string())?;
    info!("Weather service accepted enabled={enabled}");
    Ok(())
}

// --- OpenSky gap filler --------------------------------------------------
//
// The service holds the OpenSky credentials; the desktop only tells it what to
// watch and reads what it publishes. Every call goes through Rust, so the
// webview never needs the service in its CSP.

fn opensky_client(state: &State<'_, AppState>) -> Result<(OsClient, String), String> {
    let config = state.config.lock().map_err(|e| e.to_string())?;
    let client =
        OsClient::new(crate::opensky::opensky_api_url(&config)).map_err(|e| e.to_string())?;
    Ok((client, crate::opensky::watch_client_id(&config)))
}

/// What the OpenSky service last reported over MQTT (status, availability).
#[tauri::command]
pub fn get_opensky_service(
    state: State<'_, AppState>,
) -> Result<crate::opensky::OpenSkyServiceView, String> {
    Ok(state
        .opensky
        .service
        .read()
        .map_err(|e| e.to_string())?
        .clone())
}

/// The last OpenSky poll, for a UI that mounts between two polls.
#[tauri::command]
pub fn get_opensky_states(
    state: State<'_, AppState>,
) -> Result<Option<adsb_opensky_server::states::StatesMessage>, String> {
    Ok(state
        .opensky
        .states
        .read()
        .map_err(|e| e.to_string())?
        .clone())
}

/// Sets and renews this desktop's watch list. The UI calls it on every change
/// and every 20 s; the service drops a list not renewed within its lease.
#[tauri::command]
pub async fn set_opensky_watch(
    icao24: Vec<String>,
    areas: Vec<adsb_opensky_server::api::Area>,
    state: State<'_, AppState>,
) -> Result<adsb_opensky_server::api::WatchAccepted, String> {
    let (client, id) = opensky_client(&state)?;
    client
        .put_watch(&id, &crate::opensky::watch_request(icao24, areas))
        .await
        .map_err(|e| e.to_string())
}

/// Drops this desktop's watch list at once (the layer switched off).
#[tauri::command]
pub async fn clear_opensky_watch(state: State<'_, AppState>) -> Result<(), String> {
    let (client, id) = opensky_client(&state)?;
    client.delete_watch(&id).await.map_err(|e| e.to_string())
}

/// Pauses or resumes the service's polling. The outcome shows on the status.
#[tauri::command]
pub async fn set_opensky_enabled(enabled: bool, state: State<'_, AppState>) -> Result<(), String> {
    let (client, _) = opensky_client(&state)?;
    client
        .set_enabled(enabled)
        .await
        .map_err(|e| e.to_string())?;
    info!("OpenSky service accepted enabled={enabled}");
    Ok(())
}

/// Credits spent per hour over the last 24 h, for the Analytics panel.
#[tauri::command]
pub async fn get_opensky_credits(
    state: State<'_, AppState>,
) -> Result<adsb_opensky_server::api::CreditsReport, String> {
    let (client, _) = opensky_client(&state)?;
    client.credits().await.map_err(|e| e.to_string())
}

/// An aircraft's track from OpenSky: its live flight for `time = None`
/// (4 credits), or the flight it was on at `time` (epoch seconds, last 30
/// days). A past flight already stored -- by this desktop or the data server
/// -- is served from storage at no cost. `track: None` when OpenSky has no
/// such flight.
#[tauri::command]
pub async fn get_opensky_track(
    icao24: String,
    time: Option<i64>,
    state: State<'_, AppState>,
) -> Result<crate::opensky::TrackReply, String> {
    let stored = match time {
        Some(t) => adsb_data_server::opensky::find_stored_track(&state.storage, &icao24, t).await,
        None => Ok(None),
    };
    if let Err(e) = &stored {
        tracing::debug!("OpenSky track cache unavailable ({e}); asking OpenSky");
    }
    let (client, _) = opensky_client(&state)?;
    crate::opensky::cache_first(time, stored, || async {
        client.track(&icao24, time).await.map_err(|e| e.to_string())
    })
    .await
}

/// The stack this instance was launched for, or `None` for the unnamed one.
///
/// Exists because the UI cannot otherwise know: the badge used to derive the
/// stage from `source_id`, which comes from the app's own settings store -- and
/// a freshly-scoped stack starts with an empty store, so it fell back to the
/// default id and showed nothing. `ADSB_STACK` is the value `make up-desktop
/// STACK=<name>` actually sets.
#[tauri::command]
pub fn get_stack() -> Option<String> {
    crate::stack_from_env()
}

/// Where the webview keeps the map tile cache's IndexedDB database on disk.
///
/// Display only (Settings → Map Tile Cache): the page can name its database
/// but not find it. Read-only, and `path` is `None` until the first tile is
/// stored. See `webview_storage` for how the engine directories are searched.
#[tauri::command]
pub async fn locate_tile_cache(
    app: tauri::AppHandle,
    db_name: String,
) -> Result<crate::webview_storage::DatabaseLocation, String> {
    let path = app.path();
    let exe = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()));
    let roots = crate::webview_storage::candidate_roots(
        &app.config().identifier,
        exe.as_deref(),
        path.home_dir().ok().as_deref(),
        path.app_data_dir().ok().as_deref(),
        path.app_local_data_dir().ok().as_deref(),
    );
    tokio::task::spawn_blocking(move || crate::webview_storage::locate(&roots, &db_name))
        .await
        .map_err(|e| e.to_string())?
}

/// Appends one perf-overlay sample to this stack's `perf.jsonl` (load tests;
/// `make load-report` reads it). Returns the file it wrote, for the overlay.
#[tauri::command]
pub async fn record_perf_sample(
    app: tauri::AppHandle,
    sample: serde_json::Value,
) -> Result<String, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let dir = crate::stack_data_dir(&app_data, crate::stack_from_env().as_deref());
    let env = std::env::var(crate::perf_log::PERF_LOG_ENV).ok();
    let path = crate::perf_log::perf_log_path(env.as_deref(), &dir);
    let shown = path.display().to_string();
    tokio::task::spawn_blocking(move || crate::perf_log::append_sample(&path, &sample))
        .await
        .map_err(|e| e.to_string())??;
    Ok(shown)
}

/// Returns the current metrics snapshot, including bridge-level counters
/// (`lines_received`, `messages_parsed`, `positions_parsed`) that the TS `MetricsSnapshot` type expects to be present.
#[tauri::command]
pub fn get_metrics(state: State<'_, AppState>) -> Result<DesktopMetrics, String> {
    let handle = state.feed_handle.lock().map_err(|e| e.to_string())?;
    match handle.as_ref() {
        Some(h) => Ok(DesktopMetrics {
            base: h.metrics.snapshot(),
            lines_received: h.lines_received.load(Ordering::Relaxed),
            messages_parsed: h.messages_parsed.load(Ordering::Relaxed),
            positions_parsed: h.positions_parsed.load(Ordering::Relaxed),
            // Flush stats and payload size are per-second window values: they
            // arrive on the adsb:metrics event, not through this poll.
            ingest: Default::default(),
            last_emit_payload_bytes: 0,
        }),
        None => Ok(DesktopMetrics {
            base: adsb_pulsar_client::Metrics::new().snapshot(),
            lines_received: 0,
            messages_parsed: 0,
            positions_parsed: 0,
            ingest: Default::default(),
            last_emit_payload_bytes: 0,
        }),
    }
}

/// Returns the current configuration.
#[tauri::command]
pub fn get_config(state: State<'_, AppState>) -> Result<Config, String> {
    let config = state.config.lock().map_err(|e| e.to_string())?;
    Ok(config.clone())
}

/// Saves a new configuration.
/// Persists to the Tauri store for restoration on next launch.
/// Safe to call while the feed is running — `start_feed` clones the config
/// at startup, so changes take effect on the next restart.
#[tauri::command]
pub fn save_config(
    app: tauri::AppHandle,
    config: Config,
    state: State<'_, AppState>,
) -> Result<(), String> {
    // Validate
    config.validate().map_err(|e| e.to_string())?;

    // Persist to disk
    crate::persist_config(&app, &config)?;

    // Update in-memory state
    let mut current = state.config.lock().map_err(|e| e.to_string())?;
    *current = config;

    Ok(())
}

/// Validates configuration without saving.
#[tauri::command]
pub fn validate_config(config: Config) -> Result<(), String> {
    config.validate().map_err(|e| e.to_string())
}

// --- Historical query commands ---

/// Query positions within a bounding box and optional time window.
#[tauri::command]
pub async fn query_bbox(
    query: BboxQuery,
    state: State<'_, AppState>,
) -> Result<Vec<PositionRecord>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage.query_bbox(query).await.map_err(|e| e.to_string())
}

/// Query positions in a bounding box as Arrow IPC bytes.
///
/// Returns raw binary via `tauri::ipc::Response` — bypasses JSON serialization
/// of `Vec<u8>` (which would encode each byte as a JSON number, ~3x size amplification).
/// The frontend receives an `ArrayBuffer` directly.
#[tauri::command]
pub async fn query_bbox_arrow(
    query: BboxQuery,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    let bytes = storage
        .query_bbox_arrow(query)
        .await
        .map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

/// Get trajectory for a single aircraft.
#[tauri::command]
pub async fn get_trajectory(
    query: TrajectoryQuery,
    state: State<'_, AppState>,
) -> Result<Vec<PositionRecord>, String> {
    adsb_data_server::tool_service::get_trajectory(&state.storage, query).await
}

/// Get trajectories for multiple flights in a single batch, returned as Arrow IPC.
///
/// Acquires the DuckDB Mutex once for all queries (vs N times for N separate calls),
/// and returns binary Arrow IPC instead of JSON — ~4x smaller on the wire, ~5x faster
/// to parse in the browser via `apache-arrow`'s `tableFromIPC()`.
///
/// Each query is paired with a `flight_id` string so the frontend can partition rows.
/// Returns raw binary via `tauri::ipc::Response` — the frontend receives an `ArrayBuffer`.
#[tauri::command]
pub async fn get_trajectories_batch_arrow(
    queries: Vec<(TrajectoryQuery, String)>,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    let bytes = storage
        .get_trajectories_batch_arrow(queries)
        .await
        .map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

/// Fetch ALL trajectories in a single query (joins positions with flights table).
/// Much faster than per-flight batch when loading all flights.
/// Returns raw binary via `tauri::ipc::Response` — the frontend receives an `ArrayBuffer`.
#[tauri::command]
pub async fn get_all_trajectories_arrow(
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    let bytes = storage
        .get_all_trajectories_arrow(start_ms, end_ms)
        .await
        .map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

/// Get summary of distinct aircraft in a time window.
#[tauri::command]
pub async fn get_aircraft_summary(
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    state: State<'_, AppState>,
) -> Result<Vec<AircraftSummary>, String> {
    adsb_data_server::tool_service::get_aircraft_summary(&state.storage, start_ms, end_ms).await
}

/// The aircraft summary as Arrow IPC bytes; the frontend receives an `ArrayBuffer`.
/// One row per aircraft in the window, with no cap.
#[tauri::command]
pub async fn get_aircraft_summary_arrow(
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    let bytes = storage
        .get_aircraft_summary_arrow(start_ms, end_ms)
        .await
        .map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

/// Get flight-segmented summaries for a time window.
#[tauri::command]
pub async fn get_flight_summary(
    query: FlightSummaryQuery,
    state: State<'_, AppState>,
) -> Result<Vec<FlightSummary>, String> {
    adsb_data_server::tool_service::get_flight_summary(&state.storage, query).await
}

/// Get flight-segmented summaries as Arrow IPC bytes.
///
/// Returns raw binary via `tauri::ipc::Response` — the frontend receives an `ArrayBuffer`.
#[tauri::command]
pub async fn get_flight_summary_arrow(
    query: FlightSummaryQuery,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    let bytes = storage
        .get_flight_summary_arrow(query)
        .await
        .map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

/// Get time distribution histogram for a time range.
#[tauri::command]
pub async fn get_time_distribution(
    query: TimeDistributionQuery,
    state: State<'_, AppState>,
) -> Result<Vec<TimeDistributionBucket>, String> {
    adsb_data_server::tool_service::get_time_distribution(&state.storage, query).await
}

/// Get message-rate statistics for one stored stream over a time range.
///
/// Silence counts as an outage from the same point the connection indicator
/// says "connection lost", unless the caller sets its own threshold.
#[tauri::command]
pub async fn get_rate_stats(
    query: RateStatsQuery,
    state: State<'_, AppState>,
) -> Result<RateStats, String> {
    let query = {
        let config = state.config.lock().map_err(|e| e.to_string())?;
        with_connection_lost_gap(query, &config)
    };
    adsb_data_server::tool_service::get_rate_stats(&state.storage, query).await
}

/// Fills the query's outage threshold with the connection monitor's
/// "connection lost" time (`LivenessPolicy::lost_after`) for the configured
/// source: `read_timeout + 30 s` for a socket, `3 x heartbeat` for MQTT.
pub(crate) fn with_connection_lost_gap(
    mut query: RateStatsQuery,
    config: &Config,
) -> RateStatsQuery {
    if query.offline_gap_ms.is_none() {
        let lost = config.liveness_policy().lost_after;
        query.offline_gap_ms = Some(i64::try_from(lost.as_millis()).unwrap_or(i64::MAX));
    }
    query
}

/// Get raw-message counts per (time bucket, SBS-1 transmission type).
#[tauri::command]
pub async fn get_message_type_distribution(
    query: TimeDistributionQuery,
    state: State<'_, AppState>,
) -> Result<Vec<MessageTypeBucket>, String> {
    adsb_data_server::tool_service::get_message_type_distribution(&state.storage, query).await
}

/// Get storage statistics (row count, time range, estimated size).
#[tauri::command]
pub async fn get_storage_stats(state: State<'_, AppState>) -> Result<StorageStats, String> {
    adsb_data_server::tool_service::get_storage_stats(&state.storage).await
}

/// Get detection range by 10° azimuth sectors.
#[tauri::command]
pub async fn get_detection_range(
    query: DetectionRangeQuery,
    state: State<'_, AppState>,
) -> Result<Vec<DetectionRangeSector>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .get_detection_range(query)
        .await
        .map_err(|e| e.to_string())
}

/// Every receiver the database knows, with its current location.
#[tauri::command]
pub async fn list_receivers(
    state: State<'_, AppState>,
) -> Result<Vec<adsb_data_engine::ReceiverSummary>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage.list_receivers().await.map_err(|e| e.to_string())
}

/// One receiver's location history, oldest first.
#[tauri::command]
pub async fn get_receiver_locations(
    source_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<adsb_data_engine::LocationPeriod>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .receiver_locations(source_id)
        .await
        .map_err(|e| e.to_string())
}

/// Applies an edit from the location-history editor. Returns the new
/// history, or `None` when the edit changed nothing. In remote mode it is
/// written on the daemon.
#[tauri::command]
pub async fn apply_receiver_change(
    source_id: String,
    change: adsb_data_engine::LocationChange,
    note: Option<String>,
    state: State<'_, AppState>,
) -> Result<Option<Vec<adsb_data_engine::LocationPeriod>>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    let stamp = adsb_data_engine::ChangeStamp {
        origin: adsb_data_engine::LocationOrigin::Desktop,
        recorded_at_ms: chrono::Utc::now().timestamp_millis(),
        note: note.filter(|n| !n.trim().is_empty()),
    };
    storage
        .apply_receiver_change(source_id, change, stamp)
        .await
        .map_err(|e| e.to_string())
}

/// Positions quarantined as decode glitches, newest first.
#[tauri::command]
pub async fn get_rejected_positions(
    query: adsb_data_engine::RejectedPositionQuery,
    state: State<'_, AppState>,
) -> Result<adsb_data_engine::RejectedPositionPage, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .get_rejected_positions(query)
        .await
        .map_err(|e| e.to_string())
}

/// Get hourly activity heatmap grouped by (day, hour).
#[tauri::command]
pub async fn get_hourly_heatmap(
    query: HourlyHeatmapQuery,
    state: State<'_, AppState>,
) -> Result<Vec<HourlyHeatmapCell>, String> {
    adsb_data_server::tool_service::get_hourly_heatmap(&state.storage, query).await
}

/// What a time range holds, counted only: the DB History Browse step.
#[tauri::command]
pub async fn get_range_preview(
    start_ms: i64,
    end_ms: i64,
    state: State<'_, AppState>,
) -> Result<adsb_data_engine::RangePreview, String> {
    adsb_data_server::tool_service::get_range_preview(&state.storage, start_ms, end_ms).await
}

/// Count raw messages in an optional time range.
#[tauri::command]
pub async fn get_raw_message_count(
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .get_raw_message_count(start_ms, end_ms)
        .await
        .map_err(|e| e.to_string())
}

/// Count stored OpenSky state vectors in an optional time range (epoch ms).
#[tauri::command]
pub async fn get_opensky_state_count(
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .get_opensky_state_count(start_ms, end_ms)
        .await
        .map_err(|e| e.to_string())
}

/// One aircraft's stored OpenSky states whose position time is in
/// `[start_ms, end_ms]`, oldest first: the details panel's Messages table.
#[tauri::command]
pub async fn get_opensky_aircraft_states(
    icao24: String,
    start_ms: i64,
    end_ms: i64,
    state: State<'_, AppState>,
) -> Result<Vec<adsb_data_engine::OpenSkyStateRow>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    // Stored by position time in seconds: widen to whole seconds.
    storage
        .query_opensky_states(
            icao24,
            start_ms.div_euclid(1000),
            end_ms.div_euclid(1000) + 1,
        )
        .await
        .map_err(|e| e.to_string())
}

/// Every aircraft's stored OpenSky states in a time range (epoch ms), grouped
/// by icao24 and oldest first, as Arrow IPC bytes: up to 500,000 rows by
/// default, so the frontend receives an `ArrayBuffer` rather than JSON. What
/// track history and DB History load when they include OpenSky.
#[tauri::command]
pub async fn query_opensky_history_arrow(
    start_ms: i64,
    end_ms: i64,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    let bytes = storage
        .query_opensky_states_range_arrow(start_ms, end_ms, limit.unwrap_or(500_000))
        .await
        .map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

/// Every stored OpenSky flight (fetched from `/tracks`, the gap filler's
/// backfills) that overlaps a time range (epoch ms), up to 5,000 by default.
/// Track history and DB History merge their waypoints with the states.
#[tauri::command]
pub async fn query_opensky_tracks_history(
    start_ms: i64,
    end_ms: i64,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> Result<Vec<adsb_data_engine::types::OpenSkyTrackRecord>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .query_opensky_tracks_range(start_ms, end_ms, limit.unwrap_or(5_000))
        .await
        .map_err(|e| e.to_string())
}

/// Every ship in the live picture, for a Live AIS tab that mounts between
/// two `adsb:ais` batches.
#[tauri::command]
pub fn get_ais_vessels(state: State<'_, AppState>) -> Result<Vec<crate::ais::VesselView>, String> {
    Ok(state.ais.read().map_err(|e| e.to_string())?.all())
}

/// Every base station and aid to navigation in the live picture.
#[tauri::command]
pub fn get_ais_stations(
    state: State<'_, AppState>,
) -> Result<Vec<crate::ais::StationView>, String> {
    Ok(state.ais.read().map_err(|e| e.to_string())?.all_stations())
}

/// The last text, binary and link-management messages, oldest first.
#[tauri::command]
pub fn get_ais_messages(
    state: State<'_, AppState>,
) -> Result<Vec<crate::ais::AisMessageView>, String> {
    Ok(state.ais.read().map_err(|e| e.to_string())?.messages())
}

/// Messages received per type since start, filtered and rejected counts.
#[tauri::command]
pub fn get_ais_stats(state: State<'_, AppState>) -> Result<crate::ais::AisStats, String> {
    Ok(state.ais.read().map_err(|e| e.to_string())?.stats())
}

/// Recorded stations heard in a time range (epoch ms).
#[tauri::command]
pub async fn query_ais_stations_history(
    start_ms: i64,
    end_ms: i64,
    state: State<'_, AppState>,
) -> Result<Vec<adsb_data_engine::AisStationRow>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .query_ais_stations(start_ms, end_ms)
        .await
        .map_err(|e| e.to_string())
}

/// Recorded AIS messages in a time range (epoch ms), newest first,
/// optionally of some types only.
#[tauri::command]
pub async fn query_ais_messages_history(
    start_ms: i64,
    end_ms: i64,
    types: Option<Vec<u8>>,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> Result<Vec<adsb_data_engine::AisMessageRow>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .query_ais_messages(start_ms, end_ms, types, limit.unwrap_or(5_000))
        .await
        .map_err(|e| e.to_string())
}

/// Recorded ship positions in a time range (epoch ms), grouped by MMSI and
/// oldest first, optionally of one vessel. The Analysis AIS tab's tracks.
#[tauri::command]
pub async fn query_ais_tracks_history(
    start_ms: i64,
    end_ms: i64,
    mmsi: Option<i64>,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> Result<Vec<adsb_data_engine::AisPositionRow>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .query_ais_tracks(start_ms, end_ms, mmsi, limit.unwrap_or(200_000))
        .await
        .map_err(|e| e.to_string())
}

/// Vessels seen in a time range (epoch ms), with their static data.
#[tauri::command]
pub async fn query_ais_vessels_history(
    start_ms: i64,
    end_ms: i64,
    state: State<'_, AppState>,
) -> Result<Vec<adsb_data_engine::AisVesselRow>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .query_ais_vessels(start_ms, end_ms)
        .await
        .map_err(|e| e.to_string())
}

/// Query raw SBS messages by hex_ident and time range.
#[tauri::command]
pub async fn get_raw_messages(
    query: RawMessageQuery,
    state: State<'_, AppState>,
) -> Result<Vec<RawSbsRecord>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .query_raw_messages(query)
        .await
        .map_err(|e| e.to_string())
}

/// Get raw SBS messages as Arrow IPC bytes.
///
/// Returns raw binary via `tauri::ipc::Response` — the frontend receives an `ArrayBuffer`.
#[tauri::command]
pub async fn get_raw_messages_arrow(
    query: RawMessageQuery,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    let bytes = storage
        .query_raw_messages_arrow(query)
        .await
        .map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

// --- Recording state commands ---

/// Returns the current recording state (which streams are being persisted to DuckDB).
#[tauri::command]
pub fn get_recording_state(state: State<'_, AppState>) -> Result<RecordingState, String> {
    Ok(RecordingState {
        record_positions: state.record_positions.load(Ordering::Relaxed),
        record_raw: state.record_raw.load(Ordering::Relaxed),
    })
}

/// Sets the recording state and emits an event to notify the frontend.
#[tauri::command]
pub fn set_recording_state(
    app: tauri::AppHandle,
    recording: RecordingState,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .record_positions
        .store(recording.record_positions, Ordering::Relaxed);
    state
        .record_raw
        .store(recording.record_raw, Ordering::Relaxed);
    let _ = app.emit("adsb:recording-state", &recording);
    Ok(())
}

/// Chooses the aircraft whose raw SBS-1 lines are streamed to the webview as
/// `adsb:raw-messages` (the details panel's Messages table); `None` stops it.
/// Takes effect on the next flush of a running feed, and is kept for the next
/// start.
#[tauri::command]
pub fn set_raw_watch(hex_ident: Option<String>, state: State<'_, AppState>) -> Result<(), String> {
    let mut watch = state.raw_watch.write().map_err(|e| e.to_string())?;
    *watch = hex_ident.filter(|h| !h.is_empty());
    Ok(())
}

/// Queries status events for the audit timeline.
#[tauri::command]
pub async fn get_status_timeline(
    query: StatusEventQuery,
    state: State<'_, AppState>,
) -> Result<Vec<StatusEvent>, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .query_status_events(query)
        .await
        .map_err(|e| e.to_string())
}

// --- Storage management commands ---

/// Returns the current storage availability status.
#[tauri::command]
pub async fn get_storage_status(state: State<'_, AppState>) -> Result<StorageAvailability, String> {
    let guard = state.storage.read().await;
    if guard.is_some() {
        Ok(StorageAvailability::Available)
    } else if state.storage_config.lock().unwrap().is_some() {
        // Config exists but handle is None → was released
        Ok(StorageAvailability::Released)
    } else {
        Ok(StorageAvailability::Unavailable)
    }
}

/// Release the DuckDB connection so external tools can access the file.
///
/// Flushes the WAL via CHECKPOINT, then drops the connection handle.
/// Recording silently stops (batches are dropped). Queries return
/// "Storage not available" until reclaimed.
#[tauri::command]
pub async fn release_storage(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let mut guard = state.storage.write().await;
    // Under the write lock, so no session can start on the old database.
    shutdown_workbook(&app, &state, "storage released").await;
    if let Some(ref storage) = *guard {
        // Record release event before dropping connection
        let _ = storage
            .insert_status_event(StatusEvent::now(
                StatusEventType::Storage,
                StatusEventStatus::Released,
            ))
            .await;
        storage
            .checkpoint()
            .await
            .map_err(|e| format!("Checkpoint failed: {e}"))?;
        info!("Storage released — DuckDB connection dropped");
    }
    *guard = None;

    let status = StorageAvailability::Released;
    let _ = app.emit("adsb:storage-status", &status);
    Ok(())
}

/// Reclaim the DuckDB connection after a release.
///
/// Reopens the database from the stored config. Fails if no config
/// was stored (storage was never available) or if the file can't be opened.
#[tauri::command]
pub async fn reclaim_storage(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let config = state
        .storage_config
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "No storage config available — storage was never initialized".to_string())?;

    let handle =
        StorageHandle::open(config).map_err(|e| format!("Failed to reopen storage: {e}"))?;
    info!("Storage reclaimed — DuckDB connection reopened");

    // Record reclaim event on the fresh connection
    let _ = handle
        .insert_status_event(StatusEvent::now(
            StatusEventType::Storage,
            StatusEventStatus::Reclaimed,
        ))
        .await;

    let mut guard = state.storage.write().await;
    *guard = Some(handle);

    let status = StorageAvailability::Available;
    let _ = app.emit("adsb:storage-status", &status);
    Ok(())
}

/// Swap the current database to a timestamped snapshot and start fresh.
///
/// This is a zero-loss operation: the `SharedStorage` is never `None` during
/// the swap. A fresh DB is pre-created at a staging path, then atomically
/// swapped into `SharedStorage` under a brief write-lock. The old DB is
/// checkpointed, closed, and renamed to `snapshots/adsb_history_{timestamp}.db`.
///
/// Returns the snapshot file path.
#[tauri::command]
pub async fn swap_database(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    // 1. Read db_path from storage_config
    let config = state
        .storage_config
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "No storage config — storage was never initialized".to_string())?;
    let db_path = config
        .db_path
        .clone()
        .ok_or_else(|| "Cannot swap an in-memory database".to_string())?;

    let db_parent = db_path
        .parent()
        .ok_or_else(|| "Database path has no parent directory".to_string())?;

    // 2. Build snapshot and staging paths
    let timestamp = chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S%.3f");
    let snapshot_path = db_parent
        .join("snapshots")
        .join(format!("adsb_history_{timestamp}.db"));
    let staging_path = db_parent.join("adsb_history_next.db");

    // 3. Pre-create fresh DB at staging path (expensive — outside any lock)
    let staging_config = adsb_data_engine::StorageConfig {
        db_path: Some(staging_path.clone()),
        source_id: config.source_id.clone(),
        gap_threshold_ms: config.gap_threshold_ms,
        share: None,
        remote: None,
    };
    let new_handle = StorageHandle::open(staging_config)
        .map_err(|e| format!("Failed to create staging database: {e}"))?;

    // 4. Atomic swap under write-lock (SharedStorage is never None)
    let old_handle = {
        let mut guard = state.storage.write().await;
        // Its sessions hold the old file, which is about to be renamed.
        shutdown_workbook(&app, &state, "database swapped").await;
        let old = guard.take();
        *guard = Some(new_handle);
        old
    };
    // relay_messages immediately writes to the new DB on its next flush

    // 5. Checkpoint and drop old handle (outside lock)
    if let Some(old) = old_handle {
        if let Err(e) = old.checkpoint().await {
            info!("Checkpoint warning during swap (non-fatal): {e}");
        }
        drop(old); // closes connection, releases file lock
    }

    // 6. Rename old DB → snapshot
    let snap = snapshot_path.clone();
    let db = db_path.clone();
    tokio::task::spawn_blocking(move || adsb_data_engine::move_database_to_snapshot(&db, &snap))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
        .map_err(|e| format!("Failed to move database to snapshot: {e}"))?;

    // 7. Rename staging → canonical path
    let staging = staging_path.clone();
    let canonical = db_path.clone();
    tokio::task::spawn_blocking(move || std::fs::rename(&staging, &canonical))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
        .map_err(|e| format!("Failed to rename staging database: {e}"))?;

    info!("Database swapped — snapshot at {}", snapshot_path.display());

    // 8. Emit status event for UI refresh
    let status = StorageAvailability::Available;
    let _ = app.emit("adsb:storage-status", &status);

    Ok(snapshot_path.to_string_lossy().into_owned())
}

/// Export the database to a user-chosen path without stopping recording.
///
/// Uses DuckDB's ATTACH + CREATE TABLE AS within the active connection,
/// so recording continues uninterrupted. The frontend provides the target
/// path from a Tauri save-file dialog.
#[tauri::command]
pub async fn export_database(
    target_path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;

    let path = std::path::PathBuf::from(&target_path);
    storage
        .export_database(path)
        .await
        .map_err(|e| format!("Export failed: {e}"))?;

    Ok(())
}

/// Preview an external database file before importing.
///
/// ATTACHes the file as READ_ONLY, queries row counts and timestamp ranges
/// for each table, then DETACHes. Returns zero-count previews for missing tables.
#[tauri::command]
pub async fn preview_import_database(
    path: String,
    state: State<'_, AppState>,
) -> Result<ImportPreview, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;

    let path = std::path::PathBuf::from(&path);
    storage
        .preview_import(path)
        .await
        .map_err(|e| format!("Preview failed: {e}"))
}

/// Import records from an external database file with deduplication.
///
/// ATTACHes the file as READ_ONLY, INSERTs rows that don't already exist
/// (anti-join on natural keys), then DETACHes. Returns the count of newly
/// imported rows per table.
#[tauri::command]
pub async fn import_database(
    path: String,
    state: State<'_, AppState>,
) -> Result<ImportResult, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;

    let path = std::path::PathBuf::from(&path);
    storage
        .import_database(path)
        .await
        .map_err(|e| format!("Import failed: {e}"))
}

// --- Events of interest commands ---

#[tauri::command]
pub async fn create_event_of_interest(
    event: CreateEventOfInterest,
    state: State<'_, AppState>,
) -> Result<EventOfInterest, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .insert_event_of_interest(event)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_events_of_interest(
    query: EventOfInterestQuery,
    state: State<'_, AppState>,
) -> Result<Vec<EventOfInterest>, String> {
    adsb_data_server::tool_service::get_events_of_interest(&state.storage, query).await
}

#[tauri::command]
pub async fn get_event_of_interest(
    id: String,
    state: State<'_, AppState>,
) -> Result<EventOfInterest, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .get_event_of_interest(id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_event_of_interest(
    event: UpdateEventOfInterest,
    state: State<'_, AppState>,
) -> Result<EventOfInterest, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .update_event_of_interest(event)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_event_of_interest(
    id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .delete_event_of_interest(id)
        .await
        .map_err(|e| e.to_string())
}

// --- Simulation scenario commands ---
//
// Reads go through `adsb-data-server`'s `tool_service` so the desktop app, the
// agent tool server and the headless daemon all answer queries identically; writes
// take the lock here, mirroring the events-of-interest commands above.

#[tauri::command]
pub async fn list_scenarios(state: State<'_, AppState>) -> Result<Vec<Scenario>, String> {
    adsb_data_server::tool_service::list_scenarios(&state.storage).await
}

#[tauri::command]
pub async fn get_scenario(
    id: String,
    state: State<'_, AppState>,
) -> Result<ScenarioWithTracks, String> {
    adsb_data_server::tool_service::get_scenario(&state.storage, id).await
}

#[tauri::command]
pub async fn create_scenario(
    scenario: CreateScenario,
    state: State<'_, AppState>,
) -> Result<Scenario, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .insert_scenario(scenario)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_scenario(
    scenario: UpdateScenario,
    state: State<'_, AppState>,
) -> Result<Scenario, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .update_scenario(scenario)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_scenario(id: String, state: State<'_, AppState>) -> Result<(), String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage.delete_scenario(id).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn create_scenario_track(
    track: CreateScenarioTrack,
    state: State<'_, AppState>,
) -> Result<ScenarioTrack, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .insert_scenario_track(track)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_scenario_track(
    track: UpdateScenarioTrack,
    state: State<'_, AppState>,
) -> Result<ScenarioTrack, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .update_scenario_track(track)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_scenario_track(id: String, state: State<'_, AppState>) -> Result<(), String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .delete_scenario_track(id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn reorder_scenario_tracks(
    scenario_id: String,
    track_ids: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;
    storage
        .reorder_scenario_tracks(scenario_id, track_ids)
        .await
        .map_err(|e| e.to_string())
}

/// Expose the DuckDB database over the Quack protocol.
///
/// Returns the coordinates an external DuckDB client needs to `ATTACH`.
/// **The token grants full read and write access to every table** — the
/// server runs with Quack's default permissive authorization — so treat it
/// as a credential.
///
/// Idempotent: calling this while already sharing returns the running
/// server's details rather than starting a second one.
#[tauri::command]
pub async fn start_sharing(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<ShareInfo, String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;

    let info = storage.start_sharing().await.map_err(|e| e.to_string())?;
    info!("Database shared over Quack at {}", info.listen_uri);

    let status = ShareStatus::Active(info.clone());
    let _ = app.emit("adsb:share-status", &status);
    Ok(info)
}

/// Stop exposing the database. No-op when sharing is not active.
#[tauri::command]
pub async fn stop_sharing(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let guard = state.storage.read().await;
    let storage = guard
        .as_ref()
        .ok_or_else(|| "Storage not available".to_string())?;

    storage.stop_sharing().await.map_err(|e| e.to_string())?;
    let _ = app.emit("adsb:share-status", &ShareStatus::Off);
    Ok(())
}

/// Current sharing state.
///
/// Reports `Off` when storage itself is unavailable — from the caller's point
/// of view the database is equally not shared, and this keeps the command
/// usable for rendering rather than making the UI handle a second error path.
#[tauri::command]
pub async fn sharing_status(state: State<'_, AppState>) -> Result<ShareStatus, String> {
    let guard = state.storage.read().await;
    let Some(storage) = guard.as_ref() else {
        return Ok(ShareStatus::Off);
    };
    storage.sharing_status().await.map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Storage mode
// ---------------------------------------------------------------------------

/// Returns the storage mode currently in effect.
#[tauri::command]
pub async fn get_storage_mode(state: State<'_, AppState>) -> Result<StorageMode, String> {
    Ok(state.storage_mode.lock().unwrap().clone())
}

/// Switches between embedded and remote storage, reopening the database.
///
/// The switch is applied immediately rather than on next launch, because the
/// two modes open *different files* and a user who flips the toggle expects the
/// history panel to change now.
///
/// On failure the previous storage is left released rather than silently
/// reopened in the old mode: mode is explicit configuration, and quietly
/// reverting would hide from the user that their daemon is unreachable.
#[tauri::command]
pub async fn set_storage_mode(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    mode: StorageMode,
) -> Result<StorageAvailability, String> {
    mode.validate()?;

    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data directory: {e}"))?;

    let share = state
        .storage_config
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|c| c.share.clone());
    let config = mode.to_storage_config(&app_data_dir, share);

    // Drop the old connection first: DuckDB takes an exclusive file lock, and
    // in embedded->embedded reopens the target could be the very file we hold.
    {
        let mut guard = state.storage.write().await;
        // Sessions belong to the old mode, and local ones hold the old file.
        shutdown_workbook(&app, &state, "storage mode changed").await;
        if let Some(old) = guard.take() {
            let _ = old.checkpoint().await;
        }
    }

    let handle = StorageHandle::open(config.clone()).map_err(|e| {
        let _ = app.emit("adsb:storage-status", &StorageAvailability::Unavailable);
        format!("Failed to open storage in {} mode: {e}", mode.label())
    })?;

    let _ = handle
        .insert_status_event(StatusEvent::now(
            StatusEventType::Storage,
            StatusEventStatus::Reclaimed,
        ))
        .await;

    *state.storage.write().await = Some(handle);
    *state.storage_config.lock().unwrap() = Some(config);
    *state.storage_mode.lock().unwrap() = mode.clone();

    persist_storage_mode(&app, &mode)?;
    info!("Storage mode changed to {}", mode.label());

    let status = StorageAvailability::Available;
    let _ = app.emit("adsb:storage-status", &status);
    Ok(status)
}

/// Persists the storage mode so it survives a restart.
fn persist_storage_mode(app: &tauri::AppHandle, mode: &StorageMode) -> Result<(), String> {
    let store = app
        .store(crate::config_store_path())
        .map_err(|e| format!("Failed to open config store: {e}"))?;
    let value =
        serde_json::to_value(mode).map_err(|e| format!("Failed to serialize storage mode: {e}"))?;
    store.set(crate::STORAGE_MODE_STORE_KEY.to_string(), value);
    store
        .save()
        .map_err(|e| format!("Failed to save config store: {e}"))
}

/// Serialises airspace loads: two at once (StrictMode mounts twice) would both
/// download and race to write the same cycle file.
static AIRSPACE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// OpenAIP airspaces for `ADSB_OPENAIP_COUNTRIES`, cached per AIRAC cycle in
/// `<stack data dir>/airspaces/`. Never fails as a whole: each country carries
/// its own origin and error, so one missing key or one outage is reported in
/// the panel while any cached cycle is still drawn (marked expired).
#[tauri::command]
pub async fn get_airspaces(
    app: tauri::AppHandle,
) -> Result<Vec<crate::airspace::CountryAirspaces>, String> {
    use crate::airspace;
    let _guard = AIRSPACE_LOCK.lock().await;
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data directory: {e}"))?;
    let dir =
        crate::stack_data_dir(&app_data_dir, crate::stack_from_env().as_deref()).join("airspaces");
    let key = std::env::var(airspace::KEY_ENV)
        .ok()
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty());
    let countries =
        airspace::parse_countries(std::env::var(airspace::COUNTRIES_ENV).ok().as_deref());
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("HTTP client: {e}"))?;
    let today = chrono::Utc::now().date_naive();

    let mut out = Vec::with_capacity(countries.len());
    for country in &countries {
        let fetch = |page: u32| {
            let (client, key) = (&client, key.as_deref());
            async move {
                match key {
                    Some(k) => airspace::fetch_page(client, k, country, page).await,
                    None => Err(airspace::NO_KEY_ERROR.to_string()),
                }
            }
        };
        out.push(airspace::load_country(&dir, country, today, fetch).await);
    }
    Ok(out)
}

/// Last METAR download, in memory only (see metar.rs). Also serialises loads.
static METAR_CACHE: tokio::sync::Mutex<Option<crate::metar::MetarCache>> =
    tokio::sync::Mutex::const_new(None);

/// Latest METAR per station within `radius_nm` of a point (the receiver),
/// from AviationWeather.gov. Never fails as a whole: a failed refresh serves
/// the last snapshot with its age and the error.
#[tauri::command]
pub async fn get_metars(
    lat: f64,
    lng: f64,
    radius_nm: f64,
    force: bool,
) -> Result<crate::metar::MetarSnapshot, String> {
    use crate::metar;
    if !(lat.is_finite()
        && lng.is_finite()
        && (-90.0..=90.0).contains(&lat)
        && (-180.0..=180.0).contains(&lng))
    {
        return Err(format!("Invalid position {lat}, {lng}"));
    }
    let radius_nm = if radius_nm.is_finite() {
        radius_nm.clamp(10.0, 600.0)
    } else {
        300.0
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| format!("HTTP client: {e}"))?;
    let mut cache = METAR_CACHE.lock().await;
    let bbox = metar::bbox_around(lat, lng, radius_nm);
    Ok(metar::load_metars(
        &mut cache,
        chrono::Utc::now(),
        bbox,
        force,
        |b| async move { metar::fetch(&client, b).await },
    )
    .await)
}

/// Last radar mosaic, in memory only (see radar.rs). Also serialises loads.
static RADAR_CACHE: tokio::sync::Mutex<Option<crate::radar::RadarCache>> =
    tokio::sync::Mutex::const_new(None);
/// Rendered images (base64 PNG) by image time, for the current box: the latest
/// image and the animation frames share it, so nothing is rendered twice.
static RADAR_IMAGES: std::sync::Mutex<crate::radar_history::RenderCache<std::sync::Arc<String>>> =
    std::sync::Mutex::new(crate::radar_history::RenderCache::new());
/// One frames request renders at a time: a second would redo the same work.
static RADAR_FRAMES_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The box the radar is cut to, after checking the arguments.
fn radar_area(lat: f64, lng: f64, radius_nm: f64) -> Result<crate::metar::Bbox, String> {
    if !(lat.is_finite()
        && lng.is_finite()
        && (-90.0..=90.0).contains(&lat)
        && (-180.0..=180.0).contains(&lng))
    {
        return Err(format!("Invalid position {lat}, {lng}"));
    }
    let radius_nm = if radius_nm.is_finite() {
        radius_nm.clamp(10.0, 600.0)
    } else {
        300.0
    };
    Ok(crate::metar::bbox_around(lat, lng, radius_nm))
}

/// Where the last hour of mosaics is kept (radar_history.rs).
fn radar_dir(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let app_data_dir = app.path().app_data_dir().ok()?;
    Some(crate::stack_data_dir(&app_data_dir, crate::stack_from_env().as_deref()).join("radar"))
}

/// Colour, reproject and encode one mosaic for the box: blocking CPU work.
fn radar_image(
    field: &crate::radar_grid::RainField,
    b: crate::metar::Bbox,
) -> Result<String, String> {
    use crate::{radar, radar_grid};
    use base64::Engine;
    let rgba = radar_grid::render(
        field,
        (b.min_lat, b.min_lon, b.max_lat, b.max_lon),
        radar::IMAGE_PX,
        radar::IMAGE_PX,
    );
    let png = radar_grid::encode_png(&rgba, radar::IMAGE_PX, radar::IMAGE_PX)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(png))
}

/// Decodes and renders saved mosaics on a few threads (each decoded field is
/// 24 MB, so not all at once). A frame that fails is left out, with a warning.
fn radar_images_from_files(
    files: Vec<(chrono::DateTime<chrono::Utc>, std::path::PathBuf)>,
    b: crate::metar::Bbox,
) -> Vec<(chrono::DateTime<chrono::Utc>, String)> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let workers = std::thread::available_parallelism()
        .map_or(2, |n| n.get())
        .min(4);
    let next = AtomicUsize::new(0);
    let out = std::sync::Mutex::new(Vec::new());
    std::thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| {
                while let Some((v, path)) = files.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let image = std::fs::read(path)
                        .map_err(|e| e.to_string())
                        .and_then(crate::radar_grid::decode_odim)
                        .and_then(|field| radar_image(&field, b));
                    match image {
                        Ok(p) => out.lock().unwrap().push((*v, p)),
                        Err(e) => tracing::warn!("radar frame {}: {e}", path.display()),
                    }
                }
            });
        }
    });
    out.into_inner().unwrap()
}

/// Météo-France rain radar around a point (the receiver): the latest 5-minute
/// rainfall mosaic, coloured by rate and reprojected to Web Mercator. Never
/// fails as a whole: a failed refresh serves the last image with the error.
/// Each new mosaic is also kept on disk for the animation.
#[tauri::command]
pub async fn get_radar(
    app: tauri::AppHandle,
    lat: f64,
    lng: f64,
    radius_nm: f64,
    force: bool,
) -> Result<crate::radar::RadarSnapshot, String> {
    use crate::{radar, radar_grid, radar_history};
    let b = radar_area(lat, lng, radius_nm)?;
    let key = std::env::var(radar::KEY_ENV).ok();
    let now = chrono::Utc::now();
    let problem = radar::key_problem(key.as_deref(), now);
    let key = key.unwrap_or_default().trim().to_string();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("HTTP client: {e}"))?;
    let history_dir = radar_dir(&app);
    // Turning the radar on after a while deletes the old session's frames.
    if let Some(dir) = history_dir.clone() {
        let _ = tokio::task::spawn_blocking(move || radar_history::prune(&dir, now)).await;
    }

    let load = {
        let mut cache = RADAR_CACHE.lock().await;
        let (client, key) = (&client, key.as_str());
        let describe = || async move {
            if let Some(p) = problem {
                return Err(p);
            }
            radar::parse_validity(&radar::get(client, key, &radar::description_url()).await?)
        };
        let download = || async move { radar::get(client, key, &radar::product_url()).await };
        // Decoding ~2.6 MB of gzip-chunked HDF5 is CPU work: off the async runtime.
        // Only a mosaic that decodes is kept for the animation.
        let decode = |validity, bytes: Vec<u8>| {
            tokio::task::block_in_place(|| {
                let field = radar_grid::decode_odim(bytes.clone())?;
                if let Some(dir) = &history_dir
                    && let Err(e) = radar_history::save(dir, validity, &bytes)
                {
                    tracing::warn!("{e}");
                }
                Ok(field)
            })
        };
        radar::load_radar(&mut cache, now, force, describe, download, decode).await
    };

    let bounds = [b.min_lat, b.min_lon, b.max_lat, b.max_lon];
    let png_base64 = match (&load.field, load.validity) {
        (Some(field), Some(validity)) => {
            let cached = RADAR_IMAGES.lock().unwrap().get(b, validity);
            match cached {
                Some(p) => Some(p),
                None => {
                    let field = field.clone();
                    let p = tokio::task::spawn_blocking(move || radar_image(&field, b))
                        .await
                        .map_err(|e| format!("radar render: {e}"))??;
                    let p = std::sync::Arc::new(p);
                    RADAR_IMAGES.lock().unwrap().insert(b, validity, p.clone());
                    Some(p)
                }
            }
        }
        _ => None,
    };
    Ok(radar::RadarSnapshot {
        png_base64: png_base64.map(|p| (*p).clone()),
        bounds: load.field.as_ref().map(|_| bounds),
        valid_time_ms: load.validity.map(|v| v.timestamp_millis()),
        accumulation_minutes: load.field.as_ref().map(|f| f.accumulation_minutes()),
        origin: load.origin,
        error: load.error,
        scale: radar::legend(),
    })
}

/// The last hour of radar images kept by `get_radar`, oldest first, for the
/// animation. Downloads nothing. `known_ms` lists the frames the webview
/// already holds: those come back without their image.
#[tauri::command]
pub async fn get_radar_frames(
    app: tauri::AppHandle,
    lat: f64,
    lng: f64,
    radius_nm: f64,
    known_ms: Vec<i64>,
) -> Result<crate::radar_history::RadarFrames, String> {
    use crate::radar_history::{self, RadarFrame, RadarFrames};
    let b = radar_area(lat, lng, radius_nm)?;
    let dir = radar_dir(&app).ok_or("No app data directory for the radar history")?;
    let _guard = RADAR_FRAMES_LOCK.lock().await;
    let now = chrono::Utc::now();
    let files = tokio::task::spawn_blocking(move || radar_history::frames(&dir, now))
        .await
        .map_err(|e| format!("radar history: {e}"))?;
    let wanted: Vec<_> = files.iter().map(|(v, _)| *v).collect();
    let missing = {
        let mut images = RADAR_IMAGES.lock().unwrap();
        if let Some(oldest) = wanted.first() {
            images.forget_before(*oldest);
        }
        images.missing(b, &wanted)
    };
    if !missing.is_empty() {
        let todo: Vec<_> = files
            .into_iter()
            .filter(|(v, _)| missing.contains(v))
            .collect();
        let rendered = tokio::task::spawn_blocking(move || radar_images_from_files(todo, b))
            .await
            .map_err(|e| format!("radar render: {e}"))?;
        let mut images = RADAR_IMAGES.lock().unwrap();
        for (v, p) in rendered {
            images.insert(b, v, std::sync::Arc::new(p));
        }
    }
    let mut images = RADAR_IMAGES.lock().unwrap();
    let frames = wanted
        .into_iter()
        .filter_map(|v| {
            let image = images.get(b, v)?;
            let ms = v.timestamp_millis();
            Some(RadarFrame {
                valid_time_ms: ms,
                png_base64: (!known_ms.contains(&ms)).then(|| (*image).clone()),
            })
        })
        .collect();
    Ok(RadarFrames {
        bounds: [b.min_lat, b.min_lon, b.max_lat, b.max_lon],
        frames,
    })
}

/// One seamark load at a time: Overpass asks for fair use, and two views
/// sharing a cell must not download it twice.
static SEAMARK_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Seamark descriptions (OpenStreetMap tags from Overpass) for the cells under
/// a view, for the seamark tooltip. Cells are cached on disk for a week
/// (seamarks.rs). Never fails as a whole once the view is valid: a cell that
/// cannot be loaded is reported in `error`.
#[tauri::command]
pub async fn get_seamarks(
    app: tauri::AppHandle,
    south: f64,
    west: f64,
    north: f64,
    east: f64,
) -> Result<crate::seamarks::SeamarkSnapshot, String> {
    use crate::seamarks::{self, Origin, SeamarkSnapshot};
    let cells = seamarks::cells_for(south, west, north, east)?;
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data directory: {e}"))?;
    let dir =
        crate::stack_data_dir(&app_data_dir, crate::stack_from_env().as_deref()).join("seamarks");
    // Overpass can take a minute on a busy day.
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(200))
        .build()
        .map_err(|e| format!("HTTP client: {e}"))?;
    let _guard = SEAMARK_LOCK.lock().await;
    let now = chrono::Utc::now();
    let mut snapshot = SeamarkSnapshot {
        items: vec![],
        stale: false,
        error: None,
    };
    for cell in cells {
        let load = seamarks::load_cell(&dir, cell, now, |c| {
            let client = client.clone();
            async move { seamarks::fetch(&client, c).await }
        })
        .await;
        snapshot.stale |= matches!(load.origin, Origin::StaleCache | Origin::None);
        if let Some(e) = load.error {
            snapshot.error = Some(format!("{}: {e}", cell.name()));
        }
        snapshot.items.extend(load.items);
    }
    Ok(snapshot)
}

/// Decoded terrain tiles by (x, y) at `terrain::ZOOM`. A few is enough for a
/// click or a selected aircraft; when full it starts over (256 KB a tile).
type TerrainTiles =
    std::collections::HashMap<(u32, u32), std::sync::Arc<crate::terrain::TerrainTile>>;
static TERRAIN_TILES: std::sync::Mutex<Option<TerrainTiles>> = std::sync::Mutex::new(None);
const TERRAIN_TILES_MAX: usize = 16;

fn http_client(timeout_s: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_s))
        .build()
        .map_err(|e| format!("HTTP client: {e}"))
}

/// Ground height at a point, metres (0 at sea), from Terrarium tiles kept on disk.
async fn ground_elevation(app: &tauri::AppHandle, lat: f64, lng: f64) -> Result<f64, String> {
    use crate::terrain::{self, TerrainTile};
    let (x, y, px, py) = terrain::locate(lat, lng, terrain::ZOOM)?;
    let cached = TERRAIN_TILES
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|m| m.get(&(x, y)).cloned());
    let tile = match cached {
        Some(t) => t,
        None => {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("No app data directory: {e}"))?;
            let dir = crate::stack_data_dir(&app_data_dir, crate::stack_from_env().as_deref())
                .join("terrain");
            let client = http_client(30)?;
            let bytes = terrain::tile_bytes(&dir, terrain::ZOOM, x, y, |url| async move {
                let r = client
                    .get(&url)
                    .header(reqwest::header::USER_AGENT, terrain::USER_AGENT)
                    .send()
                    .await
                    .map_err(|e| format!("Terrain tile: {e}"))?;
                if !r.status().is_success() {
                    return Err(format!("Terrain tile: HTTP {}", r.status().as_u16()));
                }
                r.bytes()
                    .await
                    .map(|b| b.to_vec())
                    .map_err(|e| format!("Terrain tile: {e}"))
            })
            .await?;
            let tile = std::sync::Arc::new(
                tokio::task::spawn_blocking(move || TerrainTile::from_png(&bytes))
                    .await
                    .map_err(|e| format!("terrain tile: {e}"))??,
            );
            let mut map = TERRAIN_TILES.lock().unwrap();
            let map = map.get_or_insert_with(Default::default);
            if map.len() >= TERRAIN_TILES_MAX {
                map.clear();
            }
            map.insert((x, y), tile.clone());
            tile
        }
    };
    Ok(tile.height_at(px, py))
}

/// Ground height under a point, metres; for the aircraft's height above ground.
#[tauri::command]
pub async fn get_ground_elevation(
    app: tauri::AppHandle,
    lat: f64,
    lng: f64,
) -> Result<f64, String> {
    ground_elevation(&app, lat, lng).await
}

/// Airframe and route of one aircraft from the web (adsbdb, hexdb.io as the
/// fallback for what adsbdb does not know), cached in DuckDB.
/// Asked only when the user clicks "Show Flight Infos". Scenario aircraft are
/// refused before any request; the frontend also never asks for simulated ones.
#[tauri::command]
pub async fn get_flight_info(
    state: State<'_, AppState>,
    hex_ident: String,
    callsign: Option<String>,
) -> Result<adsb_data_server::flight_info::FlightInfo, String> {
    use adsb_data_server::flight_info::{
        FlightInfoArgs, fetch_adsbdb, http_client, lookup_for_tool,
    };
    let client = http_client()?;
    let args = FlightInfoArgs {
        hex_ident: Some(hex_ident),
        callsign,
    };
    let now_ms = chrono::Utc::now().timestamp_millis();
    lookup_for_tool(&state.storage, args, now_ms, |url| {
        fetch_adsbdb(&client, url)
    })
    .await
}

/// One photo download at a time, so two quick clicks never write one file twice.
static PHOTO_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The aircraft's photo thumbnail as a `data:` URL, or `None` if it has none.
/// The link is read from the flight-info cache, so call `get_flight_info` first.
#[tauri::command]
pub async fn get_aircraft_photo(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    hex_ident: String,
) -> Result<Option<String>, String> {
    let hex = adsb_data_server::flight_info::normalize_hex(&hex_ident)?;
    let thumb = {
        let guard = state.storage.read().await;
        match guard.as_ref() {
            Some(s) => {
                let s = s.clone();
                let h = hex.clone();
                tokio::task::spawn_blocking(move || s.get_aircraft_info_sync(&h))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?
                    .and_then(|a| a.photo_thumb_url)
            }
            None => None,
        }
    };
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No app data directory: {e}"))?;
    let dir = crate::stack_data_dir(&app_data_dir, crate::stack_from_env().as_deref())
        .join("aircraft-photos");
    let client = http_client(15)?;
    let _guard = PHOTO_LOCK.lock().await;
    crate::aircraft_photo::load_photo(&dir, &hex, thumb.as_deref(), |url| {
        crate::aircraft_photo::fetch_bytes(&client, url)
    })
    .await
}

/// "What's here?": ground height (Terrarium) and sea depth (EMODnet), asked
/// together; each half reports its own failure.
#[tauri::command]
pub async fn what_is_here(
    app: tauri::AppHandle,
    lat: f64,
    lng: f64,
) -> Result<crate::terrain::WhatIsHere, String> {
    use crate::terrain;
    let depth = async {
        let client = http_client(20)?;
        let r = client
            .get(terrain::depth_url(lat, lng))
            .header(reqwest::header::USER_AGENT, terrain::USER_AGENT)
            .send()
            .await
            .map_err(|e| format!("EMODnet: {e}"))?;
        if !r.status().is_success() {
            return Err(format!("EMODnet: HTTP {}", r.status().as_u16()));
        }
        let body = r.bytes().await.map_err(|e| format!("EMODnet: {e}"))?;
        terrain::parse_depth(&body)
    };
    let (elevation, depth) = tokio::join!(ground_elevation(&app, lat, lng), depth);
    Ok(terrain::WhatIsHere {
        elevation_m: elevation.as_ref().ok().copied(),
        elevation_error: elevation.err(),
        depth: depth.as_ref().ok().cloned().flatten(),
        depth_error: depth.err(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use adsb_pulsar_client::SourceKind;

    #[test]
    fn rate_stats_outage_is_the_socket_connection_lost_threshold() {
        let config = Config {
            source_kind: SourceKind::Socket,
            socket_read_timeout_secs: 75,
            ..Config::default()
        };
        let q = with_connection_lost_gap(RateStatsQuery::default(), &config);
        assert_eq!(q.offline_gap_ms, Some(105_000));
        assert_eq!(
            q.offline_gap_ms,
            Some(config.liveness_policy().lost_after.as_millis() as i64)
        );
    }

    #[test]
    fn rate_stats_outage_follows_the_mqtt_heartbeat() {
        let config = Config {
            source_kind: SourceKind::Mqtt,
            heartbeat_timeout_secs: 90,
            ..Config::default()
        };
        let q = with_connection_lost_gap(RateStatsQuery::default(), &config);
        assert_eq!(q.offline_gap_ms, Some(270_000));
    }

    #[test]
    fn rate_stats_keeps_an_explicit_threshold() {
        let q = RateStatsQuery {
            offline_gap_ms: Some(5_000),
            ..Default::default()
        };
        let q = with_connection_lost_gap(q, &Config::default());
        assert_eq!(q.offline_gap_ms, Some(5_000));
    }
}

// ---------------------------------------------------------------------------
// SQL workbook (docs/plans/2026-12-05-sql-workbook.md). The logic lives in the
// engine (`adsb_data_engine::workbook`) and `sql_workbook.rs`; these are thin.
// ---------------------------------------------------------------------------

use crate::sql_workbook::{
    SQL_JOB_EVENT, SQL_SESSIONS_RESET_EVENT, STORAGE_NOT_AVAILABLE, job_options,
};
use adsb_data_engine::workbook::{
    Execution, ExportFormat, JobEventSink, JobInfo, SchemaColumn, SessionInfo, WorkbookManager,
};
use adsb_data_engine::{SavedSqlQuery, SqlHistoryEntry, UpsertSavedSqlQuery};

/// Shuts the workbook down and tells the SQL panel, if one was running.
/// Callers hold the storage write lock, so no session starts meanwhile.
async fn shutdown_workbook(app: &tauri::AppHandle, state: &AppState, reason: &str) {
    let slot = state.workbook.clone();
    let had = tokio::task::spawn_blocking(move || slot.shutdown())
        .await
        .unwrap_or(false);
    if had {
        info!("SQL workbook shut down: {reason}");
        let _ = app.emit(
            SQL_SESSIONS_RESET_EVENT,
            serde_json::json!({ "reason": reason }),
        );
    }
}

/// Runs a workbook call off the async runtime: some attach over the network,
/// close a session (joining its thread) or read the catalog.
async fn on_workbook<T: Send + 'static>(
    manager: Arc<WorkbookManager>,
    call: impl FnOnce(&WorkbookManager) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(move || call(&manager))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

/// The local database, for the history and saved-query tables.
async fn local_storage(state: &AppState) -> Result<StorageHandle, String> {
    state
        .storage
        .read()
        .await
        .clone()
        .ok_or_else(|| STORAGE_NOT_AVAILABLE.to_string())
}

/// Opens a SQL session (one per tab), starting the workbook if needed: on the
/// embedded database, or attached to the recorder in remote mode.
#[tauri::command]
pub async fn sql_open_session(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    title: String,
) -> Result<SessionInfo, String> {
    let remote = state
        .storage_config
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|c| c.remote.clone());
    let manager = {
        // Held while starting, so a release cannot slip in between.
        let guard = state.storage.read().await;
        state
            .workbook
            .get_or_start(guard.as_ref(), remote.as_ref(), move || -> JobEventSink {
                Arc::new(move |job: &JobInfo| {
                    let _ = app.emit(SQL_JOB_EVENT, job);
                })
            })?
    };
    on_workbook(manager, move |m| {
        m.open_session(&title).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn sql_close_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let manager = state.workbook.running()?;
    on_workbook(manager, move |m| {
        m.close_session(&session_id).map_err(|e| e.to_string())
    })
    .await
}

/// Open sessions; none before the first `sql_open_session`.
#[tauri::command]
pub fn sql_list_sessions(state: State<'_, AppState>) -> Vec<SessionInfo> {
    state
        .workbook
        .running()
        .map(|m| m.sessions())
        .unwrap_or_default()
}

/// Checks and queues a statement. A refused one is an error and no job.
/// `timeout_ms = 0` runs without a timeout.
#[tauri::command]
pub async fn sql_submit(
    state: State<'_, AppState>,
    session_id: String,
    sql: String,
    execution: Option<Execution>,
    max_rows: Option<usize>,
    timeout_ms: Option<u64>,
) -> Result<JobInfo, String> {
    let manager = state.workbook.running()?;
    let options = job_options(execution, max_rows, timeout_ms);
    on_workbook(manager, move |m| {
        m.submit(&session_id, &sql, options)
            .map_err(|e| e.to_string())
    })
    .await
}

/// Stops a running job or drops a queued one; `None` for an unknown job.
#[tauri::command]
pub async fn sql_cancel(
    state: State<'_, AppState>,
    job_id: String,
) -> Result<Option<JobInfo>, String> {
    let manager = state.workbook.running()?;
    on_workbook(manager, move |m| Ok(m.cancel(&job_id))).await
}

#[tauri::command]
pub fn sql_job(state: State<'_, AppState>, job_id: String) -> Option<JobInfo> {
    state.workbook.running().ok()?.job(&job_id)
}

/// The jobs a session keeps (the five latest finished, and any pending).
#[tauri::command]
pub fn sql_jobs(state: State<'_, AppState>, session_id: String) -> Result<Vec<JobInfo>, String> {
    state
        .workbook
        .running()?
        .jobs(&session_id)
        .map_err(|e| e.to_string())
}

/// A finished query's preview as Arrow IPC stream bytes.
#[tauri::command]
pub fn sql_job_result_arrow(
    state: State<'_, AppState>,
    job_id: String,
) -> Result<Response, String> {
    let bytes = state
        .workbook
        .running()?
        .result_arrow(&job_id)
        .ok_or_else(|| format!("No result for job {job_id}"))?;
    Ok(Response::new(bytes.as_ref().clone()))
}

/// Queues an export of every row of `sql` to `path` (absolute, chosen by the
/// save dialog), written by the engine.
#[tauri::command]
pub async fn sql_export(
    state: State<'_, AppState>,
    session_id: String,
    sql: String,
    format: ExportFormat,
    path: String,
    execution: Option<Execution>,
    timeout_ms: Option<u64>,
) -> Result<JobInfo, String> {
    let manager = state.workbook.running()?;
    let options = job_options(execution, None, timeout_ms);
    on_workbook(manager, move |m| {
        m.export(&session_id, &sql, format, path.into(), options)
            .map_err(|e| e.to_string())
    })
    .await
}

/// The columns a session can query, for the editor's completion.
#[tauri::command]
pub async fn sql_schema(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<SchemaColumn>, String> {
    let manager = state.workbook.running()?;
    on_workbook(manager, move |m| {
        m.schema(&session_id).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn sql_history(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<SqlHistoryEntry>, String> {
    let storage = local_storage(&state).await?;
    tokio::task::spawn_blocking(move || storage.list_sql_history_sync(limit.unwrap_or(200)))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
        .map_err(|e| e.to_string())
}

/// Deletes one history entry; `false` if there was none.
#[tauri::command]
pub async fn sql_history_delete(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    let storage = local_storage(&state).await?;
    tokio::task::spawn_blocking(move || storage.delete_sql_history_sync(&id))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
        .map_err(|e| e.to_string())
}

/// Deletes the whole history; returns how many entries went.
#[tauri::command]
pub async fn sql_history_clear(state: State<'_, AppState>) -> Result<usize, String> {
    let storage = local_storage(&state).await?;
    tokio::task::spawn_blocking(move || storage.clear_sql_history_sync())
        .await
        .map_err(|e| format!("Task join error: {e}"))?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sql_saved_list(state: State<'_, AppState>) -> Result<Vec<SavedSqlQuery>, String> {
    let storage = local_storage(&state).await?;
    tokio::task::spawn_blocking(move || storage.list_saved_sql_queries_sync())
        .await
        .map_err(|e| format!("Task join error: {e}"))?
        .map_err(|e| e.to_string())
}

/// Creates a saved query (no `id`) or updates one.
#[tauri::command]
pub async fn sql_saved_upsert(
    state: State<'_, AppState>,
    query: UpsertSavedSqlQuery,
) -> Result<SavedSqlQuery, String> {
    let storage = local_storage(&state).await?;
    tokio::task::spawn_blocking(move || storage.upsert_saved_sql_query_sync(&query))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sql_saved_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let storage = local_storage(&state).await?;
    tokio::task::spawn_blocking(move || storage.delete_saved_sql_query_sync(&id))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
        .map_err(|e| e.to_string())
}
