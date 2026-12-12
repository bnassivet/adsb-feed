//! ADS-B Data Engine — shared storage, query, and parsing crate.
//!
//! This crate provides:
//! - SBS-1 message parsing (`sbs_parser`)
//! - AIS NMEA decoding and fragment reassembly (`ais_parser`)
//! - DuckDB storage and query operations (`storage`)
//! - Domain types for positions, queries, and statistics (`types`)
//! - Receiver location history, one SCD2 period per position (`receiver_history`)
//! - SQL workbook: free-form SQL sessions and their guard (`workbook`)

pub mod ais_parser;
pub mod error;
pub mod geo;
pub mod ingest;
pub mod receiver_history;
pub mod sbs_parser;
pub mod share;
pub mod storage;
pub mod types;
pub mod workbook;

// Re-export primary public API at crate root.
pub use ais_parser::{
    AisAssembler, AisError, AisMessage, AisPosition, AisStatic, VesselClass, validate_sentence,
};
pub use error::StorageError;
pub use ingest::{
    BatchSink, IngestConfig, IngestPipeline, IngestStats, IngestStatsSnapshot, NoopSink, RawWatch,
    SharedStorage, merge_into_buffer,
};
pub use receiver_history::{
    ChangeStamp, HistoryError, LocationChange, LocationOrigin, LocationPeriod, ReceiverPosition,
    ReceiverSummary,
};
pub use sbs_parser::{
    AircraftPosition, extract_sbs_timestamp, parse_sbs_message, parse_sbs_raw_fields,
    updates_aircraft_state,
};
pub use storage::{
    MAX_RECEPTION_RANGE_NM, QuarantineCursor, SQL_HISTORY_KEPT, StorageHandle, merge_station_rows,
    merge_vessel_rows, move_database_to_snapshot,
};
pub use types::{
    AircraftInfo, AircraftSummary, Airport, AisMessageRow, AisPositionRow, AisStationRow,
    AisVesselRow, BboxQuery, CreateEventOfInterest, CreateScenario, CreateScenarioTrack,
    DetectionRangeQuery, DetectionRangeSector, EventOfInterest, EventOfInterestQuery, FlightRoute,
    FlightSummary, FlightSummaryQuery, HistogramBin, HourlyHeatmapCell, HourlyHeatmapQuery,
    ImportPreview, ImportResult, MessageTypeBucket, OpenSkyStateRow, OpenSkyTrackRecord,
    PositionRecord, RATE_OFFLINE_GAP_MS, RangePreview, RateMetric, RateStats, RateStatsBucket,
    RateStatsQuery, RateSummary, RawMessageQuery, RawSbsRecord, RejectedPosition,
    RejectedPositionPage, RejectedPositionQuery, SAR_CLASS, SavedSqlQuery, Scenario, ScenarioTrack,
    ScenarioWithTracks, ShareConfig, ShareInfo, ShareStatus, SqlHistoryEntry, StatusEvent,
    StatusEventQuery, StatusEventStatus, StatusEventType, StorageConfig, StorageStats,
    TablePreview, TimeDistributionBucket, TimeDistributionMetric, TimeDistributionQuery,
    TrajectoryQuery, UpdateEventOfInterest, UpdateScenario, UpdateScenarioTrack,
    UpsertSavedSqlQuery, WeatherSnapshotKey, WeatherSnapshotMeta, WeatherSnapshotQuery,
    WeatherSnapshotRecord,
};
