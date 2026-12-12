//! Shared query service for read-only history tools.
//!
//! These free functions take a `&SharedStorage` directly (rather than a
//! `tauri::State`) so they can be called from **both** the `#[tauri::command]`
//! wrappers in `commands.rs` and the localhost agent tool server in
//! `tool_server.rs`. This keeps a single source of truth for the query logic
//! and the graceful "Storage not available" degradation string.

use adsb_data_engine::SharedStorage;
use adsb_data_engine::{
    AircraftSummary, EventOfInterest, EventOfInterestQuery, FlightSummary, FlightSummaryQuery,
    HourlyHeatmapCell, HourlyHeatmapQuery, MessageTypeBucket, PositionRecord, RangePreview,
    RateStats, RateStatsQuery, Scenario, ScenarioWithTracks, StorageStats, TimeDistributionBucket,
    TimeDistributionQuery, TrajectoryQuery, WeatherSnapshotKey, WeatherSnapshotMeta,
    WeatherSnapshotQuery, WeatherSnapshotRecord,
};

/// Returned (and relayed to the agent) when the DuckDB connection is `None`
/// (init failed or the user released it). Mirrors the existing command-layer
/// string so callers behave identically regardless of entry point.
pub const STORAGE_UNAVAILABLE: &str = "Storage not available";

/// Get storage statistics.
pub async fn get_storage_stats(storage: &SharedStorage) -> Result<StorageStats, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.get_stats().await.map_err(|e| e.to_string())
}

/// Get summary of distinct aircraft in a time window.
pub async fn get_aircraft_summary(
    storage: &SharedStorage,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
) -> Result<Vec<AircraftSummary>, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.get_aircraft_summary(start_ms, end_ms)
        .await
        .map_err(|e| e.to_string())
}

/// Get flight-segmented summaries for a time window.
pub async fn get_flight_summary(
    storage: &SharedStorage,
    query: FlightSummaryQuery,
) -> Result<Vec<FlightSummary>, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.get_flight_summary(query).await.map_err(|e| e.to_string())
}

/// Get trajectory for a single aircraft.
pub async fn get_trajectory(
    storage: &SharedStorage,
    query: TrajectoryQuery,
) -> Result<Vec<PositionRecord>, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.get_trajectory(query).await.map_err(|e| e.to_string())
}

/// Get time distribution histogram for a time range.
pub async fn get_time_distribution(
    storage: &SharedStorage,
    query: TimeDistributionQuery,
) -> Result<Vec<TimeDistributionBucket>, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.get_time_distribution(query)
        .await
        .map_err(|e| e.to_string())
}

/// Get message-rate statistics (mean, σ, percentiles, histogram) for one
/// stored stream over a time range.
pub async fn get_rate_stats(
    storage: &SharedStorage,
    query: RateStatsQuery,
) -> Result<RateStats, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.get_rate_stats(query).await.map_err(|e| e.to_string())
}

/// Get raw-message counts per (time bucket, SBS-1 transmission type).
pub async fn get_message_type_distribution(
    storage: &SharedStorage,
    query: TimeDistributionQuery,
) -> Result<Vec<MessageTypeBucket>, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.get_message_type_distribution(query)
        .await
        .map_err(|e| e.to_string())
}

/// Get hourly activity heatmap grouped by (day, hour).
pub async fn get_hourly_heatmap(
    storage: &SharedStorage,
    query: HourlyHeatmapQuery,
) -> Result<Vec<HourlyHeatmapCell>, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.get_hourly_heatmap(query).await.map_err(|e| e.to_string())
}

/// What `[start_ms, end_ms]` holds, counted without computing anything from
/// it: the DB History panel's Browse step, before Load runs the analytics.
pub async fn get_range_preview(
    storage: &SharedStorage,
    start_ms: i64,
    end_ms: i64,
) -> Result<RangePreview, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.get_range_preview(start_ms, end_ms)
        .await
        .map_err(|e| e.to_string())
}

/// Query user-created events of interest.
pub async fn get_events_of_interest(
    storage: &SharedStorage,
    query: EventOfInterestQuery,
) -> Result<Vec<EventOfInterest>, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.query_events_of_interest(query)
        .await
        .map_err(|e| e.to_string())
}

/// List saved simulation scenarios, most recently updated first.
///
/// Read-only, like everything else here: scenario *writes* deliberately go
/// through the CopilotKit frontend tools instead of the agent tool server, so
/// every mutation passes through a UI layer that can confirm it.
pub async fn list_scenarios(storage: &SharedStorage) -> Result<Vec<Scenario>, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.list_scenarios().await.map_err(|e| e.to_string())
}

/// Get one saved scenario together with its tracks.
pub async fn get_scenario(
    storage: &SharedStorage,
    id: String,
) -> Result<ScenarioWithTracks, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.get_scenario(id).await.map_err(|e| e.to_string())
}

/// List recorded weather snapshots, newest first, **without** their payloads.
///
/// Split from [`get_weather_snapshot`] on purpose: a snapshot is ~16 KB, so a
/// caller that could list a day of them whole would pull several hundred KB it
/// almost never wants. `payload_bytes` says what is being skipped.
pub async fn get_weather_snapshots(
    storage: &SharedStorage,
    query: WeatherSnapshotQuery,
) -> Result<Vec<WeatherSnapshotMeta>, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.query_weather_snapshots(query)
        .await
        .map_err(|e| e.to_string())
}

/// Get one recorded weather snapshot, with its payload verbatim.
///
/// `None` for a model hour that was never recorded — absent is not an error,
/// and a caller must be able to tell it apart from unavailable storage.
pub async fn get_weather_snapshot(
    storage: &SharedStorage,
    key: WeatherSnapshotKey,
) -> Result<Option<WeatherSnapshotRecord>, String> {
    let guard = storage.read().await;
    let s = guard
        .as_ref()
        .ok_or_else(|| STORAGE_UNAVAILABLE.to_string())?;
    s.get_weather_snapshot(key).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::sync::RwLock;

    /// A `SharedStorage` that is `None` simulates init failure / released state.
    fn empty_storage() -> SharedStorage {
        Arc::new(RwLock::new(None))
    }

    #[tokio::test]
    async fn storage_stats_unavailable_when_none() {
        let storage = empty_storage();
        let err = get_storage_stats(&storage).await.unwrap_err();
        assert_eq!(err, STORAGE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn aircraft_summary_unavailable_when_none() {
        let storage = empty_storage();
        let err = get_aircraft_summary(&storage, None, None)
            .await
            .unwrap_err();
        assert_eq!(err, STORAGE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn range_preview_unavailable_when_none() {
        let err = get_range_preview(&empty_storage(), 0, 60_000)
            .await
            .unwrap_err();
        assert_eq!(err, STORAGE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn range_preview_against_real_storage() {
        let handle =
            adsb_data_engine::StorageHandle::open(adsb_data_engine::StorageConfig::default())
                .expect("open in-memory storage");
        let storage: SharedStorage = Arc::new(RwLock::new(Some(handle)));
        let preview = get_range_preview(&storage, 0, 60_000).await.unwrap();
        assert_eq!(preview, RangePreview::default());
    }

    #[tokio::test]
    async fn rate_stats_unavailable_when_none() {
        let err = get_rate_stats(&empty_storage(), RateStatsQuery::default())
            .await
            .unwrap_err();
        assert_eq!(err, STORAGE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn rate_stats_against_real_storage() {
        let handle =
            adsb_data_engine::StorageHandle::open(adsb_data_engine::StorageConfig::default())
                .expect("open in-memory storage");
        let storage: SharedStorage = Arc::new(RwLock::new(Some(handle)));
        let stats = get_rate_stats(
            &storage,
            RateStatsQuery {
                start_ms: 0,
                end_ms: 60_000,
                num_buckets: 1,
                ..Default::default()
            },
        )
        .await
        .expect("rate stats");
        assert_eq!(stats.resolution_s, 1);
        assert_eq!(stats.summary.offline_seconds, 60);
    }

    #[tokio::test]
    async fn trajectory_unavailable_when_none() {
        let storage = empty_storage();
        let query = TrajectoryQuery {
            hex_ident: "ABC123".to_string(),
            start_ms: None,
            end_ms: None,
        };
        let err = get_trajectory(&storage, query).await.unwrap_err();
        assert_eq!(err, STORAGE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn queries_against_real_storage_succeed() {
        // In-memory DuckDB (db_path = None) — exercises the happy path through
        // the service layer end to end.
        let handle = adsb_data_engine::StorageHandle::open(adsb_data_engine::StorageConfig {
            db_path: None,
            source_id: "test".to_string(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        })
        .expect("open in-memory storage");
        let storage: SharedStorage = Arc::new(RwLock::new(Some(handle)));

        // Empty DB: stats present, summaries empty — but no error.
        let stats = get_storage_stats(&storage).await.expect("stats");
        assert_eq!(stats.row_count, 0);

        let summary = get_aircraft_summary(&storage, None, None)
            .await
            .expect("summary");
        assert!(summary.is_empty());

        let events = get_events_of_interest(&storage, EventOfInterestQuery::default())
            .await
            .expect("events");
        assert!(events.is_empty());

        let scenarios = list_scenarios(&storage).await.expect("scenarios");
        assert!(scenarios.is_empty());
    }

    #[tokio::test]
    async fn message_type_distribution_unavailable_when_none() {
        let storage = empty_storage();
        let err = get_message_type_distribution(&storage, TimeDistributionQuery::default())
            .await
            .unwrap_err();
        assert_eq!(err, STORAGE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn weather_snapshots_unavailable_when_none() {
        let storage = empty_storage();
        let err = get_weather_snapshots(&storage, WeatherSnapshotQuery::default())
            .await
            .unwrap_err();
        assert_eq!(err, STORAGE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn an_unrecorded_model_hour_is_none_not_an_error() {
        // Absent and unavailable are different answers, and the caller acts
        // very differently on each.
        let handle = adsb_data_engine::StorageHandle::open(adsb_data_engine::StorageConfig {
            db_path: None,
            source_id: "test".to_string(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        })
        .expect("open in-memory storage");
        let storage: SharedStorage = Arc::new(RwLock::new(Some(handle)));

        let got = get_weather_snapshot(
            &storage,
            WeatherSnapshotKey {
                valid_time_ms: 1_789_000_000_000,
                source_id: None,
            },
        )
        .await
        .expect("a missing hour is not an error");
        assert!(got.is_none());
    }

    #[tokio::test]
    async fn list_scenarios_unavailable_when_none() {
        let storage = empty_storage();
        let err = list_scenarios(&storage).await.unwrap_err();
        assert_eq!(err, STORAGE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn get_scenario_unavailable_when_none() {
        let storage = empty_storage();
        let err = get_scenario(&storage, "any-id".to_string())
            .await
            .unwrap_err();
        assert_eq!(err, STORAGE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn get_scenario_reports_missing_id_distinctly() {
        // A missing scenario must not be confused with unavailable storage —
        // the UI treats those two cases very differently.
        let handle = adsb_data_engine::StorageHandle::open(adsb_data_engine::StorageConfig {
            db_path: None,
            source_id: "test".to_string(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        })
        .expect("open in-memory storage");
        let storage: SharedStorage = Arc::new(RwLock::new(Some(handle)));

        let err = get_scenario(&storage, "nope".to_string())
            .await
            .unwrap_err();
        assert_ne!(err, STORAGE_UNAVAILABLE);
        assert!(err.contains("Scenario not found"), "got: {err}");
    }

    #[tokio::test]
    async fn scenario_round_trip_through_service_layer() {
        let handle = adsb_data_engine::StorageHandle::open(adsb_data_engine::StorageConfig {
            db_path: None,
            source_id: "test".to_string(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        })
        .expect("open in-memory storage");
        let created = handle
            .insert_scenario_sync(&adsb_data_engine::CreateScenario {
                name: "Approach Rush".to_string(),
                ..Default::default()
            })
            .expect("insert scenario");
        let storage: SharedStorage = Arc::new(RwLock::new(Some(handle)));

        let listed = list_scenarios(&storage).await.expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "Approach Rush");

        let fetched = get_scenario(&storage, created.id.clone())
            .await
            .expect("get");
        assert_eq!(fetched.scenario.id, created.id);
        assert!(fetched.tracks.is_empty());
    }
}
