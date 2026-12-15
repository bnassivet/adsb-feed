//! DuckDB storage backend for ADS-B position data.
//!
//! Provides a thread-safe `StorageHandle` that wraps a DuckDB connection
//! and exposes insert/query operations. Uses `spawn_blocking` for all
//! DuckDB operations since `duckdb::Connection` is not `Send`.

use crate::error::StorageError;
use crate::sbs_parser::AircraftPosition;
use crate::share;
use crate::types::{
    AircraftSummary, BboxQuery, CreateEventOfInterest, CreateScenario, CreateScenarioTrack,
    DetectionRangeQuery, DetectionRangeSector, EventOfInterest, EventOfInterestQuery,
    FlightSummary, FlightSummaryQuery, HourlyHeatmapCell, HourlyHeatmapQuery, ImportPreview,
    ImportResult, MessageTypeBucket, PositionRecord, RawMessageQuery, RawSbsRecord, Scenario,
    ScenarioTrack, ScenarioWithTracks, ShareConfig, ShareInfo, ShareStatus, StatusEvent,
    StatusEventQuery, StorageConfig, StorageStats, TablePreview, TimeDistributionBucket,
    TimeDistributionMetric, TimeDistributionQuery, TrajectoryQuery, UpdateEventOfInterest,
    UpdateScenario, UpdateScenarioTrack, WeatherSnapshotKey, WeatherSnapshotMeta,
    WeatherSnapshotQuery, WeatherSnapshotRecord,
};
use arrow::ipc::writer::StreamWriter;
use arrow::record_batch::RecordBatch;
use duckdb::{Connection, params};
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tracing::{info, warn};

mod receivers;

mod flight_cache;

mod ais;
mod opensky;
mod range_preview;
mod rate_stats;
mod sql_workbook;
pub use ais::{merge_station_rows, merge_vessel_rows};
pub use opensky::OPENSKY_TRACK_SETTLED_S;
pub use sql_workbook::SQL_HISTORY_KEPT;

/// SQL and parameters for one summary row per aircraft seen in the window,
/// most recently seen first. One builder for the rows and the Arrow reads, so
/// the two cannot drift apart.
fn aircraft_summary_query(
    start_ms: Option<i64>,
    end_ms: Option<i64>,
) -> (String, Vec<Box<dyn duckdb::ToSql>>) {
    let mut sql = String::from(
        "SELECT hex_ident,
                MAX(callsign) AS callsign,
                COUNT(*) AS position_count,
                MIN(timestamp_ms) AS first_seen_ms,
                MAX(timestamp_ms) AS last_seen_ms,
                MIN(altitude) AS min_altitude,
                MAX(altitude) AS max_altitude
         FROM positions",
    );

    let mut conditions = Vec::new();
    if start_ms.is_some() {
        conditions.push("timestamp_ms >= ?");
    }
    if end_ms.is_some() {
        conditions.push("timestamp_ms <= ?");
    }

    if !conditions.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&conditions.join(" AND "));
    }

    sql.push_str(" GROUP BY hex_ident ORDER BY last_seen_ms DESC");

    let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = Vec::new();
    if let Some(start) = start_ms {
        params_vec.push(Box::new(start));
    }
    if let Some(end) = end_ms {
        params_vec.push(Box::new(end));
    }

    (sql, params_vec)
}

/// Write Arrow RecordBatches to an IPC stream, returning the raw bytes.
fn write_arrow_ipc(batches: impl Iterator<Item = RecordBatch>) -> Result<Vec<u8>, StorageError> {
    let mut buf = Vec::new();
    let mut writer: Option<StreamWriter<&mut Vec<u8>>> = None;

    for batch in batches {
        if writer.is_none() {
            writer = Some(
                StreamWriter::try_new(&mut buf, &batch.schema())
                    .map_err(|e| StorageError::Query(format!("Arrow writer init: {e}")))?,
            );
        }
        writer
            .as_mut()
            .unwrap()
            .write(&batch)
            .map_err(|e| StorageError::Query(format!("Arrow write: {e}")))?;
    }

    if let Some(w) = writer.as_mut() {
        w.finish()
            .map_err(|e| StorageError::Query(format!("Arrow finish: {e}")))?;
    }

    Ok(buf)
}

/// Thread-safe DuckDB handle. Cloneable (Arc internals).
///
/// All public methods are synchronous (`_sync` suffix) at this layer.
/// Async wrappers using `spawn_blocking` are provided as convenience
/// methods without the suffix.
#[derive(Clone)]
pub struct StorageHandle {
    inner: Arc<Mutex<Storage>>,
}

/// Tracks the latest active flight per hex_ident for O(1) gap detection.
struct ActiveFlight {
    flight_id: String,
    flight_num: u32,
    last_seen_ms: i64,
}

struct Storage {
    conn: Connection,
    source_id: String,
    gap_threshold_ms: i64,
    /// In-memory index: hex_ident → latest flight. Rebuilt from DB on open().
    flight_tracker: HashMap<String, ActiveFlight>,
    /// Quack sharing settings, retained so a UI-driven start uses the same
    /// URI/token the configured one would have.
    share_config: Option<ShareConfig>,
    /// Live sharing state. The single authority — config only seeds the default.
    share_status: ShareStatus,
    /// Cancels over-long queries while sharing, when the limits ask for it.
    /// Stopped before the server: it is one of its clients.
    reaper: Option<share::Reaper>,
    /// Observed tables are views over a daemon's catalog: never write them.
    is_remote: bool,
}

impl Drop for Storage {
    /// Stop the Quack server before the connection goes. Closing a database
    /// that is still serving leaves every attached client unable to detach:
    /// DuckDB 1.5.5 aborted the client process, 2.0.1 blocks it forever. Runs
    /// for every way storage closes: daemon shutdown, release, swap, mode
    /// change.
    fn drop(&mut self) {
        if let Some(reaper) = self.reaper.take() {
            reaper.stop();
        }
        if let ShareStatus::Active(info) = &self.share_status
            && let Err(e) = share::stop(&self.conn, &info.listen_uri)
        {
            warn!("Could not stop sharing {} on close: {e}", info.listen_uri);
        }
    }
}

/// Tables recorded from a live feed. In remote mode these are not created at
/// all -- views over the attached daemon's catalog take their place.
/// Catalog alias for an attached remote daemon.
const REMOTE_CATALOG: &str = "edge";

/// The prefix that names the observed tables in a statement reading several
/// of them: `edge.` in remote mode, nothing embedded.
///
/// In remote mode the bare names are local views over the attached catalog,
/// and a statement scanning two of them fails with "Multiple streaming
/// scans". A statement that names only the attached catalog is sent to the
/// server whole (DuckDB 2.0, `tests/quack_pushdown.rs`), which also keeps
/// the scan on the server: only the aggregated rows travel.
fn observed_tables(is_remote: bool) -> &'static str {
    if is_remote { "edge." } else { "" }
}

/// Faster than any airliner's ground speed, jet stream included: a fix that
/// needs more from both its neighbours is a decode glitch (detection range).
const PLAUSIBLE_MAX_SPEED_KT: f64 = 1000.0;
/// Allowed on top, for decode jitter between fixes a fraction of a second apart.
const POSITION_JITTER_NM: f64 = 0.5;
/// Farther than any receiver hears: the radio horizon at FL450 is ~270 NM, and
/// tropospheric ducting rarely doubles it. Decode glitches can arrive in short
/// self-consistent bursts that the speed test cannot see; this catches them.
pub const MAX_RECEPTION_RANGE_NM: f64 = 500.0;
/// How far outside a quarantine window neighbours are still looked up. Two
/// fixes either side are all the speed test reads; ten minutes covers them
/// for anything still being tracked.
const QUARANTINE_NEIGHBOUR_MARGIN_MS: i64 = 600_000;

/// `positions` with `rx_lat`/`rx_lon`: where the fix's own receiver was when
/// it was heard, from the `receiver_locations` period covering its timestamp
/// (`[valid_from_ms, valid_to_ms)`), else the given fallback expressions.
///
/// At most one period covers any instant, so the LEFT JOIN never multiplies
/// rows. Fixes with no `source_id` (rows older than multi-receiver support)
/// match no period and use the fallback.
fn located_positions_sql(tables: &str, fallback_lat: &str, fallback_lon: &str) -> String {
    format!(
        "SELECT pos.*, \
                COALESCE(rl.latitude, {fallback_lat}) AS rx_lat, \
                COALESCE(rl.longitude, {fallback_lon}) AS rx_lon \
         FROM {tables}positions pos \
         LEFT JOIN {tables}receiver_locations rl \
           ON rl.source_id = pos.source_id \
          AND pos.timestamp_ms >= rl.valid_from_ms \
          AND (rl.valid_to_ms IS NULL OR pos.timestamp_ms < rl.valid_to_ms)"
    )
}

/// Great-circle distance in NM between two SQL lat/lon expression pairs.
fn haversine_nm_sql(lat1: &str, lon1: &str, lat2: &str, lon2: &str) -> String {
    format!(
        "(2 * 3440.065 * ASIN(SQRT(\
           POWER(SIN(RADIANS(({lat2} - {lat1}) / 2)), 2) + \
           COS(RADIANS({lat1})) * COS(RADIANS({lat2})) \
             * POWER(SIN(RADIANS(({lon2} - {lon1}) / 2)), 2))))"
    )
}

/// SQL predicate: the fix in alias `p` is reachable from at least one of its
/// own aircraft's two fixes before or after at `PLAUSIBLE_MAX_SPEED_KT` (plus
/// jitter), or has no neighbour at all. `p` must carry the `prev_*`, `prev2_*`,
/// `next_*`, `next2_*` columns of [`NEIGHBOUR_COLUMNS_SQL`].
///
/// A decode glitch (seen live: one fix at 71°N 115°W mid-track over France) is
/// unreachable from every neighbour; a real fix is reachable from at least one.
/// The second neighbour on each side lets the fixes around a glitch see past it.
fn plausible_fix_sql(p: &str) -> String {
    let reach = |n: &str| {
        format!(
            "({p}.{n}_ms IS NOT NULL AND {dist} <= {MAX_KT} * ABS({p}.timestamp_ms - {p}.{n}_ms) / 3600000.0 + {SLACK})",
            dist = haversine_nm_sql(
                &format!("{p}.latitude"),
                &format!("{p}.longitude"),
                &format!("{p}.{n}_lat"),
                &format!("{p}.{n}_lon"),
            ),
            MAX_KT = PLAUSIBLE_MAX_SPEED_KT,
            SLACK = POSITION_JITTER_NM,
        )
    };
    format!(
        "(({p}.prev_ms IS NULL AND {p}.next_ms IS NULL) OR {} OR {} OR {} OR {})",
        reach("prev"),
        reach("prev2"),
        reach("next"),
        reach("next2"),
    )
}

/// SQL: the lowest speed (kt) at which any neighbour of the fix in alias `p`
/// reaches it -- for a speed reject, by how much the most lenient neighbour
/// misses. Coincident timestamps count as 1 ms apart, so the value stays finite.
fn implied_speed_sql(p: &str) -> String {
    let speed = |n: &str| {
        format!(
            "CASE WHEN {p}.{n}_ms IS NULL THEN NULL ELSE {dist} \
             / (GREATEST(ABS({p}.timestamp_ms - {p}.{n}_ms), 1) / 3600000.0) END",
            dist = haversine_nm_sql(
                &format!("{p}.latitude"),
                &format!("{p}.longitude"),
                &format!("{p}.{n}_lat"),
                &format!("{p}.{n}_lon"),
            ),
        )
    };
    format!(
        "LEAST({}, {}, {}, {})",
        speed("prev"),
        speed("prev2"),
        speed("next"),
        speed("next2")
    )
}

/// Speed rejects recorded before `implied_speed_kt` existed go back to
/// `positions`; the next sweep re-judges them and records the speed. One code
/// path computes it, rather than a second one reconstructing neighbours.
const REQUEUE_UNSPEEDED_REJECTS_SQL: &str = "
    BEGIN TRANSACTION;
    INSERT INTO positions
    SELECT hex_ident, callsign, latitude, longitude, altitude, ground_speed, track,
           vertical_rate, squawk, is_on_ground, timestamp_ms, source_id
    FROM rejected_positions
    WHERE reason = 'implausible_speed' AND implied_speed_kt IS NULL;
    DELETE FROM rejected_positions
    WHERE reason = 'implausible_speed' AND implied_speed_kt IS NULL;
    COMMIT;
";

/// Each position's own aircraft's two fixes before and after, for
/// [`plausible_fix_sql`]. Needs `WINDOW w AS (PARTITION BY hex_ident ORDER BY timestamp_ms)`.
const NEIGHBOUR_COLUMNS_SQL: &str = "\
    LAG(latitude, 1) OVER w AS prev_lat, LAG(longitude, 1) OVER w AS prev_lon, LAG(timestamp_ms, 1) OVER w AS prev_ms,
    LAG(latitude, 2) OVER w AS prev2_lat, LAG(longitude, 2) OVER w AS prev2_lon, LAG(timestamp_ms, 2) OVER w AS prev2_ms,
    LEAD(latitude, 1) OVER w AS next_lat, LEAD(longitude, 1) OVER w AS next_lon, LEAD(timestamp_ms, 1) OVER w AS next_ms,
    LEAD(latitude, 2) OVER w AS next2_lat, LEAD(longitude, 2) OVER w AS next2_lon, LEAD(timestamp_ms, 2) OVER w AS next2_ms";

const SCHEMA_OBSERVED_SQL: &str = r#"
    CREATE TABLE IF NOT EXISTS positions (
        hex_ident      TEXT    NOT NULL,
        callsign       TEXT,
        latitude       DOUBLE,
        longitude      DOUBLE,
        altitude       DOUBLE,
        ground_speed   DOUBLE,
        track          DOUBLE,
        vertical_rate  DOUBLE,
        squawk         TEXT,
        is_on_ground   BOOLEAN,
        timestamp_ms   BIGINT  NOT NULL,
        source_id      TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_positions_ts ON positions (timestamp_ms);
    CREATE INDEX IF NOT EXISTS idx_positions_hex_ts ON positions (hex_ident, timestamp_ms);

    -- Positions moved out of `positions` by `quarantine_positions_sync`: decode
    -- glitches kept for inspection. Same columns, plus why and when.
    CREATE TABLE IF NOT EXISTS rejected_positions (
        hex_ident      TEXT    NOT NULL,
        callsign       TEXT,
        latitude       DOUBLE,
        longitude      DOUBLE,
        altitude       DOUBLE,
        ground_speed   DOUBLE,
        track          DOUBLE,
        vertical_rate  DOUBLE,
        squawk         TEXT,
        is_on_ground   BOOLEAN,
        timestamp_ms   BIGINT  NOT NULL,
        source_id      TEXT,
        reason         TEXT    NOT NULL,
        distance_nm    DOUBLE,
        rejected_at_ms BIGINT  NOT NULL,
        -- implausible_speed only: the lowest speed (kt) any neighbour needs.
        implied_speed_kt DOUBLE
    );
    -- Tables created before implied_speed_kt existed.
    ALTER TABLE rejected_positions ADD COLUMN IF NOT EXISTS implied_speed_kt DOUBLE;

    CREATE INDEX IF NOT EXISTS idx_rejected_positions_ts ON rejected_positions (timestamp_ms);

    CREATE TABLE IF NOT EXISTS raw_messages (
        hex_ident         TEXT    NOT NULL,
        msg_type          TEXT,
        transmission_type INTEGER,
        timestamp_ms      BIGINT  NOT NULL,
        raw_message       TEXT    NOT NULL,
        source_id         TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_raw_msgs_ts ON raw_messages (timestamp_ms);
    CREATE INDEX IF NOT EXISTS idx_raw_msgs_hex_ts ON raw_messages (hex_ident, timestamp_ms);

    CREATE TABLE IF NOT EXISTS flights (
        flight_id      TEXT    PRIMARY KEY,
        hex_ident      TEXT    NOT NULL,
        flight_num     INTEGER NOT NULL,
        callsign       TEXT,
        position_count INTEGER NOT NULL DEFAULT 0,
        first_seen_ms  BIGINT  NOT NULL,
        last_seen_ms   BIGINT  NOT NULL,
        min_altitude   DOUBLE,
        max_altitude   DOUBLE
    );

    CREATE INDEX IF NOT EXISTS idx_flights_hex ON flights (hex_ident);
    CREATE INDEX IF NOT EXISTS idx_flights_last_seen ON flights (last_seen_ms);

    CREATE TABLE IF NOT EXISTS status_events (
        timestamp_ms   BIGINT  NOT NULL,
        event_type     TEXT    NOT NULL,
        status         TEXT    NOT NULL,
        detail         TEXT,
        source_id      TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_status_events_ts ON status_events (timestamp_ms);
    CREATE INDEX IF NOT EXISTS idx_status_events_type_ts ON status_events (event_type, timestamp_ms);

    CREATE TABLE IF NOT EXISTS weather_snapshots (
        source_id       TEXT    NOT NULL,
        valid_time_ms   BIGINT  NOT NULL,
        fetched_at_ms   BIGINT  NOT NULL,
        received_at_ms  BIGINT  NOT NULL,
        source          TEXT    NOT NULL,
        model           TEXT    NOT NULL,
        version         INTEGER NOT NULL,
        lat0            DOUBLE  NOT NULL,
        lon0            DOUBLE  NOT NULL,
        dlat            DOUBLE  NOT NULL,
        dlon            DOUBLE  NOT NULL,
        nlat            INTEGER NOT NULL,
        nlon            INTEGER NOT NULL,
        levels          TEXT    NOT NULL,
        payload         TEXT    NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_weather_snapshots_src_valid
        ON weather_snapshots (source_id, valid_time_ms);

    -- Receivers seen by this database, and where each one was when (SCD2).
    -- See receiver_history.rs for the period rules; storage/receivers.rs
    -- for how they are written.
    CREATE TABLE IF NOT EXISTS receivers (
        source_id       TEXT    PRIMARY KEY,
        name            TEXT,
        first_seen_ms   BIGINT  NOT NULL
    );

    CREATE TABLE IF NOT EXISTS receiver_locations (
        source_id       TEXT    NOT NULL,
        valid_from_ms   BIGINT  NOT NULL,
        valid_to_ms     BIGINT,
        latitude        DOUBLE  NOT NULL,
        longitude       DOUBLE  NOT NULL,
        altitude_ft     DOUBLE,
        origin          TEXT    NOT NULL,
        recorded_at_ms  BIGINT  NOT NULL,
        note            TEXT,
        PRIMARY KEY (source_id, valid_from_ms)
    );

    -- What OpenSky returned, recorded beside -- never into -- the receiver's
    -- own positions. See storage/opensky.rs.
    CREATE TABLE IF NOT EXISTS opensky_states (
        icao24            TEXT    NOT NULL,
        time_position_s   BIGINT  NOT NULL,
        fetched_ms        BIGINT  NOT NULL,
        data_time_s       BIGINT  NOT NULL,
        callsign          TEXT,
        latitude          DOUBLE  NOT NULL,
        longitude         DOUBLE  NOT NULL,
        altitude_ft       DOUBLE,
        ground_speed_kt   DOUBLE,
        track_deg         DOUBLE,
        vertical_rate_fpm DOUBLE,
        on_ground         BOOLEAN,
        matched           TEXT    NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_opensky_states_icao_time
        ON opensky_states (icao24, time_position_s);
    CREATE INDEX IF NOT EXISTS idx_opensky_states_time
        ON opensky_states (time_position_s);

    -- Ships heard by a receiver's AIS antenna (ais-connector). See storage/ais.rs.
    CREATE TABLE IF NOT EXISTS ais_positions (
        timestamp_ms  BIGINT  NOT NULL,
        receiver_id   TEXT,
        mmsi          BIGINT  NOT NULL,
        -- NULL for a long-range report (27); see ais::migrate_ais_positions.
        vessel_class  TEXT,
        msg_type      INTEGER NOT NULL,
        latitude      DOUBLE  NOT NULL,
        longitude     DOUBLE  NOT NULL,
        sog_kn        DOUBLE,
        cog_deg       DOUBLE,
        heading_deg   INTEGER,
        nav_status    INTEGER,
        rot_deg_min   DOUBLE,
        -- SAR aircraft (type 9) only. Last, as ADD COLUMN puts it on old files.
        altitude_m    INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_ais_positions_mmsi_time
        ON ais_positions (mmsi, timestamp_ms);
    CREATE INDEX IF NOT EXISTS idx_ais_positions_time
        ON ais_positions (timestamp_ms);

    -- Fixed AIS stations: base stations (4/11) and aids to navigation (21).
    CREATE TABLE IF NOT EXISTS ais_stations (
        mmsi          BIGINT  PRIMARY KEY,
        kind          TEXT    NOT NULL,
        name          TEXT,
        aid_type      INTEGER,
        latitude      DOUBLE,
        longitude     DOUBLE,
        virtual_aid   BOOLEAN,
        off_position  BOOLEAN,
        epfd          INTEGER,
        length_m      INTEGER,
        beam_m        INTEGER,
        last_utc_ms   BIGINT,
        receiver_id   TEXT,
        first_seen_ms BIGINT  NOT NULL,
        last_seen_ms  BIGINT  NOT NULL
    );

    -- Safety text, binary and link-management messages, whole in details_json.
    CREATE TABLE IF NOT EXISTS ais_messages (
        timestamp_ms  BIGINT  NOT NULL,
        receiver_id   TEXT,
        msg_type      INTEGER NOT NULL,
        mmsi          BIGINT  NOT NULL,
        dest_mmsi     BIGINT,
        dac           INTEGER,
        fi            INTEGER,
        text          TEXT,
        payload_hex   TEXT,
        details_json  TEXT    NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ais_messages_time
        ON ais_messages (timestamp_ms);

    CREATE TABLE IF NOT EXISTS ais_vessels (
        mmsi          BIGINT  PRIMARY KEY,
        vessel_class  TEXT,
        name          TEXT,
        callsign      TEXT,
        imo           BIGINT,
        ship_type     INTEGER,
        length_m      INTEGER,
        beam_m        INTEGER,
        draught_m     DOUBLE,
        destination   TEXT,
        eta           TEXT,
        first_seen_ms BIGINT  NOT NULL,
        last_seen_ms  BIGINT  NOT NULL
    );

    CREATE TABLE IF NOT EXISTS opensky_tracks (
        icao24          TEXT    NOT NULL,
        start_time_s    BIGINT  NOT NULL,
        end_time_s      BIGINT  NOT NULL,
        callsign        TEXT,
        fetched_ms      BIGINT  NOT NULL,
        waypoint_count  INTEGER NOT NULL,
        path_json       TEXT    NOT NULL,
        PRIMARY KEY (icao24, start_time_s)
    );

"#;

/// Tables this process owns in every mode: they are *authored* by the user,
/// not recorded from a feed, so they stay local even when observed data comes
/// from a remote daemon.
const SCHEMA_AUTHORED_SQL: &str = r#"
    CREATE TABLE IF NOT EXISTS events_of_interest (
        id                  TEXT    PRIMARY KEY,
        title               TEXT    NOT NULL,
        description         TEXT    NOT NULL,
        timestamp_ms        BIGINT  NOT NULL,
        end_timestamp_ms    BIGINT,
        latitude            DOUBLE,
        longitude           DOUBLE,
        bbox_north          DOUBLE,
        bbox_south          DOUBLE,
        bbox_east           DOUBLE,
        bbox_west           DOUBLE,
        source              TEXT    NOT NULL DEFAULT 'user',
        category            TEXT,
        metadata            TEXT,
        linked_hex_idents   TEXT,
        created_at_ms       BIGINT  NOT NULL,
        updated_at_ms       BIGINT  NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_eoi_ts ON events_of_interest (timestamp_ms);
    CREATE INDEX IF NOT EXISTS idx_eoi_created ON events_of_interest (created_at_ms);
    CREATE INDEX IF NOT EXISTS idx_eoi_source ON events_of_interest (source);
    CREATE INDEX IF NOT EXISTS idx_eoi_category ON events_of_interest (category);

    CREATE TABLE IF NOT EXISTS scenarios (
        id            TEXT   PRIMARY KEY,
        name          TEXT   NOT NULL,
        description   TEXT   NOT NULL DEFAULT '',
        origin_lat    DOUBLE,
        origin_lng    DOUBLE,
        tags          TEXT,
        created_at_ms BIGINT NOT NULL,
        updated_at_ms BIGINT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_scenarios_updated ON scenarios (updated_at_ms);

    CREATE TABLE IF NOT EXISTS scenario_tracks (
        id             TEXT    PRIMARY KEY,
        scenario_id    TEXT    NOT NULL,
        ordinal        INTEGER NOT NULL DEFAULT 0,
        hex_ident      TEXT    NOT NULL,
        callsign       TEXT    NOT NULL,
        category       TEXT    NOT NULL,
        start_offset_s DOUBLE  NOT NULL DEFAULT 0,
        waypoints_json TEXT    NOT NULL,
        request_json   TEXT,
        created_at_ms  BIGINT  NOT NULL,
        updated_at_ms  BIGINT  NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_scenario_tracks_scenario ON scenario_tracks (scenario_id, ordinal);

    CREATE TABLE IF NOT EXISTS aircraft_info (
        hex_ident       TEXT    PRIMARY KEY,
        found           BOOLEAN NOT NULL,
        icao_type       TEXT,
        type_name       TEXT,
        manufacturer    TEXT,
        registration    TEXT,
        owner           TEXT,
        owner_country   TEXT,
        photo_url       TEXT,
        photo_thumb_url TEXT,
        fetched_at_ms   BIGINT  NOT NULL,
        provider        TEXT
    );
    -- Caches created before the hexdb fallback: NULL means adsbdb.
    ALTER TABLE aircraft_info ADD COLUMN IF NOT EXISTS provider TEXT;
    ALTER TABLE aircraft_info ADD COLUMN IF NOT EXISTS operator_icao TEXT;

    CREATE TABLE IF NOT EXISTS flight_routes (
        callsign         TEXT    PRIMARY KEY,
        found            BOOLEAN NOT NULL,
        airline_name     TEXT,
        airline_icao     TEXT,
        airline_iata     TEXT,
        origin_icao      TEXT,
        origin_iata      TEXT,
        origin_name      TEXT,
        origin_city      TEXT,
        origin_country   TEXT,
        origin_lat       DOUBLE,
        origin_lon       DOUBLE,
        dest_icao        TEXT,
        dest_iata        TEXT,
        dest_name        TEXT,
        dest_city        TEXT,
        dest_country     TEXT,
        dest_lat         DOUBLE,
        dest_lon         DOUBLE,
        fetched_at_ms    BIGINT  NOT NULL,
        provider         TEXT
    );
    ALTER TABLE flight_routes ADD COLUMN IF NOT EXISTS provider TEXT;
    -- Intermediate stops as a JSON array of airports, and the source's date.
    ALTER TABLE flight_routes ADD COLUMN IF NOT EXISTS stops_json TEXT;
    ALTER TABLE flight_routes ADD COLUMN IF NOT EXISTS updated_at TEXT;

    -- Airports looked up on their own, to place a route's stop that came
    -- without coordinates.
    CREATE TABLE IF NOT EXISTS airports (
        icao          TEXT    PRIMARY KEY,
        iata          TEXT,
        name          TEXT,
        city          TEXT,
        country       TEXT,
        latitude      DOUBLE,
        longitude     DOUBLE,
        fetched_at_ms BIGINT  NOT NULL
    );
"#;

impl StorageHandle {
    /// Open or create a DuckDB database.
    ///
    /// If `config.db_path` is `None`, an in-memory database is created (useful for tests).
    /// If a file path is given, parent directories are created automatically.
    pub fn open(config: StorageConfig) -> Result<Self, StorageError> {
        let is_remote = config.remote.is_some();
        let conn = match &config.db_path {
            Some(path) => {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                Connection::open(path)?
            }
            None => Connection::open_in_memory()?,
        };

        // Authored tables (scenarios, events of interest) are always local:
        // they are written by whoever is using this app, not recorded from a
        // feed.
        conn.execute_batch(SCHEMA_AUTHORED_SQL)?;
        conn.execute_batch(sql_workbook::SCHEMA_SQL_WORKBOOK)?;

        match &config.remote {
            // Embedded mode: this process owns everything.
            None => {
                conn.execute_batch(SCHEMA_OBSERVED_SQL)?;
                ais::migrate_ais_positions(&conn)?;
                conn.execute_batch(REQUEUE_UNSPEEDED_REJECTS_SQL)?;
            }

            // Remote mode: the daemon owns the observed tables. Attaching its
            // catalog and creating views under the *same names* means every
            // existing query works untouched -- `SELECT ... FROM positions`
            // resolves to the remote table.
            //
            // Note the observed schema is deliberately NOT created here. If it
            // were, the views could not take those names, and dropping real
            // tables to make room would destroy a user's local history.
            Some(remote) => {
                share::load_extension(&conn)?;
                conn.execute_batch(&share::attach_sql(remote, REMOTE_CATALOG))?;
                // Per table, and tolerant. A daemon older than this client
                // simply does not have every table we know about, and DuckDB
                // binds a view body at CREATE time -- so one missing table in a
                // single batch would abort the open and leave the user with no
                // remote history at all, rather than merely no weather.
                for (table, sql) in share::remote_view_statements(REMOTE_CATALOG) {
                    if let Err(e) = conn.execute_batch(&sql) {
                        warn!(
                            "Remote view for '{table}' unavailable ({e}); \
                             continuing without it"
                        );
                    }
                }
                info!("Attached remote observed data at {}", remote.uri);
            }
        }

        info!(
            "Storage opened: {}",
            config
                .db_path
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| ":memory:".to_string())
        );

        let auto_start_sharing = config.share.as_ref().is_some_and(|s| s.auto_start);

        let handle = Self {
            inner: Arc::new(Mutex::new(Storage {
                conn,
                source_id: config.source_id,
                gap_threshold_ms: config.gap_threshold_ms,
                flight_tracker: HashMap::new(),
                share_config: config.share,
                share_status: ShareStatus::Off,
                reaper: None,
                is_remote,
            })),
        };

        // Both of these are ingest-side concerns, and both are skipped in
        // remote mode.
        //
        // `bootstrap_flights_sync` INSERTs into `flights` by scanning
        // `positions`. Against an attached catalog that is a write to tables
        // the daemon owns -- and Quack rejects it outright with "Multiple
        // streaming scans or streaming scans + CTAS / insert in the same
        // query are not currently supported". The flight tracker is likewise
        // only consulted when assigning flight_id during `insert_batch`, which
        // a remote client never performs: the daemon does that, and its
        // single-writer tracker is correct precisely because it is single.
        if !is_remote {
            handle.bootstrap_flights_sync()?;
            handle.rebuild_flight_tracker_sync()?;
        }

        // Sharing is a convenience, never a precondition for storage working.
        // A failure here (most likely: no network to fetch the `quack`
        // extension) is recorded as `Unavailable` and the handle is still
        // returned — the app runs exactly as it would with sharing off.
        if auto_start_sharing {
            let _ = handle.start_sharing_sync();
        }

        Ok(handle)
    }

    /// Expose this database over the Quack protocol so other DuckDB clients
    /// can `ATTACH` to it.
    ///
    /// Idempotent: if sharing is already active, the existing [`ShareInfo`]
    /// is returned rather than starting a second server.
    ///
    /// On failure the status becomes [`ShareStatus::Unavailable`] carrying the
    /// reason, *and* the error is returned, so a UI-driven call can surface
    /// what went wrong while `open()` can ignore it.
    pub fn start_sharing_sync(&self) -> Result<ShareInfo, StorageError> {
        let mut storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        if let ShareStatus::Active(info) = &storage.share_status {
            return Ok(info.clone());
        }

        let cfg = storage.share_config.clone().unwrap_or_default();
        let started = share::start(&storage.conn, &cfg).and_then(|info| {
            // A limit asked for and not enforced fails the start, as a
            // rejected memory limit does.
            let Some(secs) = cfg.limits.max_query_seconds else {
                return Ok((info, None));
            };
            match share::Reaper::start(&storage.conn, &info, std::time::Duration::from_secs(secs)) {
                Ok(reaper) => Ok((info, Some(reaper))),
                Err(e) => {
                    let _ = share::stop(&storage.conn, &info.listen_uri);
                    Err(e)
                }
            }
        });
        match started {
            Ok((info, reaper)) => {
                storage.share_status = ShareStatus::Active(info.clone());
                storage.reaper = reaper;
                Ok(info)
            }
            Err(e) => {
                let reason = e.to_string();
                warn!("Could not share database over Quack: {reason}");
                storage.share_status = ShareStatus::Unavailable { reason };
                Err(e)
            }
        }
    }

    /// Stop exposing this database. No-op when sharing is not active.
    pub fn stop_sharing_sync(&self) -> Result<(), StorageError> {
        let mut storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let listen_uri = match &storage.share_status {
            ShareStatus::Active(info) => info.listen_uri.clone(),
            _ => return Ok(()),
        };

        if let Some(reaper) = storage.reaper.take() {
            reaper.stop();
        }
        share::stop(&storage.conn, &listen_uri)?;
        storage.share_status = ShareStatus::Off;
        Ok(())
    }

    /// Current sharing state.
    pub fn sharing_status_sync(&self) -> Result<ShareStatus, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;
        Ok(storage.share_status.clone())
    }

    /// Async wrapper around [`Self::start_sharing_sync`].
    pub async fn start_sharing(&self) -> Result<ShareInfo, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.start_sharing_sync())
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Async wrapper around [`Self::stop_sharing_sync`].
    pub async fn stop_sharing(&self) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.stop_sharing_sync())
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Async wrapper around [`Self::sharing_status_sync`].
    pub async fn sharing_status(&self) -> Result<ShareStatus, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.sharing_status_sync())
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// One-time migration: populate `flights` table from existing positions using
    /// window functions. Only runs if `flights` is empty and `positions` has data.
    fn bootstrap_flights_sync(&self) -> Result<(), StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let flight_count: i64 =
            storage
                .conn
                .query_row("SELECT COUNT(*) FROM flights", [], |row| row.get(0))?;
        let pos_count: i64 =
            storage
                .conn
                .query_row("SELECT COUNT(*) FROM positions", [], |row| row.get(0))?;

        if flight_count > 0 || pos_count == 0 {
            return Ok(());
        }

        let gap = storage.gap_threshold_ms;
        info!(
            "Bootstrapping flights table from {} existing positions...",
            pos_count
        );

        storage.conn.execute_batch(&format!(
            "INSERT INTO flights (flight_id, hex_ident, flight_num, callsign,
                                  position_count, first_seen_ms, last_seen_ms,
                                  min_altitude, max_altitude)
             WITH ordered AS (
                 SELECT hex_ident, callsign, altitude, timestamp_ms,
                        LAG(timestamp_ms) OVER (PARTITION BY hex_ident ORDER BY timestamp_ms) AS prev_ts
                 FROM positions
             ),
             segmented AS (
                 SELECT *,
                        SUM(CASE WHEN prev_ts IS NULL OR timestamp_ms - prev_ts > {gap} THEN 1 ELSE 0 END)
                            OVER (PARTITION BY hex_ident ORDER BY timestamp_ms) - 1 AS flight_num
                 FROM ordered
             )
             SELECT hex_ident || '_' || CAST(flight_num AS INTEGER),
                    hex_ident, CAST(flight_num AS INTEGER),
                    MAX(callsign), COUNT(*),
                    MIN(timestamp_ms), MAX(timestamp_ms),
                    MIN(altitude), MAX(altitude)
             FROM segmented
             GROUP BY hex_ident, flight_num"
        ))?;

        let bootstrapped: i64 =
            storage
                .conn
                .query_row("SELECT COUNT(*) FROM flights", [], |row| row.get(0))?;
        info!(
            "Bootstrapped {} flights from existing positions",
            bootstrapped
        );

        Ok(())
    }

    /// Rebuild the in-memory flight tracker from the `flights` table.
    /// Loads the latest flight per hex_ident so incremental updates resume correctly.
    fn rebuild_flight_tracker_sync(&self) -> Result<(), StorageError> {
        let mut storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        // Collect results first to avoid borrow conflict with flight_tracker mutation
        let entries: Vec<(String, String, u32, i64)> = {
            let mut stmt = storage.conn.prepare(
                "SELECT f.hex_ident, f.flight_id, f.flight_num, f.last_seen_ms
                 FROM flights f
                 INNER JOIN (
                     SELECT hex_ident, MAX(flight_num) AS max_num
                     FROM flights
                     GROUP BY hex_ident
                 ) latest ON f.hex_ident = latest.hex_ident AND f.flight_num = latest.max_num",
            )?;

            stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i32>(2)? as u32,
                    row.get::<_, i64>(3)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?
        };

        storage.flight_tracker.clear();
        for (hex_ident, flight_id, flight_num, last_seen_ms) in entries {
            storage.flight_tracker.insert(
                hex_ident,
                ActiveFlight {
                    flight_id,
                    flight_num,
                    last_seen_ms,
                },
            );
        }

        Ok(())
    }

    /// Batch insert parsed positions (synchronous).
    ///
    /// Converts `AircraftPosition.timestamp` (string) to epoch milliseconds using `tz`.
    /// Positions without lat/lon are still stored (partial updates are valid in SBS-1).
    pub fn insert_batch_sync(
        &self,
        positions: &[AircraftPosition],
        tz: &str,
    ) -> Result<(), StorageError> {
        self.insert_batch_impl(None, positions, tz)
    }

    /// As [`Self::insert_batch_sync`], stamping `source_id` instead of the
    /// handle's own: one recorder writing several receivers' data.
    pub fn insert_batch_for_sync(
        &self,
        source_id: &str,
        positions: &[AircraftPosition],
        tz: &str,
    ) -> Result<(), StorageError> {
        self.insert_batch_impl(Some(source_id), positions, tz)
    }

    fn insert_batch_impl(
        &self,
        source_id: Option<&str>,
        positions: &[AircraftPosition],
        tz: &str,
    ) -> Result<(), StorageError> {
        if positions.is_empty() {
            return Ok(());
        }

        let mut storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;
        let source_id = source_id.map_or_else(|| storage.source_id.clone(), str::to_string);

        // Phase 1: Insert positions via appender (existing logic)
        // Collect (pos, timestamp_ms) for flight updates in phase 2
        let mut batch_with_ts: Vec<(&AircraftPosition, i64)> = Vec::with_capacity(positions.len());

        {
            let mut appender = storage.conn.appender("positions")?;

            for pos in positions {
                // A fix is stored at the time its own message was received,
                // not at whichever subtype was merged last.
                let timestamp_ms = pos.position_time_ms.unwrap_or_else(|| {
                    let ts = pos.position_timestamp.as_deref().unwrap_or(&pos.timestamp);
                    parse_timestamp_to_ms(ts, tz)
                });

                appender.append_row(params![
                    pos.hex_ident,
                    pos.callsign,
                    pos.latitude,
                    pos.longitude,
                    pos.altitude,
                    pos.ground_speed,
                    pos.track,
                    pos.vertical_rate,
                    pos.squawk,
                    pos.is_on_ground,
                    timestamp_ms,
                    source_id,
                ])?;

                batch_with_ts.push((pos, timestamp_ms));
            }

            appender.flush()?;
        }
        // Appender dropped here — conn borrow released

        if let Some(newest) = batch_with_ts.iter().map(|(_, ms)| *ms).max() {
            check_dump1090_clock(newest);
        }

        // Phase 2: Incrementally update flights table
        // Collect new flights (INSERTs) and aggregated updates per flight_id
        struct FlightInsert {
            flight_id: String,
            hex_ident: String,
            flight_num: u32,
            callsign: Option<String>,
            timestamp_ms: i64,
            altitude: Option<f64>,
        }
        struct AggregatedFlightUpdate {
            flight_id: String,
            position_count: u32,
            last_callsign: Option<String>,
            max_timestamp_ms: i64,
            min_altitude: Option<f64>,
            max_altitude: Option<f64>,
        }

        let mut inserts: Vec<FlightInsert> = Vec::new();
        // Aggregate updates per flight_id: O(unique_aircraft) entries instead of O(positions)
        let mut updates: HashMap<String, AggregatedFlightUpdate> = HashMap::new();
        let gap_threshold = storage.gap_threshold_ms;

        for (pos, ts_ms) in &batch_with_ts {
            let hex = &pos.hex_ident;

            match storage.flight_tracker.get(hex.as_str()) {
                Some(active) if (*ts_ms - active.last_seen_ms) <= gap_threshold => {
                    // Extend existing flight — aggregate into HashMap
                    updates
                        .entry(active.flight_id.clone())
                        .and_modify(|agg| {
                            agg.position_count += 1;
                            agg.max_timestamp_ms = agg.max_timestamp_ms.max(*ts_ms);
                            if let Some(alt) = pos.altitude {
                                agg.min_altitude =
                                    Some(agg.min_altitude.map_or(alt, |m: f64| m.min(alt)));
                                agg.max_altitude =
                                    Some(agg.max_altitude.map_or(alt, |m: f64| m.max(alt)));
                            }
                            if pos.callsign.is_some() {
                                agg.last_callsign.clone_from(&pos.callsign);
                            }
                        })
                        .or_insert(AggregatedFlightUpdate {
                            flight_id: active.flight_id.clone(),
                            position_count: 1,
                            last_callsign: pos.callsign.clone(),
                            max_timestamp_ms: *ts_ms,
                            min_altitude: pos.altitude,
                            max_altitude: pos.altitude,
                        });
                    // Update tracker in-place
                    let active_mut = storage.flight_tracker.get_mut(hex.as_str()).unwrap();
                    active_mut.last_seen_ms = *ts_ms;
                }
                _ => {
                    // Gap exceeded or first time seeing this hex → new flight
                    let flight_num = match storage.flight_tracker.get(hex.as_str()) {
                        Some(active) => active.flight_num + 1,
                        None => 0,
                    };
                    let flight_id = format!("{}_{}", hex, flight_num);

                    inserts.push(FlightInsert {
                        flight_id: flight_id.clone(),
                        hex_ident: hex.clone(),
                        flight_num,
                        callsign: pos.callsign.clone(),
                        timestamp_ms: *ts_ms,
                        altitude: pos.altitude,
                    });

                    // Update tracker
                    storage.flight_tracker.insert(
                        hex.clone(),
                        ActiveFlight {
                            flight_id,
                            flight_num,
                            last_seen_ms: *ts_ms,
                        },
                    );
                }
            }
        }

        // Both steps are set-based. They used to be one statement per aircraft
        // (~2 ms each in DuckDB): 4.2 s for a 2000-aircraft flush, during
        // which the ingest loop read nothing and dropped 87% of its lines
        // (docs/LOAD_TEST.md). Order matters: a hex first seen in this batch
        // is inserted, then extended by its later positions in the same batch.

        // New flights: one appender, like the positions above.
        if !inserts.is_empty() {
            let mut appender = storage.conn.appender("flights")?;
            for ins in &inserts {
                appender.append_row(params![
                    ins.flight_id,
                    ins.hex_ident,
                    ins.flight_num,
                    ins.callsign,
                    1,
                    ins.timestamp_ms,
                    ins.timestamp_ms,
                    ins.altitude,
                    ins.altitude,
                ])?;
            }
            appender.flush()?;
        }

        // Extended flights: stage the per-flight aggregates in a temp table,
        // then apply them all with one UPDATE ... FROM.
        if !updates.is_empty() {
            storage.conn.execute_batch(
                "CREATE TEMP TABLE IF NOT EXISTS flight_update_stage (
                    flight_id VARCHAR, max_ts BIGINT, cnt INTEGER, callsign VARCHAR,
                    min_alt DOUBLE, max_alt DOUBLE
                 );
                 DELETE FROM flight_update_stage;",
            )?;
            {
                let mut appender = storage.conn.appender("flight_update_stage")?;
                for upd in updates.values() {
                    appender.append_row(params![
                        upd.flight_id,
                        upd.max_timestamp_ms,
                        upd.position_count,
                        upd.last_callsign,
                        upd.min_altitude,
                        upd.max_altitude,
                    ])?;
                }
                appender.flush()?;
            }
            storage.conn.execute_batch(
                "UPDATE flights SET
                    last_seen_ms = GREATEST(flights.last_seen_ms, s.max_ts),
                    position_count = flights.position_count + s.cnt,
                    callsign = COALESCE(s.callsign, flights.callsign),
                    min_altitude = LEAST(COALESCE(flights.min_altitude, s.min_alt),
                                         COALESCE(s.min_alt, flights.min_altitude)),
                    max_altitude = GREATEST(COALESCE(flights.max_altitude, s.max_alt),
                                            COALESCE(s.max_alt, flights.max_altitude))
                 FROM flight_update_stage s
                 WHERE flights.flight_id = s.flight_id;
                 DELETE FROM flight_update_stage;",
            )?;
        }

        Ok(())
    }

    /// Query positions within a bounding box and optional time window (synchronous).
    ///
    /// Results are sorted by (hex_ident, timestamp_ms).
    pub fn query_bbox_sync(&self, query: BboxQuery) -> Result<Vec<PositionRecord>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut sql = String::from(
            "SELECT hex_ident, callsign, latitude, longitude, altitude,
                    ground_speed, track, vertical_rate, squawk, is_on_ground, timestamp_ms
             FROM positions
             WHERE latitude BETWEEN ? AND ?
               AND longitude BETWEEN ? AND ?
               AND latitude IS NOT NULL
               AND longitude IS NOT NULL",
        );

        if query.start_ms.is_some() {
            sql.push_str(" AND timestamp_ms >= ?");
        }
        if query.end_ms.is_some() {
            sql.push_str(" AND timestamp_ms <= ?");
        }

        sql.push_str(" ORDER BY hex_ident, timestamp_ms LIMIT ?");

        let mut stmt = storage.conn.prepare(&sql)?;

        // Build parameter list dynamically
        let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = vec![
            Box::new(query.south),
            Box::new(query.north),
            Box::new(query.west),
            Box::new(query.east),
        ];

        if let Some(start) = query.start_ms {
            params_vec.push(Box::new(start));
        }
        if let Some(end) = query.end_ms {
            params_vec.push(Box::new(end));
        }
        params_vec.push(Box::new(query.limit as i64));

        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();

        let rows = stmt
            .query_map(params_refs.as_slice(), |row| {
                Ok(PositionRecord {
                    hex_ident: row.get(0)?,
                    callsign: row.get(1)?,
                    latitude: row.get(2)?,
                    longitude: row.get(3)?,
                    altitude: row.get(4)?,
                    ground_speed: row.get(5)?,
                    track: row.get(6)?,
                    vertical_rate: row.get(7)?,
                    squawk: row.get(8)?,
                    is_on_ground: row.get(9)?,
                    timestamp_ms: row.get(10)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(rows)
    }

    /// Query positions in a bounding box as Arrow IPC bytes (synchronous).
    pub fn query_bbox_arrow_sync(&self, query: BboxQuery) -> Result<Vec<u8>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut sql = String::from(
            "SELECT hex_ident, callsign, latitude, longitude, altitude,
                    ground_speed, track, vertical_rate, squawk, is_on_ground, timestamp_ms
             FROM positions
             WHERE latitude BETWEEN ? AND ?
               AND longitude BETWEEN ? AND ?
               AND latitude IS NOT NULL
               AND longitude IS NOT NULL",
        );

        let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = vec![
            Box::new(query.south),
            Box::new(query.north),
            Box::new(query.west),
            Box::new(query.east),
        ];

        if let Some(start) = query.start_ms {
            sql.push_str(" AND timestamp_ms >= ?");
            params_vec.push(Box::new(start));
        }
        if let Some(end) = query.end_ms {
            sql.push_str(" AND timestamp_ms <= ?");
            params_vec.push(Box::new(end));
        }

        sql.push_str(" ORDER BY hex_ident, timestamp_ms LIMIT ?");
        params_vec.push(Box::new(query.limit as i64));

        let mut stmt = storage.conn.prepare(&sql)?;
        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();

        let arrow_result = stmt.query_arrow(params_refs.as_slice())?;
        write_arrow_ipc(arrow_result)
    }

    /// Get trajectory for a single aircraft (synchronous).
    ///
    /// Returns positions sorted by timestamp_ms.
    pub fn get_trajectory_sync(
        &self,
        query: TrajectoryQuery,
    ) -> Result<Vec<PositionRecord>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut sql = String::from(
            "SELECT hex_ident, callsign, latitude, longitude, altitude,
                    ground_speed, track, vertical_rate, squawk, is_on_ground, timestamp_ms
             FROM positions
             WHERE hex_ident = ?
               AND latitude IS NOT NULL
               AND longitude IS NOT NULL",
        );

        if query.start_ms.is_some() {
            sql.push_str(" AND timestamp_ms >= ?");
        }
        if query.end_ms.is_some() {
            sql.push_str(" AND timestamp_ms <= ?");
        }

        sql.push_str(" ORDER BY timestamp_ms");

        let mut stmt = storage.conn.prepare(&sql)?;

        let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = vec![Box::new(query.hex_ident)];

        if let Some(start) = query.start_ms {
            params_vec.push(Box::new(start));
        }
        if let Some(end) = query.end_ms {
            params_vec.push(Box::new(end));
        }

        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();

        let rows = stmt
            .query_map(params_refs.as_slice(), |row| {
                Ok(PositionRecord {
                    hex_ident: row.get(0)?,
                    callsign: row.get(1)?,
                    latitude: row.get(2)?,
                    longitude: row.get(3)?,
                    altitude: row.get(4)?,
                    ground_speed: row.get(5)?,
                    track: row.get(6)?,
                    vertical_rate: row.get(7)?,
                    squawk: row.get(8)?,
                    is_on_ground: row.get(9)?,
                    timestamp_ms: row.get(10)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(rows)
    }

    /// Batch-fetch trajectories as Arrow IPC bytes (synchronous).
    ///
    /// Acquires the DuckDB Mutex once for all queries. Each query's results
    /// are tagged with a `flight_id` column so the caller can partition them.
    /// Returns Arrow IPC stream format bytes.
    pub fn get_trajectories_batch_arrow_sync(
        &self,
        queries: &[(TrajectoryQuery, String)], // (query, flight_id)
    ) -> Result<Vec<u8>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut buf = Vec::new();
        let mut writer: Option<StreamWriter<&mut Vec<u8>>> = None;
        let mut extended_schema_ref: Option<Arc<arrow::datatypes::Schema>> = None;

        for (query, flight_id) in queries {
            let mut sql = String::from(
                "SELECT hex_ident, callsign, latitude, longitude, altitude,
                        ground_speed, track, vertical_rate, squawk, is_on_ground, timestamp_ms
                 FROM positions
                 WHERE hex_ident = ?
                   AND latitude IS NOT NULL
                   AND longitude IS NOT NULL",
            );

            if query.start_ms.is_some() {
                sql.push_str(" AND timestamp_ms >= ?");
            }
            if query.end_ms.is_some() {
                sql.push_str(" AND timestamp_ms <= ?");
            }
            sql.push_str(" ORDER BY timestamp_ms");

            let mut stmt = storage.conn.prepare(&sql)?;

            let mut params_vec: Vec<Box<dyn duckdb::ToSql>> =
                vec![Box::new(query.hex_ident.clone())];
            if let Some(start) = query.start_ms {
                params_vec.push(Box::new(start));
            }
            if let Some(end) = query.end_ms {
                params_vec.push(Box::new(end));
            }
            let params_refs: Vec<&dyn duckdb::ToSql> =
                params_vec.iter().map(|p| p.as_ref()).collect();

            let arrow_result = stmt.query_arrow(params_refs.as_slice())?;
            let query_schema = arrow_result.get_schema();

            // Build extended schema with flight_id column on first batch
            if writer.is_none() {
                use arrow::datatypes::{DataType, Field, Schema};

                let mut fields = query_schema.fields().to_vec();
                fields.push(Arc::new(Field::new("flight_id", DataType::Utf8, false)));
                let schema = Arc::new(Schema::new(fields));
                extended_schema_ref = Some(schema.clone());

                writer = Some(
                    StreamWriter::try_new(&mut buf, &schema)
                        .map_err(|e| StorageError::Query(format!("Arrow writer init: {e}")))?,
                );
            }

            let w = writer.as_mut().unwrap();
            let schema = extended_schema_ref.as_ref().unwrap();

            for batch in arrow_result {
                use arrow::array::StringArray;
                use arrow::record_batch::RecordBatch;

                // Add flight_id column to this batch
                let flight_id_col = StringArray::from(vec![flight_id.as_str(); batch.num_rows()]);
                let mut columns: Vec<Arc<dyn arrow::array::Array>> = batch.columns().to_vec();
                columns.push(Arc::new(flight_id_col));

                let extended_batch = RecordBatch::try_new(schema.clone(), columns)
                    .map_err(|e| StorageError::Query(format!("Arrow batch extend: {e}")))?;

                w.write(&extended_batch)
                    .map_err(|e| StorageError::Query(format!("Arrow write: {e}")))?;
            }
        }

        if let Some(w) = writer.as_mut() {
            w.finish()
                .map_err(|e| StorageError::Query(format!("Arrow finish: {e}")))?;
        }

        Ok(buf)
    }

    /// Fetch ALL trajectories as Arrow IPC bytes (synchronous).
    ///
    /// Joins positions with the flights table to get flight_id.
    /// Single query — much faster than per-flight batch when loading all flights.
    /// Optional time bounds filter positions globally.
    pub fn get_all_trajectories_arrow_sync(
        &self,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
    ) -> Result<Vec<u8>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut sql = String::from(
            "SELECT p.hex_ident, p.callsign, p.latitude, p.longitude, p.altitude,
                    p.ground_speed, p.track, p.vertical_rate, p.squawk, p.is_on_ground,
                    p.timestamp_ms, f.flight_id
             FROM positions p
             JOIN flights f ON p.hex_ident = f.hex_ident
               AND p.timestamp_ms >= f.first_seen_ms
               AND p.timestamp_ms <= f.last_seen_ms
             WHERE p.latitude IS NOT NULL
               AND p.longitude IS NOT NULL",
        );

        let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = Vec::new();
        if let Some(start) = start_ms {
            sql.push_str(" AND p.timestamp_ms >= ?");
            params_vec.push(Box::new(start));
        }
        if let Some(end) = end_ms {
            sql.push_str(" AND p.timestamp_ms <= ?");
            params_vec.push(Box::new(end));
        }
        sql.push_str(" ORDER BY f.flight_id, p.timestamp_ms");

        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();

        let mut stmt = storage.conn.prepare(&sql)?;
        let arrow_result = stmt.query_arrow(params_refs.as_slice())?;

        let mut buf = Vec::new();
        let mut writer: Option<StreamWriter<&mut Vec<u8>>> = None;

        for batch in arrow_result {
            if batch.num_rows() == 0 {
                continue;
            }
            if writer.is_none() {
                let schema = batch.schema();
                writer = Some(
                    StreamWriter::try_new(&mut buf, &schema)
                        .map_err(|e| StorageError::Query(format!("Arrow writer init: {e}")))?,
                );
            }
            writer
                .as_mut()
                .unwrap()
                .write(&batch)
                .map_err(|e| StorageError::Query(format!("Arrow write: {e}")))?;
        }

        if let Some(w) = writer.as_mut() {
            w.finish()
                .map_err(|e| StorageError::Query(format!("Arrow finish: {e}")))?;
        }

        Ok(buf)
    }

    /// Get summary of distinct aircraft in a time window (synchronous).
    pub fn get_aircraft_summary_sync(
        &self,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
    ) -> Result<Vec<AircraftSummary>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let (sql, params_vec) = aircraft_summary_query(start_ms, end_ms);
        let mut stmt = storage.conn.prepare(&sql)?;
        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();

        let rows = stmt
            .query_map(params_refs.as_slice(), |row| {
                Ok(AircraftSummary {
                    hex_ident: row.get(0)?,
                    callsign: row.get(1)?,
                    position_count: row.get::<_, i64>(2)? as u64,
                    first_seen_ms: row.get(3)?,
                    last_seen_ms: row.get(4)?,
                    min_altitude: row.get(5)?,
                    max_altitude: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(rows)
    }

    /// [`Self::get_aircraft_summary_sync`] as Arrow IPC bytes, columns named
    /// like [`AircraftSummary`]'s fields. Empty when no aircraft matches.
    pub fn get_aircraft_summary_arrow_sync(
        &self,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
    ) -> Result<Vec<u8>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;
        let (sql, params_vec) = aircraft_summary_query(start_ms, end_ms);
        let mut stmt = storage.conn.prepare(&sql)?;
        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();
        let arrow_result = stmt.query_arrow(params_refs.as_slice())?;
        write_arrow_ipc(arrow_result)
    }

    /// Get flight-segmented summaries (synchronous).
    ///
    /// Reads from the pre-computed `flights` table. Flights are maintained
    /// incrementally by `insert_batch_sync` — this is a simple indexed SELECT.
    pub fn get_flight_summary_sync(
        &self,
        query: &FlightSummaryQuery,
    ) -> Result<Vec<FlightSummary>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut sql = String::from(
            "SELECT hex_ident, flight_num, flight_id, callsign,
                    position_count, first_seen_ms, last_seen_ms,
                    min_altitude, max_altitude
             FROM flights",
        );

        let mut conditions = Vec::new();
        if query.start_ms.is_some() {
            // Include flights that overlap the query window
            conditions.push("last_seen_ms >= ?");
        }
        if query.end_ms.is_some() {
            conditions.push("first_seen_ms <= ?");
        }

        if !conditions.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&conditions.join(" AND "));
        }

        sql.push_str(" ORDER BY last_seen_ms DESC");

        let mut stmt = storage.conn.prepare(&sql)?;

        let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = Vec::new();
        if let Some(start) = query.start_ms {
            params_vec.push(Box::new(start));
        }
        if let Some(end) = query.end_ms {
            params_vec.push(Box::new(end));
        }

        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();

        let rows = stmt
            .query_map(params_refs.as_slice(), |row| {
                Ok(FlightSummary {
                    hex_ident: row.get(0)?,
                    flight_num: row.get::<_, i32>(1)? as u32,
                    flight_id: row.get(2)?,
                    callsign: row.get(3)?,
                    position_count: row.get::<_, i64>(4)? as u64,
                    first_seen_ms: row.get(5)?,
                    last_seen_ms: row.get(6)?,
                    min_altitude: row.get(7)?,
                    max_altitude: row.get(8)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(rows)
    }

    /// Get flight summaries as Arrow IPC bytes (synchronous).
    pub fn get_flight_summary_arrow_sync(
        &self,
        query: &FlightSummaryQuery,
    ) -> Result<Vec<u8>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut sql = String::from(
            "SELECT hex_ident, flight_num, flight_id, callsign,
                    position_count, first_seen_ms, last_seen_ms,
                    min_altitude, max_altitude
             FROM flights",
        );

        let mut conditions = Vec::new();
        if query.start_ms.is_some() {
            conditions.push("last_seen_ms >= ?");
        }
        if query.end_ms.is_some() {
            conditions.push("first_seen_ms <= ?");
        }

        if !conditions.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&conditions.join(" AND "));
        }

        sql.push_str(" ORDER BY last_seen_ms DESC");

        let mut stmt = storage.conn.prepare(&sql)?;

        let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = Vec::new();
        if let Some(start) = query.start_ms {
            params_vec.push(Box::new(start));
        }
        if let Some(end) = query.end_ms {
            params_vec.push(Box::new(end));
        }

        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();

        let arrow_result = stmt.query_arrow(params_refs.as_slice())?;
        write_arrow_ipc(arrow_result)
    }

    /// How many handles share this database, this one included. Dropping
    /// the last one closes it; a release that leaves more than one has not
    /// closed the file. Connections from [`Self::clone_connection_sync`] are
    /// not counted.
    pub fn holders(&self) -> usize {
        Arc::strong_count(&self.inner)
    }

    /// A new connection to this database, for a workbook session.
    ///
    /// It shares the data and the instance's memory with ingestion but has its
    /// own TEMP objects, settings and transaction. The lock is held only for
    /// the clone. **The clone keeps the database file open**: close every
    /// clone before releasing or swapping the database.
    ///
    /// Embedded mode only. In remote mode the observed tables are views over
    /// an attached catalog, and a workbook session attaches the server itself.
    pub fn clone_connection_sync(&self) -> Result<Connection, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;
        if storage.is_remote {
            return Err(StorageError::Query(
                "remote mode: a workbook session attaches the server itself".into(),
            ));
        }
        Ok(storage.conn.try_clone()?)
    }

    /// Get storage statistics (synchronous).
    pub fn get_stats_sync(&self) -> Result<StorageStats, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let row_count: i64 =
            storage
                .conn
                .query_row("SELECT COUNT(*) FROM positions", [], |row| row.get(0))?;

        let oldest: Option<i64> =
            storage
                .conn
                .query_row("SELECT MIN(timestamp_ms) FROM positions", [], |row| {
                    row.get(0)
                })?;

        let newest: Option<i64> =
            storage
                .conn
                .query_row("SELECT MAX(timestamp_ms) FROM positions", [], |row| {
                    row.get(0)
                })?;

        let raw_count: i64 =
            storage
                .conn
                .query_row("SELECT COUNT(*) FROM raw_messages", [], |row| row.get(0))?;

        let flight_count: i64 =
            storage
                .conn
                .query_row("SELECT COUNT(*) FROM flights", [], |row| row.get(0))?;

        let status_event_count: i64 =
            storage
                .conn
                .query_row("SELECT COUNT(*) FROM status_events", [], |row| row.get(0))?;

        let eoi_count: i64 =
            storage
                .conn
                .query_row("SELECT COUNT(*) FROM events_of_interest", [], |row| {
                    row.get(0)
                })?;

        // Tolerant on purpose. In remote mode this name is a view over the
        // daemon's catalog, and a daemon older than this client has no such
        // table -- an un-tolerant `?` here would take the whole statistics
        // chain down, and `/metrics` with it, over one missing count.
        let weather_count: i64 = storage
            .conn
            .query_row("SELECT COUNT(*) FROM weather_snapshots", [], |row| {
                row.get(0)
            })
            .unwrap_or(0);

        // Tolerant for the same reason as the weather count: a daemon older
        // than OpenSky recording has neither table.
        let opensky_state_count: i64 = storage
            .conn
            .query_row("SELECT COUNT(*) FROM opensky_states", [], |row| row.get(0))
            .unwrap_or(0);
        let opensky_track_count: i64 = storage
            .conn
            .query_row("SELECT COUNT(*) FROM opensky_tracks", [], |row| row.get(0))
            .unwrap_or(0);

        // DuckDB database_size() returns a human-readable string for file-backed DBs.
        // For in-memory DBs it returns '0 bytes'. We approximate with row count * avg row size.
        let positions_size = (row_count as u64).saturating_mul(128);
        let raw_size = (raw_count as u64).saturating_mul(200); // ~200 bytes per raw row estimate
        let flight_size = (flight_count as u64).saturating_mul(160); // ~160 bytes per flight row estimate

        Ok(StorageStats {
            row_count: row_count as u64,
            db_size_bytes: positions_size + raw_size + flight_size,
            oldest_timestamp_ms: oldest,
            newest_timestamp_ms: newest,
            raw_message_count: raw_count as u64,
            raw_db_size_bytes: raw_size,
            flight_count: flight_count as u64,
            flight_size_bytes: flight_size,
            status_event_count: status_event_count as u64,
            event_of_interest_count: eoi_count as u64,
            weather_snapshot_count: weather_count as u64,
            opensky_state_count: opensky_state_count as u64,
            opensky_track_count: opensky_track_count as u64,
        })
    }

    /// Delete positions older than the given epoch milliseconds (synchronous).
    ///
    /// Returns the number of deleted rows.
    pub fn prune_sync(&self, older_than_ms: i64) -> Result<u64, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let deleted = storage.conn.execute(
            "DELETE FROM positions WHERE timestamp_ms < ?",
            params![older_than_ms],
        )?;

        let raw_deleted = storage.conn.execute(
            "DELETE FROM raw_messages WHERE timestamp_ms < ?",
            params![older_than_ms],
        )?;

        storage.conn.execute(
            "DELETE FROM rejected_positions WHERE timestamp_ms < ?",
            params![older_than_ms],
        )?;

        // OpenSky's states age out with the receiver's positions. Its tracks
        // are kept: they are small, were paid for, and serve as the cache.
        storage.conn.execute(
            "DELETE FROM opensky_states WHERE time_position_s < ?",
            params![older_than_ms / 1_000],
        )?;

        // Ship positions and AIS messages age out with aircraft positions;
        // what is known about each vessel and station is small and kept.
        storage.conn.execute(
            "DELETE FROM ais_positions WHERE timestamp_ms < ?",
            params![older_than_ms],
        )?;
        storage.conn.execute(
            "DELETE FROM ais_messages WHERE timestamp_ms < ?",
            params![older_than_ms],
        )?;

        info!(
            "Pruned {deleted} positions and {raw_deleted} raw messages older than {older_than_ms}"
        );
        Ok(deleted as u64)
    }

    /// Move impossible positions with a timestamp in `[from_ms, to_ms]` from
    /// `positions` into `rejected_positions` (synchronous). Returns how many.
    ///
    /// A fix is rejected as `out_of_range` when it is farther than
    /// [`MAX_RECEPTION_RANGE_NM`] from where its receiver was when it was heard:
    /// the `receiver_locations` period covering it, else `receiver` (skipped
    /// when neither is known). Otherwise it is rejected as
    /// `implausible_speed` when [`plausible_fix_sql`] fails. Neighbours up to
    /// [`QUARANTINE_NEIGHBOUR_MARGIN_MS`] outside the window are consulted, so
    /// a caller sweeping in slices judges the edges as a full sweep would.
    ///
    /// Only the ingest owner may call this: in remote mode the observed tables
    /// belong to the daemon, and this is a no-op returning 0.
    pub fn quarantine_positions_sync(
        &self,
        receiver: Option<(f64, f64)>,
        from_ms: i64,
        to_ms: i64,
    ) -> Result<u64, StorageError> {
        // Validated before formatting: only finite f64 literals reach the SQL.
        if let Some((lat, lon)) = receiver
            && !(lat.is_finite() && lon.is_finite())
        {
            return Err(StorageError::Query(format!(
                "receiver location must be finite, got ({lat}, {lon})"
            )));
        }

        let mut storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;
        if storage.is_remote {
            return Ok(0);
        }

        // Each fix is measured from where its own receiver was at that moment
        // (`receiver_locations`), and from the configured receiver only where
        // no period covers it. Without either, the distance is NULL and only
        // the speed test applies.
        let (fallback_lat, fallback_lon) = match receiver {
            Some((lat, lon)) => (format!("({lat:?})"), format!("({lon:?})")),
            None => (
                "CAST(NULL AS DOUBLE)".to_string(),
                "CAST(NULL AS DOUBLE)".to_string(),
            ),
        };
        // Embedded only (remote returns above).
        let located = located_positions_sql("", &fallback_lat, &fallback_lon);
        let distance = haversine_nm_sql("rx_lat", "rx_lon", "latitude", "longitude");
        let rejected_at_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let lo = from_ms.saturating_sub(QUARANTINE_NEIGHBOUR_MARGIN_MS);
        let hi = to_ms.saturating_add(QUARANTINE_NEIGHBOUR_MARGIN_MS);

        // Two disjoint classes. Out-of-range fixes are set aside first and are
        // nobody's neighbour: a real fix whose only neighbours are a far glitch
        // pair would otherwise fail the speed test along with it.
        const COLS: &str = "hex_ident, callsign, latitude, longitude, altitude, ground_speed, \
                            track, vertical_rate, squawk, is_on_ground, timestamp_ms, source_id";
        let insert = format!(
            r#"
            INSERT INTO rejected_positions
              ({COLS}, reason, distance_nm, rejected_at_ms, implied_speed_kt)
            SELECT {COLS}, reason, distance_nm, ?, implied_speed_kt FROM (
              WITH base AS (
                SELECT {COLS}, {DISTANCE} AS distance_nm,
                       COALESCE({DISTANCE} > {MAX_RANGE_NM:?}, FALSE) AS far
                FROM ({LOCATED})
                WHERE latitude IS NOT NULL AND longitude IS NOT NULL
                  AND timestamp_ms >= ? AND timestamp_ms <= ?
              )
              SELECT {COLS}, distance_nm, 'out_of_range' AS reason,
                     CAST(NULL AS DOUBLE) AS implied_speed_kt
              FROM base
              WHERE far AND timestamp_ms >= ? AND timestamp_ms <= ?
              UNION ALL
              SELECT {COLS}, distance_nm, 'implausible_speed' AS reason,
                     {IMPLIED_SPEED} AS implied_speed_kt
              FROM (
                SELECT *, {NEIGHBOURS}
                FROM base WHERE NOT far
                WINDOW w AS (PARTITION BY hex_ident ORDER BY timestamp_ms)
              ) p
              WHERE p.timestamp_ms >= ? AND p.timestamp_ms <= ? AND NOT {PLAUSIBLE}
            )
            "#,
            DISTANCE = distance,
            LOCATED = located,
            MAX_RANGE_NM = MAX_RECEPTION_RANGE_NM,
            PLAUSIBLE = plausible_fix_sql("p"),
            NEIGHBOURS = NEIGHBOUR_COLUMNS_SQL,
            IMPLIED_SPEED = implied_speed_sql("p"),
        );
        // `positions` has no key: the four columns that make a fix identify it.
        // Identical duplicates are classified alike, so they move together.
        let delete = r#"
            DELETE FROM positions AS p
            WHERE p.timestamp_ms >= ? AND p.timestamp_ms <= ?
              AND EXISTS (
                SELECT 1 FROM rejected_positions r
                WHERE r.rejected_at_ms = ? AND r.hex_ident = p.hex_ident
                  AND r.timestamp_ms = p.timestamp_ms
                  AND r.latitude = p.latitude AND r.longitude = p.longitude)
        "#;

        let tx = storage.conn.transaction()?;
        let moved = tx.execute(
            &insert,
            params![rejected_at_ms, lo, hi, from_ms, to_ms, from_ms, to_ms],
        )?;
        let deleted = tx.execute(delete, params![from_ms, to_ms, rejected_at_ms])?;
        tx.commit()?;

        if moved > 0 {
            info!("Quarantined {moved} impossible positions ({deleted} rows removed)");
        }
        Ok(moved as u64)
    }

    /// Rejected positions in a time range, newest first, with the range's
    /// total (synchronous). See [`Self::quarantine_positions_sync`].
    pub fn get_rejected_positions_sync(
        &self,
        query: crate::types::RejectedPositionQuery,
    ) -> Result<crate::types::RejectedPositionPage, StorageError> {
        let start_ms = query.start_ms.unwrap_or(0);
        let end_ms = query.end_ms.unwrap_or(i64::MAX);
        let limit = i64::from(query.limit.unwrap_or(500).min(5000));

        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let total: i64 = storage.conn.query_row(
            "SELECT COUNT(*) FROM rejected_positions WHERE timestamp_ms >= ? AND timestamp_ms <= ?",
            params![start_ms, end_ms],
            |r| r.get(0),
        )?;
        let mut stmt = storage.conn.prepare(
            "SELECT hex_ident, callsign, latitude, longitude, altitude, timestamp_ms,
                    source_id, reason, distance_nm, rejected_at_ms, implied_speed_kt
             FROM rejected_positions
             WHERE timestamp_ms >= ? AND timestamp_ms <= ?
             ORDER BY timestamp_ms DESC, hex_ident
             LIMIT ?",
        )?;
        let rows = stmt
            .query_map(params![start_ms, end_ms, limit], |r| {
                Ok(crate::types::RejectedPosition {
                    hex_ident: r.get(0)?,
                    callsign: r.get(1)?,
                    latitude: r.get(2)?,
                    longitude: r.get(3)?,
                    altitude: r.get(4)?,
                    timestamp_ms: r.get(5)?,
                    source_id: r.get(6)?,
                    reason: r.get(7)?,
                    distance_nm: r.get(8)?,
                    rejected_at_ms: r.get(9)?,
                    implied_speed_kt: r.get(10)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(crate::types::RejectedPositionPage {
            total: total as u64,
            rows,
        })
    }

    /// Get time distribution as bucketed histogram (synchronous).
    ///
    /// Divides the `[start_ms, end_ms]` range into `num_buckets` equal-width buckets
    /// and returns the count per bucket. The `metric` field selects what to count:
    /// - `Positions`: number of position rows
    /// - `Aircraft`: number of distinct aircraft (hex_ident)
    /// - `RawMessages`: number of raw SBS-1 messages
    pub fn get_time_distribution_sync(
        &self,
        query: TimeDistributionQuery,
    ) -> Result<Vec<TimeDistributionBucket>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let range = query.end_ms - query.start_ms;
        let bucket_width = if query.num_buckets == 0 || range <= 0 {
            return Ok(Vec::new());
        } else {
            range / query.num_buckets as i64
        };
        if bucket_width == 0 {
            return Ok(Vec::new());
        }

        let sql = match query.metric {
            TimeDistributionMetric::Positions => {
                "SELECT (timestamp_ms // ?) * ? AS bucket_ms, COUNT(*) AS count
                 FROM positions
                 WHERE timestamp_ms BETWEEN ? AND ?
                 GROUP BY bucket_ms
                 ORDER BY bucket_ms"
            }
            TimeDistributionMetric::Aircraft => {
                "SELECT (timestamp_ms // ?) * ? AS bucket_ms, COUNT(DISTINCT hex_ident) AS count
                 FROM positions
                 WHERE timestamp_ms BETWEEN ? AND ?
                 GROUP BY bucket_ms
                 ORDER BY bucket_ms"
            }
            TimeDistributionMetric::RawMessages => {
                "SELECT (timestamp_ms // ?) * ? AS bucket_ms, COUNT(*) AS count
                 FROM raw_messages
                 WHERE timestamp_ms BETWEEN ? AND ?
                 GROUP BY bucket_ms
                 ORDER BY bucket_ms"
            }
            TimeDistributionMetric::OpenskyStates => {
                "SELECT ((time_position_s * 1000) // ?) * ? AS bucket_ms, COUNT(*) AS count
                 FROM opensky_states
                 WHERE time_position_s * 1000 BETWEEN ? AND ?
                 GROUP BY bucket_ms
                 ORDER BY bucket_ms"
            }
            TimeDistributionMetric::Flights => {
                // bucket_width is safe to embed: computed from query range / num_buckets
                &format!(
                    "SELECT bucket_ms, COUNT(*) AS count
                     FROM (
                         SELECT UNNEST(generate_series(
                             (first_seen_ms // {bw}) * {bw},
                             (last_seen_ms  // {bw}) * {bw},
                             CAST({bw} AS BIGINT)
                         )) AS bucket_ms
                         FROM flights
                         WHERE last_seen_ms >= ? AND first_seen_ms <= ?
                     ) expanded
                     WHERE bucket_ms BETWEEN ? AND ?
                     GROUP BY bucket_ms
                     ORDER BY bucket_ms",
                    bw = bucket_width
                )
            }
        };

        let row_mapper = |row: &duckdb::Row| {
            Ok(TimeDistributionBucket {
                bucket_ms: row.get(0)?,
                count: row.get::<_, i64>(1)? as u64,
            })
        };

        let mut stmt = storage.conn.prepare(sql)?;
        let rows = if matches!(query.metric, TimeDistributionMetric::Flights) {
            stmt.query_map(
                params![query.start_ms, query.end_ms, query.start_ms, query.end_ms],
                row_mapper,
            )?
            .collect::<Result<Vec<_>, _>>()?
        } else {
            stmt.query_map(
                params![bucket_width, bucket_width, query.start_ms, query.end_ms],
                row_mapper,
            )?
            .collect::<Result<Vec<_>, _>>()?
        };

        Ok(rows)
    }

    /// Raw-message counts per (time bucket, transmission type) (synchronous).
    ///
    /// Uses the same bucketing as [`Self::get_time_distribution_sync`] with the
    /// `RawMessages` metric, so per-type counts sum to that histogram's totals.
    /// The query's `metric` is ignored. Rows are ordered by bucket, then type
    /// (unknown type first).
    pub fn get_message_type_distribution_sync(
        &self,
        query: TimeDistributionQuery,
    ) -> Result<Vec<MessageTypeBucket>, StorageError> {
        let range = query.end_ms - query.start_ms;
        if query.num_buckets == 0 || range <= 0 {
            return Ok(Vec::new());
        }
        let bucket_width = range / query.num_buckets as i64;
        if bucket_width == 0 {
            return Ok(Vec::new());
        }

        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut stmt = storage.conn.prepare(
            "SELECT (timestamp_ms // ?) * ? AS bucket_ms, transmission_type, COUNT(*) AS count
             FROM raw_messages
             WHERE timestamp_ms BETWEEN ? AND ?
             GROUP BY bucket_ms, transmission_type
             ORDER BY bucket_ms, transmission_type NULLS FIRST",
        )?;
        let rows = stmt
            .query_map(
                params![bucket_width, bucket_width, query.start_ms, query.end_ms],
                |row| {
                    Ok(MessageTypeBucket {
                        bucket_ms: row.get(0)?,
                        transmission_type: row
                            .get::<_, Option<i32>>(1)?
                            .and_then(|t| u8::try_from(t).ok()),
                        count: row.get::<_, i64>(2)? as u64,
                    })
                },
            )?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Compute detection range by 10° azimuth sectors (synchronous).
    ///
    /// Each fix is measured from where its own receiver was when it was heard
    /// (`receiver_locations`), else from the query's fallback position; a fix
    /// with neither is left out. `source_id` restricts it to one receiver.
    ///
    /// Positions no neighbouring fix of the same aircraft could have reached
    /// (`PLAUSIBLE_MAX_SPEED_KT`) are left out: one decode glitch thousands of
    /// NM away would otherwise set its sector's maximum.
    ///
    /// All trig math runs inside DuckDB's vectorized engine. Only ≤36 result
    /// rows cross the Mutex boundary regardless of dataset size.
    /// Always returns exactly 36 sectors (filling missing ones with zero).
    pub fn get_detection_range_sync(
        &self,
        query: DetectionRangeQuery,
    ) -> Result<Vec<DetectionRangeSector>, StorageError> {
        // Validated before it is formatted into the SQL: a finite positive f64
        // literal is all that can reach the query text.
        let band_width = match query.band_width_nm {
            Some(w) if w.is_finite() && w > 0.0 => Some(w),
            Some(w) => {
                return Err(StorageError::Query(format!(
                    "band_width_nm must be a positive number, got {w}"
                )));
            }
            None => None,
        };
        // The values are written into the SQL rather than bound: in remote mode
        // the statement is sent to the server whole, and its parameters do not
        // travel with it. Numbers are typed, the fallback checked finite, and
        // the one text value quoted.
        let start_ms = query.start_ms.unwrap_or(0);
        let end_ms = query.end_ms.unwrap_or(i64::MAX);
        // Half a fallback is no fallback.
        let (fallback_lat, fallback_lon) = match (query.receiver_lat, query.receiver_lon) {
            (Some(lat), Some(lon)) if lat.is_finite() && lon.is_finite() => {
                (format!("({lat:?})"), format!("({lon:?})"))
            }
            (Some(lat), Some(lon)) => {
                return Err(StorageError::Query(format!(
                    "receiver location must be finite, got ({lat}, {lon})"
                )));
            }
            _ => (
                "CAST(NULL AS DOUBLE)".to_string(),
                "CAST(NULL AS DOUBLE)".to_string(),
            ),
        };
        let source_filter = match &query.source_id {
            Some(id) => format!("source_id = {}", receivers::sql_text(id)),
            None => "TRUE".to_string(),
        };

        // With bands, one pass yields two kinds of rows: per-sector aggregates
        // (GROUPING(band) = 1, flight_count stays a true DISTINCT) and per
        // (sector, band) counts (GROUPING(band) = 0). The window functions in
        // the glitch filter run once either way.
        let (band_col, grouping, is_sector_row, band_out) = match band_width {
            Some(w) => (
                format!("CAST(FLOOR(distance_nm / {w:?}) AS INTEGER)"),
                "GROUPING SETS ((sector), (sector, band))",
                "GROUPING(band)",
                "band",
            ),
            None => (
                "CAST(NULL AS INTEGER)".to_string(),
                "sector",
                "1",
                "CAST(NULL AS INTEGER)",
            ),
        };

        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;
        let tables = observed_tables(storage.is_remote);

        let sql = format!(
            r#"
            SELECT sector, MAX(distance_nm) AS max_distance_nm, COUNT(*) AS position_count,
                   MIN(altitude) AS min_altitude, MAX(altitude) AS max_altitude,
                   COUNT(DISTINCT flight_id) AS flight_count,
                   {IS_SECTOR_ROW} AS is_sector_row, {BAND_OUT} AS band
            FROM (
              SELECT *, {BAND_COL} AS band FROM (
              SELECT
                -- Integer sector 0..35. NOTE: DuckDB `/` is floating-point division,
                -- so the outer FLOOR(... / 10.0) + CAST are required to avoid ~360
                -- fractional sub-sectors that would collapse/overwrite in Rust.
                -- Bearing and distance from where this fix's receiver was
                -- when it heard it (rx_lat/rx_lon, see located_positions_sql).
                CAST(FLOOR((CAST(FLOOR(DEGREES(ATAN2(
                  SIN(RADIANS(p.longitude - p.rx_lon)) * COS(RADIANS(p.latitude)),
                  COS(RADIANS(p.rx_lat)) * SIN(RADIANS(p.latitude))
                    - SIN(RADIANS(p.rx_lat)) * COS(RADIANS(p.latitude))
                      * COS(RADIANS(p.longitude - p.rx_lon))
                )) + 365) AS INTEGER) % 360) / 10.0) AS INTEGER) AS sector,
                {DISTANCE} AS distance_nm,
                p.altitude,
                f.flight_id
              FROM (
                -- Each position with its own aircraft's two fixes before and after.
                SELECT *, {NEIGHBOURS}
                FROM ({LOCATED})
                WHERE latitude IS NOT NULL AND longitude IS NOT NULL
                  AND timestamp_ms >= {START_MS} AND timestamp_ms <= {END_MS}
                  AND {SOURCE_FILTER}
                WINDOW w AS (PARTITION BY hex_ident ORDER BY timestamp_ms)
              ) p
              LEFT JOIN {TABLES}flights f ON p.hex_ident = f.hex_ident
                AND p.timestamp_ms BETWEEN f.first_seen_ms AND f.last_seen_ms
              WHERE {PLAUSIBLE}
              ) pts
              -- Beyond reception range: a glitch burst that vouches for itself.
              -- Also drops fixes with no known receiver location (NULL).
              WHERE pts.distance_nm <= {MAX_RANGE_NM}
            ) sub GROUP BY {GROUPING} ORDER BY sector
        "#,
            NEIGHBOURS = NEIGHBOUR_COLUMNS_SQL,
            TABLES = tables,
            LOCATED = located_positions_sql(tables, &fallback_lat, &fallback_lon),
            START_MS = start_ms,
            END_MS = end_ms,
            SOURCE_FILTER = source_filter,
            DISTANCE = haversine_nm_sql("p.rx_lat", "p.rx_lon", "p.latitude", "p.longitude"),
            PLAUSIBLE = plausible_fix_sql("p"),
            MAX_RANGE_NM = MAX_RECEPTION_RANGE_NM,
            IS_SECTOR_ROW = is_sector_row,
            BAND_COL = band_col,
            GROUPING = grouping,
            BAND_OUT = band_out,
        );

        let mut stmt = storage.conn.prepare(&sql)?;
        let rows = stmt
            .query_map([], |row| {
                let sector: i32 = row.get(0)?;
                let max_distance_nm: f64 = row.get(1)?;
                let position_count: i64 = row.get(2)?;
                let min_altitude: Option<f64> = row.get(3)?;
                let max_altitude: Option<f64> = row.get(4)?;
                let flight_count: i64 = row.get(5)?;
                let is_sector_row: i64 = row.get(6)?;
                let band: Option<i32> = row.get(7)?;
                Ok((
                    sector,
                    max_distance_nm,
                    position_count,
                    min_altitude,
                    max_altitude,
                    flight_count,
                    is_sector_row == 1,
                    band,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        // Build full 36-sector result, filling missing sectors with zero.
        let mut sectors: Vec<DetectionRangeSector> = (0..36)
            .map(|i| DetectionRangeSector {
                bearing_deg: (i * 10) as u16,
                max_distance_nm: 0.0,
                position_count: 0,
                min_altitude: None,
                max_altitude: None,
                flight_count: 0,
                band_counts: Vec::new(),
            })
            .collect();

        // Merge rows into the 36-sector array. The SQL yields exactly one row per
        // integer sector, but merge defensively (max/accumulate, never overwrite) so a
        // stray duplicate sector can never drop the true per-sector maximum.
        for (sector_idx, max_dist, count, min_alt, max_alt, fl_count, is_sector_row, band) in rows {
            if !(0..36).contains(&sector_idx) {
                continue;
            }
            if !is_sector_row {
                // (sector, band) row. Only non-empty bands produce a row, so the
                // vector never ends in zeros.
                if let Some(b) = band.filter(|b| *b >= 0) {
                    let bands = &mut sectors[sector_idx as usize].band_counts;
                    if bands.len() <= b as usize {
                        bands.resize(b as usize + 1, 0);
                    }
                    bands[b as usize] += count as u64;
                }
                continue;
            }
            {
                let s = &mut sectors[sector_idx as usize];
                s.max_distance_nm = s.max_distance_nm.max(max_dist);
                s.position_count += count as u64;
                s.min_altitude = match (s.min_altitude, min_alt) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (a, b) => a.or(b),
                };
                s.max_altitude = match (s.max_altitude, max_alt) {
                    (Some(a), Some(b)) => Some(a.max(b)),
                    (a, b) => a.or(b),
                };
                s.flight_count = s.flight_count.max(fl_count as u64);
            }
        }

        Ok(sectors)
    }

    /// Get hourly activity heatmap grouped by (date, hour) (synchronous).
    ///
    /// Returns one cell per (day, hour) pair that has data. `day_ms` is the
    /// midnight UTC epoch of each calendar day. The caller is responsible for
    /// zero-filling missing cells on the frontend.
    pub fn get_hourly_heatmap_sync(
        &self,
        query: HourlyHeatmapQuery,
    ) -> Result<Vec<HourlyHeatmapCell>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let tables = observed_tables(storage.is_remote);
        // Written in, not bound: see `get_detection_range_sync`.
        let (start, end) = (query.start_ms, query.end_ms);
        let sql = format!(
            r#"
            WITH pos AS (
                SELECT
                    CAST(epoch_ms(CAST(epoch_ms(timestamp_ms) AS DATE)) AS BIGINT) AS day_ms,
                    EXTRACT(HOUR FROM epoch_ms(timestamp_ms)) AS hour,
                    COUNT(DISTINCT hex_ident) AS aircraft_count,
                    COUNT(*) AS message_count
                FROM {tables}positions
                WHERE timestamp_ms BETWEEN {start} AND {end}
                GROUP BY day_ms, hour
            ),
            raw AS (
                SELECT
                    CAST(epoch_ms(CAST(epoch_ms(timestamp_ms) AS DATE)) AS BIGINT) AS day_ms,
                    EXTRACT(HOUR FROM epoch_ms(timestamp_ms)) AS hour,
                    COUNT(*) AS raw_message_count
                FROM {tables}raw_messages
                WHERE timestamp_ms BETWEEN {start} AND {end}
                GROUP BY day_ms, hour
            ),
            fl AS (
                SELECT day_ms, hour, COUNT(*) AS flight_count
                FROM (
                    SELECT
                        CAST(epoch_ms(CAST(epoch_ms(h.hr_ts) AS DATE)) AS BIGINT) AS day_ms,
                        EXTRACT(HOUR FROM epoch_ms(h.hr_ts)) AS hour
                    FROM {tables}flights f,
                    LATERAL (
                        SELECT UNNEST(generate_series(
                            (f.first_seen_ms // 3600000) * 3600000,
                            (f.last_seen_ms  // 3600000) * 3600000,
                            CAST(3600000 AS BIGINT)
                        )) AS hr_ts
                    ) h
                    WHERE f.last_seen_ms >= {start} AND f.first_seen_ms <= {end}
                ) expanded
                GROUP BY day_ms, hour
            ),
            pos_raw AS (
                SELECT
                    COALESCE(pos.day_ms, raw.day_ms) AS day_ms,
                    COALESCE(pos.hour, raw.hour) AS hour,
                    COALESCE(pos.aircraft_count, 0) AS aircraft_count,
                    COALESCE(pos.message_count, 0) AS message_count,
                    COALESCE(raw.raw_message_count, 0) AS raw_message_count
                FROM pos
                FULL OUTER JOIN raw ON pos.day_ms = raw.day_ms AND pos.hour = raw.hour
            )
            SELECT
                COALESCE(pos_raw.day_ms, fl.day_ms) AS day_ms,
                COALESCE(pos_raw.hour, fl.hour) AS hour,
                COALESCE(pos_raw.aircraft_count, 0) AS aircraft_count,
                COALESCE(pos_raw.message_count, 0) AS message_count,
                COALESCE(pos_raw.raw_message_count, 0) AS raw_message_count,
                COALESCE(fl.flight_count, 0) AS flight_count
            FROM pos_raw
            FULL OUTER JOIN fl ON pos_raw.day_ms = fl.day_ms AND pos_raw.hour = fl.hour
            ORDER BY day_ms, hour
        "#
        );

        let mut stmt = storage.conn.prepare(&sql)?;
        let rows = stmt
            .query_map([], |row| {
                Ok(HourlyHeatmapCell {
                    day_ms: row.get(0)?,
                    hour: row.get::<_, i32>(1)? as u8,
                    aircraft_count: row.get::<_, i64>(2)? as u64,
                    message_count: row.get::<_, i64>(3)? as u64,
                    raw_message_count: row.get::<_, i64>(4)? as u64,
                    flight_count: row.get::<_, i64>(5)? as u64,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(rows)
    }

    /// Batch insert raw SBS messages (synchronous).
    ///
    /// Converts `RawSbsRecord.timestamp` (string) to epoch milliseconds using `tz`.
    /// The `source_id` is taken from the storage config, not the record (see
    /// [`Self::insert_raw_batch_for_sync`] to name it).
    pub fn insert_raw_batch_sync(
        &self,
        records: &[RawSbsRecord],
        tz: &str,
    ) -> Result<(), StorageError> {
        self.insert_raw_batch_impl(None, records, tz)
    }

    /// As [`Self::insert_raw_batch_sync`], stamping `source_id`.
    pub fn insert_raw_batch_for_sync(
        &self,
        source_id: &str,
        records: &[RawSbsRecord],
        tz: &str,
    ) -> Result<(), StorageError> {
        self.insert_raw_batch_impl(Some(source_id), records, tz)
    }

    fn insert_raw_batch_impl(
        &self,
        source_id: Option<&str>,
        records: &[RawSbsRecord],
        tz: &str,
    ) -> Result<(), StorageError> {
        if records.is_empty() {
            return Ok(());
        }

        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;
        let source_id = source_id.unwrap_or(&storage.source_id);

        let mut appender = storage.conn.appender("raw_messages")?;

        for rec in records {
            let timestamp_ms = parse_timestamp_to_ms(&rec.timestamp, tz);

            appender.append_row(params![
                rec.hex_ident,
                rec.msg_type,
                rec.transmission_type.map(|t| t as i32),
                timestamp_ms,
                rec.raw_message,
                source_id,
            ])?;
        }

        appender.flush()?;
        Ok(())
    }

    /// Query raw messages by hex_ident and time range (synchronous): every
    /// matching line, oldest first, with no row cap. The details panel lists
    /// a whole flight; the hex and time filters bound the result.
    pub fn query_raw_messages_sync(
        &self,
        query: RawMessageQuery,
    ) -> Result<Vec<RawSbsRecord>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let sql = "SELECT hex_ident, msg_type, transmission_type, timestamp_ms,
                          raw_message, source_id
                   FROM raw_messages
                   WHERE hex_ident = ? AND timestamp_ms BETWEEN ? AND ?
                   ORDER BY timestamp_ms";

        let mut stmt = storage.conn.prepare(sql)?;
        let rows = stmt
            .query_map(
                params![query.hex_ident, query.start_ms, query.end_ms],
                |row| {
                    let trans_type: Option<i32> = row.get(2)?;
                    Ok(RawSbsRecord {
                        hex_ident: row.get(0)?,
                        msg_type: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                        transmission_type: trans_type.map(|t| t as u8),
                        timestamp: String::new(),
                        timestamp_ms: row.get(3)?,
                        raw_message: row.get(4)?,
                        source_id: row.get::<_, Option<String>>(5)?.unwrap_or_default(),
                    })
                },
            )?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(rows)
    }

    /// Query raw SBS messages as Arrow IPC bytes (synchronous).
    pub fn query_raw_messages_arrow_sync(
        &self,
        query: RawMessageQuery,
    ) -> Result<Vec<u8>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let sql = "SELECT hex_ident, msg_type, transmission_type, timestamp_ms,
                          raw_message, source_id
                   FROM raw_messages
                   WHERE hex_ident = ? AND timestamp_ms BETWEEN ? AND ?
                   ORDER BY timestamp_ms";

        let mut stmt = storage.conn.prepare(sql)?;
        let params: Vec<Box<dyn duckdb::ToSql>> = vec![
            Box::new(query.hex_ident),
            Box::new(query.start_ms),
            Box::new(query.end_ms),
        ];
        let params_refs: Vec<&dyn duckdb::ToSql> = params.iter().map(|p| p.as_ref()).collect();

        let arrow_result = stmt.query_arrow(params_refs.as_slice())?;
        write_arrow_ipc(arrow_result)
    }

    /// Count raw messages, optionally filtered by time range (synchronous).
    pub fn get_raw_message_count_sync(
        &self,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
    ) -> Result<u64, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut sql = String::from("SELECT COUNT(*) FROM raw_messages");
        let mut conditions = Vec::new();
        if start_ms.is_some() {
            conditions.push("timestamp_ms >= ?");
        }
        if end_ms.is_some() {
            conditions.push("timestamp_ms <= ?");
        }
        if !conditions.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&conditions.join(" AND "));
        }

        let mut stmt = storage.conn.prepare(&sql)?;
        let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = Vec::new();
        if let Some(s) = start_ms {
            params_vec.push(Box::new(s));
        }
        if let Some(e) = end_ms {
            params_vec.push(Box::new(e));
        }
        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();

        let count: i64 = stmt.query_row(params_refs.as_slice(), |row| row.get(0))?;
        Ok(count as u64)
    }

    // --- Weather snapshot methods ---

    /// Store one weather snapshot unless this model hour is already recorded
    /// (synchronous).
    ///
    /// Returns `true` when a row was written and `false` when it was already
    /// there. "Already there" is the ordinary case, not an error: the weather
    /// service publishes a *retained* message, so the broker re-delivers it on
    /// every reconnect.
    ///
    /// Dedupe is an anti-join rather than `ON CONFLICT DO NOTHING`. The latter
    /// works in this DuckDB build but needs a `PRIMARY KEY`/`UNIQUE` on the
    /// conflict target -- and this schema has no migration path, so a key
    /// committed today could never be widened. `import_database_sync` dedupes
    /// the other observed tables the same way.
    pub fn insert_weather_snapshot_sync(
        &self,
        record: &WeatherSnapshotRecord,
    ) -> Result<bool, StorageError> {
        self.insert_weather_snapshot_impl(None, record)
    }

    /// As [`Self::insert_weather_snapshot_sync`], stored under `source_id`:
    /// another receiver's grid, published by a weather service that follows
    /// several.
    pub fn insert_weather_snapshot_for_sync(
        &self,
        source_id: &str,
        record: &WeatherSnapshotRecord,
    ) -> Result<bool, StorageError> {
        self.insert_weather_snapshot_impl(Some(source_id), record)
    }

    fn insert_weather_snapshot_impl(
        &self,
        source_id: Option<&str>,
        record: &WeatherSnapshotRecord,
    ) -> Result<bool, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        // A recorder writes its own identity, exactly as `insert_raw_batch_sync`
        // does, unless told whose grid this is.
        let source_id = source_id.map_or_else(|| storage.source_id.clone(), str::to_string);

        // 17 placeholders: DuckDB parameters are positional only, so the two
        // key values are bound a second time for the NOT EXISTS clause.
        let changed = storage.conn.execute(
            "INSERT INTO weather_snapshots
                 (source_id, valid_time_ms, fetched_at_ms, received_at_ms, source, model,
                  version, lat0, lon0, dlat, dlon, nlat, nlon, levels, payload)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (
                 SELECT 1 FROM weather_snapshots w
                 WHERE w.source_id = ? AND w.valid_time_ms = ?
             )",
            params![
                source_id,
                record.valid_time_ms,
                record.fetched_at_ms,
                record.received_at_ms,
                record.source,
                record.model,
                record.version as i64,
                record.lat0,
                record.lon0,
                record.dlat,
                record.dlon,
                record.nlat as i64,
                record.nlon as i64,
                record.levels,
                record.payload,
                source_id,
                record.valid_time_ms,
            ],
        )?;

        Ok(changed == 1)
    }

    /// Fetch one stored snapshot, with its payload (synchronous).
    ///
    /// `key.source_id` is optional: a single-receiver node has only one, and
    /// requiring it there would be ceremony. Where a database holds several
    /// (through import), it disambiguates.
    pub fn get_weather_snapshot_sync(
        &self,
        key: &WeatherSnapshotKey,
    ) -> Result<Option<WeatherSnapshotRecord>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut sql = String::from(
            "SELECT source_id, valid_time_ms, fetched_at_ms, received_at_ms, source, model,
                    version, lat0, lon0, dlat, dlon, nlat, nlon, levels, payload
             FROM weather_snapshots WHERE valid_time_ms = ?",
        );
        let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = vec![Box::new(key.valid_time_ms)];
        if let Some(ref sid) = key.source_id {
            sql.push_str(" AND source_id = ?");
            params_vec.push(Box::new(sid.clone()));
        }
        // Without a source filter a multi-receiver database could match more
        // than one row; the most recently received wins.
        sql.push_str(" ORDER BY received_at_ms DESC LIMIT 1");

        let mut stmt = storage.conn.prepare(&sql)?;
        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();
        let mut rows = stmt.query(params_refs.as_slice())?;

        match rows.next()? {
            Some(row) => Ok(Some(WeatherSnapshotRecord {
                source_id: row.get(0)?,
                valid_time_ms: row.get(1)?,
                fetched_at_ms: row.get(2)?,
                received_at_ms: row.get(3)?,
                source: row.get(4)?,
                model: row.get(5)?,
                version: row.get::<_, i32>(6)? as u32,
                lat0: row.get(7)?,
                lon0: row.get(8)?,
                dlat: row.get(9)?,
                dlon: row.get(10)?,
                nlat: row.get::<_, i32>(11)? as u32,
                nlon: row.get::<_, i32>(12)? as u32,
                levels: row.get(13)?,
                payload: row.get(14)?,
            })),
            None => Ok(None),
        }
    }

    /// List stored snapshots, newest first, without their payloads
    /// (synchronous).
    ///
    /// The payload is omitted deliberately: a snapshot is ~16 KB, so a page of
    /// them whole would be several hundred KB a caller almost never wants.
    /// `payload_bytes` says what is being skipped; `get_weather_snapshot_sync`
    /// fetches one whole.
    ///
    /// `limit` defaults to 24 -- a day of hourly snapshots -- and is capped at
    /// 1000.
    pub fn query_weather_snapshots_sync(
        &self,
        query: &WeatherSnapshotQuery,
    ) -> Result<Vec<WeatherSnapshotMeta>, StorageError> {
        const DEFAULT_LIMIT: usize = 24;
        const MAX_LIMIT: usize = 1000;

        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut sql = String::from(
            "SELECT source_id, valid_time_ms, fetched_at_ms, received_at_ms, source, model,
                    version, lat0, lon0, dlat, dlon, nlat, nlon, levels, length(payload)
             FROM weather_snapshots",
        );
        let mut conditions = Vec::new();
        let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = Vec::new();

        if let Some(start) = query.start_ms {
            conditions.push("valid_time_ms >= ?");
            params_vec.push(Box::new(start));
        }
        if let Some(end) = query.end_ms {
            conditions.push("valid_time_ms <= ?");
            params_vec.push(Box::new(end));
        }
        if !conditions.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&conditions.join(" AND "));
        }

        let limit = query.limit.unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT);
        sql.push_str(" ORDER BY valid_time_ms DESC LIMIT ?");
        params_vec.push(Box::new(limit as i64));

        let mut stmt = storage.conn.prepare(&sql)?;
        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();
        let mut rows = stmt.query(params_refs.as_slice())?;

        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(WeatherSnapshotMeta {
                source_id: row.get(0)?,
                valid_time_ms: row.get(1)?,
                fetched_at_ms: row.get(2)?,
                received_at_ms: row.get(3)?,
                source: row.get(4)?,
                model: row.get(5)?,
                version: row.get::<_, i32>(6)? as u32,
                lat0: row.get(7)?,
                lon0: row.get(8)?,
                dlat: row.get(9)?,
                dlon: row.get(10)?,
                nlat: row.get::<_, i32>(11)? as u32,
                nlon: row.get::<_, i32>(12)? as u32,
                levels: row.get(13)?,
                payload_bytes: row.get(14)?,
            });
        }
        Ok(out)
    }

    // --- Status event methods ---

    /// Insert a single status event (synchronous).
    ///
    /// If `event.source_id` is `None`, fills from the storage's configured `source_id`.
    pub fn insert_status_event_sync(&self, event: &StatusEvent) -> Result<(), StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let source_id = event.source_id.as_deref().unwrap_or(&storage.source_id);

        storage.conn.execute(
            "INSERT INTO status_events (timestamp_ms, event_type, status, detail, source_id)
             VALUES (?, ?, ?, ?, ?)",
            params![
                event.timestamp_ms,
                event.event_type.to_string(),
                event.status.to_string(),
                event.detail,
                source_id,
            ],
        )?;
        Ok(())
    }

    /// Query status events with optional filters (synchronous).
    ///
    /// Returns events in reverse chronological order (newest first).
    /// Default limit is 500.
    pub fn query_status_events_sync(
        &self,
        query: &StatusEventQuery,
    ) -> Result<Vec<StatusEvent>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut sql = String::from(
            "SELECT timestamp_ms, event_type, status, detail, source_id FROM status_events",
        );
        let mut conditions = Vec::new();
        let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = Vec::new();

        if let Some(start) = query.start_ms {
            conditions.push("timestamp_ms >= ?");
            params_vec.push(Box::new(start));
        }
        if let Some(end) = query.end_ms {
            conditions.push("timestamp_ms <= ?");
            params_vec.push(Box::new(end));
        }
        if let Some(ref et) = query.event_type {
            conditions.push("event_type = ?");
            params_vec.push(Box::new(et.to_string()));
        }

        if !conditions.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&conditions.join(" AND "));
        }

        sql.push_str(" ORDER BY timestamp_ms DESC");

        let limit = query.limit.unwrap_or(500);
        sql.push_str(&format!(" LIMIT {limit}"));

        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();
        let mut stmt = storage.conn.prepare(&sql)?;
        let rows = stmt.query_map(params_refs.as_slice(), |row| {
            let event_type_str: String = row.get(1)?;
            let status_str: String = row.get(2)?;
            Ok((
                row.get::<_, i64>(0)?,
                event_type_str,
                status_str,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })?;

        let mut events = Vec::new();
        for row in rows {
            let (timestamp_ms, event_type_str, status_str, detail, source_id) = row?;
            let event_type = event_type_str
                .parse()
                .map_err(|e: String| StorageError::Query(e))?;
            let status = status_str
                .parse()
                .map_err(|e: String| StorageError::Query(e))?;
            events.push(StatusEvent {
                timestamp_ms,
                event_type,
                status,
                detail,
                source_id,
            });
        }
        Ok(events)
    }

    // --- Events of interest CRUD (synchronous) ---

    /// Insert a new event of interest (synchronous).
    ///
    /// Generates a UUID and sets created_at/updated_at to now.
    /// Returns the created event with all generated fields populated.
    pub fn insert_event_of_interest_sync(
        &self,
        event: &CreateEventOfInterest,
    ) -> Result<EventOfInterest, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let id = uuid::Uuid::new_v4().to_string();
        let now = chrono::Utc::now().timestamp_millis();
        let source = event.source.as_deref().unwrap_or("user");

        storage.conn.execute(
            "INSERT INTO events_of_interest
             (id, title, description, timestamp_ms, end_timestamp_ms,
              latitude, longitude, bbox_north, bbox_south, bbox_east, bbox_west,
              source, category, metadata, linked_hex_idents,
              created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                id,
                event.title,
                event.description,
                event.timestamp_ms,
                event.end_timestamp_ms,
                event.latitude,
                event.longitude,
                event.bbox_north,
                event.bbox_south,
                event.bbox_east,
                event.bbox_west,
                source,
                event.category,
                event.metadata,
                event.linked_hex_idents,
                now,
                now,
            ],
        )?;

        Ok(EventOfInterest {
            id,
            title: event.title.clone(),
            description: event.description.clone(),
            timestamp_ms: event.timestamp_ms,
            end_timestamp_ms: event.end_timestamp_ms,
            latitude: event.latitude,
            longitude: event.longitude,
            bbox_north: event.bbox_north,
            bbox_south: event.bbox_south,
            bbox_east: event.bbox_east,
            bbox_west: event.bbox_west,
            source: source.to_string(),
            category: event.category.clone(),
            metadata: event.metadata.clone(),
            linked_hex_idents: event.linked_hex_idents.clone(),
            created_at_ms: now,
            updated_at_ms: now,
        })
    }

    /// Query events of interest with optional filters (synchronous).
    ///
    /// Returns events in reverse chronological order (newest created first).
    /// Default limit is 500.
    pub fn query_events_of_interest_sync(
        &self,
        query: &EventOfInterestQuery,
    ) -> Result<Vec<EventOfInterest>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let mut sql = String::from(
            "SELECT id, title, description, timestamp_ms, end_timestamp_ms,
                    latitude, longitude, bbox_north, bbox_south, bbox_east, bbox_west,
                    source, category, metadata, linked_hex_idents,
                    created_at_ms, updated_at_ms
             FROM events_of_interest",
        );
        let mut conditions = Vec::new();
        let mut params_vec: Vec<Box<dyn duckdb::ToSql>> = Vec::new();

        if let Some(start) = query.start_ms {
            conditions.push("timestamp_ms >= ?");
            params_vec.push(Box::new(start));
        }
        if let Some(end) = query.end_ms {
            conditions.push("timestamp_ms <= ?");
            params_vec.push(Box::new(end));
        }
        if let Some(ref source) = query.source {
            conditions.push("source = ?");
            params_vec.push(Box::new(source.clone()));
        }
        if let Some(ref category) = query.category {
            conditions.push("category = ?");
            params_vec.push(Box::new(category.clone()));
        }

        if !conditions.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&conditions.join(" AND "));
        }

        sql.push_str(" ORDER BY created_at_ms DESC");

        let limit = query.limit.unwrap_or(500);
        sql.push_str(&format!(" LIMIT {limit}"));

        let params_refs: Vec<&dyn duckdb::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();
        let mut stmt = storage.conn.prepare(&sql)?;
        let rows = stmt.query_map(params_refs.as_slice(), |row| {
            Ok(EventOfInterest {
                id: row.get(0)?,
                title: row.get(1)?,
                description: row.get(2)?,
                timestamp_ms: row.get(3)?,
                end_timestamp_ms: row.get(4)?,
                latitude: row.get(5)?,
                longitude: row.get(6)?,
                bbox_north: row.get(7)?,
                bbox_south: row.get(8)?,
                bbox_east: row.get(9)?,
                bbox_west: row.get(10)?,
                source: row.get(11)?,
                category: row.get(12)?,
                metadata: row.get(13)?,
                linked_hex_idents: row.get(14)?,
                created_at_ms: row.get(15)?,
                updated_at_ms: row.get(16)?,
            })
        })?;

        let mut events = Vec::new();
        for row in rows {
            events.push(row?);
        }
        Ok(events)
    }

    /// Get a single event of interest by ID (synchronous).
    pub fn get_event_of_interest_sync(&self, id: &str) -> Result<EventOfInterest, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        storage
            .conn
            .query_row(
                "SELECT id, title, description, timestamp_ms, end_timestamp_ms,
                        latitude, longitude, bbox_north, bbox_south, bbox_east, bbox_west,
                        source, category, metadata, linked_hex_idents,
                        created_at_ms, updated_at_ms
                 FROM events_of_interest WHERE id = ?",
                params![id],
                |row| {
                    Ok(EventOfInterest {
                        id: row.get(0)?,
                        title: row.get(1)?,
                        description: row.get(2)?,
                        timestamp_ms: row.get(3)?,
                        end_timestamp_ms: row.get(4)?,
                        latitude: row.get(5)?,
                        longitude: row.get(6)?,
                        bbox_north: row.get(7)?,
                        bbox_south: row.get(8)?,
                        bbox_east: row.get(9)?,
                        bbox_west: row.get(10)?,
                        source: row.get(11)?,
                        category: row.get(12)?,
                        metadata: row.get(13)?,
                        linked_hex_idents: row.get(14)?,
                        created_at_ms: row.get(15)?,
                        updated_at_ms: row.get(16)?,
                    })
                },
            )
            .map_err(|e| match e {
                duckdb::Error::QueryReturnedNoRows => {
                    StorageError::Query(format!("Event not found: {id}"))
                }
                other => StorageError::DuckDb(other),
            })
    }

    /// Update an existing event of interest (synchronous).
    ///
    /// All fields are replaced. Returns the updated event.
    pub fn update_event_of_interest_sync(
        &self,
        event: &UpdateEventOfInterest,
    ) -> Result<EventOfInterest, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let now = chrono::Utc::now().timestamp_millis();
        let source = event.source.as_deref().unwrap_or("user");

        let rows_affected = storage.conn.execute(
            "UPDATE events_of_interest SET
                title = ?, description = ?, timestamp_ms = ?, end_timestamp_ms = ?,
                latitude = ?, longitude = ?,
                bbox_north = ?, bbox_south = ?, bbox_east = ?, bbox_west = ?,
                source = ?, category = ?, metadata = ?, linked_hex_idents = ?,
                updated_at_ms = ?
             WHERE id = ?",
            params![
                event.title,
                event.description,
                event.timestamp_ms,
                event.end_timestamp_ms,
                event.latitude,
                event.longitude,
                event.bbox_north,
                event.bbox_south,
                event.bbox_east,
                event.bbox_west,
                source,
                event.category,
                event.metadata,
                event.linked_hex_idents,
                now,
                event.id,
            ],
        )?;

        if rows_affected == 0 {
            return Err(StorageError::Query(format!(
                "Event not found: {}",
                event.id
            )));
        }

        // Read back the full row to return consistent data (includes created_at_ms).
        drop(storage);
        self.get_event_of_interest_sync(&event.id)
    }

    /// Delete an event of interest by ID (synchronous).
    pub fn delete_event_of_interest_sync(&self, id: &str) -> Result<(), StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let rows_affected = storage
            .conn
            .execute("DELETE FROM events_of_interest WHERE id = ?", params![id])?;

        if rows_affected == 0 {
            return Err(StorageError::Query(format!("Event not found: {id}")));
        }

        Ok(())
    }

    // --- Scenario CRUD (synchronous) ---

    /// Column list shared by every `scenarios` read, kept in one place so the
    /// `row.get(N)` indices below can never drift out of step with the SELECT.
    const SCENARIO_COLUMNS: &'static str =
        "id, name, description, origin_lat, origin_lng, tags, created_at_ms, updated_at_ms";

    /// Column list shared by every `scenario_tracks` read.
    const SCENARIO_TRACK_COLUMNS: &'static str =
        "id, scenario_id, ordinal, hex_ident, callsign, category, start_offset_s,
         waypoints_json, request_json, created_at_ms, updated_at_ms";

    /// Map a `scenarios` row (in `SCENARIO_COLUMNS` order) plus a track count.
    fn scenario_from_row(
        row: &duckdb::Row<'_>,
        track_count: i64,
    ) -> Result<Scenario, duckdb::Error> {
        Ok(Scenario {
            id: row.get(0)?,
            name: row.get(1)?,
            description: row.get(2)?,
            origin_lat: row.get(3)?,
            origin_lng: row.get(4)?,
            tags: row.get(5)?,
            created_at_ms: row.get(6)?,
            updated_at_ms: row.get(7)?,
            track_count,
        })
    }

    /// Map a `scenario_tracks` row (in `SCENARIO_TRACK_COLUMNS` order).
    fn scenario_track_from_row(row: &duckdb::Row<'_>) -> Result<ScenarioTrack, duckdb::Error> {
        Ok(ScenarioTrack {
            id: row.get(0)?,
            scenario_id: row.get(1)?,
            ordinal: row.get(2)?,
            hex_ident: row.get(3)?,
            callsign: row.get(4)?,
            category: row.get(5)?,
            start_offset_s: row.get(6)?,
            waypoints_json: row.get(7)?,
            request_json: row.get(8)?,
            created_at_ms: row.get(9)?,
            updated_at_ms: row.get(10)?,
        })
    }

    /// List all scenarios, most recently updated first (synchronous).
    ///
    /// Each row carries its track count from a `LEFT JOIN`, so the scenario
    /// picker can show "Approach Rush (3)" without loading any waypoints.
    pub fn list_scenarios_sync(&self) -> Result<Vec<Scenario>, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let sql = format!(
            "SELECT {cols}, COUNT(t.id) AS track_count
             FROM scenarios s
             LEFT JOIN scenario_tracks t ON t.scenario_id = s.id
             GROUP BY {cols}
             ORDER BY s.updated_at_ms DESC, s.name ASC",
            cols = "s.id, s.name, s.description, s.origin_lat, s.origin_lng, \
                    s.tags, s.created_at_ms, s.updated_at_ms"
        );

        let mut stmt = storage.conn.prepare(&sql)?;
        let rows = stmt.query_map([], |row| {
            let track_count: i64 = row.get(8)?;
            Self::scenario_from_row(row, track_count)
        })?;

        let mut scenarios = Vec::new();
        for row in rows {
            scenarios.push(row?);
        }
        Ok(scenarios)
    }

    /// Get one scenario with its tracks, ordered by `ordinal` (synchronous).
    pub fn get_scenario_sync(&self, id: &str) -> Result<ScenarioWithTracks, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let track_count: i64 = storage.conn.query_row(
            "SELECT COUNT(*) FROM scenario_tracks WHERE scenario_id = ?",
            params![id],
            |row| row.get(0),
        )?;

        let scenario = storage
            .conn
            .query_row(
                &format!(
                    "SELECT {} FROM scenarios WHERE id = ?",
                    Self::SCENARIO_COLUMNS
                ),
                params![id],
                |row| Self::scenario_from_row(row, track_count),
            )
            .map_err(|e| match e {
                duckdb::Error::QueryReturnedNoRows => {
                    StorageError::Query(format!("Scenario not found: {id}"))
                }
                other => StorageError::DuckDb(other),
            })?;

        let mut stmt = storage.conn.prepare(&format!(
            "SELECT {} FROM scenario_tracks WHERE scenario_id = ? ORDER BY ordinal ASC",
            Self::SCENARIO_TRACK_COLUMNS
        ))?;
        let rows = stmt.query_map(params![id], Self::scenario_track_from_row)?;

        let mut tracks = Vec::new();
        for row in rows {
            tracks.push(row?);
        }

        Ok(ScenarioWithTracks { scenario, tracks })
    }

    /// Insert a new scenario (synchronous).
    ///
    /// Generates a UUID and sets created_at/updated_at to now.
    pub fn insert_scenario_sync(
        &self,
        scenario: &CreateScenario,
    ) -> Result<Scenario, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let id = uuid::Uuid::new_v4().to_string();
        let now = chrono::Utc::now().timestamp_millis();
        let description = scenario.description.clone().unwrap_or_default();

        storage.conn.execute(
            "INSERT INTO scenarios
             (id, name, description, origin_lat, origin_lng, tags, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                id,
                scenario.name,
                description,
                scenario.origin_lat,
                scenario.origin_lng,
                scenario.tags,
                now,
                now,
            ],
        )?;

        Ok(Scenario {
            id,
            name: scenario.name.clone(),
            description,
            origin_lat: scenario.origin_lat,
            origin_lng: scenario.origin_lng,
            tags: scenario.tags.clone(),
            created_at_ms: now,
            updated_at_ms: now,
            track_count: 0,
        })
    }

    /// Update a scenario's metadata (synchronous). Tracks are untouched.
    pub fn update_scenario_sync(
        &self,
        scenario: &UpdateScenario,
    ) -> Result<Scenario, StorageError> {
        {
            let storage = self
                .inner
                .lock()
                .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

            let now = chrono::Utc::now().timestamp_millis();

            // COALESCE(?, column) keeps an omitted field at its current value,
            // matching `update_scenario_track_sync`. This is load-bearing: the
            // rename path sends only `{ id, name }`, and a full-row overwrite
            // silently destroyed the description, origin and tags. `None`
            // preserves; `Some("")` is still a deliberate clear.
            let rows_affected = storage.conn.execute(
                "UPDATE scenarios SET
                    name = ?,
                    description = COALESCE(?, description),
                    origin_lat = COALESCE(?, origin_lat),
                    origin_lng = COALESCE(?, origin_lng),
                    tags = COALESCE(?, tags),
                    updated_at_ms = ?
                 WHERE id = ?",
                params![
                    scenario.name,
                    scenario.description,
                    scenario.origin_lat,
                    scenario.origin_lng,
                    scenario.tags,
                    now,
                    scenario.id,
                ],
            )?;

            if rows_affected == 0 {
                return Err(StorageError::Query(format!(
                    "Scenario not found: {}",
                    scenario.id
                )));
            }
        }

        // Read back so created_at_ms and track_count are consistent.
        Ok(self.get_scenario_sync(&scenario.id)?.scenario)
    }

    /// Delete a scenario and all of its tracks (synchronous).
    ///
    /// DuckDB's `ON DELETE CASCADE` support is limited, so the tracks are
    /// removed explicitly. Both statements run in one transaction: a scenario
    /// that half-deleted would leave orphan tracks that nothing can reach.
    pub fn delete_scenario_sync(&self, id: &str) -> Result<(), StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        storage.conn.execute_batch("BEGIN TRANSACTION")?;

        let result = (|| -> Result<usize, duckdb::Error> {
            storage.conn.execute(
                "DELETE FROM scenario_tracks WHERE scenario_id = ?",
                params![id],
            )?;
            storage
                .conn
                .execute("DELETE FROM scenarios WHERE id = ?", params![id])
        })();

        match result {
            Ok(rows_affected) => {
                if rows_affected == 0 {
                    storage.conn.execute_batch("ROLLBACK")?;
                    return Err(StorageError::Query(format!("Scenario not found: {id}")));
                }
                storage.conn.execute_batch("COMMIT")?;
                Ok(())
            }
            Err(e) => {
                storage.conn.execute_batch("ROLLBACK")?;
                Err(StorageError::DuckDb(e))
            }
        }
    }

    // --- Scenario track CRUD (synchronous) ---

    /// Add a track to a scenario (synchronous).
    ///
    /// `ordinal` is assigned as the scenario's current maximum plus one, so
    /// tracks append in the order they were added.
    pub fn insert_scenario_track_sync(
        &self,
        track: &CreateScenarioTrack,
    ) -> Result<ScenarioTrack, StorageError> {
        let id = uuid::Uuid::new_v4().to_string();
        let now = chrono::Utc::now().timestamp_millis();
        let start_offset_s = track.start_offset_s.unwrap_or(0.0);

        let ordinal = {
            let storage = self
                .inner
                .lock()
                .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

            // COUNT rather than MAX+1 would renumber wrongly after a delete;
            // COALESCE handles the first track, where MAX is NULL.
            let next: i64 = storage.conn.query_row(
                "SELECT COALESCE(MAX(ordinal) + 1, 0) FROM scenario_tracks WHERE scenario_id = ?",
                params![track.scenario_id],
                |row| row.get(0),
            )?;

            storage.conn.execute(
                "INSERT INTO scenario_tracks
                 (id, scenario_id, ordinal, hex_ident, callsign, category,
                  start_offset_s, waypoints_json, request_json,
                  created_at_ms, updated_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    id,
                    track.scenario_id,
                    next,
                    track.hex_ident,
                    track.callsign,
                    track.category,
                    start_offset_s,
                    track.waypoints_json,
                    track.request_json,
                    now,
                    now,
                ],
            )?;

            next
        };

        self.touch_scenario(&track.scenario_id, now)?;

        Ok(ScenarioTrack {
            id,
            scenario_id: track.scenario_id.clone(),
            ordinal,
            hex_ident: track.hex_ident.clone(),
            callsign: track.callsign.clone(),
            category: track.category.clone(),
            start_offset_s,
            waypoints_json: track.waypoints_json.clone(),
            request_json: track.request_json.clone(),
            created_at_ms: now,
            updated_at_ms: now,
        })
    }

    /// Update a scenario track's editable fields (synchronous).
    ///
    /// Only `callsign`, `start_offset_s`, and `ordinal` can change; `None`
    /// leaves the stored value alone. Waypoints are replaced by regenerating
    /// the track, never edited in place.
    pub fn update_scenario_track_sync(
        &self,
        track: &UpdateScenarioTrack,
    ) -> Result<ScenarioTrack, StorageError> {
        let now = chrono::Utc::now().timestamp_millis();

        let updated = {
            let storage = self
                .inner
                .lock()
                .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

            // COALESCE(?, column) keeps an omitted field at its current value,
            // which avoids a read-modify-write round trip per field.
            let rows_affected = storage.conn.execute(
                "UPDATE scenario_tracks SET
                    callsign = COALESCE(?, callsign),
                    start_offset_s = COALESCE(?, start_offset_s),
                    ordinal = COALESCE(?, ordinal),
                    updated_at_ms = ?
                 WHERE id = ?",
                params![
                    track.callsign,
                    track.start_offset_s,
                    track.ordinal,
                    now,
                    track.id,
                ],
            )?;

            if rows_affected == 0 {
                return Err(StorageError::Query(format!(
                    "Track not found: {}",
                    track.id
                )));
            }

            storage.conn.query_row(
                &format!(
                    "SELECT {} FROM scenario_tracks WHERE id = ?",
                    Self::SCENARIO_TRACK_COLUMNS
                ),
                params![track.id],
                Self::scenario_track_from_row,
            )?
        };

        self.touch_scenario(&updated.scenario_id, now)?;
        Ok(updated)
    }

    /// Remove a track from its scenario (synchronous).
    pub fn delete_scenario_track_sync(&self, id: &str) -> Result<(), StorageError> {
        let now = chrono::Utc::now().timestamp_millis();

        let scenario_id = {
            let storage = self
                .inner
                .lock()
                .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

            let scenario_id: String = storage
                .conn
                .query_row(
                    "SELECT scenario_id FROM scenario_tracks WHERE id = ?",
                    params![id],
                    |row| row.get(0),
                )
                .map_err(|e| match e {
                    duckdb::Error::QueryReturnedNoRows => {
                        StorageError::Query(format!("Track not found: {id}"))
                    }
                    other => StorageError::DuckDb(other),
                })?;

            storage
                .conn
                .execute("DELETE FROM scenario_tracks WHERE id = ?", params![id])?;

            scenario_id
        };

        self.touch_scenario(&scenario_id, now)?;
        Ok(())
    }

    /// Renumber a scenario's tracks to match the given id order (synchronous).
    ///
    /// Ids not belonging to the scenario are ignored, so a stale client list
    /// cannot move another scenario's tracks.
    pub fn reorder_scenario_tracks_sync(
        &self,
        scenario_id: &str,
        track_ids: &[String],
    ) -> Result<(), StorageError> {
        let now = chrono::Utc::now().timestamp_millis();

        {
            let storage = self
                .inner
                .lock()
                .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

            for (index, track_id) in track_ids.iter().enumerate() {
                storage.conn.execute(
                    "UPDATE scenario_tracks SET ordinal = ?, updated_at_ms = ?
                     WHERE id = ? AND scenario_id = ?",
                    params![index as i64, now, track_id, scenario_id],
                )?;
            }
        }

        self.touch_scenario(scenario_id, now)?;
        Ok(())
    }

    /// Bump a scenario's `updated_at_ms`, so the picker's ordering reflects
    /// track activity and not just metadata edits.
    ///
    /// Takes the lock itself, so callers must have released theirs.
    fn touch_scenario(&self, scenario_id: &str, now: i64) -> Result<(), StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        storage.conn.execute(
            "UPDATE scenarios SET updated_at_ms = ? WHERE id = ?",
            params![now, scenario_id],
        )?;
        Ok(())
    }

    // --- Async wrappers (Step 3) ---

    /// Store one weather snapshot, deduped on the model hour (async via
    /// spawn_blocking).
    pub async fn insert_weather_snapshot(
        &self,
        record: WeatherSnapshotRecord,
    ) -> Result<bool, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.insert_weather_snapshot_sync(&record))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Store one receiver's weather snapshot under `source_id` (async via
    /// spawn_blocking).
    pub async fn insert_weather_snapshot_for(
        &self,
        source_id: String,
        record: WeatherSnapshotRecord,
    ) -> Result<bool, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || {
            handle.insert_weather_snapshot_for_sync(&source_id, &record)
        })
        .await
        .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Fetch one stored snapshot with its payload (async via spawn_blocking).
    pub async fn get_weather_snapshot(
        &self,
        key: WeatherSnapshotKey,
    ) -> Result<Option<WeatherSnapshotRecord>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_weather_snapshot_sync(&key))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// List stored snapshots without payloads (async via spawn_blocking).
    pub async fn query_weather_snapshots(
        &self,
        query: WeatherSnapshotQuery,
    ) -> Result<Vec<WeatherSnapshotMeta>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.query_weather_snapshots_sync(&query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Batch insert parsed positions for `source_id` (async via spawn_blocking).
    pub async fn insert_batch_for(
        &self,
        source_id: String,
        positions: Vec<AircraftPosition>,
        tz: String,
    ) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || {
            handle.insert_batch_for_sync(&source_id, &positions, &tz)
        })
        .await
        .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Batch insert parsed positions (async via spawn_blocking).
    pub async fn insert_batch(
        &self,
        positions: Vec<AircraftPosition>,
        tz: String,
    ) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.insert_batch_sync(&positions, &tz))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Query positions within a bounding box (async via spawn_blocking).
    pub async fn query_bbox(&self, query: BboxQuery) -> Result<Vec<PositionRecord>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.query_bbox_sync(query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Query positions in a bounding box as Arrow IPC (async via spawn_blocking).
    pub async fn query_bbox_arrow(&self, query: BboxQuery) -> Result<Vec<u8>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.query_bbox_arrow_sync(query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Get trajectory for a single aircraft (async via spawn_blocking).
    pub async fn get_trajectory(
        &self,
        query: TrajectoryQuery,
    ) -> Result<Vec<PositionRecord>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_trajectory_sync(query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Batch-fetch trajectories as Arrow IPC bytes (async via spawn_blocking).
    pub async fn get_trajectories_batch_arrow(
        &self,
        queries: Vec<(TrajectoryQuery, String)>,
    ) -> Result<Vec<u8>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_trajectories_batch_arrow_sync(&queries))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Fetch ALL trajectories as Arrow IPC bytes (async via spawn_blocking).
    pub async fn get_all_trajectories_arrow(
        &self,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
    ) -> Result<Vec<u8>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || {
            handle.get_all_trajectories_arrow_sync(start_ms, end_ms)
        })
        .await
        .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Get aircraft summary (async via spawn_blocking).
    pub async fn get_aircraft_summary(
        &self,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
    ) -> Result<Vec<AircraftSummary>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_aircraft_summary_sync(start_ms, end_ms))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Get the aircraft summary as Arrow IPC (async via spawn_blocking).
    pub async fn get_aircraft_summary_arrow(
        &self,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
    ) -> Result<Vec<u8>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || {
            handle.get_aircraft_summary_arrow_sync(start_ms, end_ms)
        })
        .await
        .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Get flight-segmented summaries (async via spawn_blocking).
    pub async fn get_flight_summary(
        &self,
        query: FlightSummaryQuery,
    ) -> Result<Vec<FlightSummary>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_flight_summary_sync(&query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Get flight summaries as Arrow IPC (async via spawn_blocking).
    pub async fn get_flight_summary_arrow(
        &self,
        query: FlightSummaryQuery,
    ) -> Result<Vec<u8>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_flight_summary_arrow_sync(&query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Get storage statistics (async via spawn_blocking).
    pub async fn get_stats(&self) -> Result<StorageStats, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_stats_sync())
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Prune old positions (async via spawn_blocking).
    pub async fn prune(&self, older_than_ms: i64) -> Result<u64, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.prune_sync(older_than_ms))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Move impossible positions to `rejected_positions` (async via spawn_blocking).
    pub async fn quarantine_positions(
        &self,
        receiver: Option<(f64, f64)>,
        from_ms: i64,
        to_ms: i64,
    ) -> Result<u64, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || {
            handle.quarantine_positions_sync(receiver, from_ms, to_ms)
        })
        .await
        .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Rejected positions in a time range (async via spawn_blocking).
    pub async fn get_rejected_positions(
        &self,
        query: crate::types::RejectedPositionQuery,
    ) -> Result<crate::types::RejectedPositionPage, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_rejected_positions_sync(query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Get time distribution histogram (async via spawn_blocking).
    pub async fn get_time_distribution(
        &self,
        query: TimeDistributionQuery,
    ) -> Result<Vec<TimeDistributionBucket>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_time_distribution_sync(query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Raw-message counts per (time bucket, transmission type) (async via spawn_blocking).
    pub async fn get_message_type_distribution(
        &self,
        query: TimeDistributionQuery,
    ) -> Result<Vec<MessageTypeBucket>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_message_type_distribution_sync(query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Get detection range by azimuth sector (async via spawn_blocking).
    pub async fn get_detection_range(
        &self,
        query: DetectionRangeQuery,
    ) -> Result<Vec<DetectionRangeSector>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_detection_range_sync(query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Get hourly activity heatmap (async via spawn_blocking).
    pub async fn get_hourly_heatmap(
        &self,
        query: HourlyHeatmapQuery,
    ) -> Result<Vec<HourlyHeatmapCell>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_hourly_heatmap_sync(query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Batch insert raw SBS messages for `source_id` (async via spawn_blocking).
    pub async fn insert_raw_batch_for(
        &self,
        source_id: String,
        records: Vec<RawSbsRecord>,
        tz: String,
    ) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || {
            handle.insert_raw_batch_for_sync(&source_id, &records, &tz)
        })
        .await
        .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Batch insert raw SBS messages (async via spawn_blocking).
    pub async fn insert_raw_batch(
        &self,
        records: Vec<RawSbsRecord>,
        tz: String,
    ) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.insert_raw_batch_sync(&records, &tz))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Count raw messages in a time range (async via spawn_blocking).
    pub async fn get_raw_message_count(
        &self,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
    ) -> Result<u64, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_raw_message_count_sync(start_ms, end_ms))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Query raw messages (async via spawn_blocking).
    pub async fn query_raw_messages(
        &self,
        query: RawMessageQuery,
    ) -> Result<Vec<RawSbsRecord>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.query_raw_messages_sync(query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Query raw SBS messages as Arrow IPC (async via spawn_blocking).
    pub async fn query_raw_messages_arrow(
        &self,
        query: RawMessageQuery,
    ) -> Result<Vec<u8>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.query_raw_messages_arrow_sync(query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Flush the WAL to disk (synchronous).
    ///
    /// Forces DuckDB to write all pending changes from the write-ahead log
    /// into the main database file. Call before releasing the connection
    /// so external tools see a consistent state.
    pub fn checkpoint_sync(&self) -> Result<(), StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;
        storage.conn.execute_batch("CHECKPOINT")?;
        Ok(())
    }

    /// Flush the WAL to disk (async via spawn_blocking).
    pub async fn checkpoint(&self) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.checkpoint_sync())
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Export the database to a new file at `target_path` (synchronous).
    ///
    /// Uses DuckDB's `ATTACH` + `CREATE TABLE AS` to copy all tables
    /// within the current connection — recording continues uninterrupted.
    /// The target file is overwritten if it already exists.
    pub fn export_database_sync(&self, target_path: &std::path::Path) -> Result<(), StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        // Flush WAL first for a consistent snapshot
        storage.conn.execute_batch("CHECKPOINT")?;

        // Clean overwrite
        if target_path.exists() {
            std::fs::remove_file(target_path)?;
        }
        if let Some(parent) = target_path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let path_str = target_path.to_string_lossy().replace('\'', "''");
        storage.conn.execute_batch(&format!(
            "ATTACH '{}' AS export_db;
             CREATE TABLE export_db.positions AS SELECT * FROM positions;
             CREATE TABLE export_db.raw_messages AS SELECT * FROM raw_messages;
             CREATE TABLE export_db.weather_snapshots AS SELECT * FROM weather_snapshots;
             CREATE TABLE export_db.rejected_positions AS SELECT * FROM rejected_positions;
             CREATE TABLE export_db.receivers AS SELECT * FROM receivers;
             CREATE TABLE export_db.receiver_locations AS SELECT * FROM receiver_locations;
             CREATE TABLE export_db.opensky_states AS SELECT * FROM opensky_states;
             CREATE TABLE export_db.opensky_tracks AS SELECT * FROM opensky_tracks;
             CREATE TABLE export_db.ais_positions AS SELECT * FROM ais_positions;
             CREATE TABLE export_db.ais_vessels AS SELECT * FROM ais_vessels;
             CREATE TABLE export_db.ais_stations AS SELECT * FROM ais_stations;
             CREATE TABLE export_db.ais_messages AS SELECT * FROM ais_messages;
             DETACH export_db;",
            path_str
        ))?;

        info!("Database exported to {}", target_path.display());
        Ok(())
    }

    /// Export the database to a new file (async via spawn_blocking).
    pub async fn export_database(
        &self,
        target_path: std::path::PathBuf,
    ) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.export_database_sync(&target_path))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Preview an external database file before importing (synchronous).
    ///
    /// ATTACHes the file as `import_db (READ_ONLY)`, queries row counts and
    /// timestamp ranges for each table, then DETACHes. Returns zero-count
    /// `TablePreview` for tables that don't exist in the external file.
    pub fn preview_import_sync(
        &self,
        path: &std::path::Path,
    ) -> Result<ImportPreview, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        let path_str = path.to_string_lossy().replace('\'', "''");
        Self::with_attached_db(&storage.conn, &path_str, |conn| {
            let positions = Self::preview_table(conn, "positions", "timestamp_ms")?;
            let raw_messages = Self::preview_table(conn, "raw_messages", "timestamp_ms")?;
            // Weather is timed by the model hour it describes, not by when the
            // row was written -- so its range is reported on `valid_time_ms`.
            let weather_snapshots =
                Self::preview_table(conn, "weather_snapshots", "valid_time_ms")?;
            Ok(ImportPreview {
                positions,
                raw_messages,
                weather_snapshots,
            })
        })
    }

    /// Preview an external database (async via spawn_blocking).
    pub async fn preview_import(
        &self,
        path: std::path::PathBuf,
    ) -> Result<ImportPreview, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.preview_import_sync(&path))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Import records from an external database file with deduplication (synchronous).
    ///
    /// ATTACHes the file as `import_db (READ_ONLY)`, CHECKPOINTs the current DB,
    /// then INSERTs rows that don't already exist (anti-join on natural keys).
    /// Returns the count of newly imported rows per table.
    pub fn import_database_sync(
        &self,
        path: &std::path::Path,
    ) -> Result<ImportResult, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;

        storage.conn.execute_batch("CHECKPOINT")?;

        let path_str = path.to_string_lossy().replace('\'', "''");
        Self::with_attached_db(&storage.conn, &path_str, |conn| {
            let positions_imported = if Self::table_exists_in_schema(conn, "positions")? {
                conn.execute(
                    "INSERT INTO positions
                     SELECT ip.* FROM import_db.positions ip
                     WHERE NOT EXISTS (
                         SELECT 1 FROM positions p
                         WHERE p.hex_ident = ip.hex_ident AND p.timestamp_ms = ip.timestamp_ms
                     )",
                    [],
                )? as u64
            } else {
                0
            };

            let raw_messages_imported = if Self::table_exists_in_schema(conn, "raw_messages")? {
                conn.execute(
                    "INSERT INTO raw_messages
                     SELECT ir.* FROM import_db.raw_messages ir
                     WHERE NOT EXISTS (
                         SELECT 1 FROM raw_messages r
                         WHERE r.hex_ident = ir.hex_ident AND r.timestamp_ms = ir.timestamp_ms
                           AND r.raw_message = ir.raw_message
                     )",
                    [],
                )? as u64
            } else {
                0
            };

            // Same key the live insert path dedupes on, so importing a database
            // that overlaps this one adds only the model hours it does not have.
            let weather_snapshots_imported =
                if Self::table_exists_in_schema(conn, "weather_snapshots")? {
                    conn.execute(
                        "INSERT INTO weather_snapshots
                         SELECT iw.* FROM import_db.weather_snapshots iw
                         WHERE NOT EXISTS (
                             SELECT 1 FROM weather_snapshots w
                             WHERE w.source_id = iw.source_id
                               AND w.valid_time_ms = iw.valid_time_ms
                         )",
                        [],
                    )? as u64
                } else {
                    0
                };

            let receiver_periods_imported = Self::import_receivers(conn)?;

            info!(
                "Database imported: {} positions, {} raw messages, {} weather snapshots, \
                 {} receiver location periods",
                positions_imported,
                raw_messages_imported,
                weather_snapshots_imported,
                receiver_periods_imported
            );

            Ok(ImportResult {
                positions_imported,
                raw_messages_imported,
                weather_snapshots_imported,
            })
        })
    }

    /// Import records from an external database (async via spawn_blocking).
    pub async fn import_database(
        &self,
        path: std::path::PathBuf,
    ) -> Result<ImportResult, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.import_database_sync(&path))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    // --- Status event async wrappers ---

    /// Insert a single status event (async via spawn_blocking).
    pub async fn insert_status_event(&self, event: StatusEvent) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.insert_status_event_sync(&event))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Query status events (async via spawn_blocking).
    pub async fn query_status_events(
        &self,
        query: StatusEventQuery,
    ) -> Result<Vec<StatusEvent>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.query_status_events_sync(&query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    // --- Events of interest async wrappers ---

    /// Insert a new event of interest (async via spawn_blocking).
    pub async fn insert_event_of_interest(
        &self,
        event: CreateEventOfInterest,
    ) -> Result<EventOfInterest, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.insert_event_of_interest_sync(&event))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Query events of interest (async via spawn_blocking).
    pub async fn query_events_of_interest(
        &self,
        query: EventOfInterestQuery,
    ) -> Result<Vec<EventOfInterest>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.query_events_of_interest_sync(&query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Get a single event of interest by ID (async via spawn_blocking).
    pub async fn get_event_of_interest(&self, id: String) -> Result<EventOfInterest, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_event_of_interest_sync(&id))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Update an existing event of interest (async via spawn_blocking).
    pub async fn update_event_of_interest(
        &self,
        event: UpdateEventOfInterest,
    ) -> Result<EventOfInterest, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.update_event_of_interest_sync(&event))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Delete an event of interest by ID (async via spawn_blocking).
    pub async fn delete_event_of_interest(&self, id: String) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.delete_event_of_interest_sync(&id))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    // --- Scenario CRUD (async via spawn_blocking) ---

    /// List all scenarios, most recently updated first (async).
    pub async fn list_scenarios(&self) -> Result<Vec<Scenario>, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.list_scenarios_sync())
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Get one scenario with its tracks (async).
    pub async fn get_scenario(&self, id: String) -> Result<ScenarioWithTracks, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_scenario_sync(&id))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Insert a new scenario (async).
    pub async fn insert_scenario(
        &self,
        scenario: CreateScenario,
    ) -> Result<Scenario, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.insert_scenario_sync(&scenario))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Update a scenario's metadata (async).
    pub async fn update_scenario(
        &self,
        scenario: UpdateScenario,
    ) -> Result<Scenario, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.update_scenario_sync(&scenario))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Delete a scenario and all of its tracks (async).
    pub async fn delete_scenario(&self, id: String) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.delete_scenario_sync(&id))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Add a track to a scenario (async).
    pub async fn insert_scenario_track(
        &self,
        track: CreateScenarioTrack,
    ) -> Result<ScenarioTrack, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.insert_scenario_track_sync(&track))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Update a scenario track's editable fields (async).
    pub async fn update_scenario_track(
        &self,
        track: UpdateScenarioTrack,
    ) -> Result<ScenarioTrack, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.update_scenario_track_sync(&track))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Remove a track from its scenario (async).
    pub async fn delete_scenario_track(&self, id: String) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.delete_scenario_track_sync(&id))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    /// Renumber a scenario's tracks to match the given id order (async).
    pub async fn reorder_scenario_tracks(
        &self,
        scenario_id: String,
        track_ids: Vec<String>,
    ) -> Result<(), StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || {
            handle.reorder_scenario_tracks_sync(&scenario_id, &track_ids)
        })
        .await
        .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }

    // --- Private helpers for import ---

    /// ATTACH an external database, run a closure, and always DETACH afterwards.
    fn with_attached_db<T>(
        conn: &Connection,
        path_str: &str,
        f: impl FnOnce(&Connection) -> Result<T, StorageError>,
    ) -> Result<T, StorageError> {
        conn.execute_batch(&format!("ATTACH '{}' AS import_db (READ_ONLY)", path_str))?;
        let result = f(conn);
        let _ = conn.execute_batch("DETACH import_db");
        result
    }

    /// Check if a table exists in the import_db catalog.
    fn table_exists_in_schema(conn: &Connection, table_name: &str) -> Result<bool, StorageError> {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM information_schema.tables
             WHERE table_catalog = 'import_db' AND table_name = ?",
            params![table_name],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    }

    /// Preview a single table from import_db (returns zero-count if table doesn't exist).
    ///
    /// `ts_col` names the table's time column. It was hardcoded to
    /// `timestamp_ms`, which is right for the tables that record observations
    /// but not for `weather_snapshots`, whose time is the model hour it
    /// describes. Both names come from this file, never from user input.
    fn preview_table(
        conn: &Connection,
        table_name: &str,
        ts_col: &str,
    ) -> Result<TablePreview, StorageError> {
        if !Self::table_exists_in_schema(conn, table_name)? {
            return Ok(TablePreview {
                row_count: 0,
                oldest_timestamp_ms: None,
                newest_timestamp_ms: None,
            });
        }
        let (count, min_ts, max_ts): (i64, Option<i64>, Option<i64>) = conn.query_row(
            &format!("SELECT COUNT(*), MIN({ts_col}), MAX({ts_col}) FROM import_db.{table_name}"),
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        Ok(TablePreview {
            row_count: count as u64,
            oldest_timestamp_ms: min_ts,
            newest_timestamp_ms: max_ts,
        })
    }
}

/// Move a database file (and its WAL) to a snapshot path.
///
/// The DuckDB connection **must be closed** before calling this function,
/// otherwise the file may be locked. Parent directories of `snapshot_path`
/// are created automatically.
///
/// If a WAL file (`*.db.wal`) exists alongside `db_path`, it is moved too.
pub fn move_database_to_snapshot(
    db_path: &std::path::Path,
    snapshot_path: &std::path::Path,
) -> Result<(), StorageError> {
    // Create parent dirs for snapshot
    if let Some(parent) = snapshot_path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    // Move main DB file
    std::fs::rename(db_path, snapshot_path)?;

    // Move WAL file if it exists
    let wal_source = db_path.with_extension("db.wal");
    if wal_source.exists() {
        let wal_target = snapshot_path.with_extension("db.wal");
        std::fs::rename(&wal_source, &wal_target)?;
    }

    info!(
        "Database moved to snapshot: {} → {}",
        db_path.display(),
        snapshot_path.display()
    );
    Ok(())
}

/// Parse an SBS-1 timestamp string ("YYYY/MM/DD HH:MM:SS.mmm") to UTC epoch milliseconds.
///
/// `tz` controls how the naive datetime is interpreted:
/// - `"Local"` — machine's local timezone (default; preserves previous behaviour)
/// - `"UTC"`   — explicit UTC
/// - any other string — IANA timezone name (e.g. `"Europe/Paris"`);
///   falls back to local with a warning if unrecognised
///
/// The returned `i64` is always a true UTC epoch millisecond value.
/// Running count of timestamps that could not be parsed, used to throttle the
/// warning below.
static UNPARSEABLE_TIMESTAMPS: AtomicU64 = AtomicU64::new(0);

/// Whether the `n`th unparseable timestamp should be logged.
///
/// A malformed timestamp is nearly always a *systematic* trait of the source
/// rather than a one-off, so every message in the feed would trigger it. Since
/// `parse_timestamp_to_ms` is called once per position inside the 500 ms batch
/// loop, logging each one would emit hundreds of lines a second and bury the
/// signal it is meant to raise. First occurrence, then every 1000th.
fn should_warn_at(n: u64) -> bool {
    n == 1 || n.is_multiple_of(1000)
}

/// How far dump1090's clock is from ours, in minutes, when that looks like a
/// wrong time zone on its host: a whole number of quarter hours (within 2 min),
/// at least 30 min and at most 14 h. SBS-1 timestamps carry no zone, so a Pi
/// left on another zone shifts every stored row by that much (seen live: a Pi on
/// Montréal time, rows 6 h early). None when in step, or when the gap is
/// anything else (a stalled batch, a replayed recording).
fn zone_offset_minutes(newest_ms: i64, now_ms: i64) -> Option<i64> {
    let diff_min = (newest_ms - now_ms) as f64 / 60_000.0;
    let quarters = (diff_min / 15.0).round();
    let offset = quarters as i64 * 15;
    let near_quarter = (diff_min - quarters * 15.0).abs() <= 2.0;
    (near_quarter && (30..=14 * 60).contains(&offset.abs())).then_some(offset)
}

/// No offset warned about yet (or the clock came back in step).
const NO_ZONE_OFFSET: i64 = i64::MIN;
static LAST_ZONE_OFFSET: AtomicI64 = AtomicI64::new(NO_ZONE_OFFSET);

/// The offset to warn about now: once when it appears or changes, not on every
/// 500 ms batch.
fn zone_warning(last: &AtomicI64, offset: Option<i64>) -> Option<i64> {
    let now = offset.unwrap_or(NO_ZONE_OFFSET);
    (last.swap(now, Ordering::Relaxed) != now)
        .then_some(offset)
        .flatten()
}

/// Warns when a batch's newest timestamp is a time-zone offset away from now.
fn check_dump1090_clock(newest_ms: i64) {
    let offset = zone_offset_minutes(newest_ms, chrono::Utc::now().timestamp_millis());
    if let Some(min) = zone_warning(&LAST_ZONE_OFFSET, offset) {
        tracing::warn!(
            "dump1090 timestamps are {}h{:02} {} this computer's clock: its host is \
             probably set to another time zone, so rows are stored that much off. Set \
             the receiver's time zone (timedatectl set-timezone ...) and restart \
             dump1090. Ignore this for a replayed recording.",
            min.abs() / 60,
            min.abs() % 60,
            if min < 0 { "behind" } else { "ahead of" },
        );
    }
}

pub(crate) fn parse_timestamp_to_ms(timestamp: &str, tz: &str) -> i64 {
    use std::str::FromStr;

    let naive = chrono::NaiveDateTime::parse_from_str(timestamp, "%Y/%m/%d %H:%M:%S%.3f")
        .or_else(|_| chrono::NaiveDateTime::parse_from_str(timestamp, "%Y/%m/%d %H:%M:%S"));

    let naive = match naive {
        Ok(dt) => dt,
        Err(_) => {
            // Deliberately non-fatal: one malformed line must not stop ingestion.
            // But substituting "now" makes bad input indistinguishable from good
            // input downstream, so say so rather than failing silently.
            let n = UNPARSEABLE_TIMESTAMPS.fetch_add(1, Ordering::Relaxed) + 1;
            if should_warn_at(n) {
                tracing::warn!(
                    "Unparseable timestamp {:?} — storing the current time instead. \
                     Expected 'YYYY/MM/DD HH:MM:SS.mmm' (note the space, not a comma). \
                     {} occurrence(s) so far.",
                    timestamp,
                    n
                );
            }
            return chrono::Utc::now().timestamp_millis();
        }
    };

    match tz {
        "UTC" => naive.and_utc().timestamp_millis(),
        "Local" => naive
            .and_local_timezone(chrono::Local)
            .single()
            .map(|dt| dt.timestamp_millis())
            .unwrap_or_else(|| naive.and_utc().timestamp_millis()),
        iana => match chrono_tz::Tz::from_str(iana) {
            Ok(resolved) => naive
                .and_local_timezone(resolved)
                .single()
                .map(|dt| dt.timestamp_millis())
                .unwrap_or_else(|| naive.and_utc().timestamp_millis()),
            Err(_) => {
                tracing::warn!("Unknown timezone '{}', falling back to Local", iana);
                naive
                    .and_local_timezone(chrono::Local)
                    .single()
                    .map(|dt| dt.timestamp_millis())
                    .unwrap_or_else(|| naive.and_utc().timestamp_millis())
            }
        },
    }
}

/// Fixes this recent are not swept yet: their next neighbours may not have
/// arrived, and the speed test needs them.
pub const QUARANTINE_SETTLE_MS: i64 = 60_000;
/// Each sweep re-covers this much before the last one: dump1090 timestamps can
/// lag the wall clock, so a fix may land behind the watermark. Sweeping twice
/// is harmless; the sweep is idempotent.
pub const QUARANTINE_OVERLAP_MS: i64 = 600_000;

/// Where periodic quarantine sweeps have reached, for an ingest owner (the
/// data server, or the desktop in embedded mode). Starts at 0, so the first
/// sweep covers the whole history once.
#[derive(Debug, Default, Clone)]
pub struct QuarantineCursor {
    swept_to: i64,
}

impl QuarantineCursor {
    /// Sweep `[watermark - overlap, now - settle]`, then advance on success.
    pub fn sweep_sync(
        &mut self,
        storage: &StorageHandle,
        receiver: Option<(f64, f64)>,
        now_ms: i64,
    ) -> Result<u64, StorageError> {
        let (from, to) = self.window(now_ms);
        let n = storage.quarantine_positions_sync(receiver, from, to)?;
        self.swept_to = to;
        Ok(n)
    }

    /// [`Self::sweep_sync`] off the async runtime.
    pub async fn sweep(
        &mut self,
        storage: &StorageHandle,
        receiver: Option<(f64, f64)>,
        now_ms: i64,
    ) -> Result<u64, StorageError> {
        let (from, to) = self.window(now_ms);
        let n = storage.quarantine_positions(receiver, from, to).await?;
        self.swept_to = to;
        Ok(n)
    }

    fn window(&self, now_ms: i64) -> (i64, i64) {
        let from = self.swept_to.saturating_sub(QUARANTINE_OVERLAP_MS).max(0);
        (from, now_ms - QUARANTINE_SETTLE_MS)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_config() -> StorageConfig {
        StorageConfig {
            db_path: None,
            source_id: "test".to_string(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        }
    }

    fn sample_position(
        hex: &str,
        lat: Option<f64>,
        lon: Option<f64>,
        ts: &str,
    ) -> AircraftPosition {
        AircraftPosition {
            hex_ident: hex.to_string(),
            callsign: Some("TEST123".to_string()),
            altitude: Some(35000.0),
            ground_speed: Some(450.0),
            track: Some(90.0),
            latitude: lat,
            longitude: lon,
            vertical_rate: Some(0.0),
            squawk: Some("1200".to_string()),
            is_on_ground: Some(false),
            timestamp: ts.to_string(),
            message_count: 0,
            position_timestamp: None,
            position_time_ms: None,
        }
    }

    #[test]
    fn holders_counts_the_handles_sharing_one_database() {
        let handle = StorageHandle::open(test_config()).unwrap();
        assert_eq!(handle.holders(), 1);
        let clone = handle.clone();
        assert_eq!(handle.holders(), 2);
        drop(clone);
        assert_eq!(handle.holders(), 1);
    }

    #[test]
    fn a_cloned_connection_shares_the_data_but_not_the_temp_state() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let clone = handle.clone_connection_sync().unwrap();
        handle
            .insert_batch_sync(
                &[sample_position(
                    "ABC123",
                    Some(47.0),
                    Some(-1.5),
                    "2026/12/05 12:00:00.000",
                )],
                "UTC",
            )
            .unwrap();
        let n: i64 = clone
            .query_row("SELECT count(*) FROM positions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "the clone reads the handle's database");

        clone
            .execute_batch("CREATE TEMP TABLE mine AS SELECT 1 AS x")
            .unwrap();
        let other = handle.clone_connection_sync().unwrap();
        assert!(
            other.prepare("SELECT * FROM mine").is_err(),
            "TEMP is per connection"
        );
        assert!(handle.get_stats_sync().is_ok(), "the handle keeps working");
    }

    #[test]
    fn test_open_in_memory() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.row_count, 0);
    }

    fn sample_weather_record(valid_time_ms: i64) -> WeatherSnapshotRecord {
        WeatherSnapshotRecord {
            source_id: "test".to_string(),
            valid_time_ms,
            fetched_at_ms: valid_time_ms + 7 * 60_000,
            received_at_ms: valid_time_ms + 8 * 60_000,
            source: "open-meteo".to_string(),
            model: "best_match".to_string(),
            version: 1,
            lat0: 46.0,
            lon0: -3.0,
            dlat: 1.0,
            dlon: 1.0,
            nlat: 2,
            nlon: 3,
            levels: "250,500,850".to_string(),
            payload: r#"{"version":1,"source":"open-meteo"}"#.to_string(),
        }
    }

    #[test]
    fn a_weather_snapshot_round_trips() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let rec = sample_weather_record(1_789_000_000_000);

        assert!(
            handle.insert_weather_snapshot_sync(&rec).unwrap(),
            "a first insert must report that it stored the row"
        );

        let got = handle
            .get_weather_snapshot_sync(&WeatherSnapshotKey {
                valid_time_ms: rec.valid_time_ms,
                source_id: None,
            })
            .unwrap()
            .expect("the snapshot that was just stored");

        assert_eq!(got.source_id, "test");
        assert_eq!(got.valid_time_ms, rec.valid_time_ms);
        assert_eq!(got.fetched_at_ms, rec.fetched_at_ms);
        assert_eq!(got.received_at_ms, rec.received_at_ms);
        assert_eq!(got.source, rec.source);
        assert_eq!(got.model, rec.model);
        assert_eq!(got.version, rec.version);
        assert_eq!(got.lat0, rec.lat0);
        assert_eq!(got.lon0, rec.lon0);
        assert_eq!(got.dlat, rec.dlat);
        assert_eq!(got.dlon, rec.dlon);
        assert_eq!(got.nlat, rec.nlat);
        assert_eq!(got.nlon, rec.nlon);
        assert_eq!(got.levels, rec.levels);
        // The whole point of the payload column: it comes back byte-identical,
        // never a re-serialisation of a parsed struct.
        assert_eq!(got.payload, rec.payload);
    }

    /// Rows in `weather_snapshots`, for the dedupe tests. `get_stats_sync` does
    /// not count them yet, so go straight to the table.
    fn weather_row_count(handle: &StorageHandle) -> i64 {
        let storage = handle.inner.lock().unwrap();
        storage
            .conn
            .query_row("SELECT COUNT(*) FROM weather_snapshots", [], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn the_same_model_hour_is_stored_once() {
        // The weather service publishes a RETAINED message, so the broker
        // re-delivers it on every reconnect. Storing it twice is the default
        // failure, not an edge case.
        let handle = StorageHandle::open(test_config()).unwrap();
        let rec = sample_weather_record(1_789_000_000_000);

        assert!(handle.insert_weather_snapshot_sync(&rec).unwrap());
        assert!(
            !handle.insert_weather_snapshot_sync(&rec).unwrap(),
            "a second insert of the same model hour must report that it stored nothing"
        );
        assert_eq!(weather_row_count(&handle), 1);
    }

    #[test]
    fn a_refetched_hour_with_a_new_fetched_at_is_still_one_row() {
        // The key is the model hour, not the payload and not the fetch time:
        // a retry that lands the same hour later is the same weather.
        let handle = StorageHandle::open(test_config()).unwrap();
        let first = sample_weather_record(1_789_000_000_000);
        let refetched = WeatherSnapshotRecord {
            fetched_at_ms: first.fetched_at_ms + 40 * 60_000,
            received_at_ms: first.received_at_ms + 40 * 60_000,
            payload: r#"{"version":1,"source":"open-meteo","note":"refetch"}"#.to_string(),
            ..first.clone()
        };

        assert!(handle.insert_weather_snapshot_sync(&first).unwrap());
        assert!(!handle.insert_weather_snapshot_sync(&refetched).unwrap());
        assert_eq!(weather_row_count(&handle), 1);

        // The row kept is the first one: the anti-join declines to write, it
        // does not overwrite.
        let got = handle
            .get_weather_snapshot_sync(&WeatherSnapshotKey {
                valid_time_ms: first.valid_time_ms,
                source_id: None,
            })
            .unwrap()
            .unwrap();
        assert_eq!(got.fetched_at_ms, first.fetched_at_ms);
        assert_eq!(got.payload, first.payload);
    }

    #[test]
    fn a_new_model_hour_is_a_new_row() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let first = sample_weather_record(1_789_000_000_000);
        let next_hour = sample_weather_record(1_789_000_000_000 + 3_600_000);

        assert!(handle.insert_weather_snapshot_sync(&first).unwrap());
        assert!(handle.insert_weather_snapshot_sync(&next_hour).unwrap());
        assert_eq!(weather_row_count(&handle), 2);
    }

    #[test]
    fn the_configured_source_id_is_stamped_on_the_row() {
        // A recorder writes its own identity, exactly as raw messages do, so a
        // record claiming someone else's id cannot make the data lie about
        // which receiver it came from.
        let handle = StorageHandle::open(test_config()).unwrap();
        let rec = WeatherSnapshotRecord {
            source_id: "somebody-else".to_string(),
            ..sample_weather_record(1_789_000_000_000)
        };

        handle.insert_weather_snapshot_sync(&rec).unwrap();

        let got = handle
            .get_weather_snapshot_sync(&WeatherSnapshotKey {
                valid_time_ms: rec.valid_time_ms,
                source_id: Some("test".to_string()),
            })
            .unwrap()
            .expect("stored under the configured source_id, not the record's");
        assert_eq!(got.source_id, "test");
    }

    #[test]
    fn an_absent_model_hour_is_none_not_an_error() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let got = handle
            .get_weather_snapshot_sync(&WeatherSnapshotKey {
                valid_time_ms: 1_789_000_000_000,
                source_id: None,
            })
            .unwrap();
        assert!(got.is_none());
    }

    #[test]
    fn an_export_carries_weather_snapshots() {
        // An export that silently dropped weather would be discovered only by
        // whoever imported it months later and found the air missing.
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("exported.db");

        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_weather_snapshot_sync(&sample_weather_record(1_789_000_000_000))
            .unwrap();
        handle.export_database_sync(&target).unwrap();

        let exported = Connection::open(&target).unwrap();
        let n: i64 = exported
            .query_row("SELECT COUNT(*) FROM weather_snapshots", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "the export must carry weather snapshots");
    }

    #[test]
    fn importing_the_same_snapshot_twice_adds_nothing() {
        // Import dedupes on the same key the live insert path uses, so
        // importing an overlapping database adds only the hours it has and we
        // do not.
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("source.db");

        // A database holding two model hours, built by exporting one.
        let source = StorageHandle::open(test_config()).unwrap();
        source
            .insert_weather_snapshot_sync(&sample_weather_record(1_789_000_000_000))
            .unwrap();
        source
            .insert_weather_snapshot_sync(&sample_weather_record(1_789_003_600_000))
            .unwrap();
        source.export_database_sync(&source_path).unwrap();

        // A destination that already has the first of those hours.
        let dest = StorageHandle::open(test_config()).unwrap();
        dest.insert_weather_snapshot_sync(&sample_weather_record(1_789_000_000_000))
            .unwrap();

        let first = dest.import_database_sync(&source_path).unwrap();
        assert_eq!(
            first.weather_snapshots_imported, 1,
            "only the hour the destination lacked"
        );
        assert_eq!(weather_row_count(&dest), 2);

        // Importing the very same file again is a no-op.
        let second = dest.import_database_sync(&source_path).unwrap();
        assert_eq!(second.weather_snapshots_imported, 0);
        assert_eq!(weather_row_count(&dest), 2);
    }

    #[test]
    fn a_preview_reports_the_weather_model_hour_range() {
        // preview_table hardcoded `timestamp_ms`; this table's time column is
        // `valid_time_ms`, so an unparameterised preview would query a column
        // that does not exist.
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("source.db");

        let source = StorageHandle::open(test_config()).unwrap();
        source
            .insert_weather_snapshot_sync(&sample_weather_record(1_789_000_000_000))
            .unwrap();
        source
            .insert_weather_snapshot_sync(&sample_weather_record(1_789_003_600_000))
            .unwrap();
        source.export_database_sync(&source_path).unwrap();

        let dest = StorageHandle::open(test_config()).unwrap();
        let preview = dest.preview_import_sync(&source_path).unwrap();

        assert_eq!(preview.weather_snapshots.row_count, 2);
        assert_eq!(
            preview.weather_snapshots.oldest_timestamp_ms,
            Some(1_789_000_000_000)
        );
        assert_eq!(
            preview.weather_snapshots.newest_timestamp_ms,
            Some(1_789_003_600_000)
        );
    }

    #[test]
    fn a_remote_catalog_missing_a_table_still_creates_the_others() {
        // The trap this guards: a desktop newer than the daemon it attaches to.
        // The daemon has no weather_snapshots, DuckDB binds a view body at
        // CREATE time, and as a single batch that one failure aborts the open --
        // costing the user every other view, not just weather.
        //
        // No Quack server needed: a plain DuckDB file attached under the same
        // alias reproduces "a catalog that is missing a table" exactly.
        let dir = tempfile::tempdir().unwrap();
        let remote_path = dir.path().join("older-daemon.db");
        {
            let remote = Connection::open(&remote_path).unwrap();
            // An older daemon: no weather_snapshots, no rejected_positions.
            remote
                .execute_batch(
                    "CREATE TABLE positions (hex_ident TEXT);
                     CREATE TABLE raw_messages (hex_ident TEXT);
                     CREATE TABLE flights (flight_id TEXT);
                     CREATE TABLE status_events (timestamp_ms BIGINT);",
                )
                .unwrap();
        }

        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(&format!(
            "ATTACH '{}' AS edge (READ_ONLY);",
            remote_path.display()
        ))
        .unwrap();

        let mut created = Vec::new();
        let mut skipped = Vec::new();
        for (table, sql) in share::remote_view_statements("edge") {
            match conn.execute_batch(&sql) {
                Ok(()) => created.push(table),
                Err(_) => skipped.push(table),
            }
        }

        assert_eq!(
            skipped,
            vec![
                "weather_snapshots",
                "rejected_positions",
                "receivers",
                "receiver_locations",
                "opensky_states",
                "opensky_tracks",
                "ais_positions",
                "ais_vessels",
                "ais_stations",
                "ais_messages"
            ],
            "only the tables the daemon lacks should be skipped"
        );
        assert_eq!(
            created,
            vec!["positions", "raw_messages", "flights", "status_events"],
            "every table the daemon does have must still get its view"
        );

        // And the views that were created actually resolve.
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM positions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn stats_count_weather_snapshots() {
        // "Is weather being recorded?" is the first thing an operator asks, and
        // /metrics answers it from this count.
        let handle = StorageHandle::open(test_config()).unwrap();
        assert_eq!(handle.get_stats_sync().unwrap().weather_snapshot_count, 0);

        handle
            .insert_weather_snapshot_sync(&sample_weather_record(1_789_000_000_000))
            .unwrap();
        handle
            .insert_weather_snapshot_sync(&sample_weather_record(1_789_003_600_000))
            .unwrap();

        assert_eq!(handle.get_stats_sync().unwrap().weather_snapshot_count, 2);
    }

    #[tokio::test]
    async fn the_async_wrapper_stores_and_reads_a_snapshot() {
        // The persist task and the tool API both go through the async wrappers,
        // so the spawn_blocking hop is worth one test of its own.
        let handle = StorageHandle::open(test_config()).unwrap();
        let rec = sample_weather_record(1_789_000_000_000);

        assert!(handle.insert_weather_snapshot(rec.clone()).await.unwrap());
        assert!(
            !handle.insert_weather_snapshot(rec.clone()).await.unwrap(),
            "dedupe holds across the async wrapper too"
        );

        let listed = handle
            .query_weather_snapshots(WeatherSnapshotQuery::default())
            .await
            .unwrap();
        assert_eq!(listed.len(), 1);

        let got = handle
            .get_weather_snapshot(WeatherSnapshotKey {
                valid_time_ms: rec.valid_time_ms,
                source_id: None,
            })
            .await
            .unwrap()
            .expect("stored");
        assert_eq!(got.payload, rec.payload);
    }

    #[test]
    fn weather_snapshots_survive_the_retention_window() {
        // A deliberate decision, not an oversight: `prune_sync` drops positions
        // and raw messages, but weather is the slow-moving context that makes
        // old flight data interpretable, and a year of it is ~140 MB. This test
        // exists so that adding weather to the prune is a conscious act.
        let handle = StorageHandle::open(test_config()).unwrap();
        let old = sample_weather_record(1_000_000_000_000);
        handle.insert_weather_snapshot_sync(&old).unwrap();

        // A cutoff far in the future: everything prunable is pruned.
        handle.prune_sync(2_000_000_000_000).unwrap();

        assert_eq!(
            weather_row_count(&handle),
            1,
            "weather must outlive the retention window"
        );
    }

    #[test]
    fn snapshots_come_back_newest_first_within_the_window() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let base = 1_789_000_000_000;
        for h in 0..3 {
            handle
                .insert_weather_snapshot_sync(&sample_weather_record(base + h * 3_600_000))
                .unwrap();
        }

        let all = handle
            .query_weather_snapshots_sync(&WeatherSnapshotQuery::default())
            .unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].valid_time_ms, base + 2 * 3_600_000, "newest first");
        assert_eq!(all[2].valid_time_ms, base);

        let windowed = handle
            .query_weather_snapshots_sync(&WeatherSnapshotQuery {
                start_ms: Some(base + 3_600_000),
                end_ms: None,
                limit: None,
            })
            .unwrap();
        assert_eq!(windowed.len(), 2, "start_ms is inclusive and filters");

        let capped = handle
            .query_weather_snapshots_sync(&WeatherSnapshotQuery {
                start_ms: None,
                end_ms: None,
                limit: Some(2),
            })
            .unwrap();
        assert_eq!(capped.len(), 2);
        assert_eq!(
            capped[0].valid_time_ms,
            base + 2 * 3_600_000,
            "a limit keeps the newest, not an arbitrary two"
        );
    }

    #[test]
    fn the_listing_does_not_carry_payloads() {
        // A snapshot is ~16 KB. A page of them whole would hand a caller several
        // hundred KB it almost never wants, so the listing reports the size
        // instead of the content.
        let handle = StorageHandle::open(test_config()).unwrap();
        let rec = sample_weather_record(1_789_000_000_000);
        handle.insert_weather_snapshot_sync(&rec).unwrap();

        let listed = handle
            .query_weather_snapshots_sync(&WeatherSnapshotQuery::default())
            .unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].payload_bytes, rec.payload.len() as i64);
        assert_eq!(listed[0].levels, rec.levels);
        assert_eq!(listed[0].nlat, rec.nlat);
    }

    #[test]
    fn test_insert_batch_uses_tz_for_parsing() {
        // Europe/Paris in January = UTC+1.
        // Wall-clock "10:30:00" in Paris = "09:30:00" UTC.
        let handle = StorageHandle::open(test_config()).unwrap();
        let pos = sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000");
        handle.insert_batch_sync(&[pos], "Europe/Paris").unwrap();

        let utc_ms = parse_timestamp_to_ms("2024/01/15 10:30:00.000", "UTC");
        let expected_ms = utc_ms - 3600 * 1000; // 09:30 UTC = 10:30 Paris

        let storage = handle.inner.lock().unwrap();
        let stored_ms: i64 = storage
            .conn
            .query_row("SELECT timestamp_ms FROM positions LIMIT 1", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(stored_ms, expected_ms);
    }

    #[test]
    fn test_insert_batch_stores_the_position_message_time_not_the_last_message() {
        // A MSG4 merged after the MSG3 moves `timestamp`; the row is a fix, so
        // it is stored at the time the fix was received.
        let handle = StorageHandle::open(test_config()).unwrap();
        let pos = AircraftPosition {
            position_timestamp: Some("2024/01/15 10:30:00.123".to_string()),
            ..sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.423")
        };
        handle.insert_batch_sync(&[pos], "UTC").unwrap();
        assert_eq!(
            count_sql(&handle, "SELECT timestamp_ms FROM positions"),
            parse_timestamp_to_ms("2024/01/15 10:30:00.123", "UTC")
        );
    }

    #[test]
    fn test_insert_batch_prefers_an_already_resolved_position_time() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let pos = AircraftPosition {
            position_timestamp: Some("2024/01/15 10:30:00.123".to_string()),
            position_time_ms: Some(1_705_314_600_123),
            ..sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.423")
        };
        // The zone given here would shift a re-parse by an hour; the resolved value wins.
        handle.insert_batch_sync(&[pos], "Europe/Paris").unwrap();
        assert_eq!(
            count_sql(&handle, "SELECT timestamp_ms FROM positions"),
            1_705_314_600_123
        );
    }

    #[test]
    fn test_insert_batch_and_count() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:30:01.000"),
        ];

        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.row_count, 2);
    }

    #[test]
    fn test_insert_empty_batch() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle.insert_batch_sync(&[], "UTC").unwrap();
        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.row_count, 0);
    }

    #[test]
    fn test_query_bbox_returns_matching() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:30:01.000"),
            sample_position("G7H8I9", Some(50.0), Some(-80.0), "2024/01/15 10:30:02.000"), // outside bbox
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let results = handle
            .query_bbox_sync(BboxQuery {
                north: 47.0,
                south: 45.0,
                east: -72.0,
                west: -75.0,
                start_ms: None,
                end_ms: None,
                limit: 100,
            })
            .unwrap();

        assert_eq!(results.len(), 2);
        // Sorted by hex_ident, so A1B2C3 first
        assert_eq!(results[0].hex_ident, "A1B2C3");
        assert_eq!(results[1].hex_ident, "D4E5F6");
    }

    #[test]
    fn test_query_bbox_with_time_window() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("A1B2C3", Some(45.6), Some(-73.6), "2024/01/15 10:31:00.000"),
            sample_position("A1B2C3", Some(45.7), Some(-73.7), "2024/01/15 10:32:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        // Query only the middle timestamp.
        // Use parse_timestamp_to_ms with "UTC" so query bounds match the UTC interpretation
        // used when storing — keeps the test timezone-agnostic.
        let ts_start = parse_timestamp_to_ms("2024/01/15 10:30:30.000", "UTC");
        let ts_end = parse_timestamp_to_ms("2024/01/15 10:31:30.000", "UTC");

        let results = handle
            .query_bbox_sync(BboxQuery {
                north: 47.0,
                south: 45.0,
                east: -72.0,
                west: -75.0,
                start_ms: Some(ts_start),
                end_ms: Some(ts_end),
                limit: 100,
            })
            .unwrap();

        assert_eq!(results.len(), 1);
        assert!((results[0].latitude - 45.6).abs() < 0.001);
    }

    #[test]
    fn test_query_bbox_excludes_null_coords() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("D4E5F6", None, None, "2024/01/15 10:30:01.000"), // no coords
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let results = handle
            .query_bbox_sync(BboxQuery {
                north: 90.0,
                south: -90.0,
                east: 180.0,
                west: -180.0,
                start_ms: None,
                end_ms: None,
                limit: 100,
            })
            .unwrap();

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].hex_ident, "A1B2C3");
    }

    #[test]
    fn test_get_trajectory_single_aircraft() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("A1B2C3", Some(45.6), Some(-73.6), "2024/01/15 10:31:00.000"),
            sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:30:00.000"), // different aircraft
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let results = handle
            .get_trajectory_sync(TrajectoryQuery {
                hex_ident: "A1B2C3".to_string(),
                start_ms: None,
                end_ms: None,
            })
            .unwrap();

        assert_eq!(results.len(), 2);
        assert_eq!(results[0].hex_ident, "A1B2C3");
        assert_eq!(results[1].hex_ident, "A1B2C3");
        // Ordered by timestamp
        assert!(results[0].timestamp_ms < results[1].timestamp_ms);
    }

    #[test]
    fn test_batch_arrow_returns_valid_ipc_stream() {
        use arrow::ipc::reader::StreamReader;

        let handle = StorageHandle::open(test_config()).unwrap();
        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("A1B2C3", Some(45.6), Some(-73.6), "2024/01/15 10:31:00.000"),
            sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:30:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let queries = vec![
            (
                TrajectoryQuery {
                    hex_ident: "A1B2C3".to_string(),
                    start_ms: None,
                    end_ms: None,
                },
                "A1B2C3_0".to_string(),
            ),
            (
                TrajectoryQuery {
                    hex_ident: "D4E5F6".to_string(),
                    start_ms: None,
                    end_ms: None,
                },
                "D4E5F6_0".to_string(),
            ),
        ];

        let bytes = handle.get_trajectories_batch_arrow_sync(&queries).unwrap();
        assert!(!bytes.is_empty());

        // Verify the IPC stream is valid and contains expected data
        let cursor = std::io::Cursor::new(&bytes);
        let reader = StreamReader::try_new(cursor, None).unwrap();
        let schema = reader.schema();

        // Should have 12 columns (11 from positions + flight_id)
        assert_eq!(schema.fields().len(), 12);
        assert!(schema.field_with_name("flight_id").is_ok());
        assert!(schema.field_with_name("latitude").is_ok());
        assert!(schema.field_with_name("hex_ident").is_ok());

        // Read all batches
        let batches: Vec<_> = reader.collect::<Result<Vec<_>, _>>().unwrap();
        let total_rows: usize = batches.iter().map(|b| b.num_rows()).sum();
        assert_eq!(total_rows, 3); // 2 for A1B2C3 + 1 for D4E5F6
    }

    #[test]
    fn test_batch_arrow_empty_queries_returns_empty() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let bytes = handle.get_trajectories_batch_arrow_sync(&[]).unwrap();
        assert!(bytes.is_empty());
    }

    #[test]
    fn test_flight_summary_arrow_returns_valid_ipc() {
        let handle = StorageHandle::open(test_config()).unwrap();

        // Insert positions and trigger flight segmentation
        let pos1 = sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000");
        let pos2 = sample_position("A1B2C3", Some(45.6), Some(-73.4), "2024/01/15 10:30:00.000");
        let pos3 = sample_position("D4E5F6", Some(40.7), Some(-74.0), "2024/01/15 11:00:00.000");
        handle
            .insert_batch_sync(&[pos1, pos2, pos3], "UTC")
            .unwrap();

        let query = FlightSummaryQuery {
            start_ms: None,
            end_ms: None,
        };
        let bytes = handle.get_flight_summary_arrow_sync(&query).unwrap();
        assert!(!bytes.is_empty());

        use arrow::ipc::reader::StreamReader;
        let reader = StreamReader::try_new(std::io::Cursor::new(&bytes), None).unwrap();
        let schema = reader.schema();
        assert_eq!(schema.fields().len(), 9);
        assert_eq!(schema.field(0).name(), "hex_ident");
        assert_eq!(schema.field(2).name(), "flight_id");

        let batches: Vec<_> = reader.collect::<Result<Vec<_>, _>>().unwrap();
        let total_rows: usize = batches.iter().map(|b| b.num_rows()).sum();
        assert!(total_rows >= 2); // At least 2 flights (A1B2C3 + D4E5F6)
    }

    #[test]
    fn test_aircraft_summary_arrow_matches_the_rows_query() {
        use arrow::array::{Array, Int64Array, StringArray};
        use arrow::ipc::reader::StreamReader;

        let handle = StorageHandle::open(test_config()).unwrap();
        let pos1 = sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000");
        let pos2 = sample_position("A1B2C3", Some(45.6), Some(-73.4), "2024/01/15 10:30:00.000");
        let pos3 = sample_position("D4E5F6", Some(40.7), Some(-74.0), "2024/01/15 11:00:00.000");
        handle
            .insert_batch_sync(&[pos1, pos2, pos3], "UTC")
            .unwrap();
        let start = Some(1_705_312_800_000); // 2024-01-15 10:00 UTC
        let end = Some(1_705_316_400_000); // 11:00

        let bytes = handle.get_aircraft_summary_arrow_sync(start, end).unwrap();
        let reader = StreamReader::try_new(std::io::Cursor::new(&bytes), None).unwrap();
        let columns: Vec<String> = reader
            .schema()
            .fields()
            .iter()
            .map(|f| f.name().clone())
            .collect();
        // The same names as AircraftSummary, so the frontend decodes either.
        assert_eq!(
            columns,
            [
                "hex_ident",
                "callsign",
                "position_count",
                "first_seen_ms",
                "last_seen_ms",
                "min_altitude",
                "max_altitude",
            ]
        );
        let mut got = Vec::new();
        for batch in reader {
            let batch = batch.unwrap();
            let hex = batch
                .column(0)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap();
            let count = batch
                .column(2)
                .as_any()
                .downcast_ref::<Int64Array>()
                .unwrap();
            let last = batch
                .column(4)
                .as_any()
                .downcast_ref::<Int64Array>()
                .unwrap();
            for i in 0..batch.num_rows() {
                got.push((
                    hex.value(i).to_string(),
                    count.value(i) as u64,
                    last.value(i),
                ));
            }
        }

        let want: Vec<(String, u64, i64)> = handle
            .get_aircraft_summary_sync(start, end)
            .unwrap()
            .into_iter()
            .map(|s| (s.hex_ident, s.position_count, s.last_seen_ms))
            .collect();
        assert_eq!(want.len(), 2);
        assert_eq!(got, want);
    }

    #[test]
    fn test_query_bbox_arrow_returns_valid_ipc() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let pos1 = sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000");
        let pos2 = sample_position("A1B2C3", Some(45.6), Some(-73.4), "2024/01/15 10:30:00.000");
        handle.insert_batch_sync(&[pos1, pos2], "UTC").unwrap();

        let query = BboxQuery {
            south: 45.0,
            north: 46.0,
            west: -74.0,
            east: -73.0,
            start_ms: None,
            end_ms: None,
            limit: 1000,
        };
        let bytes = handle.query_bbox_arrow_sync(query).unwrap();
        assert!(!bytes.is_empty());

        use arrow::ipc::reader::StreamReader;
        let reader = StreamReader::try_new(std::io::Cursor::new(&bytes), None).unwrap();
        let schema = reader.schema();
        assert_eq!(schema.fields().len(), 11);
        assert_eq!(schema.field(0).name(), "hex_ident");
        assert_eq!(schema.field(10).name(), "timestamp_ms");

        let batches: Vec<_> = reader.collect::<Result<Vec<_>, _>>().unwrap();
        let total_rows: usize = batches.iter().map(|b| b.num_rows()).sum();
        assert_eq!(total_rows, 2);
    }

    #[test]
    fn test_raw_messages_arrow_returns_valid_ipc() {
        let handle = StorageHandle::open(test_config()).unwrap();

        // Insert raw messages via insert_raw_batch_sync
        let raw = RawSbsRecord {
            hex_ident: "A1B2C3".to_string(),
            msg_type: "MSG".to_string(),
            transmission_type: Some(3),
            timestamp: "2024/01/15 10:00:00.000".to_string(),
            timestamp_ms: 0, // will be parsed from timestamp field
            raw_message: "MSG,3,1,1,A1B2C3,1,2024/01/15,10:00:00.000,,,45.5,-73.5,35000,,,,,,0"
                .to_string(),
            source_id: "test".to_string(),
        };
        handle.insert_raw_batch_sync(&[raw], "UTC").unwrap();

        let query = RawMessageQuery {
            hex_ident: "A1B2C3".to_string(),
            start_ms: 0,
            end_ms: i64::MAX,
        };
        let bytes = handle.query_raw_messages_arrow_sync(query).unwrap();
        assert!(!bytes.is_empty());

        use arrow::ipc::reader::StreamReader;
        let reader = StreamReader::try_new(std::io::Cursor::new(&bytes), None).unwrap();
        let schema = reader.schema();
        assert_eq!(schema.fields().len(), 6);
        assert_eq!(schema.field(0).name(), "hex_ident");
        assert_eq!(schema.field(4).name(), "raw_message");

        let batches: Vec<_> = reader.collect::<Result<Vec<_>, _>>().unwrap();
        let total_rows: usize = batches.iter().map(|b| b.num_rows()).sum();
        assert_eq!(total_rows, 1);
    }

    #[test]
    fn test_get_aircraft_summary() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let mut pos1 =
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000");
        pos1.altitude = Some(30000.0);
        let mut pos2 =
            sample_position("A1B2C3", Some(45.6), Some(-73.6), "2024/01/15 10:31:00.000");
        pos2.altitude = Some(35000.0);
        let pos3 = sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:30:00.000");

        handle
            .insert_batch_sync(&[pos1, pos2, pos3], "UTC")
            .unwrap();

        let summaries = handle.get_aircraft_summary_sync(None, None).unwrap();

        assert_eq!(summaries.len(), 2);

        // Find A1B2C3
        let a = summaries.iter().find(|s| s.hex_ident == "A1B2C3").unwrap();
        assert_eq!(a.position_count, 2);
        assert_eq!(a.min_altitude, Some(30000.0));
        assert_eq!(a.max_altitude, Some(35000.0));
    }

    #[test]
    fn test_get_stats_time_range() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("A1B2C3", Some(45.6), Some(-73.6), "2024/01/15 10:35:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.row_count, 2);
        assert!(stats.oldest_timestamp_ms.is_some());
        assert!(stats.newest_timestamp_ms.is_some());
        assert!(stats.oldest_timestamp_ms.unwrap() < stats.newest_timestamp_ms.unwrap());
    }

    #[test]
    fn test_prune_removes_old_data() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("OLD", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("NEW", Some(45.6), Some(-73.6), "2024/06/15 10:00:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        // Prune anything before 2024/03/01
        let cutoff = chrono::NaiveDateTime::parse_from_str(
            "2024/03/01 00:00:00.000",
            "%Y/%m/%d %H:%M:%S%.3f",
        )
        .unwrap()
        .and_utc()
        .timestamp_millis();

        let deleted = handle.prune_sync(cutoff).unwrap();
        assert_eq!(deleted, 1);

        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.row_count, 1);
    }

    #[test]
    fn test_prune_also_removes_old_rejected_positions() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(&track_with_glitches(), "UTC")
            .unwrap();
        handle
            .quarantine_positions_sync(Some((45.0, -73.0)), 0, i64::MAX)
            .unwrap();
        handle
            .prune_sync(parse_timestamp_to_ms("2024/01/15 10:00:12.000", "UTC"))
            .unwrap();
        // The pair (:09) is older than the cutoff; the speed glitch (:16) is not.
        assert_eq!(
            count_sql(&handle, "SELECT COUNT(*) FROM rejected_positions"),
            1
        );
    }

    #[test]
    fn test_parse_timestamp_to_ms_valid() {
        let ms = parse_timestamp_to_ms("2024/01/15 10:30:00.000", "Local");
        // SBS-1 timestamps carry no timezone; interpret as local time, not UTC.
        let expected = chrono::NaiveDateTime::parse_from_str(
            "2024/01/15 10:30:00.000",
            "%Y/%m/%d %H:%M:%S%.3f",
        )
        .unwrap()
        .and_local_timezone(chrono::Local)
        .single()
        .unwrap()
        .timestamp_millis();
        assert_eq!(ms, expected);
    }

    #[test]
    fn test_parse_timestamp_to_ms_no_millis() {
        let ms = parse_timestamp_to_ms("2024/01/15 10:30:00", "Local");
        let expected =
            chrono::NaiveDateTime::parse_from_str("2024/01/15 10:30:00", "%Y/%m/%d %H:%M:%S")
                .unwrap()
                .and_local_timezone(chrono::Local)
                .single()
                .unwrap()
                .timestamp_millis();
        assert_eq!(ms, expected);
    }

    #[test]
    fn test_parse_timestamp_to_ms_invalid_uses_current() {
        let before = chrono::Utc::now().timestamp_millis();
        let ms = parse_timestamp_to_ms("invalid", "UTC");
        let after = chrono::Utc::now().timestamp_millis();
        assert!(ms >= before && ms <= after);
    }

    #[test]
    fn test_parse_timestamp_to_ms_utc() {
        let ms = parse_timestamp_to_ms("2024/01/15 10:30:00.000", "UTC");
        let expected = chrono::NaiveDateTime::parse_from_str(
            "2024/01/15 10:30:00.000",
            "%Y/%m/%d %H:%M:%S%.3f",
        )
        .unwrap()
        .and_utc()
        .timestamp_millis();
        assert_eq!(ms, expected);
    }

    #[test]
    fn test_parse_timestamp_to_ms_iana_paris() {
        // Europe/Paris = UTC+1 in January (no DST)
        // Local 10:30 Paris = 09:30 UTC → 1 hour before the UTC reading
        let utc_ms = parse_timestamp_to_ms("2024/01/15 10:30:00.000", "UTC");
        let paris_ms = parse_timestamp_to_ms("2024/01/15 10:30:00.000", "Europe/Paris");
        assert_eq!(paris_ms, utc_ms - 3600 * 1000);
    }

    #[test]
    fn test_parse_timestamp_to_ms_unknown_tz_does_not_panic() {
        // Unknown TZ must fall back gracefully — no panic
        let ms = parse_timestamp_to_ms("2024/01/15 10:30:00.000", "Not/A/TZ");
        assert!(ms > 0);
    }

    const MIN_MS: i64 = 60_000;

    #[test]
    fn test_zone_offset_found_when_whole_hours_out() {
        let now = parse_timestamp_to_ms("2026/11/19 16:57:19.000", "UTC");
        // Seen live: a Pi on Montréal time read as CET, rows 6 h early.
        assert_eq!(
            zone_offset_minutes(now - 360 * MIN_MS - 3_000, now),
            Some(-360)
        );
        assert_eq!(
            zone_offset_minutes(now + 60 * MIN_MS + 40_000, now),
            Some(60)
        );
        // India, Nepal-style half and quarter hours count too.
        assert_eq!(zone_offset_minutes(now - 330 * MIN_MS, now), Some(-330));
        assert_eq!(zone_offset_minutes(now + 45 * MIN_MS, now), Some(45));
    }

    #[test]
    fn test_zone_offset_none_when_in_step_or_not_a_zone() {
        let now = parse_timestamp_to_ms("2026/11/19 16:57:19.000", "UTC");
        assert_eq!(
            zone_offset_minutes(now - 2_000, now),
            None,
            "normal latency"
        );
        assert_eq!(
            zone_offset_minutes(now - 10 * MIN_MS, now),
            None,
            "a stalled batch"
        );
        assert_eq!(
            zone_offset_minutes(now - 367 * MIN_MS, now),
            None,
            "not a quarter-hour multiple"
        );
        assert_eq!(
            zone_offset_minutes(now - 3 * 24 * 60 * MIN_MS, now),
            None,
            "a replayed recording"
        );
    }

    #[test]
    fn test_zone_warning_once_per_offset() {
        let last = AtomicI64::new(NO_ZONE_OFFSET);
        assert_eq!(zone_warning(&last, Some(-360)), Some(-360), "first time");
        assert_eq!(zone_warning(&last, Some(-360)), None, "not every batch");
        assert_eq!(zone_warning(&last, None), None, "back in step");
        assert_eq!(
            zone_warning(&last, Some(-360)),
            Some(-360),
            "again after a fix"
        );
        assert_eq!(
            zone_warning(&last, Some(60)),
            Some(60),
            "a different offset"
        );
    }

    #[test]
    fn test_source_id_stored() {
        let config = StorageConfig {
            db_path: None,
            source_id: "my-receiver".to_string(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        };
        let handle = StorageHandle::open(config).unwrap();

        let positions = vec![sample_position(
            "A1B2C3",
            Some(45.5),
            Some(-73.5),
            "2024/01/15 10:30:00.000",
        )];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        // Query source_id from raw SQL
        let storage = handle.inner.lock().unwrap();
        let source: String = storage
            .conn
            .query_row("SELECT source_id FROM positions LIMIT 1", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(source, "my-receiver");
    }

    #[test]
    fn test_time_distribution_empty() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let buckets = handle
            .get_time_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: 1000,
                end_ms: 2000,
                num_buckets: 10,
                ..Default::default()
            })
            .unwrap();
        assert!(buckets.is_empty());
    }

    #[test]
    fn test_time_distribution_buckets() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Insert positions spread across multiple buckets
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A2", Some(45.6), Some(-73.6), "2024/01/15 10:00:30.000"),
            sample_position("A3", Some(45.7), Some(-73.7), "2024/01/15 10:01:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let ts_start = parse_timestamp_to_ms("2024/01/15 10:00:00.000", "UTC");
        let ts_end = parse_timestamp_to_ms("2024/01/15 10:02:00.000", "UTC");

        let buckets = handle
            .get_time_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: ts_start,
                end_ms: ts_end,
                num_buckets: 4,
                ..Default::default()
            })
            .unwrap();

        // Should have at least 1 bucket with data
        assert!(!buckets.is_empty());
        // Total count across all buckets should equal 3
        let total: u64 = buckets.iter().map(|b| b.count).sum();
        assert_eq!(total, 3);
        // Buckets should be ordered by bucket_ms
        for w in buckets.windows(2) {
            assert!(w[0].bucket_ms < w[1].bucket_ms);
        }
    }

    #[test]
    fn test_time_distribution_same_bucket() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Two positions very close together should fall in same bucket with a large bucket width
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A2", Some(45.6), Some(-73.6), "2024/01/15 10:00:01.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let ts_start = parse_timestamp_to_ms("2024/01/15 09:00:00.000", "UTC");
        let ts_end = parse_timestamp_to_ms("2024/01/15 11:00:00.000", "UTC");

        let buckets = handle
            .get_time_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: ts_start,
                end_ms: ts_end,
                num_buckets: 2,
                ..Default::default()
            })
            .unwrap();

        // With 2 buckets over 2 hours, bucket_width = 1 hour
        // Both positions are at ~10:00:00, so they fall in the same second-half bucket
        let total: u64 = buckets.iter().map(|b| b.count).sum();
        assert_eq!(total, 2);
        // They should be in a single bucket since they are only 1 second apart
        assert_eq!(buckets.len(), 1);
        assert_eq!(buckets[0].count, 2);
    }

    #[test]
    fn test_time_distribution_respects_range() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A2", Some(45.6), Some(-73.6), "2024/01/15 12:00:00.000"), // 2 hours later
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        // Query a range that only covers the first position
        let ts_start = parse_timestamp_to_ms("2024/01/15 09:59:00.000", "UTC");
        let ts_end = parse_timestamp_to_ms("2024/01/15 10:01:00.000", "UTC");

        let buckets = handle
            .get_time_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: ts_start,
                end_ms: ts_end,
                num_buckets: 4,
                ..Default::default()
            })
            .unwrap();

        let total: u64 = buckets.iter().map(|b| b.count).sum();
        assert_eq!(total, 1); // Only the first position falls in range
    }

    #[test]
    fn test_clone_shares_connection() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let handle2 = handle.clone();

        let positions = vec![sample_position(
            "A1B2C3",
            Some(45.5),
            Some(-73.5),
            "2024/01/15 10:30:00.000",
        )];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        // Clone should see the same data
        let stats = handle2.get_stats_sync().unwrap();
        assert_eq!(stats.row_count, 1);
    }

    #[tokio::test]
    async fn test_async_insert_and_query() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:30:01.000"),
        ];

        handle
            .insert_batch(positions, "UTC".to_string())
            .await
            .unwrap();

        let stats = handle.get_stats().await.unwrap();
        assert_eq!(stats.row_count, 2);

        let results = handle
            .query_bbox(BboxQuery {
                north: 47.0,
                south: 45.0,
                east: -72.0,
                west: -75.0,
                start_ms: None,
                end_ms: None,
                limit: 100,
            })
            .await
            .unwrap();
        assert_eq!(results.len(), 2);
    }

    #[tokio::test]
    async fn test_async_trajectory() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("A1B2C3", Some(45.6), Some(-73.6), "2024/01/15 10:31:00.000"),
        ];
        handle
            .insert_batch(positions, "UTC".to_string())
            .await
            .unwrap();

        let trajectory = handle
            .get_trajectory(TrajectoryQuery {
                hex_ident: "A1B2C3".to_string(),
                start_ms: None,
                end_ms: None,
            })
            .await
            .unwrap();

        assert_eq!(trajectory.len(), 2);
        assert!(trajectory[0].timestamp_ms < trajectory[1].timestamp_ms);
    }

    #[tokio::test]
    async fn test_async_prune() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("OLD", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("NEW", Some(45.6), Some(-73.6), "2024/06/15 10:00:00.000"),
        ];
        handle
            .insert_batch(positions, "UTC".to_string())
            .await
            .unwrap();

        let cutoff = chrono::NaiveDateTime::parse_from_str(
            "2024/03/01 00:00:00.000",
            "%Y/%m/%d %H:%M:%S%.3f",
        )
        .unwrap()
        .and_utc()
        .timestamp_millis();

        let deleted = handle.prune(cutoff).await.unwrap();
        assert_eq!(deleted, 1);
    }

    // --- Detection range tests ---

    #[test]
    fn test_detection_range_empty_db() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(45.5),
                receiver_lon: Some(-73.5),
                source_id: None,
                start_ms: Some(0),
                end_ms: Some(i64::MAX),
                band_width_nm: None,
            })
            .unwrap();

        assert_eq!(sectors.len(), 36);
        assert!(sectors.iter().all(|s| s.max_distance_nm == 0.0));
        assert!(sectors.iter().all(|s| s.position_count == 0));
    }

    #[test]
    fn test_detection_range_always_36_sectors() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Insert a single position
        let positions = vec![sample_position(
            "A1B2C3",
            Some(46.0),
            Some(-73.5),
            "2024/01/15 10:30:00.000",
        )];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(45.5),
                receiver_lon: Some(-73.5),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap();

        assert_eq!(sectors.len(), 36);
        // Bearings should be 0, 10, 20, ..., 350
        for (i, s) in sectors.iter().enumerate() {
            assert_eq!(s.bearing_deg, (i * 10) as u16);
        }
    }

    #[test]
    fn test_detection_range_single_position_validates_against_geo() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let rx_lat = 45.5;
        let rx_lon = -73.5;
        let ac_lat = 46.0;
        let ac_lon = -73.0;

        let positions = vec![sample_position(
            "A1B2C3",
            Some(ac_lat),
            Some(ac_lon),
            "2024/01/15 10:30:00.000",
        )];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(rx_lat),
                receiver_lon: Some(rx_lon),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap();

        // Validate against reference geo functions
        let expected_dist = crate::geo::haversine_nm(rx_lat, rx_lon, ac_lat, ac_lon);
        let expected_bearing = crate::geo::initial_bearing_deg(rx_lat, rx_lon, ac_lat, ac_lon);
        let expected_sector = crate::geo::bearing_to_sector(expected_bearing);

        // Exactly one sector should have data
        let non_zero: Vec<_> = sectors.iter().filter(|s| s.position_count > 0).collect();
        assert_eq!(non_zero.len(), 1, "Expected exactly 1 non-zero sector");
        assert_eq!(non_zero[0].bearing_deg, (expected_sector * 10) as u16);
        assert_eq!(non_zero[0].position_count, 1);
        // DuckDB and Rust haversine should agree within ~0.1 NM
        assert!(
            (non_zero[0].max_distance_nm - expected_dist).abs() < 0.1,
            "DuckDB dist {} vs Rust dist {}: diff > 0.1 NM",
            non_zero[0].max_distance_nm,
            expected_dist
        );
    }

    #[test]
    fn test_detection_range_max_per_sector() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let rx_lat = 45.0;
        let rx_lon = -73.0;

        // Two positions due north at different distances
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.0), "2024/01/15 10:00:00.000"),
            sample_position("A2", Some(46.5), Some(-73.0), "2024/01/15 10:00:01.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(rx_lat),
                receiver_lon: Some(rx_lon),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap();

        // Both should be in the same sector (roughly north)
        let north_sectors: Vec<_> = sectors.iter().filter(|s| s.position_count > 0).collect();
        assert_eq!(
            north_sectors.len(),
            1,
            "Both positions should be in same sector"
        );
        assert_eq!(north_sectors[0].position_count, 2);

        // Max distance should be the farther one
        let far_dist = crate::geo::haversine_nm(rx_lat, rx_lon, 46.5, -73.0);
        assert!(
            (north_sectors[0].max_distance_nm - far_dist).abs() < 0.1,
            "Max distance should be the farther position"
        );
    }

    #[test]
    fn test_detection_range_max_survives_subsector_collision() {
        // Regression: two positions fall in the SAME 10° sector but at different
        // integer-degree bearings (206° and 209°), with the FARTHER one at the LOWER
        // bearing. A float-division sector expression (`% 360 / 10`) buckets them into
        // distinct fractional sub-sectors; if the 36-sector collapse overwrites instead
        // of taking the max, the farther position (lower sub-sector, processed first)
        // gets clobbered by the nearer one and the reported range is too small.
        let handle = StorageHandle::open(test_config()).unwrap();
        let rx_lat = 48.8;
        let rx_lon = 2.3;

        // Computed via destination-point formula from (48.8, 2.3):
        //   FAR : bearing 206°, 67 NM  -> sub-sector 21.1 (processed first)
        //   NEAR: bearing 209°, 50 NM  -> sub-sector 21.4 (would overwrite)
        // Both resolve to fixed sector 21 (bearing_deg 210).
        let far = (47.79470, 1.57184);
        let near = (48.07005, 1.69582);

        let positions = vec![
            sample_position("FAR", Some(far.0), Some(far.1), "2024/01/15 10:00:00.000"),
            sample_position(
                "NEAR",
                Some(near.0),
                Some(near.1),
                "2024/01/15 10:00:01.000",
            ),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(rx_lat),
                receiver_lon: Some(rx_lon),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap();

        let active: Vec<_> = sectors.iter().filter(|s| s.position_count > 0).collect();
        assert_eq!(
            active.len(),
            1,
            "Both positions belong to the same 10° sector, got {active:?}"
        );
        assert_eq!(active[0].bearing_deg, 210);
        assert_eq!(active[0].position_count, 2);

        // The reported max must be the FARTHER position (~67 NM), not the nearer (~50 NM).
        let far_dist = crate::geo::haversine_nm(rx_lat, rx_lon, far.0, far.1);
        assert!(
            (active[0].max_distance_nm - far_dist).abs() < 0.2,
            "Sector max should be the farther position ({far_dist:.1} NM), got {:.1} NM",
            active[0].max_distance_nm
        );
    }

    #[test]
    fn test_detection_range_time_window_filtering() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("OLD", Some(46.0), Some(-73.0), "2024/01/15 10:00:00.000"),
            sample_position("NEW", Some(46.0), Some(-73.0), "2024/01/15 12:00:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        // Query only second half of the time range
        let mid = parse_timestamp_to_ms("2024/01/15 11:00:00.000", "UTC");
        let end = parse_timestamp_to_ms("2024/01/15 13:00:00.000", "UTC");

        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                source_id: None,
                start_ms: Some(mid),
                end_ms: Some(end),
                band_width_nm: None,
            })
            .unwrap();

        let total_count: u64 = sectors.iter().map(|s| s.position_count).sum();
        assert_eq!(total_count, 1, "Only the NEW position should be included");
    }

    /// Detection range over `positions`, receiver at (45, -73), all time.
    fn range_of(positions: &[AircraftPosition]) -> Vec<DetectionRangeSector> {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle.insert_batch_sync(positions, "UTC").unwrap();
        handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap()
    }

    fn farthest_nm(sectors: &[DetectionRangeSector]) -> f64 {
        sectors
            .iter()
            .map(|s| s.max_distance_nm)
            .fold(0.0, f64::max)
    }

    #[test]
    fn test_detection_range_ignores_a_position_glitch() {
        // Seen live: one fix at 71°N 115°W in the middle of a track over France.
        // Reaching it and leaving it both take ~millions of knots.
        let positions = vec![
            sample_position("G1", Some(45.50), Some(-73.0), "2024/01/15 10:00:00.000"),
            sample_position("G1", Some(45.51), Some(-73.0), "2024/01/15 10:00:05.000"),
            sample_position("G1", Some(71.39), Some(-115.6), "2024/01/15 10:00:06.000"),
            sample_position("G1", Some(45.52), Some(-73.0), "2024/01/15 10:00:10.000"),
        ];
        let sectors = range_of(&positions);
        assert!(farthest_nm(&sectors) < 40.0, "{} NM", farthest_nm(&sectors));
        let total: u64 = sectors.iter().map(|s| s.position_count).sum();
        assert_eq!(total, 3, "the glitch is not counted either");
    }

    #[test]
    fn test_detection_range_ignores_two_glitches_in_a_row() {
        // Also seen live: two consecutive bad fixes, plausible from each other.
        let positions = vec![
            sample_position("G2", Some(45.50), Some(-73.0), "2024/01/15 10:00:00.000"),
            sample_position("G2", Some(71.368), Some(-115.54), "2024/01/15 10:00:01.000"),
            sample_position("G2", Some(71.390), Some(-115.63), "2024/01/15 10:00:02.000"),
            sample_position("G2", Some(45.51), Some(-73.0), "2024/01/15 10:00:05.000"),
        ];
        assert!(farthest_nm(&range_of(&positions)) < 40.0);
    }

    #[test]
    fn test_detection_range_ignores_a_glitch_pair_that_vouches_for_itself() {
        // Seen live (4CAE9A): two bad fixes at 83.7°N only 0.06 NM / 0.9 s apart,
        // so each is a plausible neighbour of the other and the speed test keeps
        // both. No receiver hears an aircraft 2400 NM away.
        let positions = vec![
            sample_position("G3", Some(45.50), Some(-73.0), "2024/01/15 10:00:00.000"),
            sample_position("G3", Some(45.51), Some(-73.0), "2024/01/15 10:00:05.000"),
            sample_position("G3", Some(83.721), Some(58.224), "2024/01/15 10:00:09.000"),
            sample_position("G3", Some(83.720), Some(58.214), "2024/01/15 10:00:09.900"),
            sample_position("G3", Some(45.52), Some(-73.0), "2024/01/15 10:00:15.000"),
            sample_position("G3", Some(45.53), Some(-73.0), "2024/01/15 10:00:20.000"),
        ];
        let sectors = range_of(&positions);
        assert!(farthest_nm(&sectors) < 40.0, "{} NM", farthest_nm(&sectors));
        let total: u64 = sectors.iter().map(|s| s.position_count).sum();
        assert_eq!(total, 4, "neither fix of the pair is counted");
    }

    fn count_sql(handle: &StorageHandle, sql: &str) -> i64 {
        let s = handle.inner.lock().unwrap();
        s.conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    /// A real track north of (45, -73), with a self-vouching pair at 83.7°N
    /// (out of range) and one in-range fix it would take ~100 000 kt to reach.
    fn track_with_glitches() -> Vec<AircraftPosition> {
        vec![
            sample_position("Q1", Some(45.50), Some(-73.0), "2024/01/15 10:00:00.000"),
            sample_position("Q1", Some(45.51), Some(-73.0), "2024/01/15 10:00:05.000"),
            sample_position("Q1", Some(83.721), Some(58.224), "2024/01/15 10:00:09.000"),
            sample_position("Q1", Some(83.720), Some(58.214), "2024/01/15 10:00:09.900"),
            sample_position("Q1", Some(45.52), Some(-73.0), "2024/01/15 10:00:15.000"),
            sample_position("Q1", Some(47.50), Some(-73.0), "2024/01/15 10:00:16.000"),
            sample_position("Q1", Some(45.53), Some(-73.0), "2024/01/15 10:00:20.000"),
            sample_position("Q1", Some(45.54), Some(-73.0), "2024/01/15 10:00:25.000"),
            // No fix: never classified, never moved.
            sample_position("Q1", None, None, "2024/01/15 10:00:26.000"),
        ]
    }

    #[test]
    fn test_quarantine_moves_glitches_and_keeps_the_track() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(&track_with_glitches(), "UTC")
            .unwrap();

        let moved = handle
            .quarantine_positions_sync(Some((45.0, -73.0)), 0, i64::MAX)
            .unwrap();
        assert_eq!(moved, 3);
        assert_eq!(count_sql(&handle, "SELECT COUNT(*) FROM positions"), 6);
        assert_eq!(
            count_sql(
                &handle,
                "SELECT COUNT(*) FROM positions WHERE latitude > 47"
            ),
            0
        );
        assert_eq!(
            count_sql(
                &handle,
                "SELECT COUNT(*) FROM rejected_positions WHERE reason = 'out_of_range' \
                 AND distance_nm > 2000 AND hex_ident = 'Q1' AND rejected_at_ms > 0"
            ),
            2
        );
        assert_eq!(
            count_sql(
                &handle,
                "SELECT COUNT(*) FROM rejected_positions WHERE reason = 'implausible_speed' \
                 AND latitude = 47.5 AND distance_nm BETWEEN 140 AND 160"
            ),
            1
        );
    }

    #[test]
    fn test_quarantine_neighbours_skip_out_of_range_fixes() {
        // A short track whose only neighbours are a far glitch pair: once the
        // pair is out of the way, the real fixes reach each other.
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(
                &[
                    sample_position("Q2", Some(45.50), Some(-73.0), "2024/01/15 10:00:00.000"),
                    sample_position("Q2", Some(83.721), Some(58.224), "2024/01/15 10:00:09.000"),
                    sample_position("Q2", Some(83.720), Some(58.214), "2024/01/15 10:00:09.900"),
                    sample_position("Q2", Some(45.52), Some(-73.0), "2024/01/15 10:00:15.000"),
                ],
                "UTC",
            )
            .unwrap();
        let moved = handle
            .quarantine_positions_sync(Some((45.0, -73.0)), 0, i64::MAX)
            .unwrap();
        assert_eq!(moved, 2, "only the pair");
        assert_eq!(count_sql(&handle, "SELECT COUNT(*) FROM positions"), 2);
    }

    #[test]
    fn test_quarantine_cursor_leaves_recent_fixes_to_settle() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(&track_with_glitches(), "UTC")
            .unwrap();
        let t = |s: &str| parse_timestamp_to_ms(s, "UTC");
        let mut cursor = QuarantineCursor::default();
        let rx = Some((45.0, -73.0));

        // "Now" is 30 s after the pair: inside the settle delay, not swept.
        assert_eq!(
            cursor
                .sweep_sync(&handle, rx, t("2024/01/15 10:00:39.000"))
                .unwrap(),
            0
        );
        // A minute later everything up to :16 has settled.
        assert_eq!(
            cursor
                .sweep_sync(&handle, rx, t("2024/01/15 10:01:30.000"))
                .unwrap(),
            3
        );
    }

    #[test]
    fn test_quarantine_cursor_catches_a_late_fix_behind_its_watermark() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let t = |s: &str| parse_timestamp_to_ms(s, "UTC");
        let mut cursor = QuarantineCursor::default();
        let rx = Some((45.0, -73.0));
        assert_eq!(
            cursor
                .sweep_sync(&handle, rx, t("2024/01/15 10:05:00.000"))
                .unwrap(),
            0
        );

        // Arrives after that sweep, stamped 3 min before its watermark.
        handle
            .insert_batch_sync(
                &[sample_position(
                    "LATE",
                    Some(83.7),
                    Some(58.2),
                    "2024/01/15 10:01:00.000",
                )],
                "UTC",
            )
            .unwrap();
        assert_eq!(
            cursor
                .sweep_sync(&handle, rx, t("2024/01/15 10:06:00.000"))
                .unwrap(),
            1
        );
    }

    #[test]
    fn test_quarantine_records_the_lowest_implied_speed() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(&track_with_glitches(), "UTC")
            .unwrap();
        handle
            .quarantine_positions_sync(Some((45.0, -73.0)), 0, i64::MAX)
            .unwrap();
        let page = handle
            .get_rejected_positions_sync(crate::types::RejectedPositionQuery::default())
            .unwrap();

        // 47.5 @ :16 is reached most easily from 45.51 @ :05, its second fix
        // back (11 s away); every other neighbour needs more.
        let speed = page
            .rows
            .iter()
            .find(|r| r.reason == "implausible_speed")
            .unwrap();
        let expected = crate::geo::haversine_nm(47.5, -73.0, 45.51, -73.0) / (11.0 / 3600.0);
        let got = speed.implied_speed_kt.unwrap();
        assert!(
            (got - expected).abs() / expected < 0.01,
            "{got} vs {expected}"
        );

        // Speed is what an out-of-range fix is NOT judged on.
        assert!(
            page.rows
                .iter()
                .filter(|r| r.reason == "out_of_range")
                .all(|r| r.implied_speed_kt.is_none())
        );
    }

    #[test]
    fn test_open_requeues_speed_rejects_recorded_without_a_speed() {
        // Rows quarantined before implied_speed_kt existed go back to
        // `positions`, so the next sweep re-judges them and records it.
        let dir = tempfile::tempdir().unwrap();
        let config = StorageConfig {
            db_path: Some(dir.path().join("h.db")),
            ..test_config()
        };
        {
            let handle = StorageHandle::open(config.clone()).unwrap();
            handle
                .insert_batch_sync(&track_with_glitches(), "UTC")
                .unwrap();
            handle
                .quarantine_positions_sync(Some((45.0, -73.0)), 0, i64::MAX)
                .unwrap();
            let s = handle.inner.lock().unwrap();
            s.conn
                .execute_batch("UPDATE rejected_positions SET implied_speed_kt = NULL")
                .unwrap();
        }
        let handle = StorageHandle::open(config).unwrap();
        assert_eq!(
            count_sql(&handle, "SELECT COUNT(*) FROM rejected_positions"),
            2
        );
        assert_eq!(
            count_sql(
                &handle,
                "SELECT COUNT(*) FROM positions WHERE latitude = 47.5"
            ),
            1
        );

        assert_eq!(
            handle
                .quarantine_positions_sync(Some((45.0, -73.0)), 0, i64::MAX)
                .unwrap(),
            1
        );
        assert_eq!(
            count_sql(
                &handle,
                "SELECT COUNT(*) FROM rejected_positions \
                 WHERE reason = 'implausible_speed' AND implied_speed_kt > 1000"
            ),
            1
        );
    }

    #[test]
    fn test_quarantine_is_idempotent() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(&track_with_glitches(), "UTC")
            .unwrap();
        let rx = Some((45.0, -73.0));
        assert_eq!(
            handle.quarantine_positions_sync(rx, 0, i64::MAX).unwrap(),
            3
        );
        assert_eq!(
            handle.quarantine_positions_sync(rx, 0, i64::MAX).unwrap(),
            0
        );
        assert_eq!(
            count_sql(&handle, "SELECT COUNT(*) FROM rejected_positions"),
            3
        );
    }

    #[test]
    fn test_quarantine_without_receiver_applies_the_speed_test_only() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(&track_with_glitches(), "UTC")
            .unwrap();
        // The far pair vouches for itself and no range is known: it stays.
        assert_eq!(
            handle.quarantine_positions_sync(None, 0, i64::MAX).unwrap(),
            1
        );
        assert_eq!(
            count_sql(
                &handle,
                "SELECT COUNT(*) FROM rejected_positions \
                 WHERE reason = 'implausible_speed' AND distance_nm IS NULL"
            ),
            1
        );
    }

    #[test]
    fn test_quarantine_only_touches_its_time_window() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(&track_with_glitches(), "UTC")
            .unwrap();
        let t = |s: &str| parse_timestamp_to_ms(s, "UTC");
        // Covers the speed glitch at :16 but not the pair at :09.
        let moved = handle
            .quarantine_positions_sync(
                Some((45.0, -73.0)),
                t("2024/01/15 10:00:12.000"),
                t("2024/01/15 10:00:30.000"),
            )
            .unwrap();
        assert_eq!(moved, 1, "neighbours outside the window still count");
        assert_eq!(
            count_sql(
                &handle,
                "SELECT COUNT(*) FROM positions WHERE latitude > 80"
            ),
            2
        );
    }

    #[test]
    fn test_quarantine_rejects_a_non_finite_receiver() {
        let handle = StorageHandle::open(test_config()).unwrap();
        assert!(
            handle
                .quarantine_positions_sync(Some((f64::NAN, -73.0)), 0, i64::MAX)
                .is_err()
        );
    }

    /// 2024-01-15T10:30:00Z, between the 10:00 and 11:00 sample fixes.
    const MOVED_AT_MS: i64 = 1_705_314_600_000;
    /// Where the glitch pair of [`track_with_glitches`] sits: over 2000 NM
    /// from (45, -73).
    const FAR_SITE: (f64, f64) = (83.72, 58.22);

    /// The "test" receiver at (45, -73) from `from_ms`, then at
    /// [`FAR_SITE`] from [`MOVED_AT_MS`].
    fn receiver_that_moved(handle: &StorageHandle, from_ms: i64) {
        use crate::receiver_history::{ChangeStamp, LocationChange, LocationOrigin};
        let stamp = ChangeStamp {
            origin: LocationOrigin::Cli,
            recorded_at_ms: 0,
            note: None,
        };
        for (lat, lon, at_ms) in [
            (45.0, -73.0, from_ms),
            (FAR_SITE.0, FAR_SITE.1, MOVED_AT_MS),
        ] {
            handle
                .apply_receiver_change_sync(
                    "test",
                    &LocationChange::Observe {
                        position: crate::receiver_history::ReceiverPosition::new(lat, lon, None),
                        at_ms,
                    },
                    &stamp,
                )
                .unwrap();
        }
    }

    #[test]
    fn test_quarantine_judges_each_fix_from_the_location_in_force() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(
                &[
                    // Near the first site, heard while the receiver was there.
                    sample_position("A1", Some(45.5), Some(-73.0), "2024/01/15 10:00:00.000"),
                    // Same place, heard after the move: 2000+ NM from the new site.
                    sample_position("B1", Some(45.5), Some(-73.0), "2024/01/15 11:00:00.000"),
                    // Next to the new site, after the move.
                    sample_position("C1", Some(83.7), Some(58.2), "2024/01/15 11:00:00.000"),
                ],
                "UTC",
            )
            .unwrap();
        receiver_that_moved(&handle, 0);

        // No configured receiver: the history alone decides.
        let moved = handle.quarantine_positions_sync(None, 0, i64::MAX).unwrap();
        assert_eq!(moved, 1);
        assert_eq!(
            count_sql(
                &handle,
                "SELECT COUNT(*) FROM rejected_positions WHERE hex_ident = 'B1' \
                 AND reason = 'out_of_range' AND distance_nm > 2000"
            ),
            1
        );
        assert_eq!(
            count_sql(
                &handle,
                "SELECT COUNT(*) FROM positions WHERE hex_ident IN ('A1', 'C1')"
            ),
            2
        );
    }

    #[test]
    fn test_quarantine_falls_back_to_the_configured_receiver_outside_the_history() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(
                // Before the history starts, and far from the configured
                // receiver at (45, -73).
                &[sample_position(
                    "D1",
                    Some(83.7),
                    Some(58.2),
                    "2024/01/15 09:00:00.000",
                )],
                "UTC",
            )
            .unwrap();
        // The history begins at 10:00, so 09:00 is not covered.
        receiver_that_moved(&handle, 1_705_312_800_000);

        let moved = handle
            .quarantine_positions_sync(Some((45.0, -73.0)), 0, i64::MAX)
            .unwrap();
        assert_eq!(moved, 1, "judged against the configured receiver");
    }

    fn detection_range(
        handle: &StorageHandle,
        source_id: Option<&str>,
        fallback: Option<(f64, f64)>,
    ) -> Vec<DetectionRangeSector> {
        handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                source_id: source_id.map(str::to_string),
                receiver_lat: fallback.map(|f| f.0),
                receiver_lon: fallback.map(|f| f.1),
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap()
    }

    fn counted(sectors: &[DetectionRangeSector]) -> u64 {
        sectors.iter().map(|s| s.position_count).sum()
    }

    #[test]
    fn test_detection_range_measures_each_fix_from_the_location_in_force() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(
                &[
                    // ~30 NM north of the first site, before the move.
                    sample_position("A1", Some(45.5), Some(-73.0), "2024/01/15 10:00:00.000"),
                    // ~18 NM north of the far site, after it.
                    sample_position("B1", Some(84.02), Some(58.22), "2024/01/15 11:00:00.000"),
                ],
                "UTC",
            )
            .unwrap();
        receiver_that_moved(&handle, 0);

        // A fallback at the first site would put B1 2000+ NM out and drop it.
        let sectors = detection_range(&handle, Some("test"), Some((45.0, -73.0)));
        assert_eq!(counted(&sectors), 2);
        assert!(farthest_nm(&sectors) < 31.0, "{} NM", farthest_nm(&sectors));
        assert_eq!(sectors[0].position_count, 2, "both due north of their site");
    }

    #[test]
    fn test_detection_range_counts_only_the_requested_receiver() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(
                &[
                    sample_position("A1", Some(45.5), Some(-73.0), "2024/01/15 10:00:00.000"),
                    sample_position("X1", Some(45.6), Some(-73.0), "2024/01/15 10:00:00.000"),
                ],
                "UTC",
            )
            .unwrap();
        {
            let s = handle.inner.lock().unwrap();
            s.conn
                .execute_batch("UPDATE positions SET source_id = 'other' WHERE hex_ident = 'X1'")
                .unwrap();
        }
        let fallback = Some((45.0, -73.0));
        assert_eq!(
            counted(&detection_range(&handle, Some("test"), fallback)),
            1
        );
        assert_eq!(
            counted(&detection_range(&handle, Some("other"), fallback)),
            1
        );
        assert_eq!(counted(&detection_range(&handle, None, fallback)), 2);
    }

    #[test]
    fn test_detection_range_leaves_out_fixes_with_no_known_location() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(
                &[sample_position(
                    "A1",
                    Some(45.5),
                    Some(-73.0),
                    "2024/01/15 10:00:00.000",
                )],
                "UTC",
            )
            .unwrap();
        let sectors = detection_range(&handle, None, None);
        assert_eq!(sectors.len(), 36, "still a full radar");
        assert_eq!(counted(&sectors), 0);
    }

    #[test]
    fn test_get_rejected_positions_newest_first_with_total() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(&track_with_glitches(), "UTC")
            .unwrap();
        handle
            .quarantine_positions_sync(Some((45.0, -73.0)), 0, i64::MAX)
            .unwrap();

        let page = handle
            .get_rejected_positions_sync(crate::types::RejectedPositionQuery::default())
            .unwrap();
        assert_eq!(page.total, 3);
        let ts: Vec<i64> = page.rows.iter().map(|r| r.timestamp_ms).collect();
        assert!(ts.windows(2).all(|w| w[0] >= w[1]), "newest first: {ts:?}");
        let first = &page.rows[0];
        assert_eq!(first.reason, "implausible_speed");
        assert_eq!(first.latitude, Some(47.5));
        assert_eq!(first.callsign.as_deref(), Some("TEST123"));

        // Limit trims rows, not the total; the range narrows both.
        let t = |s: &str| parse_timestamp_to_ms(s, "UTC");
        let page = handle
            .get_rejected_positions_sync(crate::types::RejectedPositionQuery {
                start_ms: Some(t("2024/01/15 10:00:00.000")),
                end_ms: Some(t("2024/01/15 10:00:10.000")),
                limit: Some(1),
            })
            .unwrap();
        assert_eq!(page.total, 2);
        assert_eq!(page.rows.len(), 1);
        assert_eq!(page.rows[0].reason, "out_of_range");
        assert!(page.rows[0].distance_nm.unwrap() > 2000.0);
    }

    #[test]
    fn test_detection_range_keeps_a_far_but_consistent_track() {
        // 120 NM north at ~430 kt, a fix every 10 s, with ~0.1 NM decode jitter:
        // real long-range traffic, not a glitch.
        let positions: Vec<_> = (0..6)
            .map(|i| {
                let jitter = if i % 2 == 0 { 0.0015 } else { -0.0015 };
                let lat = 47.0 + f64::from(i) * 0.0199 + jitter;
                sample_position(
                    "FAR",
                    Some(lat),
                    Some(-73.0),
                    &format!("2024/01/15 10:00:{:02}.000", i * 10),
                )
            })
            .collect();
        let expected = crate::geo::haversine_nm(45.0, -73.0, 47.0 + 5.0 * 0.0199 - 0.0015, -73.0);
        let got = farthest_nm(&range_of(&positions));
        assert!((got - expected).abs() < 0.1, "{got} vs {expected}");
    }

    #[test]
    fn test_detection_range_ignores_glitches_of_one_aircraft_only() {
        // Another aircraft's track is never a neighbour: two aircraft far apart
        // at the same instant are both real.
        let positions = vec![
            sample_position("N1", Some(45.5), Some(-73.0), "2024/01/15 10:00:00.000"),
            sample_position("N2", Some(46.5), Some(-73.0), "2024/01/15 10:00:00.500"),
            sample_position("N1", Some(45.5), Some(-73.0), "2024/01/15 10:00:01.000"),
        ];
        let expected = crate::geo::haversine_nm(45.0, -73.0, 46.5, -73.0);
        assert!((farthest_nm(&range_of(&positions)) - expected).abs() < 0.1);
    }

    fn detection_range_with_bands(
        positions: &[AircraftPosition],
        band_width_nm: Option<f64>,
    ) -> Result<Vec<DetectionRangeSector>, StorageError> {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle.insert_batch_sync(positions, "UTC").unwrap();
        handle.get_detection_range_sync(crate::types::DetectionRangeQuery {
            receiver_lat: Some(45.0),
            receiver_lon: Some(-73.0),
            source_id: None,
            start_ms: None,
            end_ms: None,
            band_width_nm,
        })
    }

    /// Positions due north of (45.0, -73.0), one aircraft each so none is
    /// judged a glitch: ~3 NM, ~6 NM, ~30 NM; plus one ~18 NM due east.
    fn banded_positions() -> Vec<AircraftPosition> {
        vec![
            sample_position("N3", Some(45.05), Some(-73.0), "2024/01/15 10:00:00.000"),
            sample_position("N6", Some(45.1), Some(-73.0), "2024/01/15 10:00:01.000"),
            sample_position("N30", Some(45.5), Some(-73.0), "2024/01/15 10:00:02.000"),
            sample_position("E18", Some(45.0), Some(-72.6), "2024/01/15 10:00:03.000"),
        ]
    }

    #[test]
    fn test_detection_range_band_counts_bucket_by_distance() {
        let sectors = detection_range_with_bands(&banded_positions(), Some(5.0)).unwrap();

        // North sector 0: 3 NM → band 0, 6 NM → band 1, 30 NM → band 6.
        let north = &sectors[0];
        assert_eq!(north.position_count, 3);
        assert_eq!(north.band_counts, vec![1, 1, 0, 0, 0, 0, 1]);

        // East: ~17 NM → band 3, trailing zeros trimmed.
        let east = sectors.iter().find(|s| s.bearing_deg == 90).unwrap();
        assert_eq!(east.position_count, 1);
        assert_eq!(east.band_counts, vec![0, 0, 0, 1]);

        // Sector aggregates are unchanged by the extra grouping.
        // One flight per aircraft: a DISTINCT count, not a sum over bands.
        assert_eq!(north.flight_count, 3);
        assert!(north.max_distance_nm > 29.0 && north.max_distance_nm < 31.0);

        // Every sector's bands add up to its position count; empty sectors have none.
        for s in &sectors {
            assert_eq!(s.band_counts.iter().sum::<u64>(), s.position_count);
            if s.position_count == 0 {
                assert!(s.band_counts.is_empty());
            }
        }
    }

    #[test]
    fn test_detection_range_without_bands_leaves_them_out() {
        let sectors = detection_range_with_bands(&banded_positions(), None).unwrap();
        assert_eq!(sectors[0].position_count, 3);
        assert!(sectors.iter().all(|s| s.band_counts.is_empty()));

        // The payload is unchanged for callers that did not ask (agent, data server).
        let json = serde_json::to_string(&sectors[0]).unwrap();
        assert!(!json.contains("band_counts"), "{json}");
    }

    #[test]
    fn test_detection_range_rejects_a_non_positive_band_width() {
        for width in [0.0, -5.0, f64::NAN] {
            assert!(
                detection_range_with_bands(&banded_positions(), Some(width)).is_err(),
                "band width {width} should be rejected"
            );
        }
    }

    #[test]
    fn test_detection_range_query_band_width_defaults_to_none() {
        let q: crate::types::DetectionRangeQuery =
            serde_json::from_str(r#"{"receiver_lat":1.0,"receiver_lon":2.0}"#).unwrap();
        assert!(q.band_width_nm.is_none());
    }

    #[test]
    fn test_detection_range_null_coords_excluded() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("A1", Some(46.0), Some(-73.0), "2024/01/15 10:00:00.000"),
            sample_position("A2", None, None, "2024/01/15 10:00:01.000"), // no coords
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap();

        let total_count: u64 = sectors.iter().map(|s| s.position_count).sum();
        assert_eq!(total_count, 1, "Null-coord position should be excluded");
    }

    fn sample_position_with_altitude(
        hex: &str,
        lat: Option<f64>,
        lon: Option<f64>,
        altitude: Option<f64>,
        ts: &str,
    ) -> AircraftPosition {
        let mut pos = sample_position(hex, lat, lon, ts);
        pos.altitude = altitude;
        pos
    }

    #[test]
    fn test_detection_range_altitude_single_position() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let positions = vec![sample_position_with_altitude(
            "A1",
            Some(46.0),
            Some(-73.0),
            Some(35000.0),
            "2024/01/15 10:00:00.000",
        )];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap();

        let non_zero: Vec<_> = sectors.iter().filter(|s| s.position_count > 0).collect();
        assert_eq!(non_zero.len(), 1);
        assert_eq!(non_zero[0].min_altitude, Some(35000.0));
        assert_eq!(non_zero[0].max_altitude, Some(35000.0));
    }

    #[test]
    fn test_detection_range_altitude_min_max_per_sector() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Two positions due north at different altitudes
        let positions = vec![
            sample_position_with_altitude(
                "A1",
                Some(45.5),
                Some(-73.0),
                Some(5000.0),
                "2024/01/15 10:00:00.000",
            ),
            sample_position_with_altitude(
                "A2",
                Some(45.6),
                Some(-73.0),
                Some(40000.0),
                "2024/01/15 10:00:01.000",
            ),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap();

        let non_zero: Vec<_> = sectors.iter().filter(|s| s.position_count > 0).collect();
        assert_eq!(non_zero.len(), 1);
        assert_eq!(non_zero[0].min_altitude, Some(5000.0));
        assert_eq!(non_zero[0].max_altitude, Some(40000.0));
    }

    #[test]
    fn test_detection_range_altitude_null_when_no_altitude_data() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Position with no altitude
        let positions = vec![sample_position_with_altitude(
            "A1",
            Some(46.0),
            Some(-73.0),
            None,
            "2024/01/15 10:00:00.000",
        )];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap();

        let non_zero: Vec<_> = sectors.iter().filter(|s| s.position_count > 0).collect();
        assert_eq!(non_zero.len(), 1);
        assert_eq!(non_zero[0].min_altitude, None);
        assert_eq!(non_zero[0].max_altitude, None);
    }

    #[test]
    fn test_detection_range_empty_sectors_have_null_altitude() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap();

        assert!(sectors.iter().all(|s| s.min_altitude.is_none()));
        assert!(sectors.iter().all(|s| s.max_altitude.is_none()));
    }

    #[test]
    fn test_detection_range_50nm_accuracy() {
        // Receiver near Paris (48.8°N, 2.3°E). Place aircraft ~50 NM away
        // in several directions and verify DuckDB haversine matches Rust.
        let handle = StorageHandle::open(test_config()).unwrap();
        let rx_lat = 48.8;
        let rx_lon = 2.3;

        // ~50 NM north (0.833° latitude ≈ 50 NM)
        let north_lat = 49.634;
        let north_lon = 2.3;
        // ~50 NM east (longitude offset adjusted for latitude)
        let east_lat = 48.8;
        let east_lon = 3.565; // 0.833° / cos(48.8°) ≈ 1.265°
        // ~50 NM southwest
        let sw_lat = 48.2;
        let sw_lon = 1.5;

        let positions = vec![
            sample_position(
                "NORTH",
                Some(north_lat),
                Some(north_lon),
                "2024/01/15 10:00:00.000",
            ),
            sample_position(
                "EAST",
                Some(east_lat),
                Some(east_lon),
                "2024/01/15 10:00:01.000",
            ),
            sample_position("SW", Some(sw_lat), Some(sw_lon), "2024/01/15 10:00:02.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(rx_lat),
                receiver_lon: Some(rx_lon),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap();

        let non_zero: Vec<_> = sectors.iter().filter(|s| s.position_count > 0).collect();
        assert_eq!(
            non_zero.len(),
            3,
            "Expected 3 non-zero sectors, got {non_zero:?}"
        );

        for s in &non_zero {
            // Find the matching position based on sector bearing
            let (ac_lat, ac_lon, label) = if s.bearing_deg < 30 {
                (north_lat, north_lon, "NORTH")
            } else if s.bearing_deg >= 80 && s.bearing_deg <= 100 {
                (east_lat, east_lon, "EAST")
            } else {
                (sw_lat, sw_lon, "SW")
            };

            let expected = crate::geo::haversine_nm(rx_lat, rx_lon, ac_lat, ac_lon);
            let diff = (s.max_distance_nm - expected).abs();
            assert!(
                diff < 0.2,
                "{label}: DuckDB={:.2} NM, Rust={:.2} NM, diff={:.2} NM (>0.2 tolerance)",
                s.max_distance_nm,
                expected,
                diff
            );
            eprintln!(
                "{label}: bearing={}°, DuckDB={:.2} NM, Rust={:.2} NM, diff={:.4} NM",
                s.bearing_deg, s.max_distance_nm, expected, diff
            );
        }

        // Verify max range is ~50 NM
        let max_range = non_zero
            .iter()
            .map(|s| s.max_distance_nm)
            .fold(0.0_f64, f64::max);
        assert!(
            max_range > 40.0,
            "Max range {max_range:.1} NM should be >40 NM for ~50 NM positions"
        );
    }

    #[tokio::test]
    async fn test_detection_range_async() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let positions = vec![sample_position(
            "A1",
            Some(46.0),
            Some(-73.0),
            "2024/01/15 10:00:00.000",
        )];
        handle
            .insert_batch(positions, "UTC".to_string())
            .await
            .unwrap();

        let sectors = handle
            .get_detection_range(crate::types::DetectionRangeQuery {
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .await
            .unwrap();

        assert_eq!(sectors.len(), 36);
        let total: u64 = sectors.iter().map(|s| s.position_count).sum();
        assert_eq!(total, 1);
    }

    // --- Hourly heatmap tests ---

    #[test]
    fn test_hourly_heatmap_groups_by_day_and_hour() {
        let handle = StorageHandle::open(test_config()).unwrap();

        // Insert positions across 2 different days and different hours (UTC).
        // Day 1: Jan 15 2024, hours 10 and 14
        // Day 2: Jan 16 2024, hour 10
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A2", Some(45.6), Some(-73.6), "2024/01/15 10:30:00.000"),
            sample_position("A1", Some(45.7), Some(-73.7), "2024/01/15 14:00:00.000"),
            sample_position("A3", Some(45.8), Some(-73.8), "2024/01/16 10:00:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let start = parse_timestamp_to_ms("2024/01/15 00:00:00.000", "UTC");
        let end = parse_timestamp_to_ms("2024/01/16 23:59:59.000", "UTC");

        let cells = handle
            .get_hourly_heatmap_sync(crate::types::HourlyHeatmapQuery {
                start_ms: start,
                end_ms: end,
            })
            .unwrap();

        // Should have 3 cells: (Jan15, 10), (Jan15, 14), (Jan16, 10)
        assert_eq!(cells.len(), 3);

        // All ordered by day_ms, then hour
        assert!(cells[0].day_ms <= cells[1].day_ms);
        assert!(cells[1].day_ms <= cells[2].day_ms);

        // Jan 15, hour 10: 2 messages, 2 distinct aircraft (A1, A2)
        assert_eq!(cells[0].hour, 10);
        assert_eq!(cells[0].aircraft_count, 2);
        assert_eq!(cells[0].message_count, 2);
        assert_eq!(cells[0].raw_message_count, 0);

        // Jan 15, hour 14: 1 message, 1 aircraft (A1)
        assert_eq!(cells[1].hour, 14);
        assert_eq!(cells[1].aircraft_count, 1);
        assert_eq!(cells[1].message_count, 1);
        assert_eq!(cells[1].raw_message_count, 0);

        // Jan 16, hour 10: 1 message, 1 aircraft (A3)
        assert_eq!(cells[2].hour, 10);
        assert_eq!(cells[2].aircraft_count, 1);
        assert_eq!(cells[2].message_count, 1);
        assert_eq!(cells[2].raw_message_count, 0);
    }

    #[test]
    fn test_hourly_heatmap_empty_db() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let cells = handle
            .get_hourly_heatmap_sync(crate::types::HourlyHeatmapQuery {
                start_ms: 0,
                end_ms: i64::MAX,
            })
            .unwrap();
        assert!(cells.is_empty());
    }

    #[test]
    fn test_hourly_heatmap_respects_time_window() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A2", Some(45.6), Some(-73.6), "2024/01/16 10:00:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        // Query only Jan 15
        let start = parse_timestamp_to_ms("2024/01/15 00:00:00.000", "UTC");
        let end = parse_timestamp_to_ms("2024/01/15 23:59:59.000", "UTC");

        let cells = handle
            .get_hourly_heatmap_sync(crate::types::HourlyHeatmapQuery {
                start_ms: start,
                end_ms: end,
            })
            .unwrap();

        assert_eq!(cells.len(), 1);
        assert_eq!(cells[0].aircraft_count, 1);
        assert_eq!(cells[0].raw_message_count, 0);
    }

    #[test]
    fn test_hourly_heatmap_includes_raw_message_count() {
        let handle = StorageHandle::open(test_config()).unwrap();

        // Insert positions and raw messages in overlapping time windows.
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A2", Some(45.6), Some(-73.6), "2024/01/15 10:30:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let raw_records = vec![
            sample_raw_record("A1", "MSG,3", Some(3), "2024/01/15 10:00:00.000"),
            sample_raw_record("A1", "MSG,1", Some(1), "2024/01/15 10:00:01.000"),
            sample_raw_record("A2", "MSG,3", Some(3), "2024/01/15 10:00:02.000"),
            // One raw message in hour 14, no positions in that hour
            sample_raw_record("A3", "MSG,4", Some(4), "2024/01/15 14:00:00.000"),
        ];
        handle.insert_raw_batch_sync(&raw_records, "UTC").unwrap();

        let start = parse_timestamp_to_ms("2024/01/15 00:00:00.000", "UTC");
        let end = parse_timestamp_to_ms("2024/01/15 23:59:59.000", "UTC");

        let cells = handle
            .get_hourly_heatmap_sync(crate::types::HourlyHeatmapQuery {
                start_ms: start,
                end_ms: end,
            })
            .unwrap();

        // Should have 2 cells: hour 10 (positions + raw) and hour 14 (raw only)
        assert_eq!(cells.len(), 2);

        // Hour 10: 2 aircraft, 2 position msgs, 3 raw msgs
        let h10 = cells.iter().find(|c| c.hour == 10).unwrap();
        assert_eq!(h10.aircraft_count, 2);
        assert_eq!(h10.message_count, 2);
        assert_eq!(h10.raw_message_count, 3);

        // Hour 14: 0 aircraft, 0 position msgs, 1 raw msg (from FULL OUTER JOIN)
        let h14 = cells.iter().find(|c| c.hour == 14).unwrap();
        assert_eq!(h14.aircraft_count, 0);
        assert_eq!(h14.message_count, 0);
        assert_eq!(h14.raw_message_count, 1);
    }

    // --- Raw messages tests ---

    fn sample_raw_record(hex: &str, msg_type: &str, trans: Option<u8>, ts: &str) -> RawSbsRecord {
        RawSbsRecord {
            hex_ident: hex.to_string(),
            msg_type: msg_type.to_string(),
            transmission_type: trans,
            timestamp: ts.to_string(),
            timestamp_ms: 0,
            raw_message: format!("MSG,{},{}", trans.unwrap_or(0), hex),
            source_id: String::new(),
        }
    }

    #[test]
    fn a_batch_can_be_stamped_with_another_receiver_s_id() {
        // A central recorder writes several receivers' data through one handle.
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_for_sync(
                "pi-garden",
                &[sample_position(
                    "A1",
                    Some(45.5),
                    Some(-73.0),
                    "2024/01/15 10:00:00.000",
                )],
                "UTC",
            )
            .unwrap();
        handle
            .insert_raw_batch_for_sync(
                "pi-garden",
                &[sample_raw_record(
                    "A1",
                    "MSG",
                    Some(3),
                    "2024/01/15 10:00:00.000",
                )],
                "UTC",
            )
            .unwrap();
        handle
            .insert_batch_sync(
                &[sample_position(
                    "B1",
                    Some(45.5),
                    Some(-73.0),
                    "2024/01/15 10:00:00.000",
                )],
                "UTC",
            )
            .unwrap();
        let ids = |sql| count_sql(&handle, sql);
        assert_eq!(
            ids("SELECT COUNT(*) FROM positions WHERE source_id = 'pi-garden'"),
            1
        );
        assert_eq!(
            ids("SELECT COUNT(*) FROM raw_messages WHERE source_id = 'pi-garden'"),
            1
        );
        assert_eq!(
            ids("SELECT COUNT(*) FROM positions WHERE source_id = 'test'"),
            1,
            "the plain insert still stamps the handle's own id"
        );
    }

    #[test]
    fn test_insert_raw_batch_and_count() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let records = vec![
            sample_raw_record("A1B2C3", "MSG,3", Some(3), "2024/01/15 10:30:00.000"),
            sample_raw_record("A1B2C3", "MSG,1", Some(1), "2024/01/15 10:30:01.000"),
            sample_raw_record("D4E5F6", "MSG,3", Some(3), "2024/01/15 10:30:02.000"),
        ];
        handle.insert_raw_batch_sync(&records, "UTC").unwrap();
        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.raw_message_count, 3);
    }

    #[test]
    fn test_insert_raw_batch_empty() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle.insert_raw_batch_sync(&[], "UTC").unwrap();
        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.raw_message_count, 0);
    }

    #[test]
    fn test_query_raw_messages_by_hex_and_time() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let records = vec![
            sample_raw_record("A1B2C3", "MSG,3", Some(3), "2024/01/15 10:30:00.000"),
            sample_raw_record("A1B2C3", "MSG,1", Some(1), "2024/01/15 10:30:01.000"),
            sample_raw_record("D4E5F6", "MSG,3", Some(3), "2024/01/15 10:30:02.000"),
        ];
        handle.insert_raw_batch_sync(&records, "UTC").unwrap();

        let results = handle
            .query_raw_messages_sync(RawMessageQuery {
                hex_ident: "A1B2C3".to_string(),
                start_ms: 0,
                end_ms: i64::MAX,
            })
            .unwrap();
        assert_eq!(results.len(), 2);
        assert!(results.iter().all(|r| r.hex_ident == "A1B2C3"));
    }

    /// `n` lines for one aircraft, 10 ms apart: more than any former row cap.
    fn many_raw_records(hex: &str, n: usize) -> Vec<RawSbsRecord> {
        (0..n)
            .map(|i| {
                let ms = i * 10;
                let ts = format!(
                    "2024/01/15 10:{:02}:{:02}.{:03}",
                    ms / 60_000,
                    (ms / 1000) % 60,
                    ms % 1000
                );
                sample_raw_record(hex, "MSG,3", Some(3), &ts)
            })
            .collect()
    }

    #[test]
    fn test_query_raw_messages_returns_every_line_of_a_long_flight() {
        // The details panel lists every message of a flight: no row cap.
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_raw_batch_sync(&many_raw_records("A1B2C3", 12_000), "UTC")
            .unwrap();

        let results = handle
            .query_raw_messages_sync(RawMessageQuery {
                hex_ident: "A1B2C3".to_string(),
                start_ms: 0,
                end_ms: i64::MAX,
            })
            .unwrap();
        assert_eq!(results.len(), 12_000);
        assert!(
            results
                .windows(2)
                .all(|w| w[0].timestamp_ms <= w[1].timestamp_ms)
        );
    }

    #[test]
    fn test_query_raw_messages_arrow_returns_every_line_of_a_long_flight() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_raw_batch_sync(&many_raw_records("A1B2C3", 12_000), "UTC")
            .unwrap();

        let bytes = handle
            .query_raw_messages_arrow_sync(RawMessageQuery {
                hex_ident: "A1B2C3".to_string(),
                start_ms: 0,
                end_ms: i64::MAX,
            })
            .unwrap();
        use arrow::ipc::reader::StreamReader;
        let reader = StreamReader::try_new(std::io::Cursor::new(&bytes), None).unwrap();
        let total: usize = reader.map(|b| b.unwrap().num_rows()).sum();
        assert_eq!(total, 12_000);
    }

    #[test]
    fn test_query_raw_messages_respects_time_bounds() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let records = vec![
            sample_raw_record("A1B2C3", "MSG,3", Some(3), "2024/01/15 10:00:00.000"),
            sample_raw_record("A1B2C3", "MSG,3", Some(3), "2024/01/15 11:00:00.000"),
            sample_raw_record("A1B2C3", "MSG,3", Some(3), "2024/01/15 12:00:00.000"),
        ];
        handle.insert_raw_batch_sync(&records, "UTC").unwrap();

        let start = parse_timestamp_to_ms("2024/01/15 10:30:00.000", "UTC");
        let end = parse_timestamp_to_ms("2024/01/15 11:30:00.000", "UTC");

        let results = handle
            .query_raw_messages_sync(RawMessageQuery {
                hex_ident: "A1B2C3".to_string(),
                start_ms: start,
                end_ms: end,
            })
            .unwrap();
        assert_eq!(results.len(), 1);
    }

    #[test]
    fn test_stats_includes_raw_count() {
        let handle = StorageHandle::open(test_config()).unwrap();

        // Initially zero
        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.raw_message_count, 0);

        // Insert some raw records
        let records = vec![
            sample_raw_record("A1B2C3", "MSG,3", Some(3), "2024/01/15 10:30:00.000"),
            sample_raw_record("D4E5F6", "MSG,1", Some(1), "2024/01/15 10:30:01.000"),
        ];
        handle.insert_raw_batch_sync(&records, "UTC").unwrap();

        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.raw_message_count, 2);
        // Position count should still be zero
        assert_eq!(stats.row_count, 0);
    }

    #[test]
    fn test_stats_includes_flight_count() {
        let handle = StorageHandle::open(test_config()).unwrap();

        // Initially zero flights
        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.flight_count, 0);
        assert_eq!(stats.flight_size_bytes, 0);

        // Insert positions — flights table is populated incrementally
        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("A1B2C3", Some(45.6), Some(-73.6), "2024/01/15 10:35:00.000"),
            sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:30:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.flight_count, 2); // Two distinct aircraft = two flights
        assert!(stats.flight_size_bytes > 0);
        // Total DB size should include flight size
        assert!(stats.db_size_bytes > stats.raw_db_size_bytes + stats.row_count * 128);
    }

    #[test]
    fn test_get_raw_message_count_no_filter() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let records = vec![
            sample_raw_record("A1B2C3", "MSG,3", Some(3), "2024/01/15 10:30:00.000"),
            sample_raw_record("A1B2C3", "MSG,1", Some(1), "2024/01/15 10:30:01.000"),
            sample_raw_record("D4E5F6", "MSG,3", Some(3), "2024/01/15 10:30:02.000"),
        ];
        handle.insert_raw_batch_sync(&records, "UTC").unwrap();
        let count = handle.get_raw_message_count_sync(None, None).unwrap();
        assert_eq!(count, 3);
    }

    #[test]
    fn test_get_raw_message_count_with_time_range() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let records = vec![
            sample_raw_record("A1B2C3", "MSG,3", Some(3), "2024/01/15 10:00:00.000"),
            sample_raw_record("A1B2C3", "MSG,1", Some(1), "2024/01/15 11:00:00.000"),
            sample_raw_record("D4E5F6", "MSG,3", Some(3), "2024/01/15 12:00:00.000"),
        ];
        handle.insert_raw_batch_sync(&records, "UTC").unwrap();

        let start = parse_timestamp_to_ms("2024/01/15 10:30:00.000", "UTC");
        let end = parse_timestamp_to_ms("2024/01/15 11:30:00.000", "UTC");

        let count = handle
            .get_raw_message_count_sync(Some(start), Some(end))
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn test_get_raw_message_count_empty() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let count = handle.get_raw_message_count_sync(None, None).unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn test_time_distribution_aircraft_metric() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Two positions for aircraft A1, one for A2 — all in same bucket
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A1", Some(45.6), Some(-73.6), "2024/01/15 10:00:10.000"),
            sample_position("A2", Some(45.7), Some(-73.7), "2024/01/15 10:00:20.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let ts_start = parse_timestamp_to_ms("2024/01/15 09:00:00.000", "UTC");
        let ts_end = parse_timestamp_to_ms("2024/01/15 11:00:00.000", "UTC");

        // Positions metric: should count 3
        let buckets = handle
            .get_time_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: ts_start,
                end_ms: ts_end,
                num_buckets: 1,
                metric: crate::types::TimeDistributionMetric::Positions,
            })
            .unwrap();
        let total: u64 = buckets.iter().map(|b| b.count).sum();
        assert_eq!(total, 3);

        // Aircraft metric: should count 2 distinct hex_ident values
        let buckets = handle
            .get_time_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: ts_start,
                end_ms: ts_end,
                num_buckets: 1,
                metric: crate::types::TimeDistributionMetric::Aircraft,
            })
            .unwrap();
        let total: u64 = buckets.iter().map(|b| b.count).sum();
        assert_eq!(total, 2);
    }

    #[test]
    fn test_time_distribution_raw_messages_metric() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Insert raw messages (these go to raw_messages table, not positions)
        let records = vec![
            sample_raw_record("A1", "MSG,1", Some(1), "2024/01/15 10:00:00.000"),
            sample_raw_record("A1", "MSG,3", Some(3), "2024/01/15 10:00:10.000"),
            sample_raw_record("A2", "MSG,3", Some(3), "2024/01/15 10:00:20.000"),
            sample_raw_record("A2", "MSG,4", Some(4), "2024/01/15 10:00:30.000"),
        ];
        handle.insert_raw_batch_sync(&records, "UTC").unwrap();

        let ts_start = parse_timestamp_to_ms("2024/01/15 09:00:00.000", "UTC");
        let ts_end = parse_timestamp_to_ms("2024/01/15 11:00:00.000", "UTC");

        let buckets = handle
            .get_time_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: ts_start,
                end_ms: ts_end,
                num_buckets: 1,
                metric: crate::types::TimeDistributionMetric::RawMessages,
            })
            .unwrap();
        let total: u64 = buckets.iter().map(|b| b.count).sum();
        assert_eq!(total, 4);
    }

    #[test]
    fn test_message_type_distribution_groups_by_bucket_and_type() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let records = vec![
            sample_raw_record("A1", "MSG,1", Some(1), "2024/01/15 10:00:00.000"),
            sample_raw_record("A1", "MSG,3", Some(3), "2024/01/15 10:00:10.000"),
            sample_raw_record("A2", "MSG,3", Some(3), "2024/01/15 10:00:20.000"),
            sample_raw_record("A2", "MSG,4", Some(4), "2024/01/15 10:40:00.000"),
            sample_raw_record("A3", "MSG,", None, "2024/01/15 10:40:05.000"),
        ];
        handle.insert_raw_batch_sync(&records, "UTC").unwrap();

        let start = parse_timestamp_to_ms("2024/01/15 10:00:00.000", "UTC");
        let end = parse_timestamp_to_ms("2024/01/15 11:00:00.000", "UTC");
        let rows = handle
            .get_message_type_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: start,
                end_ms: end,
                num_buckets: 2, // 30-minute buckets
                metric: crate::types::TimeDistributionMetric::RawMessages,
            })
            .unwrap();

        let b0 = start;
        let b1 = start + 30 * 60 * 1000;
        assert_eq!(
            rows,
            vec![
                MessageTypeBucket {
                    bucket_ms: b0,
                    transmission_type: Some(1),
                    count: 1
                },
                MessageTypeBucket {
                    bucket_ms: b0,
                    transmission_type: Some(3),
                    count: 2
                },
                MessageTypeBucket {
                    bucket_ms: b1,
                    transmission_type: None,
                    count: 1
                },
                MessageTypeBucket {
                    bucket_ms: b1,
                    transmission_type: Some(4),
                    count: 1
                },
            ]
        );
    }

    #[test]
    fn test_message_type_distribution_matches_raw_message_totals() {
        // The stacked histogram must line up with the RawMessages metric bucket for bucket.
        let handle = StorageHandle::open(test_config()).unwrap();
        let records = vec![
            sample_raw_record("A1", "MSG,1", Some(1), "2024/01/15 10:05:00.000"),
            sample_raw_record("A1", "MSG,3", Some(3), "2024/01/15 10:25:00.000"),
            sample_raw_record("A2", "MSG,5", Some(5), "2024/01/15 10:55:00.000"),
            sample_raw_record("A2", "MSG,8", Some(8), "2024/01/15 11:30:00.000"),
        ];
        handle.insert_raw_batch_sync(&records, "UTC").unwrap();
        let q = crate::types::TimeDistributionQuery {
            start_ms: parse_timestamp_to_ms("2024/01/15 09:00:00.000", "UTC"),
            end_ms: parse_timestamp_to_ms("2024/01/15 12:00:00.000", "UTC"),
            num_buckets: 6,
            metric: crate::types::TimeDistributionMetric::RawMessages,
        };
        let totals = handle.get_time_distribution_sync(q.clone()).unwrap();
        let by_type = handle.get_message_type_distribution_sync(q).unwrap();
        for t in &totals {
            let sum: u64 = by_type
                .iter()
                .filter(|r| r.bucket_ms == t.bucket_ms)
                .map(|r| r.count)
                .sum();
            assert_eq!(sum, t.count, "bucket {}", t.bucket_ms);
        }
        assert_eq!(by_type.iter().map(|r| r.count).sum::<u64>(), 4);
    }

    #[test]
    fn test_time_distribution_floors_into_containing_bucket() {
        // Regression: `/` is float division in DuckDB and CAST rounds, so 10:25 used
        // to land in the 10:30 bucket of a 30-minute histogram instead of 10:00.
        let handle = StorageHandle::open(test_config()).unwrap();
        let records = vec![sample_raw_record(
            "A1",
            "MSG,3",
            Some(3),
            "2024/01/15 10:25:00.000",
        )];
        handle.insert_raw_batch_sync(&records, "UTC").unwrap();
        let start = parse_timestamp_to_ms("2024/01/15 10:00:00.000", "UTC");
        let buckets = handle
            .get_time_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: start,
                end_ms: start + 60 * 60 * 1000,
                num_buckets: 2,
                metric: crate::types::TimeDistributionMetric::RawMessages,
            })
            .unwrap();
        assert_eq!(buckets.len(), 1);
        assert_eq!(buckets[0].bucket_ms, start);
    }

    #[test]
    fn test_message_type_distribution_empty_range() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let rows = handle
            .get_message_type_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: 1000,
                end_ms: 1000,
                num_buckets: 10,
                metric: crate::types::TimeDistributionMetric::RawMessages,
            })
            .unwrap();
        assert!(rows.is_empty());
    }

    #[test]
    fn test_time_distribution_default_metric_is_positions() {
        // Verify serde default: omitting metric field should give Positions
        let json = r#"{"start_ms": 0, "end_ms": 1000, "num_buckets": 10}"#;
        let query: crate::types::TimeDistributionQuery = serde_json::from_str(json).unwrap();
        assert_eq!(
            query.metric,
            crate::types::TimeDistributionMetric::Positions
        );
    }

    // --- Checkpoint tests ---

    #[test]
    fn test_checkpoint_on_in_memory_db() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Insert some data so there's something to checkpoint
        let positions = vec![sample_position(
            "A1B2C3",
            Some(45.5),
            Some(-73.5),
            "2024/01/15 10:30:00.000",
        )];
        handle.insert_batch_sync(&positions, "UTC").unwrap();
        // Should not error even on in-memory DB
        handle.checkpoint_sync().unwrap();
    }

    #[test]
    fn test_checkpoint_on_file_backed_db() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        let config = StorageConfig {
            db_path: Some(db_path),
            source_id: "test".to_string(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        };
        let handle = StorageHandle::open(config).unwrap();
        let positions = vec![sample_position(
            "A1B2C3",
            Some(45.5),
            Some(-73.5),
            "2024/01/15 10:30:00.000",
        )];
        handle.insert_batch_sync(&positions, "UTC").unwrap();
        handle.checkpoint_sync().unwrap();
        // Data still accessible after checkpoint
        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.row_count, 1);
    }

    // --- Export database tests ---

    #[test]
    fn test_export_database_creates_valid_copy() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Insert positions
        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:31:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        // Insert raw messages
        let raw_records = vec![crate::types::RawSbsRecord {
            hex_ident: "A1B2C3".to_string(),
            msg_type: "MSG".to_string(),
            transmission_type: Some(3),
            timestamp: "2024/01/15 10:30:00.000".to_string(),
            timestamp_ms: 0,
            raw_message: "MSG,3,1,1,A1B2C3,1,2024/01/15,10:30:00.000,,,45.5,-73.5,35000,,,,,,0"
                .to_string(),
            source_id: String::new(),
        }];
        handle.insert_raw_batch_sync(&raw_records, "UTC").unwrap();

        // Export to a temp file
        let dir = tempfile::tempdir().unwrap();
        let export_path = dir.path().join("export.db");
        handle.export_database_sync(&export_path).unwrap();

        // Open exported DB and verify
        assert!(export_path.exists());
        let exported = Connection::open(&export_path).unwrap();

        let pos_count: i64 = exported
            .query_row("SELECT COUNT(*) FROM positions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(pos_count, 2);

        let raw_count: i64 = exported
            .query_row("SELECT COUNT(*) FROM raw_messages", [], |row| row.get(0))
            .unwrap();
        assert_eq!(raw_count, 1);
    }

    #[test]
    fn test_export_database_carries_rejected_positions() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(&track_with_glitches(), "UTC")
            .unwrap();
        handle
            .quarantine_positions_sync(Some((45.0, -73.0)), 0, i64::MAX)
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let export_path = dir.path().join("export.db");
        handle.export_database_sync(&export_path).unwrap();

        let exported = Connection::open(&export_path).unwrap();
        let n: i64 = exported
            .query_row("SELECT COUNT(*) FROM rejected_positions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 3);
    }

    #[test]
    fn test_export_database_overwrites_existing() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let positions = vec![sample_position(
            "A1B2C3",
            Some(45.5),
            Some(-73.5),
            "2024/01/15 10:30:00.000",
        )];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let dir = tempfile::tempdir().unwrap();
        let export_path = dir.path().join("export.db");

        // Export once
        handle.export_database_sync(&export_path).unwrap();
        // Export again — should overwrite without error
        handle.export_database_sync(&export_path).unwrap();

        let exported = Connection::open(&export_path).unwrap();
        let pos_count: i64 = exported
            .query_row("SELECT COUNT(*) FROM positions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(pos_count, 1);
    }

    #[test]
    fn test_export_database_creates_parent_dirs() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let positions = vec![sample_position(
            "A1B2C3",
            Some(45.5),
            Some(-73.5),
            "2024/01/15 10:30:00.000",
        )];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let dir = tempfile::tempdir().unwrap();
        let export_path = dir.path().join("nested").join("dir").join("export.db");

        handle.export_database_sync(&export_path).unwrap();
        assert!(export_path.exists());
    }

    #[test]
    fn test_export_database_original_still_works() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let positions = vec![sample_position(
            "A1B2C3",
            Some(45.5),
            Some(-73.5),
            "2024/01/15 10:30:00.000",
        )];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let dir = tempfile::tempdir().unwrap();
        let export_path = dir.path().join("export.db");
        handle.export_database_sync(&export_path).unwrap();

        // Original DB still works — can insert and query after export
        let more = vec![sample_position(
            "D4E5F6",
            Some(46.0),
            Some(-74.0),
            "2024/01/15 10:31:00.000",
        )];
        handle.insert_batch_sync(&more, "UTC").unwrap();
        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.row_count, 2);
    }

    // --- move_database_to_snapshot tests ---

    #[test]
    fn test_move_database_to_snapshot_renames_file() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        std::fs::write(&db_path, b"data").unwrap();

        let snapshot_path = dir.path().join("test_snapshot.db");
        move_database_to_snapshot(&db_path, &snapshot_path).unwrap();

        assert!(!db_path.exists());
        assert!(snapshot_path.exists());
        assert_eq!(std::fs::read(&snapshot_path).unwrap(), b"data");
    }

    #[test]
    fn test_move_database_to_snapshot_creates_parent_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        std::fs::write(&db_path, b"data").unwrap();

        let snapshot_path = dir.path().join("snapshots").join("nested").join("test.db");
        move_database_to_snapshot(&db_path, &snapshot_path).unwrap();

        assert!(!db_path.exists());
        assert!(snapshot_path.exists());
    }

    #[test]
    fn test_move_database_to_snapshot_moves_wal_file() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        let wal_path = dir.path().join("test.db.wal");
        std::fs::write(&db_path, b"data").unwrap();
        std::fs::write(&wal_path, b"wal-data").unwrap();

        let snapshot_path = dir.path().join("snapshot.db");
        move_database_to_snapshot(&db_path, &snapshot_path).unwrap();

        assert!(!db_path.exists());
        assert!(!wal_path.exists());
        assert!(snapshot_path.exists());
        let wal_snapshot = dir.path().join("snapshot.db.wal");
        assert!(wal_snapshot.exists());
        assert_eq!(std::fs::read(&wal_snapshot).unwrap(), b"wal-data");
    }

    #[test]
    fn test_move_database_to_snapshot_missing_source_returns_error() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("nonexistent.db");
        let snapshot_path = dir.path().join("snapshot.db");

        let result = move_database_to_snapshot(&db_path, &snapshot_path);
        assert!(result.is_err());
    }

    // --- Import database tests ---

    /// Helper: create an exported DB file with given positions and raw messages.
    fn create_export_db(
        positions: &[AircraftPosition],
        raw_records: &[crate::types::RawSbsRecord],
    ) -> (tempfile::TempDir, std::path::PathBuf) {
        let source = StorageHandle::open(test_config()).unwrap();
        if !positions.is_empty() {
            source.insert_batch_sync(positions, "UTC").unwrap();
        }
        if !raw_records.is_empty() {
            source.insert_raw_batch_sync(raw_records, "UTC").unwrap();
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.db");
        source.export_database_sync(&path).unwrap();
        (dir, path)
    }

    #[test]
    fn test_preview_import_valid_db() {
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A2", Some(46.0), Some(-74.0), "2024/01/15 11:00:00.000"),
        ];
        let raw = vec![sample_raw_record(
            "A1",
            "MSG,3",
            Some(3),
            "2024/01/15 10:00:00.000",
        )];
        let (_dir, path) = create_export_db(&positions, &raw);

        let target = StorageHandle::open(test_config()).unwrap();
        let preview = target.preview_import_sync(&path).unwrap();

        assert_eq!(preview.positions.row_count, 2);
        assert!(preview.positions.oldest_timestamp_ms.is_some());
        assert!(preview.positions.newest_timestamp_ms.is_some());
        assert_eq!(preview.raw_messages.row_count, 1);
    }

    #[test]
    fn test_preview_import_missing_tables() {
        // Create an empty DuckDB file with no tables
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("empty.db");
        let conn = Connection::open(&path).unwrap();
        drop(conn);

        let target = StorageHandle::open(test_config()).unwrap();
        let preview = target.preview_import_sync(&path).unwrap();

        assert_eq!(preview.positions.row_count, 0);
        assert!(preview.positions.oldest_timestamp_ms.is_none());
        assert_eq!(preview.raw_messages.row_count, 0);
    }

    #[test]
    fn test_preview_import_nonexistent_file() {
        let target = StorageHandle::open(test_config()).unwrap();
        let result = target.preview_import_sync(std::path::Path::new("/nonexistent/path.db"));
        assert!(result.is_err());
    }

    #[test]
    fn test_import_inserts_new_records() {
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A2", Some(46.0), Some(-74.0), "2024/01/15 11:00:00.000"),
            sample_position("A3", Some(47.0), Some(-75.0), "2024/01/15 12:00:00.000"),
        ];
        let raw = vec![
            sample_raw_record("A1", "MSG,3", Some(3), "2024/01/15 10:00:00.000"),
            sample_raw_record("A2", "MSG,1", Some(1), "2024/01/15 11:00:00.000"),
        ];
        let (_dir, path) = create_export_db(&positions, &raw);

        // Empty target DB
        let target = StorageHandle::open(test_config()).unwrap();
        let result = target.import_database_sync(&path).unwrap();

        assert_eq!(result.positions_imported, 3);
        assert_eq!(result.raw_messages_imported, 2);

        let stats = target.get_stats_sync().unwrap();
        assert_eq!(stats.row_count, 3);
        assert_eq!(stats.raw_message_count, 2);
    }

    #[test]
    fn test_import_deduplicates_positions() {
        // Source DB has 3 positions
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A2", Some(46.0), Some(-74.0), "2024/01/15 11:00:00.000"),
            sample_position("A3", Some(47.0), Some(-75.0), "2024/01/15 12:00:00.000"),
        ];
        let (_dir, path) = create_export_db(&positions, &[]);

        // Target already has one overlapping position (A1 at same timestamp)
        let target = StorageHandle::open(test_config()).unwrap();
        target
            .insert_batch_sync(
                &[sample_position(
                    "A1",
                    Some(45.5),
                    Some(-73.5),
                    "2024/01/15 10:00:00.000",
                )],
                "UTC",
            )
            .unwrap();

        let result = target.import_database_sync(&path).unwrap();

        // Only A2 and A3 should be imported (A1 is duplicate)
        assert_eq!(result.positions_imported, 2);

        let stats = target.get_stats_sync().unwrap();
        assert_eq!(stats.row_count, 3); // 1 existing + 2 imported
    }

    #[test]
    fn test_import_deduplicates_raw_messages() {
        let raw = vec![
            sample_raw_record("A1", "MSG,3", Some(3), "2024/01/15 10:00:00.000"),
            sample_raw_record("A2", "MSG,1", Some(1), "2024/01/15 11:00:00.000"),
        ];
        let (_dir, path) = create_export_db(&[], &raw);

        // Target already has the A1 raw message
        let target = StorageHandle::open(test_config()).unwrap();
        target
            .insert_raw_batch_sync(
                &[sample_raw_record(
                    "A1",
                    "MSG,3",
                    Some(3),
                    "2024/01/15 10:00:00.000",
                )],
                "UTC",
            )
            .unwrap();

        let result = target.import_database_sync(&path).unwrap();

        assert_eq!(result.raw_messages_imported, 1); // only A2
        let stats = target.get_stats_sync().unwrap();
        assert_eq!(stats.raw_message_count, 2); // 1 existing + 1 imported
    }

    #[test]
    fn test_import_missing_source_tables() {
        // Create an empty DuckDB file with no tables
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("empty.db");
        let conn = Connection::open(&path).unwrap();
        drop(conn);

        let target = StorageHandle::open(test_config()).unwrap();
        let result = target.import_database_sync(&path).unwrap();

        assert_eq!(result.positions_imported, 0);
        assert_eq!(result.raw_messages_imported, 0);
    }

    #[test]
    fn test_import_current_db_still_works() {
        let positions = vec![sample_position(
            "A1",
            Some(45.5),
            Some(-73.5),
            "2024/01/15 10:00:00.000",
        )];
        let (_dir, path) = create_export_db(&positions, &[]);

        let target = StorageHandle::open(test_config()).unwrap();
        target.import_database_sync(&path).unwrap();

        // Can still insert and query after import
        let more = vec![sample_position(
            "B1",
            Some(48.0),
            Some(-76.0),
            "2024/01/15 13:00:00.000",
        )];
        target.insert_batch_sync(&more, "UTC").unwrap();

        let stats = target.get_stats_sync().unwrap();
        assert_eq!(stats.row_count, 2); // 1 imported + 1 new
    }

    // --- Flight summary tests ---

    /// Helper: insert a position with a specific hex, callsign, altitude, and timestamp_ms.
    /// Also updates the flights table and in-memory tracker (mirrors insert_batch_sync).
    fn insert_position(
        handle: &StorageHandle,
        hex: &str,
        callsign: Option<&str>,
        altitude: Option<f64>,
        ts_ms: i64,
    ) {
        let mut storage = handle.inner.lock().unwrap();
        storage
            .conn
            .execute(
                "INSERT INTO positions (hex_ident, callsign, latitude, longitude, altitude, timestamp_ms, source_id)
                 VALUES (?, ?, 48.0, 2.0, ?, ?, 'test')",
                params![hex, callsign, altitude, ts_ms],
            )
            .unwrap();

        // Update flights table incrementally (same logic as insert_batch_sync)
        let gap_threshold = storage.gap_threshold_ms;
        match storage.flight_tracker.get(hex) {
            Some(active) if (ts_ms - active.last_seen_ms) <= gap_threshold => {
                let fid = active.flight_id.clone();
                storage
                    .conn
                    .execute(
                        "UPDATE flights SET
                            last_seen_ms = GREATEST(last_seen_ms, ?),
                            position_count = position_count + 1,
                            callsign = COALESCE(?, callsign),
                            min_altitude = LEAST(COALESCE(min_altitude, ?), COALESCE(?, min_altitude)),
                            max_altitude = GREATEST(COALESCE(max_altitude, ?), COALESCE(?, max_altitude))
                         WHERE flight_id = ?",
                        params![ts_ms, callsign, altitude, altitude, altitude, altitude, fid],
                    )
                    .unwrap();
                let active_mut = storage.flight_tracker.get_mut(hex).unwrap();
                active_mut.last_seen_ms = ts_ms;
            }
            _ => {
                let flight_num = match storage.flight_tracker.get(hex) {
                    Some(active) => active.flight_num + 1,
                    None => 0,
                };
                let flight_id = format!("{}_{}", hex, flight_num);
                storage
                    .conn
                    .execute(
                        "INSERT INTO flights (flight_id, hex_ident, flight_num, callsign,
                                              position_count, first_seen_ms, last_seen_ms,
                                              min_altitude, max_altitude)
                         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)",
                        params![
                            flight_id, hex, flight_num, callsign, ts_ms, ts_ms, altitude, altitude
                        ],
                    )
                    .unwrap();
                storage.flight_tracker.insert(
                    hex.to_string(),
                    ActiveFlight {
                        flight_id,
                        flight_num,
                        last_seen_ms: ts_ms,
                    },
                );
            }
        }
    }

    #[test]
    fn test_flight_summary_single_flight() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // 3 positions 10 minutes apart — well within 1h threshold
        insert_position(&handle, "A1B2C3", Some("FLT100"), Some(35000.0), 1000);
        insert_position(&handle, "A1B2C3", Some("FLT100"), Some(36000.0), 601_000); // +10min
        insert_position(&handle, "A1B2C3", Some("FLT100"), Some(37000.0), 1_201_000); // +10min

        let query = FlightSummaryQuery {
            start_ms: None,
            end_ms: None,
        };
        let flights = handle.get_flight_summary_sync(&query).unwrap();
        assert_eq!(flights.len(), 1);
        assert_eq!(flights[0].hex_ident, "A1B2C3");
        assert_eq!(flights[0].flight_num, 0);
        assert_eq!(flights[0].position_count, 3);
    }

    #[test]
    fn test_flight_summary_gap_splits_flights() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Flight 1: two positions close together
        insert_position(&handle, "A1B2C3", Some("FLT100"), Some(35000.0), 1000);
        insert_position(&handle, "A1B2C3", Some("FLT100"), Some(36000.0), 601_000);
        // Flight 2: 2 hours later (gap > 1h threshold)
        let gap = 3_600_000 + 1; // just over 1h
        insert_position(
            &handle,
            "A1B2C3",
            Some("FLT200"),
            Some(10000.0),
            601_000 + gap,
        );
        insert_position(
            &handle,
            "A1B2C3",
            Some("FLT200"),
            Some(11000.0),
            601_000 + gap + 60_000,
        );

        let query = FlightSummaryQuery {
            start_ms: None,
            end_ms: None,
        };
        let flights = handle.get_flight_summary_sync(&query).unwrap();
        assert_eq!(flights.len(), 2);

        // Ordered by last_seen DESC, so flight 2 (later) comes first
        assert_eq!(flights[0].flight_num, 1);
        assert_eq!(flights[0].first_seen_ms, 601_000 + gap);
        assert_eq!(flights[0].position_count, 2);

        assert_eq!(flights[1].flight_num, 0);
        assert_eq!(flights[1].first_seen_ms, 1000);
        assert_eq!(flights[1].position_count, 2);
    }

    #[test]
    fn test_flight_summary_callsign_per_flight() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Flight 0 has callsign "FLT100"
        insert_position(&handle, "A1B2C3", Some("FLT100"), Some(35000.0), 1000);
        // Flight 1 (after gap) has callsign "FLT200"
        insert_position(&handle, "A1B2C3", Some("FLT200"), Some(10000.0), 3_700_000);

        let query = FlightSummaryQuery {
            start_ms: None,
            end_ms: None,
        };
        let flights = handle.get_flight_summary_sync(&query).unwrap();
        assert_eq!(flights.len(), 2);

        // Ordered by last_seen DESC
        assert_eq!(flights[0].callsign.as_deref(), Some("FLT200"));
        assert_eq!(flights[1].callsign.as_deref(), Some("FLT100"));
    }

    #[test]
    fn test_flight_summary_multiple_aircraft() {
        let handle = StorageHandle::open(test_config()).unwrap();
        insert_position(&handle, "A1B2C3", Some("FLT100"), Some(35000.0), 1000);
        insert_position(&handle, "D4E5F6", Some("FLT200"), Some(20000.0), 2000);

        let query = FlightSummaryQuery {
            start_ms: None,
            end_ms: None,
        };
        let flights = handle.get_flight_summary_sync(&query).unwrap();
        assert!(flights.len() >= 2);
        // Both hex_idents present
        let hexes: Vec<&str> = flights.iter().map(|f| f.hex_ident.as_str()).collect();
        assert!(hexes.contains(&"A1B2C3"));
        assert!(hexes.contains(&"D4E5F6"));
        // Ordered by last_seen DESC
        assert_eq!(flights[0].last_seen_ms, 2000);
    }

    #[test]
    fn test_flight_summary_time_filter() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Flight A: spans 1000–10000ms (3 positions, single flight within 1h gap)
        insert_position(&handle, "A1B2C3", Some("A"), Some(35000.0), 1000);
        insert_position(&handle, "A1B2C3", Some("A"), Some(36000.0), 5000);
        insert_position(&handle, "A1B2C3", Some("A"), Some(37000.0), 10_000);
        // Flight B: completely outside query window
        insert_position(&handle, "D4E5F6", Some("B"), Some(20000.0), 20_000);

        // Query window 3000–15000: overlaps flight A, excludes flight B
        let query = FlightSummaryQuery {
            start_ms: Some(3000),
            end_ms: Some(15_000),
        };
        let flights = handle.get_flight_summary_sync(&query).unwrap();
        assert_eq!(flights.len(), 1);
        // Returns the full pre-computed flight (all 3 positions)
        assert_eq!(flights[0].hex_ident, "A1B2C3");
        assert_eq!(flights[0].position_count, 3);
        assert_eq!(flights[0].first_seen_ms, 1000);
        assert_eq!(flights[0].last_seen_ms, 10_000);
    }

    #[test]
    fn test_flight_summary_custom_threshold() {
        // With 15-minute threshold, a 30min gap splits into 2 flights
        let config = StorageConfig {
            db_path: None,
            source_id: "test".to_string(),
            gap_threshold_ms: 900_000, // 15 minutes
            share: None,
            remote: None,
        };
        let handle = StorageHandle::open(config).unwrap();
        // 3 positions: gap between 2nd and 3rd is 30 minutes
        insert_position(&handle, "A1B2C3", Some("FLT100"), Some(35000.0), 0);
        insert_position(&handle, "A1B2C3", Some("FLT100"), Some(36000.0), 60_000); // +1 min
        insert_position(&handle, "A1B2C3", Some("FLT100"), Some(37000.0), 1_860_000); // +30 min later

        let query = FlightSummaryQuery {
            start_ms: None,
            end_ms: None,
        };
        let flights = handle.get_flight_summary_sync(&query).unwrap();
        assert_eq!(flights.len(), 2); // 30min gap > 15min threshold
    }

    #[test]
    fn test_flight_summary_flight_id_format() {
        let handle = StorageHandle::open(test_config()).unwrap();
        insert_position(&handle, "A1B2C3", Some("FLT100"), Some(35000.0), 1000);
        // second flight after gap
        insert_position(&handle, "A1B2C3", Some("FLT200"), Some(10000.0), 3_700_000);

        let query = FlightSummaryQuery {
            start_ms: None,
            end_ms: None,
        };
        let flights = handle.get_flight_summary_sync(&query).unwrap();
        assert_eq!(flights.len(), 2);

        // Check flight_id format: "{hex_ident}_{flight_num}"
        let ids: Vec<&str> = flights.iter().map(|f| f.flight_id.as_str()).collect();
        assert!(ids.contains(&"A1B2C3_0"));
        assert!(ids.contains(&"A1B2C3_1"));
    }

    #[test]
    fn test_insert_batch_aggregates_flight_updates() {
        let handle = StorageHandle::open(test_config()).unwrap();

        // Build 5 positions for the same hex with varying altitudes
        let positions: Vec<AircraftPosition> = vec![
            AircraftPosition {
                hex_ident: "AAA111".to_string(),
                callsign: Some("FLT1".to_string()),
                altitude: Some(100.0),
                latitude: Some(48.0),
                longitude: Some(2.0),
                ground_speed: None,
                track: None,
                vertical_rate: None,
                squawk: None,
                is_on_ground: None,
                timestamp: "2024/01/15 10:00:00.000".to_string(),
                message_count: 0,
                position_timestamp: None,
                position_time_ms: None,
            },
            AircraftPosition {
                hex_ident: "AAA111".to_string(),
                callsign: Some("FLT1".to_string()),
                altitude: Some(200.0),
                latitude: Some(48.1),
                longitude: Some(2.1),
                ground_speed: None,
                track: None,
                vertical_rate: None,
                squawk: None,
                is_on_ground: None,
                timestamp: "2024/01/15 10:00:01.000".to_string(),
                message_count: 0,
                position_timestamp: None,
                position_time_ms: None,
            },
            AircraftPosition {
                hex_ident: "AAA111".to_string(),
                callsign: Some("FLT1".to_string()),
                altitude: Some(50.0),
                latitude: Some(48.2),
                longitude: Some(2.2),
                ground_speed: None,
                track: None,
                vertical_rate: None,
                squawk: None,
                is_on_ground: None,
                timestamp: "2024/01/15 10:00:02.000".to_string(),
                message_count: 0,
                position_timestamp: None,
                position_time_ms: None,
            },
            AircraftPosition {
                hex_ident: "AAA111".to_string(),
                callsign: Some("FLT1".to_string()),
                altitude: Some(300.0),
                latitude: Some(48.3),
                longitude: Some(2.3),
                ground_speed: None,
                track: None,
                vertical_rate: None,
                squawk: None,
                is_on_ground: None,
                timestamp: "2024/01/15 10:00:03.000".to_string(),
                message_count: 0,
                position_timestamp: None,
                position_time_ms: None,
            },
            AircraftPosition {
                hex_ident: "AAA111".to_string(),
                callsign: Some("FLT1".to_string()),
                altitude: Some(150.0),
                latitude: Some(48.4),
                longitude: Some(2.4),
                ground_speed: None,
                track: None,
                vertical_rate: None,
                squawk: None,
                is_on_ground: None,
                timestamp: "2024/01/15 10:00:04.000".to_string(),
                message_count: 0,
                position_timestamp: None,
                position_time_ms: None,
            },
        ];

        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let query = FlightSummaryQuery {
            start_ms: None,
            end_ms: None,
        };
        let flights = handle.get_flight_summary_sync(&query).unwrap();
        assert_eq!(flights.len(), 1);
        assert_eq!(flights[0].hex_ident, "AAA111");
        assert_eq!(flights[0].position_count, 5);
        assert_eq!(flights[0].min_altitude, Some(50.0));
        assert_eq!(flights[0].max_altitude, Some(300.0));
        // Pin the timestamps. `parse_timestamp_to_ms` silently falls back to
        // `Utc::now()` on an unparseable input, so without these the batch's
        // times could drift to "now" and every other assertion here would
        // still pass. 2024-01-15 10:00:00Z .. 10:00:04Z.
        assert_eq!(flights[0].first_seen_ms, 1_705_312_800_000);
        assert_eq!(flights[0].last_seen_ms, 1_705_312_804_000);
    }

    // --- Flights at load: 2000 aircraft per flush (docs/LOAD_TEST.md) ---

    /// One position per aircraft, `n` aircraft, at `second` past 10:00:00Z.
    fn fleet_batch(
        n: usize,
        second: u32,
        alt: impl Fn(usize) -> Option<f64>,
        callsign: bool,
    ) -> Vec<AircraftPosition> {
        (0..n)
            .map(|i| AircraftPosition {
                hex_ident: format!("F{i:05X}"),
                callsign: callsign.then(|| format!("LD{i:04}")),
                altitude: alt(i),
                latitude: Some(46.0 + i as f64 * 1e-4),
                longitude: Some(-2.0),
                ground_speed: None,
                track: None,
                vertical_rate: None,
                squawk: None,
                is_on_ground: None,
                timestamp: format!("2024/01/15 10:00:{second:02}.000"),
                message_count: 0,
                position_timestamp: None,
                position_time_ms: None,
            })
            .collect()
    }

    #[test]
    fn test_flights_stay_exact_when_2000_aircraft_update_in_one_flush() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // Flush 1 creates 2000 flights; even aircraft have no altitude yet.
        handle
            .insert_batch_sync(
                &fleet_batch(2000, 0, |i| (i % 2 == 1).then_some(10_000.0), true),
                "UTC",
            )
            .unwrap();
        // Flush 2 extends all of them: no callsign this time (must be kept),
        // and an altitude for everyone (fills the even ones' NULLs).
        handle
            .insert_batch_sync(
                &fleet_batch(2000, 1, |i| Some(5_000.0 + i as f64), false),
                "UTC",
            )
            .unwrap();

        let flights = handle
            .get_flight_summary_sync(&FlightSummaryQuery {
                start_ms: None,
                end_ms: None,
            })
            .unwrap();
        assert_eq!(flights.len(), 2000);
        let by_hex: HashMap<&str, &FlightSummary> =
            flights.iter().map(|f| (f.hex_ident.as_str(), f)).collect();
        for (i, hex) in [(0usize, "F00000"), (1, "F00001"), (1999, "F007CF")] {
            let f = by_hex[hex];
            assert_eq!(f.position_count, 2, "{hex}");
            assert_eq!(
                f.callsign.as_deref(),
                Some(format!("LD{i:04}").as_str()),
                "{hex}"
            );
            assert_eq!(f.first_seen_ms, 1_705_312_800_000, "{hex}");
            assert_eq!(f.last_seen_ms, 1_705_312_801_000, "{hex}");
            let second = 5_000.0 + i as f64;
            let (lo, hi) = if i % 2 == 1 {
                (second.min(10_000.0), 10_000.0)
            } else {
                (second, second)
            };
            assert_eq!(
                (f.min_altitude, f.max_altitude),
                (Some(lo), Some(hi)),
                "{hex}"
            );
        }
    }

    /// Wall time of the second (updating) flush for an `n`-aircraft fleet.
    fn update_flush_time(n: usize) -> std::time::Duration {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(&fleet_batch(n, 0, |_| Some(1.0), true), "UTC")
            .unwrap();
        let batch = fleet_batch(n, 1, |_| Some(2.0), true);
        let started = std::time::Instant::now();
        handle.insert_batch_sync(&batch, "UTC").unwrap();
        started.elapsed()
    }

    /// The flights bookkeeping must cost about the same per flush whatever the
    /// fleet size. It was one UPDATE per aircraft: ~2 ms each, 4.2 s for 2000,
    /// in a loop that stops reading while it writes -- 87% of lines lost at
    /// 2000 aircraft. A ratio, not a budget: CI machines differ, ratios don't.
    #[test]
    fn test_flight_updates_do_not_scale_with_aircraft_per_flush() {
        let best = |n| (0..3).map(|_| update_flush_time(n)).min().unwrap();
        let (small, large) = (best(20), best(2000));
        let ratio = large.as_secs_f64() / small.as_secs_f64();
        eprintln!("update flush: 20 aircraft {small:?}, 2000 aircraft {large:?} ({ratio:.1}x)");
        // 100x the aircraft. Per-row SQL measured ~90x; set-based ~12x in a
        // debug build (the positions appender is honestly linear), ~7x release.
        // 30 sits well clear of both, so this neither flakes nor lets per-row back.
        assert!(
            ratio < 30.0,
            "2000 aircraft took {ratio:.1}x 20 aircraft ({large:?} vs {small:?})"
        );
    }

    /// Same for the flush that creates them: 2000 new flights at start-up
    /// were 2000 single-row INSERTs.
    #[test]
    fn test_new_flights_do_not_scale_with_aircraft_per_flush() {
        let first_flush = |n| {
            let handle = StorageHandle::open(test_config()).unwrap();
            let batch = fleet_batch(n, 0, |_| Some(1.0), true);
            let started = std::time::Instant::now();
            handle.insert_batch_sync(&batch, "UTC").unwrap();
            started.elapsed()
        };
        let best = |n| (0..3).map(|_| first_flush(n)).min().unwrap();
        let (small, large) = (best(20), best(2000));
        let ratio = large.as_secs_f64() / small.as_secs_f64();
        eprintln!("first flush: 20 aircraft {small:?}, 2000 aircraft {large:?} ({ratio:.1}x)");
        assert!(
            ratio < 30.0,
            "2000 new flights took {ratio:.1}x 20 ({large:?} vs {small:?})"
        );
    }

    // --- Flights metric in time distribution ---

    #[test]
    fn test_time_distribution_flights_metric() {
        let handle = StorageHandle::open(test_config()).unwrap();
        // A1: flight spanning 10:00–10:50 (positions at 10:00 and 10:50)
        // A2: flight at 10:00 only (single position)
        // Query range: 09:00–11:00 with 4 buckets → 30-min buckets
        // Bucket 0: 09:00–09:30 → no flights
        // Bucket 1: 09:30–10:00 → no flights (10:00:00 falls in bucket 2)
        // Bucket 2: 10:00–10:30 → A1 active (started here), A2 active = 2 flights
        // Bucket 3: 10:30–11:00 → A1 still active (ends 10:50) = 1 flight
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A1", Some(45.6), Some(-73.6), "2024/01/15 10:50:00.000"),
            sample_position("A2", Some(45.7), Some(-73.7), "2024/01/15 10:00:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let ts_start = parse_timestamp_to_ms("2024/01/15 09:00:00.000", "UTC");
        let ts_end = parse_timestamp_to_ms("2024/01/15 11:00:00.000", "UTC");

        let buckets = handle
            .get_time_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: ts_start,
                end_ms: ts_end,
                num_buckets: 4,
                metric: crate::types::TimeDistributionMetric::Flights,
            })
            .unwrap();

        // A1's flight spans buckets 2 and 3; A2's flight is in bucket 2 only
        let total: u64 = buckets.iter().map(|b| b.count).sum();
        assert_eq!(total, 3); // 2 in bucket 2 + 1 in bucket 3

        // Verify per-bucket: bucket with A1+A2 has 2, bucket with only A1 has 1
        let counts: Vec<u64> = buckets.iter().map(|b| b.count).collect();
        assert!(counts.contains(&2), "expected a bucket with 2 flights");
        assert!(counts.contains(&1), "expected a bucket with 1 flight");
    }

    #[test]
    fn test_time_distribution_flights_metric_gap_splits() {
        let mut config = test_config();
        config.gap_threshold_ms = 1_800_000; // 30 minutes
        let handle = StorageHandle::open(config).unwrap();

        // A1 has two flights separated by >30min gap
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A1", Some(45.6), Some(-73.6), "2024/01/15 10:10:00.000"),
            // 1-hour gap → new flight
            sample_position("A1", Some(45.7), Some(-73.7), "2024/01/15 11:10:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let ts_start = parse_timestamp_to_ms("2024/01/15 09:00:00.000", "UTC");
        let ts_end = parse_timestamp_to_ms("2024/01/15 12:00:00.000", "UTC");

        let buckets = handle
            .get_time_distribution_sync(crate::types::TimeDistributionQuery {
                start_ms: ts_start,
                end_ms: ts_end,
                num_buckets: 1,
                metric: crate::types::TimeDistributionMetric::Flights,
            })
            .unwrap();
        let total: u64 = buckets.iter().map(|b| b.count).sum();
        assert_eq!(total, 2); // A1 has 2 flights due to gap
    }

    // --- Flight count in heatmap ---

    #[test]
    fn test_hourly_heatmap_includes_flight_count() {
        let handle = StorageHandle::open(test_config()).unwrap();

        // A1: single flight spanning hour 10 and hour 11 (10:30 → 11:15, gap 45min < 1h threshold)
        // A2: flight within hour 10 only (10:15)
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("A1", Some(45.6), Some(-73.6), "2024/01/15 11:15:00.000"),
            sample_position("A2", Some(45.7), Some(-73.7), "2024/01/15 10:15:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let start = parse_timestamp_to_ms("2024/01/15 00:00:00.000", "UTC");
        let end = parse_timestamp_to_ms("2024/01/15 23:59:59.000", "UTC");

        let cells = handle
            .get_hourly_heatmap_sync(crate::types::HourlyHeatmapQuery {
                start_ms: start,
                end_ms: end,
            })
            .unwrap();

        // Hour 10: A1 active (started here) + A2 active → flight_count = 2
        // Hour 11: A1 still active (ends 11:15) → flight_count = 1
        assert_eq!(cells.len(), 2);
        let h10 = cells.iter().find(|c| c.hour == 10).unwrap();
        let h11 = cells.iter().find(|c| c.hour == 11).unwrap();
        assert_eq!(h10.flight_count, 2);
        assert_eq!(h11.flight_count, 1);
        assert_eq!(h10.aircraft_count, 2);
        assert_eq!(h11.aircraft_count, 1);
    }

    // --- Flight count in detection range ---

    #[test]
    fn test_detection_range_includes_flight_count() {
        let handle = StorageHandle::open(test_config()).unwrap();

        // Receiver at (45.0, -73.0). Two aircraft with positions nearby.
        let positions = vec![
            sample_position("A1", Some(45.5), Some(-73.5), "2024/01/15 10:00:00.000"),
            sample_position("A1", Some(45.6), Some(-73.6), "2024/01/15 10:10:00.000"),
            sample_position("A2", Some(45.5), Some(-73.5), "2024/01/15 10:05:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let sectors = handle
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                source_id: None,
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap();

        // All positions should be in the same sector (NW-ish from receiver)
        let active: Vec<_> = sectors.iter().filter(|s| s.position_count > 0).collect();
        assert!(!active.is_empty());
        // The sector with positions should have 2 flights (A1 and A2)
        let sector = active[0];
        assert_eq!(sector.flight_count, 2);
        assert_eq!(sector.position_count, 3);
    }

    // --- Status event tests ---

    use crate::types::{StatusEventStatus, StatusEventType};

    #[test]
    fn test_status_event_now_timestamp() {
        let before = chrono::Utc::now().timestamp_millis();
        let event = StatusEvent::now(StatusEventType::Feed, StatusEventStatus::AppStart);
        let after = chrono::Utc::now().timestamp_millis();
        assert!(event.timestamp_ms >= before);
        assert!(event.timestamp_ms <= after);
        assert_eq!(event.event_type, StatusEventType::Feed);
        assert_eq!(event.status, StatusEventStatus::AppStart);
        assert!(event.detail.is_none());
        assert!(event.source_id.is_none());
    }

    #[test]
    fn test_status_event_builder_chain() {
        let event = StatusEvent::now(StatusEventType::Socket, StatusEventStatus::Error)
            .with_detail("connection refused")
            .with_source_id("test-source");
        assert_eq!(event.detail.as_deref(), Some("connection refused"));
        assert_eq!(event.source_id.as_deref(), Some("test-source"));
    }

    #[test]
    fn test_insert_and_query_status_event() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let event = StatusEvent {
            timestamp_ms: 1000,
            event_type: StatusEventType::Feed,
            status: StatusEventStatus::Started,
            detail: Some("test detail".to_string()),
            source_id: Some("my-source".to_string()),
        };
        handle.insert_status_event_sync(&event).unwrap();

        let results = handle
            .query_status_events_sync(&StatusEventQuery::default())
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].timestamp_ms, 1000);
        assert_eq!(results[0].event_type, StatusEventType::Feed);
        assert_eq!(results[0].status, StatusEventStatus::Started);
        assert_eq!(results[0].detail.as_deref(), Some("test detail"));
        assert_eq!(results[0].source_id.as_deref(), Some("my-source"));
    }

    #[test]
    fn test_query_status_events_time_range() {
        let handle = StorageHandle::open(test_config()).unwrap();

        for ts in [1000, 2000, 3000] {
            handle
                .insert_status_event_sync(&StatusEvent {
                    timestamp_ms: ts,
                    event_type: StatusEventType::Socket,
                    status: StatusEventStatus::Connected,
                    detail: None,
                    source_id: None,
                })
                .unwrap();
        }

        let results = handle
            .query_status_events_sync(&StatusEventQuery {
                start_ms: Some(1500),
                end_ms: Some(2500),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].timestamp_ms, 2000);
    }

    #[test]
    fn test_query_status_events_type_filter() {
        let handle = StorageHandle::open(test_config()).unwrap();

        handle
            .insert_status_event_sync(&StatusEvent {
                timestamp_ms: 1000,
                event_type: StatusEventType::Feed,
                status: StatusEventStatus::Started,
                detail: None,
                source_id: None,
            })
            .unwrap();
        handle
            .insert_status_event_sync(&StatusEvent {
                timestamp_ms: 2000,
                event_type: StatusEventType::Socket,
                status: StatusEventStatus::Connected,
                detail: None,
                source_id: None,
            })
            .unwrap();
        handle
            .insert_status_event_sync(&StatusEvent {
                timestamp_ms: 3000,
                event_type: StatusEventType::Storage,
                status: StatusEventStatus::Released,
                detail: None,
                source_id: None,
            })
            .unwrap();

        let results = handle
            .query_status_events_sync(&StatusEventQuery {
                event_type: Some(StatusEventType::Socket),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].event_type, StatusEventType::Socket);
    }

    #[test]
    fn test_query_status_events_limit() {
        let handle = StorageHandle::open(test_config()).unwrap();

        for i in 0..10 {
            handle
                .insert_status_event_sync(&StatusEvent {
                    timestamp_ms: (i + 1) * 1000,
                    event_type: StatusEventType::Feed,
                    status: StatusEventStatus::Connected,
                    detail: None,
                    source_id: None,
                })
                .unwrap();
        }

        let results = handle
            .query_status_events_sync(&StatusEventQuery {
                limit: Some(3),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(results.len(), 3);
        // DESC order: newest first
        assert_eq!(results[0].timestamp_ms, 10000);
        assert_eq!(results[1].timestamp_ms, 9000);
        assert_eq!(results[2].timestamp_ms, 8000);
    }

    #[test]
    fn test_query_status_events_empty() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let results = handle
            .query_status_events_sync(&StatusEventQuery::default())
            .unwrap();
        assert!(results.is_empty());
    }

    #[test]
    fn test_insert_status_event_auto_source_id() {
        let handle = StorageHandle::open(test_config()).unwrap();

        handle
            .insert_status_event_sync(&StatusEvent {
                timestamp_ms: 1000,
                event_type: StatusEventType::Feed,
                status: StatusEventStatus::AppStart,
                detail: None,
                source_id: None, // should auto-fill from config
            })
            .unwrap();

        let results = handle
            .query_status_events_sync(&StatusEventQuery::default())
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].source_id.as_deref(), Some("test"));
    }

    #[test]
    fn test_status_event_count_in_stats() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.status_event_count, 0);

        handle
            .insert_status_event_sync(&StatusEvent {
                timestamp_ms: 1000,
                event_type: StatusEventType::Feed,
                status: StatusEventStatus::AppStart,
                detail: None,
                source_id: None,
            })
            .unwrap();

        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.status_event_count, 1);
    }

    // --- Events of interest tests ---

    fn make_create_event(title: &str, ts: i64) -> CreateEventOfInterest {
        CreateEventOfInterest {
            title: title.to_string(),
            description: format!("Description for {title}"),
            timestamp_ms: ts,
            end_timestamp_ms: None,
            latitude: None,
            longitude: None,
            bbox_north: None,
            bbox_south: None,
            bbox_east: None,
            bbox_west: None,
            source: None,
            category: None,
            metadata: None,
            linked_hex_idents: None,
        }
    }

    #[test]
    fn test_insert_event_of_interest() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let event = handle
            .insert_event_of_interest_sync(&make_create_event("Test Event", 1000))
            .unwrap();

        assert!(!event.id.is_empty());
        assert_eq!(event.title, "Test Event");
        assert_eq!(event.description, "Description for Test Event");
        assert_eq!(event.timestamp_ms, 1000);
        assert_eq!(event.source, "user");
        assert!(event.category.is_none());
        assert!(event.created_at_ms > 0);
        assert_eq!(event.created_at_ms, event.updated_at_ms);
    }

    #[test]
    fn test_insert_event_of_interest_custom_source() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let mut create = make_create_event("Detector Event", 2000);
        create.source = Some("detector".to_string());
        create.category = Some("anomaly".to_string());

        let event = handle.insert_event_of_interest_sync(&create).unwrap();
        assert_eq!(event.source, "detector");
        assert_eq!(event.category.as_deref(), Some("anomaly"));
    }

    #[test]
    fn test_query_events_of_interest_empty() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let events = handle
            .query_events_of_interest_sync(&EventOfInterestQuery::default())
            .unwrap();
        assert!(events.is_empty());
    }

    #[test]
    fn test_query_events_of_interest_time_filter() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_event_of_interest_sync(&make_create_event("E1", 1000))
            .unwrap();
        handle
            .insert_event_of_interest_sync(&make_create_event("E2", 2000))
            .unwrap();
        handle
            .insert_event_of_interest_sync(&make_create_event("E3", 3000))
            .unwrap();

        let query = EventOfInterestQuery {
            start_ms: Some(1500),
            end_ms: Some(2500),
            ..Default::default()
        };
        let events = handle.query_events_of_interest_sync(&query).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].title, "E2");
    }

    #[test]
    fn test_query_events_of_interest_source_filter() {
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_event_of_interest_sync(&make_create_event("User Event", 1000))
            .unwrap();
        let mut det = make_create_event("Detector Event", 2000);
        det.source = Some("detector".to_string());
        handle.insert_event_of_interest_sync(&det).unwrap();

        let query = EventOfInterestQuery {
            source: Some("detector".to_string()),
            ..Default::default()
        };
        let events = handle.query_events_of_interest_sync(&query).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].title, "Detector Event");
    }

    #[test]
    fn test_query_events_of_interest_category_filter() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let mut e1 = make_create_event("Military", 1000);
        e1.category = Some("military".to_string());
        handle.insert_event_of_interest_sync(&e1).unwrap();

        let mut e2 = make_create_event("Emergency", 2000);
        e2.category = Some("emergency".to_string());
        handle.insert_event_of_interest_sync(&e2).unwrap();

        let query = EventOfInterestQuery {
            category: Some("military".to_string()),
            ..Default::default()
        };
        let events = handle.query_events_of_interest_sync(&query).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].title, "Military");
    }

    #[test]
    fn test_query_events_of_interest_limit() {
        let handle = StorageHandle::open(test_config()).unwrap();
        for i in 0..5 {
            handle
                .insert_event_of_interest_sync(&make_create_event(&format!("E{i}"), i * 1000))
                .unwrap();
        }

        let query = EventOfInterestQuery {
            limit: Some(2),
            ..Default::default()
        };
        let events = handle.query_events_of_interest_sync(&query).unwrap();
        assert_eq!(events.len(), 2);
    }

    #[test]
    fn test_get_event_of_interest_found() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let created = handle
            .insert_event_of_interest_sync(&make_create_event("Find Me", 1000))
            .unwrap();

        let found = handle.get_event_of_interest_sync(&created.id).unwrap();
        assert_eq!(found.id, created.id);
        assert_eq!(found.title, "Find Me");
    }

    #[test]
    fn test_get_event_of_interest_not_found() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let result = handle.get_event_of_interest_sync("nonexistent-id");
        assert!(result.is_err());
        let err = result.unwrap_err().to_string();
        assert!(err.contains("Event not found"), "got: {err}");
    }

    #[test]
    fn test_update_event_of_interest() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let created = handle
            .insert_event_of_interest_sync(&make_create_event("Original", 1000))
            .unwrap();

        std::thread::sleep(std::time::Duration::from_millis(10));

        let updated = handle
            .update_event_of_interest_sync(&UpdateEventOfInterest {
                id: created.id.clone(),
                title: "Updated".to_string(),
                description: "New description".to_string(),
                timestamp_ms: 2000,
                end_timestamp_ms: None,
                latitude: None,
                longitude: None,
                bbox_north: None,
                bbox_south: None,
                bbox_east: None,
                bbox_west: None,
                source: None,
                category: Some("emergency".to_string()),
                metadata: None,
                linked_hex_idents: None,
            })
            .unwrap();

        assert_eq!(updated.id, created.id);
        assert_eq!(updated.title, "Updated");
        assert_eq!(updated.description, "New description");
        assert_eq!(updated.timestamp_ms, 2000);
        assert_eq!(updated.category.as_deref(), Some("emergency"));
        assert!(updated.updated_at_ms > created.updated_at_ms);
        assert_eq!(updated.created_at_ms, created.created_at_ms);
    }

    #[test]
    fn test_update_event_of_interest_not_found() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let result = handle.update_event_of_interest_sync(&UpdateEventOfInterest {
            id: "nonexistent-id".to_string(),
            title: "X".to_string(),
            description: "X".to_string(),
            timestamp_ms: 1000,
            end_timestamp_ms: None,
            latitude: None,
            longitude: None,
            bbox_north: None,
            bbox_south: None,
            bbox_east: None,
            bbox_west: None,
            source: None,
            category: None,
            metadata: None,
            linked_hex_idents: None,
        });
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("Event not found"));
    }

    #[test]
    fn test_delete_event_of_interest() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let created = handle
            .insert_event_of_interest_sync(&make_create_event("Delete Me", 1000))
            .unwrap();

        handle.delete_event_of_interest_sync(&created.id).unwrap();

        let events = handle
            .query_events_of_interest_sync(&EventOfInterestQuery::default())
            .unwrap();
        assert!(events.is_empty());
    }

    #[test]
    fn test_delete_event_of_interest_not_found() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let result = handle.delete_event_of_interest_sync("nonexistent-id");
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("Event not found"));
    }

    #[test]
    fn test_event_with_point_location() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let mut create = make_create_event("Point Event", 1000);
        create.latitude = Some(45.5);
        create.longitude = Some(-73.6);

        let event = handle.insert_event_of_interest_sync(&create).unwrap();
        assert_eq!(event.latitude, Some(45.5));
        assert_eq!(event.longitude, Some(-73.6));

        let found = handle.get_event_of_interest_sync(&event.id).unwrap();
        assert_eq!(found.latitude, Some(45.5));
        assert_eq!(found.longitude, Some(-73.6));
    }

    #[test]
    fn test_event_with_bbox() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let mut create = make_create_event("Area Event", 1000);
        create.bbox_north = Some(46.0);
        create.bbox_south = Some(45.0);
        create.bbox_east = Some(-73.0);
        create.bbox_west = Some(-74.0);

        let event = handle.insert_event_of_interest_sync(&create).unwrap();
        let found = handle.get_event_of_interest_sync(&event.id).unwrap();
        assert_eq!(found.bbox_north, Some(46.0));
        assert_eq!(found.bbox_south, Some(45.0));
        assert_eq!(found.bbox_east, Some(-73.0));
        assert_eq!(found.bbox_west, Some(-74.0));
    }

    #[test]
    fn test_event_with_time_range() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let mut create = make_create_event("Time Range Event", 1000);
        create.end_timestamp_ms = Some(5000);

        let event = handle.insert_event_of_interest_sync(&create).unwrap();
        assert_eq!(event.end_timestamp_ms, Some(5000));

        let found = handle.get_event_of_interest_sync(&event.id).unwrap();
        assert_eq!(found.timestamp_ms, 1000);
        assert_eq!(found.end_timestamp_ms, Some(5000));
    }

    #[test]
    fn test_event_with_metadata_and_linked_aircraft() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let mut create = make_create_event("Linked Event", 1000);
        create.metadata = Some(r#"{"confidence":0.95}"#.to_string());
        create.linked_hex_idents = Some("A1B2C3,D4E5F6".to_string());

        let event = handle.insert_event_of_interest_sync(&create).unwrap();
        assert_eq!(event.metadata.as_deref(), Some(r#"{"confidence":0.95}"#));
        assert_eq!(event.linked_hex_idents.as_deref(), Some("A1B2C3,D4E5F6"));

        let found = handle.get_event_of_interest_sync(&event.id).unwrap();
        assert_eq!(found.metadata, event.metadata);
        assert_eq!(found.linked_hex_idents, event.linked_hex_idents);
    }

    #[test]
    fn test_event_of_interest_stats_count() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.event_of_interest_count, 0);

        handle
            .insert_event_of_interest_sync(&make_create_event("E1", 1000))
            .unwrap();

        let stats = handle.get_stats_sync().unwrap();
        assert_eq!(stats.event_of_interest_count, 1);
    }

    // --- get_all_trajectories_arrow_sync tests ---

    #[test]
    fn test_get_all_trajectories_returns_all_flights() {
        use arrow::ipc::reader::StreamReader;

        let handle = StorageHandle::open(test_config()).unwrap();
        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("A1B2C3", Some(45.6), Some(-73.6), "2024/01/15 10:31:00.000"),
            sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:30:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        let bytes = handle.get_all_trajectories_arrow_sync(None, None).unwrap();
        assert!(!bytes.is_empty());

        let reader = StreamReader::try_new(std::io::Cursor::new(&bytes), None).unwrap();
        let schema = reader.schema();
        assert_eq!(schema.fields().len(), 12); // 11 + flight_id
        assert!(schema.field_with_name("flight_id").is_ok());

        let batches: Vec<_> = reader.collect::<Result<Vec<_>, _>>().unwrap();
        let total_rows: usize = batches.iter().map(|b| b.num_rows()).sum();
        assert_eq!(total_rows, 3); // 2 for A1B2C3 + 1 for D4E5F6
    }

    #[test]
    fn test_get_all_trajectories_empty_table() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let bytes = handle.get_all_trajectories_arrow_sync(None, None).unwrap();
        assert!(bytes.is_empty());
    }

    #[test]
    fn test_get_all_trajectories_matches_batch_query() {
        use arrow::array::{Array, StringArray};
        use arrow::ipc::reader::StreamReader;
        use arrow::record_batch::RecordBatch;

        let handle = StorageHandle::open(test_config()).unwrap();
        let positions = vec![
            sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
            sample_position("A1B2C3", Some(45.6), Some(-73.6), "2024/01/15 10:31:00.000"),
            sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:30:00.000"),
        ];
        handle.insert_batch_sync(&positions, "UTC").unwrap();

        // Get all trajectories
        let all_bytes = handle.get_all_trajectories_arrow_sync(None, None).unwrap();

        // Build equivalent batch query
        let queries = vec![
            (
                TrajectoryQuery {
                    hex_ident: "A1B2C3".to_string(),
                    start_ms: None,
                    end_ms: None,
                },
                "A1B2C3_0".to_string(),
            ),
            (
                TrajectoryQuery {
                    hex_ident: "D4E5F6".to_string(),
                    start_ms: None,
                    end_ms: None,
                },
                "D4E5F6_0".to_string(),
            ),
        ];
        let batch_bytes = handle.get_trajectories_batch_arrow_sync(&queries).unwrap();

        // Both should have same total rows
        let all_reader = StreamReader::try_new(std::io::Cursor::new(&all_bytes), None).unwrap();
        let batch_reader = StreamReader::try_new(std::io::Cursor::new(&batch_bytes), None).unwrap();

        let all_batches: Vec<RecordBatch> = all_reader.collect::<Result<Vec<_>, _>>().unwrap();
        let batch_batches: Vec<RecordBatch> = batch_reader.collect::<Result<Vec<_>, _>>().unwrap();

        let all_rows: usize = all_batches.iter().map(|b| b.num_rows()).sum();
        let batch_rows: usize = batch_batches.iter().map(|b| b.num_rows()).sum();
        assert_eq!(all_rows, batch_rows);

        // Verify flight_id column values in all-trajectories result
        let mut flight_ids: Vec<String> = Vec::new();
        for batch in &all_batches {
            let fid_col = batch
                .column_by_name("flight_id")
                .unwrap()
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap();
            for i in 0..fid_col.len() {
                flight_ids.push(fid_col.value(i).to_string());
            }
        }
        assert!(flight_ids.contains(&"A1B2C3_0".to_string()));
        assert!(flight_ids.contains(&"D4E5F6_0".to_string()));
    }

    // --- Scenario CRUD ---

    fn make_create_scenario(name: &str) -> CreateScenario {
        CreateScenario {
            name: name.to_string(),
            description: Some("a test scenario".to_string()),
            origin_lat: Some(45.5),
            origin_lng: Some(-73.6),
            tags: None,
        }
    }

    /// A minimal but realistic waypoints blob — the storage layer never parses
    /// it, so the test only needs it to survive the round-trip byte for byte.
    fn sample_waypoints_json() -> String {
        r#"[{"lat":45.5,"lng":-73.6,"alt_ft":1000,"speed_kts":80,"heading_deg":90,"phase":"cruise","t_offset_s":0,"leg_index":0}]"#
            .to_string()
    }

    fn make_create_track(scenario_id: &str, hex: &str) -> CreateScenarioTrack {
        CreateScenarioTrack {
            scenario_id: scenario_id.to_string(),
            hex_ident: hex.to_string(),
            callsign: format!("CS{hex}"),
            category: "helicopter".to_string(),
            start_offset_s: None,
            waypoints_json: sample_waypoints_json(),
            request_json: Some(r#"{"category":"helicopter"}"#.to_string()),
        }
    }

    #[test]
    fn test_insert_and_get_scenario() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let created = handle
            .insert_scenario_sync(&make_create_scenario("Approach Rush"))
            .unwrap();

        assert!(!created.id.is_empty());
        assert_eq!(created.name, "Approach Rush");
        assert_eq!(created.description, "a test scenario");
        assert_eq!(created.origin_lat, Some(45.5));
        assert_eq!(created.track_count, 0);
        assert_eq!(created.created_at_ms, created.updated_at_ms);

        let found = handle.get_scenario_sync(&created.id).unwrap();
        assert_eq!(found.scenario.id, created.id);
        assert!(found.tracks.is_empty());
    }

    #[test]
    fn test_create_scenario_defaults_description_to_empty() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let created = handle
            .insert_scenario_sync(&CreateScenario {
                name: "Bare".to_string(),
                ..Default::default()
            })
            .unwrap();

        assert_eq!(created.description, "");
        assert_eq!(created.origin_lat, None);
        assert_eq!(created.tags, None);
    }

    #[test]
    fn test_get_scenario_not_found() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let result = handle.get_scenario_sync("nope");
        assert!(result.is_err());
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("Scenario not found")
        );
    }

    #[test]
    fn test_list_scenarios_newest_updated_first() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let first = handle
            .insert_scenario_sync(&make_create_scenario("First"))
            .unwrap();
        let second = handle
            .insert_scenario_sync(&make_create_scenario("Second"))
            .unwrap();

        // Force a distinct updated_at_ms so the ordering is unambiguous even
        // when both inserts land in the same millisecond.
        handle
            .update_scenario_sync(&UpdateScenario {
                id: first.id.clone(),
                name: "First".to_string(),
                description: Some("touched".to_string()),
                origin_lat: None,
                origin_lng: None,
                tags: None,
            })
            .unwrap();

        let list = handle.list_scenarios_sync().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, first.id, "most recently updated comes first");
        assert_eq!(list[1].id, second.id);
    }

    #[test]
    fn test_list_scenarios_reports_track_count() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let empty = handle
            .insert_scenario_sync(&make_create_scenario("Empty"))
            .unwrap();
        let populated = handle
            .insert_scenario_sync(&make_create_scenario("Populated"))
            .unwrap();

        handle
            .insert_scenario_track_sync(&make_create_track(&populated.id, "AAA111"))
            .unwrap();
        handle
            .insert_scenario_track_sync(&make_create_track(&populated.id, "BBB222"))
            .unwrap();

        let list = handle.list_scenarios_sync().unwrap();
        let by_id = |id: &str| list.iter().find(|s| s.id == id).unwrap().track_count;

        assert_eq!(by_id(&empty.id), 0, "a scenario with no tracks still lists");
        assert_eq!(by_id(&populated.id), 2);
    }

    #[test]
    fn test_update_scenario() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let created = handle
            .insert_scenario_sync(&make_create_scenario("Before"))
            .unwrap();

        let updated = handle
            .update_scenario_sync(&UpdateScenario {
                id: created.id.clone(),
                name: "After".to_string(),
                description: Some("changed".to_string()),
                origin_lat: Some(1.0),
                origin_lng: Some(2.0),
                tags: Some("night,busy".to_string()),
            })
            .unwrap();

        assert_eq!(updated.name, "After");
        assert_eq!(updated.description, "changed");
        assert_eq!(updated.tags, Some("night,busy".to_string()));
        assert_eq!(
            updated.created_at_ms, created.created_at_ms,
            "created_at is preserved across updates"
        );
    }

    // Regression: `update_scenario_sync` used to overwrite every column, and
    // `description.unwrap_or_default()` turned an omitted description into "".
    // The rename path sends only `{ id, name }`, so renaming silently destroyed
    // the description, origin and tags. Omitted now means "leave it alone".
    #[test]
    fn test_update_scenario_rename_preserves_description_and_origin() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let created = handle
            .insert_scenario_sync(&make_create_scenario("Before"))
            .unwrap();

        // Exactly what the rename path sends: a name and nothing else.
        let renamed = handle
            .update_scenario_sync(&UpdateScenario {
                id: created.id.clone(),
                name: "After".to_string(),
                ..Default::default()
            })
            .unwrap();

        assert_eq!(renamed.name, "After");
        assert_eq!(
            renamed.description, "a test scenario",
            "renaming must not wipe the description"
        );
        assert_eq!(renamed.origin_lat, Some(45.5));
        assert_eq!(renamed.origin_lng, Some(-73.6));
    }

    #[test]
    fn test_update_scenario_preserves_tags_when_omitted() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let created = handle
            .insert_scenario_sync(&CreateScenario {
                name: "Tagged".to_string(),
                tags: Some("night,busy".to_string()),
                ..Default::default()
            })
            .unwrap();

        let renamed = handle
            .update_scenario_sync(&UpdateScenario {
                id: created.id.clone(),
                name: "Still tagged".to_string(),
                ..Default::default()
            })
            .unwrap();

        assert_eq!(renamed.tags, Some("night,busy".to_string()));
    }

    // The other half of the COALESCE contract: `None` preserves, but an
    // explicit empty string is a deliberate clear and must go through.
    #[test]
    fn test_update_scenario_empty_description_clears_it() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let created = handle
            .insert_scenario_sync(&make_create_scenario("Wordy"))
            .unwrap();
        assert_eq!(created.description, "a test scenario");

        let cleared = handle
            .update_scenario_sync(&UpdateScenario {
                id: created.id.clone(),
                name: "Wordy".to_string(),
                description: Some(String::new()),
                ..Default::default()
            })
            .unwrap();

        assert_eq!(cleared.description, "");
    }

    #[test]
    fn test_update_scenario_not_found() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let result = handle.update_scenario_sync(&UpdateScenario {
            id: "nope".to_string(),
            name: "X".to_string(),
            ..Default::default()
        });
        assert!(result.is_err());
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("Scenario not found")
        );
    }

    #[test]
    fn test_delete_scenario_also_deletes_its_tracks() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let doomed = handle
            .insert_scenario_sync(&make_create_scenario("Doomed"))
            .unwrap();
        let keeper = handle
            .insert_scenario_sync(&make_create_scenario("Keeper"))
            .unwrap();

        handle
            .insert_scenario_track_sync(&make_create_track(&doomed.id, "AAA111"))
            .unwrap();
        let survivor = handle
            .insert_scenario_track_sync(&make_create_track(&keeper.id, "BBB222"))
            .unwrap();

        handle.delete_scenario_sync(&doomed.id).unwrap();

        assert!(handle.get_scenario_sync(&doomed.id).is_err());

        // DuckDB has no reliable ON DELETE CASCADE here, so the tracks are
        // removed explicitly — and only the doomed scenario's.
        let remaining = handle.get_scenario_sync(&keeper.id).unwrap();
        assert_eq!(remaining.tracks.len(), 1);
        assert_eq!(remaining.tracks[0].id, survivor.id);
    }

    #[test]
    fn test_delete_scenario_not_found() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let result = handle.delete_scenario_sync("nope");
        assert!(result.is_err());
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("Scenario not found")
        );
    }

    #[test]
    fn test_insert_scenario_track_round_trips_fields() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let scenario = handle
            .insert_scenario_sync(&make_create_scenario("S"))
            .unwrap();

        let mut create = make_create_track(&scenario.id, "ABC123");
        create.start_offset_s = Some(90.0);
        let track = handle.insert_scenario_track_sync(&create).unwrap();

        assert_eq!(track.hex_ident, "ABC123");
        assert_eq!(track.callsign, "CSABC123");
        assert_eq!(track.category, "helicopter");
        assert_eq!(track.start_offset_s, 90.0);
        assert_eq!(track.waypoints_json, sample_waypoints_json());
        assert_eq!(
            track.request_json,
            Some(r#"{"category":"helicopter"}"#.to_string())
        );

        let fetched = handle.get_scenario_sync(&scenario.id).unwrap();
        assert_eq!(fetched.tracks.len(), 1);
        assert_eq!(
            fetched.tracks[0].waypoints_json,
            sample_waypoints_json(),
            "waypoints survive the round-trip verbatim"
        );
    }

    #[test]
    fn test_scenario_track_start_offset_defaults_to_zero() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let scenario = handle
            .insert_scenario_sync(&make_create_scenario("S"))
            .unwrap();

        let track = handle
            .insert_scenario_track_sync(&make_create_track(&scenario.id, "ABC123"))
            .unwrap();

        assert_eq!(track.start_offset_s, 0.0);
    }

    #[test]
    fn test_scenario_track_request_json_may_be_null() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let scenario = handle
            .insert_scenario_sync(&make_create_scenario("S"))
            .unwrap();

        let mut create = make_create_track(&scenario.id, "ABC123");
        create.request_json = None;
        let track = handle.insert_scenario_track_sync(&create).unwrap();

        assert_eq!(
            track.request_json, None,
            "hand-authored tracks have no request"
        );

        let fetched = handle.get_scenario_sync(&scenario.id).unwrap();
        assert_eq!(fetched.tracks[0].request_json, None);
    }

    #[test]
    fn test_scenario_track_ordinal_auto_increments() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let scenario = handle
            .insert_scenario_sync(&make_create_scenario("S"))
            .unwrap();

        let a = handle
            .insert_scenario_track_sync(&make_create_track(&scenario.id, "AAA111"))
            .unwrap();
        let b = handle
            .insert_scenario_track_sync(&make_create_track(&scenario.id, "BBB222"))
            .unwrap();
        let c = handle
            .insert_scenario_track_sync(&make_create_track(&scenario.id, "CCC333"))
            .unwrap();

        assert_eq!((a.ordinal, b.ordinal, c.ordinal), (0, 1, 2));

        let fetched = handle.get_scenario_sync(&scenario.id).unwrap();
        let hexes: Vec<_> = fetched
            .tracks
            .iter()
            .map(|t| t.hex_ident.as_str())
            .collect();
        assert_eq!(hexes, vec!["AAA111", "BBB222", "CCC333"]);
    }

    #[test]
    fn test_scenario_track_ordinals_are_per_scenario() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let one = handle
            .insert_scenario_sync(&make_create_scenario("A"))
            .unwrap();
        let two = handle
            .insert_scenario_sync(&make_create_scenario("B"))
            .unwrap();

        handle
            .insert_scenario_track_sync(&make_create_track(&one.id, "AAA111"))
            .unwrap();
        let first_of_two = handle
            .insert_scenario_track_sync(&make_create_track(&two.id, "BBB222"))
            .unwrap();

        assert_eq!(
            first_of_two.ordinal, 0,
            "a new scenario's first track starts at 0 regardless of other scenarios"
        );
    }

    #[test]
    fn test_update_scenario_track() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let scenario = handle
            .insert_scenario_sync(&make_create_scenario("S"))
            .unwrap();
        let track = handle
            .insert_scenario_track_sync(&make_create_track(&scenario.id, "ABC123"))
            .unwrap();

        let updated = handle
            .update_scenario_track_sync(&UpdateScenarioTrack {
                id: track.id.clone(),
                callsign: Some("RENAMED".to_string()),
                start_offset_s: Some(45.5),
                ordinal: None,
            })
            .unwrap();

        assert_eq!(updated.callsign, "RENAMED");
        assert_eq!(updated.start_offset_s, 45.5);
        assert_eq!(
            updated.ordinal, track.ordinal,
            "omitted fields are untouched"
        );
        assert_eq!(
            updated.waypoints_json, track.waypoints_json,
            "waypoints are never edited in place"
        );
    }

    #[test]
    fn test_update_scenario_track_not_found() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let result = handle.update_scenario_track_sync(&UpdateScenarioTrack {
            id: "nope".to_string(),
            ..Default::default()
        });
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("Track not found"));
    }

    #[test]
    fn test_delete_scenario_track() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let scenario = handle
            .insert_scenario_sync(&make_create_scenario("S"))
            .unwrap();
        let a = handle
            .insert_scenario_track_sync(&make_create_track(&scenario.id, "AAA111"))
            .unwrap();
        handle
            .insert_scenario_track_sync(&make_create_track(&scenario.id, "BBB222"))
            .unwrap();

        handle.delete_scenario_track_sync(&a.id).unwrap();

        let fetched = handle.get_scenario_sync(&scenario.id).unwrap();
        assert_eq!(fetched.tracks.len(), 1);
        assert_eq!(fetched.tracks[0].hex_ident, "BBB222");
    }

    #[test]
    fn test_delete_scenario_track_not_found() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let result = handle.delete_scenario_track_sync("nope");
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("Track not found"));
    }

    #[test]
    fn test_reorder_scenario_tracks() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let scenario = handle
            .insert_scenario_sync(&make_create_scenario("S"))
            .unwrap();
        let a = handle
            .insert_scenario_track_sync(&make_create_track(&scenario.id, "AAA111"))
            .unwrap();
        let b = handle
            .insert_scenario_track_sync(&make_create_track(&scenario.id, "BBB222"))
            .unwrap();
        let c = handle
            .insert_scenario_track_sync(&make_create_track(&scenario.id, "CCC333"))
            .unwrap();

        handle
            .reorder_scenario_tracks_sync(&scenario.id, &[c.id.clone(), a.id.clone(), b.id.clone()])
            .unwrap();

        let fetched = handle.get_scenario_sync(&scenario.id).unwrap();
        let hexes: Vec<_> = fetched
            .tracks
            .iter()
            .map(|t| t.hex_ident.as_str())
            .collect();
        assert_eq!(hexes, vec!["CCC333", "AAA111", "BBB222"]);
        assert_eq!(
            fetched.tracks.iter().map(|t| t.ordinal).collect::<Vec<_>>(),
            vec![0, 1, 2],
            "ordinals are renumbered densely from zero"
        );
    }

    #[test]
    fn test_track_mutation_bumps_scenario_updated_at() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let scenario = handle
            .insert_scenario_sync(&make_create_scenario("S"))
            .unwrap();

        handle
            .insert_scenario_track_sync(&make_create_track(&scenario.id, "AAA111"))
            .unwrap();

        let after = handle.get_scenario_sync(&scenario.id).unwrap().scenario;
        assert!(
            after.updated_at_ms >= scenario.updated_at_ms,
            "adding a track counts as activity on the scenario"
        );
    }

    #[tokio::test]
    async fn test_async_scenario_round_trip() {
        let handle = StorageHandle::open(test_config()).unwrap();

        let scenario = handle
            .insert_scenario(make_create_scenario("Async"))
            .await
            .unwrap();
        handle
            .insert_scenario_track(make_create_track(&scenario.id, "AAA111"))
            .await
            .unwrap();

        let list = handle.list_scenarios().await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].track_count, 1);

        let fetched = handle.get_scenario(scenario.id.clone()).await.unwrap();
        assert_eq!(fetched.tracks.len(), 1);

        handle.delete_scenario(scenario.id.clone()).await.unwrap();
        assert!(handle.list_scenarios().await.unwrap().is_empty());
    }

    // ---- Quack sharing ----------------------------------------------------
    //
    // The `quack` extension is not statically linked into the bundled DuckDB
    // build; it is fetched from extensions.duckdb.org on first use. Rather
    // than skip when that is impossible (a silent skip hides breakage), each
    // test below asserts the *degradation* contract instead when the
    // extension cannot be loaded. Both branches assert something real.
    fn quack_available() -> bool {
        let probe = Connection::open_in_memory().expect("probe conn");
        crate::share::load_extension(&probe).is_ok()
    }

    fn share_config_on(port: u16) -> StorageConfig {
        StorageConfig {
            share: Some(ShareConfig {
                uri: format!("quack:localhost:{port}"),
                ..ShareConfig::default()
            }),
            ..test_config()
        }
    }

    #[test]
    fn test_should_warn_at_throttles_after_the_first() {
        // The first one always speaks up — a single bad timestamp in an
        // otherwise healthy feed must not be swallowed.
        assert!(should_warn_at(1));
        // Then it goes quiet, because a malformed source repeats every message.
        for n in [2, 3, 17, 999, 1001, 1999] {
            assert!(!should_warn_at(n), "{n} should be throttled");
        }
        // Periodic reminders so a persistent problem stays visible.
        for n in [1000, 2000, 10_000] {
            assert!(should_warn_at(n), "{n} should warn");
        }
    }

    #[test]
    fn test_unparseable_timestamp_falls_back_to_now_not_zero() {
        // The fallback is deliberate (one bad line must not stop ingestion),
        // so pin it: a comma instead of a space is the realistic typo, and it
        // must yield a plausible "now", never 0 or a panic.
        let before = chrono::Utc::now().timestamp_millis();
        let ms = parse_timestamp_to_ms("2024/01/15,10:00:00.000", "UTC");
        let after = chrono::Utc::now().timestamp_millis();
        assert!(
            ms >= before && ms <= after,
            "expected a current timestamp, got {ms}"
        );

        // ...and the space form parses to the real instant instead.
        assert_eq!(
            parse_timestamp_to_ms("2024/01/15 10:00:00.000", "UTC"),
            1_705_312_800_000
        );
    }

    #[test]
    fn a_remote_client_edits_the_daemon_s_receiver_history_over_quack() {
        // The path the `receiver` CLI takes while the recorder holds the file
        // lock, and the desktop editor in remote mode: the local names are
        // read-only views, so writes must name the attached catalog.
        use crate::receiver_history::{
            ChangeStamp, LocationChange, LocationOrigin, ReceiverPosition,
        };
        use crate::types::RemoteConfig;

        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let daemon = StorageHandle::open(share_config_on(port)).unwrap();
        let Ok(info) = daemon.start_sharing_sync() else {
            assert!(!quack_available(), "sharing failed with quack available");
            return;
        };
        let client = StorageHandle::open(StorageConfig {
            remote: Some(RemoteConfig {
                uri: format!("quack:localhost:{port}"),
                token: Some(info.token),
                disable_ssl: None,
            }),
            ..test_config()
        })
        .expect("attach to the daemon");

        let stamp = ChangeStamp {
            origin: LocationOrigin::Desktop,
            recorded_at_ms: 9_000,
            note: None,
        };
        for (lat, at_ms) in [(46.7, 1_000), (47.2, 5_000)] {
            client
                .apply_receiver_change_sync(
                    "pi-a",
                    &LocationChange::Observe {
                        position: ReceiverPosition::new(lat, -2.3, None),
                        at_ms,
                    },
                    &stamp,
                )
                .expect("remote write");
        }

        let seen_by_daemon = daemon.receiver_locations_sync("pi-a").unwrap();
        assert_eq!(seen_by_daemon.len(), 2);
        assert_eq!(seen_by_daemon[0].valid_to_ms, Some(5_000));
        assert_eq!(
            client.receiver_locations_sync("pi-a").unwrap(),
            seen_by_daemon
        );
        assert_eq!(daemon.list_receivers_sync().unwrap()[0].source_id, "pi-a");

        // DuckDB 2.0.1 / quack: a server that ran `quack_query_by_name` for a
        // client keeps that client's session, and `quack_stop` does not free
        // it. Destroying the daemon's instance then trips the debug-build
        // assertion `allocation_count == 0` (allocator.cpp) and aborts the
        // whole test binary; release builds only leak at shutdown. Passed on
        // 1.5.5. Close the client, and never destroy the daemon here, until
        // upstream frees server sessions on shutdown. Remove the `forget` to
        // check whether a newer DuckDB has fixed it.
        drop(client);
        std::mem::forget(daemon);
    }

    #[test]
    fn a_remote_client_previews_a_range_over_quack() {
        // The DB History Browse step in remote mode: every table it counts is
        // a view over the attached catalog, so a statement scanning two of
        // them would fail with "Multiple streaming scans". Pins the
        // one-table-per-statement rule in `range_preview.rs`.
        use crate::types::RemoteConfig;

        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let daemon = StorageHandle::open(share_config_on(port)).unwrap();
        daemon
            .insert_batch_sync(
                &[
                    sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
                    sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:31:00.000"),
                ],
                "UTC",
            )
            .unwrap();
        let Ok(info) = daemon.start_sharing_sync() else {
            assert!(!quack_available(), "sharing failed with quack available");
            return;
        };
        let client = StorageHandle::open(StorageConfig {
            remote: Some(RemoteConfig {
                uri: format!("quack:localhost:{port}"),
                token: Some(info.token),
                disable_ssl: None,
            }),
            ..test_config()
        })
        .expect("attach to the daemon");

        let start = parse_timestamp_to_ms("2024/01/15 10:00:00.000", "UTC");
        let end = parse_timestamp_to_ms("2024/01/15 11:00:00.000", "UTC");
        let preview = client.get_range_preview_sync(start, end);
        let local = daemon.get_range_preview_sync(start, end);
        // Close the client before the daemon (see the test below).
        drop(client);
        let preview = preview.expect("preview over Quack");
        assert_eq!(preview, local.unwrap());
        assert_eq!(preview.position_count, 2);
        assert_eq!(preview.flight_count, 2);
        assert_eq!(preview.aircraft_count, 2);
    }

    #[test]
    fn detection_range_quotes_the_receiver_id_it_writes_into_the_sql() {
        // The values are written in, not bound (they would not reach a
        // pushed-down remote query). A quote in an id must stay data.
        let handle = StorageHandle::open(test_config()).unwrap();
        handle
            .insert_batch_sync(
                &[sample_position(
                    "A1B2C3",
                    Some(45.5),
                    Some(-73.5),
                    "2024/01/15 10:30:00.000",
                )],
                "UTC",
            )
            .unwrap();
        let sectors = handle
            .get_detection_range_sync(DetectionRangeQuery {
                source_id: Some("x' OR TRUE OR '".to_string()),
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .expect("a quoted id is just an id no receiver has");
        assert_eq!(sectors.iter().map(|s| s.position_count).sum::<u64>(), 0);
    }

    #[test]
    fn detection_range_refuses_a_non_finite_fallback_position() {
        let handle = StorageHandle::open(test_config()).unwrap();
        let err = handle
            .get_detection_range_sync(DetectionRangeQuery {
                source_id: None,
                receiver_lat: Some(f64::NAN),
                receiver_lon: Some(-73.0),
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .unwrap_err();
        assert!(err.to_string().contains("finite"), "{err}");
    }

    #[test]
    fn a_remote_client_gets_detection_range_and_heatmap_over_quack() {
        // Both statements read several observed tables (positions with
        // receiver_locations and flights; positions with raw_messages and
        // flights). Through the local views that fails with "Multiple
        // streaming scans", and the panel showed both charts empty in remote
        // mode. They must name the attached catalog so the server runs them.
        use crate::types::RemoteConfig;

        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let daemon = StorageHandle::open(share_config_on(port)).unwrap();
        daemon
            .insert_batch_sync(
                &[
                    sample_position("A1B2C3", Some(45.5), Some(-73.5), "2024/01/15 10:30:00.000"),
                    sample_position(
                        "A1B2C3",
                        Some(45.51),
                        Some(-73.49),
                        "2024/01/15 10:30:10.000",
                    ),
                    sample_position("D4E5F6", Some(46.0), Some(-74.0), "2024/01/15 10:31:00.000"),
                ],
                "UTC",
            )
            .unwrap();
        let Ok(info) = daemon.start_sharing_sync() else {
            assert!(!quack_available(), "sharing failed with quack available");
            return;
        };
        let client = StorageHandle::open(StorageConfig {
            remote: Some(RemoteConfig {
                uri: format!("quack:localhost:{port}"),
                token: Some(info.token),
                disable_ssl: None,
            }),
            ..test_config()
        })
        .expect("attach to the daemon");

        let start = parse_timestamp_to_ms("2024/01/15 10:00:00.000", "UTC");
        let end = parse_timestamp_to_ms("2024/01/15 11:00:00.000", "UTC");
        let range = |h: &StorageHandle| {
            h.get_detection_range_sync(DetectionRangeQuery {
                source_id: Some("test".to_string()),
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                start_ms: Some(start),
                end_ms: Some(end),
                band_width_nm: Some(10.0),
            })
        };
        let heatmap = |h: &StorageHandle| {
            h.get_hourly_heatmap_sync(HourlyHeatmapQuery {
                start_ms: start,
                end_ms: end,
            })
        };
        let (remote_range, remote_heatmap) = (range(&client), heatmap(&client));
        // Close the client before the daemon.
        drop(client);
        let remote_range = remote_range.expect("detection range over Quack");
        let remote_heatmap = remote_heatmap.expect("heatmap over Quack");
        assert_eq!(
            serde_json::to_value(&remote_range).unwrap(),
            serde_json::to_value(range(&daemon).unwrap()).unwrap()
        );
        assert_eq!(
            serde_json::to_value(&remote_heatmap).unwrap(),
            serde_json::to_value(heatmap(&daemon).unwrap()).unwrap()
        );
        assert_eq!(
            remote_range.iter().map(|s| s.position_count).sum::<u64>(),
            3
        );
        assert_eq!(
            remote_heatmap.iter().map(|c| c.message_count).sum::<u64>(),
            3
        );
    }

    #[test]
    fn closing_a_shared_database_lets_attached_clients_close() {
        // A sharing database closed with a client still attached (daemon
        // shutdown, release, swap, mode change) must stop its Quack server
        // first. Otherwise the client cannot detach: on DuckDB 1.5.5 closing
        // it aborted the process, on 2.0.1 it blocks forever. Measured with
        // examples/quack_shutdown_probe.rs.
        use crate::types::RemoteConfig;
        use std::sync::mpsc;
        use std::time::Duration;

        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let daemon = StorageHandle::open(share_config_on(port)).unwrap();
        let Ok(info) = daemon.start_sharing_sync() else {
            assert!(!quack_available(), "sharing failed with quack available");
            return;
        };
        let client = StorageHandle::open(StorageConfig {
            remote: Some(RemoteConfig {
                uri: format!("quack:localhost:{port}"),
                token: Some(info.token),
                disable_ssl: None,
            }),
            ..test_config()
        })
        .expect("attach to the daemon");

        drop(daemon);

        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            drop(client);
            let _ = tx.send(());
        });
        rx.recv_timeout(Duration::from_secs(10))
            .expect("the client closes once the daemon is gone");
    }

    #[test]
    fn test_sharing_is_off_by_default() {
        let handle = StorageHandle::open(test_config()).unwrap();
        assert_eq!(handle.sharing_status_sync().unwrap(), ShareStatus::Off);
    }

    #[test]
    fn test_start_sharing_reports_unavailable_when_extension_missing() {
        if quack_available() {
            return; // covered by the activation test instead
        }
        let handle = StorageHandle::open(test_config()).unwrap();
        assert!(handle.start_sharing_sync().is_err());
        // The contract that matters: storage still works, and the reason is kept.
        assert!(matches!(
            handle.sharing_status_sync().unwrap(),
            ShareStatus::Unavailable { .. }
        ));
        assert!(handle.get_stats_sync().is_ok());
    }

    fn current_setting(conn: &Connection, name: &str) -> String {
        conn.query_row(
            &format!("SELECT current_setting('{name}')::VARCHAR"),
            [],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[test]
    fn a_query_older_than_the_share_limit_is_cancelled_by_the_server() {
        // A client that dies leaves its query running on the server
        // (measured: hours; examples/workbook_kill_probe.rs). The server
        // cancels anything that ran longer than max_query_seconds.
        use std::sync::mpsc;
        use std::time::Duration;

        if !quack_available() {
            return;
        }
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let mut cfg = share_config_on(port);
        if let Some(share) = cfg.share.as_mut() {
            share.limits.max_query_seconds = Some(1);
        }
        let handle = StorageHandle::open(cfg).unwrap();
        handle
            .inner
            .lock()
            .unwrap()
            .conn
            .execute_batch("CREATE TABLE big AS SELECT i FROM range(3000) r(i)")
            .unwrap();
        let info = handle.start_sharing_sync().unwrap();

        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let client = Connection::open_in_memory().unwrap();
            crate::share::load_extension(&client).unwrap();
            client
                .execute_batch(&crate::share::attach_sql(
                    &crate::types::RemoteConfig {
                        uri: info.listen_uri.clone(),
                        token: Some(info.token.clone()),
                        disable_ssl: None,
                    },
                    "edge",
                ))
                .unwrap();
            let outcome = client.query_row(
                "SELECT count(*) FROM edge.big a, edge.big b, edge.big c \
                 WHERE hash(a.i * 7 + b.i, c.i) = 42",
                [],
                |r| r.get::<_, i64>(0),
            );
            let _ = tx.send(outcome.map_err(|e| e.to_string()));
        });
        let outcome = rx
            .recv_timeout(Duration::from_secs(30))
            .expect("the server never cancelled the query");
        let error = outcome.expect_err("the query cannot have finished");
        assert!(error.contains("cancelled"), "{error}");
        drop(handle);
    }

    #[test]
    fn share_limits_are_in_force_once_the_database_is_shared() {
        if !quack_available() {
            return;
        }
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let mut cfg = share_config_on(port);
        if let Some(share) = cfg.share.as_mut() {
            share.limits = crate::types::ShareLimits {
                memory_limit: Some("384MB".into()),
                max_connections: Some(64),
                stream_buffer_bytes: Some(33_554_432),
                max_query_seconds: None,
            };
        }
        let handle = StorageHandle::open(cfg).unwrap();
        handle.start_sharing_sync().unwrap();

        // DuckDB renders 384MB as "366.2 MiB": compare with its own rendering.
        let reference = Connection::open_in_memory().unwrap();
        reference
            .execute_batch("SET memory_limit = '384MB'")
            .unwrap();
        let storage = handle.inner.lock().unwrap();
        assert_eq!(
            current_setting(&storage.conn, "memory_limit"),
            current_setting(&reference, "memory_limit")
        );
        assert_eq!(
            current_setting(&storage.conn, "quack_server_max_connections"),
            "64"
        );
        assert_eq!(
            current_setting(&storage.conn, "quack_server_stream_buffer_bytes"),
            "33554432"
        );
    }

    #[test]
    fn an_invalid_share_limit_leaves_the_database_unshared_but_working() {
        // Like a short token: the recorder records, says why in a WARN, and
        // serves nothing rather than serving without the limit asked for.
        if !quack_available() {
            return;
        }
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let mut cfg = share_config_on(port);
        if let Some(share) = cfg.share.as_mut() {
            share.limits.memory_limit = Some("lots".into());
        }
        let handle = StorageHandle::open(cfg).unwrap();
        let err = handle.start_sharing_sync().unwrap_err().to_string();
        assert!(err.contains("Memory"), "unexpected error: {err}");
        assert!(matches!(
            handle.sharing_status_sync().unwrap(),
            ShareStatus::Unavailable { .. }
        ));
        assert!(handle.get_stats_sync().is_ok(), "storage must keep working");
    }

    #[test]
    fn test_start_sharing_activates_and_is_idempotent() {
        if !quack_available() {
            return;
        }
        let handle = StorageHandle::open(share_config_on(19801)).unwrap();
        let first = handle.start_sharing_sync().unwrap();
        assert!(!first.token.is_empty(), "a token must be issued");
        assert!(first.listen_url.starts_with("http://"));

        // Starting again must not spin up a second server.
        let second = handle.start_sharing_sync().unwrap();
        assert_eq!(first, second);
        assert_eq!(
            handle.sharing_status_sync().unwrap(),
            ShareStatus::Active(first)
        );
        handle.stop_sharing_sync().unwrap();
    }

    #[test]
    fn a_share_token_under_four_characters_leaves_the_database_unshared() {
        // DuckDB 2.0.1's Quack server rejects tokens shorter than 4 characters
        // (1.5.5 accepted them). A recorder configured that way still records
        // but serves nothing, and only says so in a WARN line. Pinned so a
        // DuckDB that changes the rule is noticed; DEPLOYMENT.md documents it.
        if !quack_available() {
            return;
        }
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let mut cfg = share_config_on(port);
        if let Some(share) = cfg.share.as_mut() {
            share.token = Some("abc".to_string());
        }
        let handle = StorageHandle::open(cfg).unwrap();

        let err = handle.start_sharing_sync().unwrap_err().to_string();
        assert!(
            err.contains("at least 4 characters"),
            "unexpected error: {err}"
        );
        assert!(matches!(
            handle.sharing_status_sync().unwrap(),
            ShareStatus::Unavailable { .. }
        ));
        assert!(handle.get_stats_sync().is_ok(), "storage must keep working");
    }

    #[test]
    fn test_stop_sharing_returns_to_off_and_is_a_noop_when_off() {
        if !quack_available() {
            return;
        }
        let handle = StorageHandle::open(share_config_on(19802)).unwrap();
        // No-op before anything is started.
        handle.stop_sharing_sync().unwrap();
        assert_eq!(handle.sharing_status_sync().unwrap(), ShareStatus::Off);

        handle.start_sharing_sync().unwrap();
        handle.stop_sharing_sync().unwrap();
        assert_eq!(handle.sharing_status_sync().unwrap(), ShareStatus::Off);
    }

    #[test]
    fn test_auto_start_shares_when_storage_opens() {
        if !quack_available() {
            return;
        }
        let mut config = share_config_on(19803);
        config.share.as_mut().unwrap().auto_start = true;
        let handle = StorageHandle::open(config).unwrap();
        assert!(matches!(
            handle.sharing_status_sync().unwrap(),
            ShareStatus::Active(_)
        ));
        handle.stop_sharing_sync().unwrap();
    }

    #[test]
    fn test_shared_database_is_readable_by_another_client() {
        if !quack_available() {
            return;
        }
        let handle = StorageHandle::open(share_config_on(19804)).unwrap();
        handle
            .insert_batch_sync(
                &[
                    sample_position("ABC123", Some(48.85), Some(2.35), "2026/08/25 12:00:00.000"),
                    sample_position("DEF456", Some(48.86), Some(2.36), "2026/08/25 12:00:01.000"),
                ],
                "UTC",
            )
            .unwrap();

        let info = handle.start_sharing_sync().unwrap();

        // A wholly separate connection, as an external tool would be.
        let client = Connection::open_in_memory().unwrap();
        crate::share::load_extension(&client).unwrap();
        client
            .execute_batch(&format!(
                "ATTACH '{}' AS adsb (TOKEN '{}')",
                info.listen_uri, info.token
            ))
            .unwrap();

        let count: i64 = client
            .query_row("SELECT count(*) FROM adsb.positions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2, "external client must see the live rows");

        handle.stop_sharing_sync().unwrap();
    }

    #[test]
    fn test_wrong_token_is_rejected() {
        if !quack_available() {
            return;
        }
        let handle = StorageHandle::open(share_config_on(19805)).unwrap();
        let info = handle.start_sharing_sync().unwrap();

        let client = Connection::open_in_memory().unwrap();
        crate::share::load_extension(&client).unwrap();
        let attached = client.execute_batch(&format!(
            "ATTACH '{}' AS adsb (TOKEN 'not-the-token')",
            info.listen_uri
        ));
        assert!(attached.is_err(), "a bad token must not be admitted");

        handle.stop_sharing_sync().unwrap();
    }

    #[test]
    fn test_share_status_serializes_with_a_state_tag() {
        let off = serde_json::to_value(ShareStatus::Off).unwrap();
        assert_eq!(off, serde_json::json!({ "state": "off" }));

        let unavailable = serde_json::to_value(ShareStatus::Unavailable {
            reason: "offline".to_string(),
        })
        .unwrap();
        assert_eq!(
            unavailable,
            serde_json::json!({ "state": "unavailable", "reason": "offline" })
        );

        let active = serde_json::to_value(ShareStatus::Active(ShareInfo {
            listen_uri: "quack:localhost:9494".to_string(),
            listen_url: "http://localhost:9494".to_string(),
            token: "TOK".to_string(),
        }))
        .unwrap();
        assert_eq!(
            active,
            serde_json::json!({
                "state": "active",
                "listen_uri": "quack:localhost:9494",
                "listen_url": "http://localhost:9494",
                "token": "TOK"
            })
        );
    }
}
