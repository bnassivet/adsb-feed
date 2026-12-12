//! Domain types for the ADS-B data engine.

use serde::{Deserialize, Serialize};

/// Row returned from DuckDB historical queries.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PositionRecord {
    pub hex_ident: String,
    pub callsign: Option<String>,
    pub latitude: f64,
    pub longitude: f64,
    pub altitude: Option<f64>,
    pub ground_speed: Option<f64>,
    pub track: Option<f64>,
    pub vertical_rate: Option<f64>,
    pub squawk: Option<String>,
    pub is_on_ground: Option<bool>,
    pub timestamp_ms: i64,
}

/// Bounding box + time window query parameters.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BboxQuery {
    pub north: f64,
    pub south: f64,
    pub east: f64,
    pub west: f64,
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    pub limit: usize,
}

/// Single-aircraft trajectory query.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrajectoryQuery {
    pub hex_ident: String,
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
}

/// Summary of a single aircraft within a time window.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AircraftSummary {
    pub hex_ident: String,
    pub callsign: Option<String>,
    pub position_count: u64,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
    pub min_altitude: Option<f64>,
    pub max_altitude: Option<f64>,
}

/// Storage statistics.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageStats {
    pub row_count: u64,
    pub db_size_bytes: u64,
    pub oldest_timestamp_ms: Option<i64>,
    pub newest_timestamp_ms: Option<i64>,
    pub raw_message_count: u64,
    pub raw_db_size_bytes: u64,
    pub flight_count: u64,
    pub flight_size_bytes: u64,
    pub status_event_count: u64,
    pub event_of_interest_count: u64,
    /// Stored weather snapshots. No size estimate accompanies it: the existing
    /// ones are heuristics, and a seventh invented number helps nobody.
    pub weather_snapshot_count: u64,
    /// Stored OpenSky state vectors (`opensky_states`): what OpenSky reported,
    /// never part of `row_count`. Defaulted so an older daemon's stats still parse.
    #[serde(default)]
    pub opensky_state_count: u64,
    /// Stored OpenSky flights fetched from `/tracks` (`opensky_tracks`).
    #[serde(default)]
    pub opensky_track_count: u64,
}

/// A single raw SBS-1 message stored for audit/replay purposes.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RawSbsRecord {
    pub hex_ident: String,
    pub msg_type: String,
    pub transmission_type: Option<u8>,
    pub timestamp: String,
    pub timestamp_ms: i64,
    pub raw_message: String,
    pub source_id: String,
}

/// Query parameters for raw message retrieval.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RawMessageQuery {
    pub hex_ident: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

/// One stored weather snapshot: metadata plus the payload exactly as received.
///
/// The payload is the raw JSON the weather service published, kept verbatim so
/// a replay is byte-identical — no serde round-trip is allowed to reorder or
/// reformat it. Everything above it is metadata lifted out of that payload so
/// it can be filtered on in SQL without parsing 16 KB of grid per row.
/// One OpenSky state vector as stored in `opensky_states`: OpenSky's view of
/// an aircraft, kept apart from the receiver's own `positions`. Identity is
/// `(icao24, time_position_s)`: OpenSky repeats a frozen position across polls.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OpenSkyStateRow {
    /// Lowercase hex, as OpenSky sends it.
    pub icao24: String,
    /// When the position was measured, epoch seconds.
    pub time_position_s: i64,
    /// When the poll that carried it finished, epoch ms.
    pub fetched_ms: i64,
    /// OpenSky's timestamp for the poll, epoch seconds.
    pub data_time_s: i64,
    pub callsign: Option<String>,
    pub latitude: f64,
    pub longitude: f64,
    pub altitude_ft: Option<f64>,
    pub ground_speed_kt: Option<f64>,
    pub track_deg: Option<f64>,
    pub vertical_rate_fpm: Option<f64>,
    pub on_ground: Option<bool>,
    /// Why it was polled: `icao24` and/or `area:<id>`, comma-separated.
    pub matched: String,
}

/// One OpenSky flight as stored in `opensky_tracks`, keyed by
/// `(icao24, start_time_s)`. `path_json` is OpenSky's waypoint list, verbatim.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OpenSkyTrackRecord {
    pub icao24: String,
    pub callsign: Option<String>,
    pub start_time_s: i64,
    pub end_time_s: i64,
    /// When OpenSky answered, epoch ms. A flight fetched mid-flight ends at
    /// that moment and is not yet complete.
    pub fetched_ms: i64,
    pub waypoint_count: i32,
    pub path_json: String,
}

/// One AIS position report as stored in `ais_positions`: a ship heard by a
/// receiver's AIS antenna. Kept apart from the aircraft `positions`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisPositionRow {
    /// When the recorder received it, epoch ms. AIS reports carry only the
    /// UTC second, so reception time is the timestamp.
    pub timestamp_ms: i64,
    /// The receiver whose topic it came on; `None` on the shared topic of a
    /// recorder with no id of its own.
    pub receiver_id: Option<String>,
    pub mmsi: i64,
    /// `A` or `B`; `None` for a long-range report (type 27).
    pub vessel_class: Option<String>,
    pub msg_type: i32,
    pub latitude: f64,
    pub longitude: f64,
    pub sog_kn: Option<f64>,
    pub cog_deg: Option<f64>,
    pub heading_deg: Option<i32>,
    /// Class A only: 0 under way, 1 at anchor, 5 moored...
    pub nav_status: Option<i32>,
    pub rot_deg_min: Option<f64>,
    /// SAR aircraft only (type 9, class `SAR`): metres above sea level.
    pub altitude_m: Option<i32>,
}

impl AisPositionRow {
    /// A storable row, or `None` when the report has no position.
    pub fn from_report(
        p: &crate::ais_parser::AisPosition,
        timestamp_ms: i64,
        receiver_id: Option<&str>,
    ) -> Option<Self> {
        Some(Self {
            timestamp_ms,
            receiver_id: receiver_id.map(str::to_string),
            mmsi: i64::from(p.mmsi),
            vessel_class: p.class.map(|c| c.as_str().to_string()),
            msg_type: i32::from(p.msg_type),
            latitude: p.latitude?,
            longitude: p.longitude?,
            sog_kn: p.sog_kn,
            cog_deg: p.cog_deg,
            heading_deg: p.heading_deg.map(i32::from),
            nav_status: p.nav_status.map(i32::from),
            rot_deg_min: p.rot_deg_min,
            altitude_m: None,
        })
    }

    /// A SAR aircraft's report (type 9), stored beside the ships with class
    /// `SAR` so the Analysis AIS tab draws its track like any other.
    pub fn from_sar(
        s: &crate::ais_parser::AisSarAircraft,
        timestamp_ms: i64,
        receiver_id: Option<&str>,
    ) -> Option<Self> {
        Some(Self {
            timestamp_ms,
            receiver_id: receiver_id.map(str::to_string),
            mmsi: i64::from(s.mmsi),
            vessel_class: Some(SAR_CLASS.to_string()),
            msg_type: 9,
            latitude: s.latitude?,
            longitude: s.longitude?,
            sog_kn: s.sog_kn,
            cog_deg: s.cog_deg,
            heading_deg: None,
            nav_status: None,
            rot_deg_min: None,
            altitude_m: s.altitude_m.map(i32::from),
        })
    }
}

/// `vessel_class` of a search and rescue aircraft (type 9).
pub const SAR_CLASS: &str = "SAR";

/// What is known about one vessel, `ais_vessels`, keyed by MMSI. Static
/// fields come from types 5, 19 and 24 and are merged: a type 24 part A
/// (name) must not erase what part B (call sign) said.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AisVesselRow {
    pub mmsi: i64,
    pub vessel_class: Option<String>,
    pub name: Option<String>,
    pub callsign: Option<String>,
    pub imo: Option<i64>,
    pub ship_type: Option<i32>,
    pub length_m: Option<i32>,
    pub beam_m: Option<i32>,
    pub draught_m: Option<f64>,
    pub destination: Option<String>,
    /// `MM-DD HH:MM` UTC, as sent.
    pub eta: Option<String>,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
}

impl AisVesselRow {
    pub fn from_static(s: &crate::ais_parser::AisStatic, timestamp_ms: i64) -> Self {
        Self {
            mmsi: i64::from(s.mmsi),
            vessel_class: s.class.map(|c| c.as_str().to_string()),
            name: s.name.clone(),
            callsign: s.callsign.clone(),
            imo: s.imo.map(i64::from),
            ship_type: s.ship_type.map(i32::from),
            length_m: s.length_m().map(i32::from),
            beam_m: s.beam_m().map(i32::from),
            draught_m: s.draught_m,
            destination: s.destination.clone(),
            eta: s.eta.clone(),
            first_seen_ms: timestamp_ms,
            last_seen_ms: timestamp_ms,
        }
    }

    /// A sighting: class (when the report says it) and times only.
    pub fn from_position(p: &crate::ais_parser::AisPosition, timestamp_ms: i64) -> Self {
        Self {
            mmsi: i64::from(p.mmsi),
            vessel_class: p.class.map(|c| c.as_str().to_string()),
            first_seen_ms: timestamp_ms,
            last_seen_ms: timestamp_ms,
            ..Self::default()
        }
    }

    /// A SAR aircraft sighting: class `SAR` and times.
    pub fn from_sar(s: &crate::ais_parser::AisSarAircraft, timestamp_ms: i64) -> Self {
        Self {
            mmsi: i64::from(s.mmsi),
            vessel_class: Some(SAR_CLASS.to_string()),
            first_seen_ms: timestamp_ms,
            last_seen_ms: timestamp_ms,
            ..Self::default()
        }
    }

    /// Folds a newer row for the same vessel into this one: its known
    /// fields win, its unknown ones keep ours, times widen.
    pub fn merge(&mut self, newer: &AisVesselRow) {
        macro_rules! keep {
            ($($f:ident),*) => {$(
                if newer.$f.is_some() {
                    self.$f = newer.$f.clone();
                }
            )*};
        }
        keep!(
            vessel_class,
            name,
            callsign,
            imo,
            ship_type,
            length_m,
            beam_m,
            draught_m,
            destination,
            eta
        );
        self.first_seen_ms = self.first_seen_ms.min(newer.first_seen_ms);
        self.last_seen_ms = self.last_seen_ms.max(newer.last_seen_ms);
    }
}

/// A fixed AIS station, `ais_stations`, keyed by MMSI: a base station
/// (types 4/11, `kind = "base"`) or an aid to navigation (type 21, `"aton"`).
/// Upserted like vessels: a report only fills what it carries.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AisStationRow {
    pub mmsi: i64,
    /// `base` or `aton`.
    pub kind: String,
    pub name: Option<String>,
    /// Aid-to-navigation type, 0-31 (`ais_parser::aid_type_name`).
    pub aid_type: Option<i32>,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub virtual_aid: Option<bool>,
    pub off_position: Option<bool>,
    /// Position fix device: 1 GPS ... 7 surveyed.
    pub epfd: Option<i32>,
    pub length_m: Option<i32>,
    pub beam_m: Option<i32>,
    /// The station's own UTC clock at its last report (base stations).
    pub last_utc_ms: Option<i64>,
    /// The receiver that heard it last.
    pub receiver_id: Option<String>,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
}

impl AisStationRow {
    pub fn from_base_station(
        b: &crate::ais_parser::AisBaseStation,
        timestamp_ms: i64,
        receiver_id: Option<&str>,
    ) -> Self {
        Self {
            mmsi: i64::from(b.mmsi),
            kind: "base".into(),
            latitude: b.latitude,
            longitude: b.longitude,
            epfd: b.epfd.map(i32::from),
            last_utc_ms: b.utc_ms,
            receiver_id: receiver_id.map(str::to_string),
            first_seen_ms: timestamp_ms,
            last_seen_ms: timestamp_ms,
            ..Self::default()
        }
    }

    pub fn from_aton(
        a: &crate::ais_parser::AisAidToNavigation,
        timestamp_ms: i64,
        receiver_id: Option<&str>,
    ) -> Self {
        let sum = |x: Option<u16>, y: Option<u16>| Some(i32::from(x?) + i32::from(y?));
        Self {
            mmsi: i64::from(a.mmsi),
            kind: "aton".into(),
            name: a.name.clone(),
            aid_type: Some(i32::from(a.aid_type)),
            latitude: a.latitude,
            longitude: a.longitude,
            virtual_aid: Some(a.virtual_aid),
            off_position: Some(a.off_position),
            epfd: a.epfd.map(i32::from),
            length_m: sum(a.to_bow_m, a.to_stern_m),
            beam_m: sum(a.to_port_m, a.to_starboard_m),
            last_utc_ms: None,
            receiver_id: receiver_id.map(str::to_string),
            first_seen_ms: timestamp_ms,
            last_seen_ms: timestamp_ms,
        }
    }

    /// Folds a newer report of the same station into this one.
    pub fn merge(&mut self, newer: &AisStationRow) {
        macro_rules! keep {
            ($($f:ident),*) => {$(
                if newer.$f.is_some() {
                    self.$f = newer.$f.clone();
                }
            )*};
        }
        keep!(
            name,
            aid_type,
            latitude,
            longitude,
            virtual_aid,
            off_position,
            epfd,
            length_m,
            beam_m,
            last_utc_ms,
            receiver_id
        );
        self.kind = newer.kind.clone();
        self.first_seen_ms = self.first_seen_ms.min(newer.first_seen_ms);
        self.last_seen_ms = self.last_seen_ms.max(newer.last_seen_ms);
    }
}

/// One text, binary or link-management message, `ais_messages`: safety text
/// (12/14), binary (6/8/25/26) and control (7/10/13/15/16/17/20/22/23).
/// `details_json` is the whole decoded message; the other columns are what a
/// list filters on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisMessageRow {
    pub timestamp_ms: i64,
    pub receiver_id: Option<String>,
    pub msg_type: i32,
    pub mmsi: i64,
    pub dest_mmsi: Option<i64>,
    pub dac: Option<i32>,
    pub fi: Option<i32>,
    pub text: Option<String>,
    pub payload_hex: Option<String>,
    pub details_json: String,
}

impl AisMessageRow {
    /// A row for a message that goes in `ais_messages`; `None` for the
    /// others (positions, static data, stations), which have their tables.
    pub fn from_message(
        m: &crate::ais_parser::AisMessage,
        timestamp_ms: i64,
        receiver_id: Option<&str>,
    ) -> Option<Self> {
        use crate::ais_parser::{AisMessage, ControlKind};
        let base = |msg_type: u8, mmsi: u32, details_json: String| Self {
            timestamp_ms,
            receiver_id: receiver_id.map(str::to_string),
            msg_type: i32::from(msg_type),
            mmsi: i64::from(mmsi),
            dest_mmsi: None,
            dac: None,
            fi: None,
            text: None,
            payload_hex: None,
            details_json,
        };
        Some(match m {
            AisMessage::SafetyText(t) => Self {
                dest_mmsi: t.dest_mmsi.map(i64::from),
                text: t.text.clone(),
                ..base(t.msg_type, t.mmsi, json(t))
            },
            AisMessage::Binary(b) => Self {
                dest_mmsi: b.dest_mmsi.map(i64::from),
                dac: b.dac.map(i32::from),
                fi: b.fi.map(i32::from),
                payload_hex: Some(b.payload_hex.clone()),
                ..base(b.msg_type, b.mmsi, json(b))
            },
            AisMessage::Control(c) => {
                let dest_mmsi = match &c.kind {
                    ControlKind::UtcInquiry { dest_mmsi } => Some(i64::from(*dest_mmsi)),
                    _ => None,
                };
                let payload_hex = match &c.kind {
                    ControlKind::Dgnss { payload_hex, .. } => Some(payload_hex.clone()),
                    _ => None,
                };
                Self {
                    dest_mmsi,
                    payload_hex,
                    ..base(c.msg_type, c.mmsi, json(c))
                }
            }
            _ => return None,
        })
    }
}

fn json<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "{}".into())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WeatherSnapshotRecord {
    pub source_id: String,
    /// The model hour this data is valid for. Half the identity of a row.
    pub valid_time_ms: i64,
    /// When the weather service fetched it from the provider.
    pub fetched_at_ms: i64,
    /// When the recorder stored it. The only clock this process owns, and so
    /// the only way to notice that the weather host's clock is wrong.
    pub received_at_ms: i64,
    /// Provider identifier, e.g. `"open-meteo"`.
    pub source: String,
    /// Weather model, e.g. `"best_match"`. Operator-settable, so it changes.
    pub model: String,
    /// Payload schema version, for when `SNAPSHOT_VERSION` bumps.
    pub version: u32,
    pub lat0: f64,
    pub lon0: f64,
    pub dlat: f64,
    pub dlon: f64,
    pub nlat: u32,
    pub nlon: u32,
    /// Pressure levels present, ascending and comma-separated: `"200,250,300"`.
    pub levels: String,
    /// The snapshot JSON, verbatim.
    pub payload: String,
}

/// A stored weather snapshot without its payload.
///
/// The listing type. A snapshot is ~16 KB, so returning a page of them whole
/// would hand a caller several hundred KB it almost never wants; `payload_bytes`
/// tells it what it is choosing to skip.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WeatherSnapshotMeta {
    pub source_id: String,
    pub valid_time_ms: i64,
    pub fetched_at_ms: i64,
    pub received_at_ms: i64,
    pub source: String,
    pub model: String,
    pub version: u32,
    pub lat0: f64,
    pub lon0: f64,
    pub dlat: f64,
    pub dlon: f64,
    pub nlat: u32,
    pub nlon: u32,
    pub levels: String,
    /// Size of the omitted payload, in bytes.
    pub payload_bytes: i64,
}

/// Query parameters for listing weather snapshots.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WeatherSnapshotQuery {
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    /// Defaults to 24 — a day of hourly snapshots. Capped at 1000.
    pub limit: Option<usize>,
}

/// Identifies one stored snapshot.
///
/// `source_id` is optional because a single-receiver node has only one, and
/// requiring it there would be ceremony; where several receivers share a
/// database it disambiguates.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WeatherSnapshotKey {
    pub valid_time_ms: i64,
    pub source_id: Option<String>,
}

/// A single bucket in a time distribution histogram.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimeDistributionBucket {
    pub bucket_ms: i64,
    pub count: u64,
}

/// Raw-message count for one (time bucket, SBS-1 transmission type) pair.
///
/// Long format: a bucket with three types present yields three rows. Zero
/// counts are never returned. `transmission_type` is `None` for rows whose
/// type field could not be parsed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageTypeBucket {
    pub bucket_ms: i64,
    pub transmission_type: Option<u8>,
    pub count: u64,
}

/// Which metric to count in each histogram bucket.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimeDistributionMetric {
    /// Count of position rows (default).
    #[default]
    Positions,
    /// Count of distinct aircraft (hex_ident).
    Aircraft,
    /// Count of raw SBS-1 messages.
    RawMessages,
    /// Count of distinct flights (from flights table, bucketed by first_seen_ms).
    Flights,
    /// Count of stored OpenSky state vectors, bucketed by their position time.
    OpenskyStates,
}

/// Query parameters for time distribution (histogram).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TimeDistributionQuery {
    pub start_ms: i64,
    pub end_ms: i64,
    pub num_buckets: u32,
    /// Which metric to histogram. Defaults to `Positions` if absent.
    #[serde(default)]
    pub metric: TimeDistributionMetric,
}

/// Which stored stream a rate-statistics query measures.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RateMetric {
    /// Raw SBS-1 messages (`raw_messages`, only filled while recording).
    #[default]
    RawMessages,
    /// Decoded positions (`positions`).
    Positions,
    /// OpenSky state vectors, by fetch time (`opensky_states.fetched_ms`).
    OpenskyStates,
}

/// Query for message-rate statistics over a time range.
///
/// Rates are counted per resolution unit (1 s, or 60 s for OpenSky whose
/// polls are 20-60 s apart), zero-filled, and runs of silence of at least
/// `offline_gap_ms` are treated as the feed being offline and left out of
/// every statistic.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RateStatsQuery {
    pub start_ms: i64,
    pub end_ms: i64,
    /// Number of time buckets for the band chart.
    pub num_buckets: u32,
    #[serde(default)]
    pub metric: RateMetric,
    /// Histogram bins over [0, P99]; the last bin also takes everything above.
    /// Defaults to 24 when absent or zero.
    #[serde(default)]
    pub histogram_bins: u32,
    /// Silence at least this long is an outage, not quiet traffic. The
    /// desktop passes its connection monitor's "connection lost" threshold
    /// (`LivenessPolicy::lost_after`), so the statistics and the connection
    /// indicator agree on what an outage is. Absent: [`RATE_OFFLINE_GAP_MS`].
    #[serde(default)]
    pub offline_gap_ms: Option<i64>,
}

/// Fallback outage threshold, for callers with no connection monitor of
/// their own (the agent's tools, the data server's HTTP API).
pub const RATE_OFFLINE_GAP_MS: i64 = 60_000;

/// Distribution of per-unit rates (messages/s) over one span.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RateSummary {
    pub mean: f64,
    pub stddev: f64,
    pub p05: f64,
    pub p50: f64,
    pub p95: f64,
    pub max: f64,
    /// Seconds counted in the statistics (zero-rate seconds included).
    pub active_seconds: i64,
    /// Seconds excluded as offline (silence runs >= the gap threshold).
    pub offline_seconds: i64,
}

/// Rate statistics for one time bucket.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RateStatsBucket {
    pub bucket_ms: i64,
    pub mean: f64,
    pub stddev: f64,
    pub p05: f64,
    pub p50: f64,
    pub p95: f64,
    pub max: f64,
}

/// One histogram bin of per-unit rates: `lo <= rate < hi`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistogramBin {
    pub lo: f64,
    pub hi: f64,
    pub count: u64,
}

/// Result of a rate-statistics query.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RateStats {
    /// Counting unit, in seconds (1, or 60 for OpenSky).
    pub resolution_s: i64,
    /// Width of each bucket in `buckets`, in ms.
    pub bucket_width_ms: i64,
    /// The outage threshold actually applied, in ms.
    pub offline_gap_ms: i64,
    pub summary: RateSummary,
    pub buckets: Vec<RateStatsBucket>,
    pub histogram: Vec<HistogramBin>,
}

/// Query parameters for detection range analysis.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectionRangeQuery {
    /// Only this receiver's fixes. `None` counts every receiver's, each
    /// measured from its own location.
    #[serde(default)]
    pub source_id: Option<String>,
    /// Fallback receiver position, used only for fixes no
    /// `receiver_locations` period covers. A fix with neither is left out:
    /// its range is unknown.
    #[serde(default)]
    pub receiver_lat: Option<f64>,
    #[serde(default)]
    pub receiver_lon: Option<f64>,
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    /// When set, each sector also carries `band_counts`: a histogram of its
    /// positions by distance, in bands of this width (NM). Must be > 0.
    /// Opt-in so callers that did not ask (agent tools) get the same payload.
    #[serde(default)]
    pub band_width_nm: Option<f64>,
}

/// Query for positions moved to `rejected_positions` by the quarantine sweep.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RejectedPositionQuery {
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    /// Most rows returned, newest first. Default 500, capped at 5000.
    #[serde(default)]
    pub limit: Option<u32>,
}

/// One quarantined position: what was received, and why it was set aside.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RejectedPosition {
    pub hex_ident: String,
    pub callsign: Option<String>,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub altitude: Option<f64>,
    pub timestamp_ms: i64,
    pub source_id: Option<String>,
    /// `out_of_range` or `implausible_speed`.
    pub reason: String,
    /// From the receiver, when one was known at rejection time.
    pub distance_nm: Option<f64>,
    pub rejected_at_ms: i64,
    /// `implausible_speed` only: the lowest speed (kt) at which any of the
    /// aircraft's neighbouring fixes reaches this one.
    #[serde(default)]
    pub implied_speed_kt: Option<f64>,
}

/// A page of rejected positions plus the total in the time range.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RejectedPositionPage {
    pub total: u64,
    pub rows: Vec<RejectedPosition>,
}

/// A single 10° azimuth sector in the detection range result.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectionRangeSector {
    /// Center bearing of this sector: 0, 10, 20, ..., 350.
    pub bearing_deg: u16,
    /// Maximum distance detected in this sector (nautical miles).
    pub max_distance_nm: f64,
    /// Number of positions observed in this sector.
    pub position_count: u64,
    /// Minimum altitude observed in this sector (feet), if any.
    pub min_altitude: Option<f64>,
    /// Maximum altitude observed in this sector (feet), if any.
    pub max_altitude: Option<f64>,
    /// Number of distinct flights observed in this sector.
    pub flight_count: u64,
    /// Positions per distance band: entry `i` counts `[i·w, (i+1)·w)` NM, where
    /// `w` is the query's `band_width_nm`. Trailing zeros trimmed; empty when
    /// the query asked for no bands.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub band_counts: Vec<u64>,
}

/// Query parameters for hourly activity heatmap.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HourlyHeatmapQuery {
    pub start_ms: i64,
    pub end_ms: i64,
}

/// A single cell in the hourly activity heatmap (one day × one hour).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HourlyHeatmapCell {
    /// Midnight epoch ms of the calendar day (UTC).
    pub day_ms: i64,
    /// Hour of day (0–23).
    pub hour: u8,
    /// Number of distinct aircraft seen in this cell.
    pub aircraft_count: u64,
    /// Total number of position messages in this cell.
    pub message_count: u64,
    /// Total number of raw SBS-1 messages in this cell.
    pub raw_message_count: u64,
    /// Number of distinct flights in this cell.
    pub flight_count: u64,
}

/// Preview of a single table in an external database file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TablePreview {
    pub row_count: u64,
    pub oldest_timestamp_ms: Option<i64>,
    pub newest_timestamp_ms: Option<i64>,
}

/// Preview of an external database file before import.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportPreview {
    pub positions: TablePreview,
    pub raw_messages: TablePreview,
    /// Timestamps here are model hours (`valid_time_ms`), not receipt times.
    pub weather_snapshots: TablePreview,
}

/// Result of a database import operation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportResult {
    pub positions_imported: u64,
    pub raw_messages_imported: u64,
    pub weather_snapshots_imported: u64,
}

/// Summary of a single flight segment within a time window.
///
/// A "flight" is defined as a contiguous sequence of positions for the same
/// `hex_ident` where consecutive positions are separated by no more than
/// `gap_threshold_ms`. When a gap exceeds the threshold, a new flight begins.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlightSummary {
    pub hex_ident: String,
    /// 0-based flight index per hex_ident within the query window.
    pub flight_num: u32,
    /// Unique identifier: "{hex_ident}_{flight_num}".
    pub flight_id: String,
    pub callsign: Option<String>,
    pub position_count: u64,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
    pub min_altitude: Option<f64>,
    pub max_altitude: Option<f64>,
}

/// Query parameters for flight-segmented summary.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlightSummaryQuery {
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
}

/// What a time range holds, counted without computing anything from it: the
/// DB History panel's Browse step, shown before Load runs the analytics.
///
/// Flights use the flight list's overlap rule, so `flight_count` is the length
/// of the list Load returns; every other count is rows whose time is inside
/// the range.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RangePreview {
    /// Distinct aircraft among the overlapping flights.
    pub aircraft_count: u64,
    /// Receiver flights overlapping the range (`flights` table).
    pub flight_count: u64,
    /// Receiver positions inside the range.
    pub position_count: u64,
    /// Raw SBS-1 lines inside the range.
    pub raw_message_count: u64,
    /// OpenSky state vectors whose position time is inside the range.
    #[serde(default)]
    pub opensky_state_count: u64,
    /// OpenSky `/tracks` flights overlapping the range.
    #[serde(default)]
    pub opensky_track_count: u64,
    /// Waypoints those tracks carry (sum of their `waypoint_count`).
    #[serde(default)]
    pub opensky_track_position_count: u64,
    /// First and last receiver position inside the range; `None` when empty.
    pub first_ms: Option<i64>,
    pub last_ms: Option<i64>,
}

/// Category of status event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StatusEventType {
    Feed,
    Socket,
    Pulsar,
    Storage,
}

impl std::fmt::Display for StatusEventType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Feed => write!(f, "feed"),
            Self::Socket => write!(f, "socket"),
            Self::Pulsar => write!(f, "pulsar"),
            Self::Storage => write!(f, "storage"),
        }
    }
}

/// Status value within a status event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum StatusEventStatus {
    AppStart,
    Started,
    Stopped,
    Connecting,
    Connected,
    Degraded,
    ConnectionLost,
    Disconnected,
    Released,
    Reclaimed,
    Error,
}

impl std::fmt::Display for StatusEventStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AppStart => write!(f, "AppStart"),
            Self::Started => write!(f, "Started"),
            Self::Stopped => write!(f, "Stopped"),
            Self::Connecting => write!(f, "Connecting"),
            Self::Connected => write!(f, "Connected"),
            Self::Degraded => write!(f, "Degraded"),
            Self::ConnectionLost => write!(f, "ConnectionLost"),
            Self::Disconnected => write!(f, "Disconnected"),
            Self::Released => write!(f, "Released"),
            Self::Reclaimed => write!(f, "Reclaimed"),
            Self::Error => write!(f, "Error"),
        }
    }
}

impl std::str::FromStr for StatusEventStatus {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "AppStart" => Ok(Self::AppStart),
            "Started" => Ok(Self::Started),
            "Stopped" => Ok(Self::Stopped),
            "Connecting" => Ok(Self::Connecting),
            "Connected" => Ok(Self::Connected),
            "Degraded" => Ok(Self::Degraded),
            "ConnectionLost" => Ok(Self::ConnectionLost),
            "Disconnected" => Ok(Self::Disconnected),
            "Released" => Ok(Self::Released),
            "Reclaimed" => Ok(Self::Reclaimed),
            "Error" => Ok(Self::Error),
            other => Err(format!("unknown StatusEventStatus: {other}")),
        }
    }
}

impl std::str::FromStr for StatusEventType {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "feed" => Ok(Self::Feed),
            "socket" => Ok(Self::Socket),
            "pulsar" => Ok(Self::Pulsar),
            "storage" => Ok(Self::Storage),
            other => Err(format!("unknown StatusEventType: {other}")),
        }
    }
}

/// A status lifecycle event for the audit trail.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatusEvent {
    pub timestamp_ms: i64,
    pub event_type: StatusEventType,
    pub status: StatusEventStatus,
    pub detail: Option<String>,
    pub source_id: Option<String>,
}

impl StatusEvent {
    /// Create a new event with the current UTC timestamp.
    pub fn now(event_type: StatusEventType, status: StatusEventStatus) -> Self {
        Self {
            timestamp_ms: chrono::Utc::now().timestamp_millis(),
            event_type,
            status,
            detail: None,
            source_id: None,
        }
    }

    /// Builder: attach a detail string.
    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }

    /// Builder: attach a source_id.
    pub fn with_source_id(mut self, id: impl Into<String>) -> Self {
        self.source_id = Some(id.into());
        self
    }
}

/// Query parameters for status event retrieval.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StatusEventQuery {
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    pub event_type: Option<StatusEventType>,
    pub limit: Option<usize>,
}

/// A user-created or system-generated event of interest.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventOfInterest {
    pub id: String,
    pub title: String,
    pub description: String,
    /// Point-in-time or start of interval (epoch ms).
    pub timestamp_ms: i64,
    /// End of interval (epoch ms). None for point-in-time events.
    pub end_timestamp_ms: Option<i64>,
    /// Point location latitude. None if no point geo reference.
    pub latitude: Option<f64>,
    /// Point location longitude. None if no point geo reference.
    pub longitude: Option<f64>,
    /// Bounding box north. None if no area geo reference.
    pub bbox_north: Option<f64>,
    pub bbox_south: Option<f64>,
    pub bbox_east: Option<f64>,
    pub bbox_west: Option<f64>,
    /// Origin of the event: "user", "detector", "news_feed", etc.
    pub source: String,
    /// Classification: "military", "emergency", "anomaly", "observation", etc.
    pub category: Option<String>,
    /// JSON blob for source-specific data (detection confidence, article URL, etc.)
    pub metadata: Option<String>,
    /// Comma-separated hex_idents of associated aircraft.
    pub linked_hex_idents: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Parameters for creating a new event of interest.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateEventOfInterest {
    pub title: String,
    pub description: String,
    pub timestamp_ms: i64,
    pub end_timestamp_ms: Option<i64>,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub bbox_north: Option<f64>,
    pub bbox_south: Option<f64>,
    pub bbox_east: Option<f64>,
    pub bbox_west: Option<f64>,
    /// Defaults to "user" if not provided.
    pub source: Option<String>,
    pub category: Option<String>,
    pub metadata: Option<String>,
    pub linked_hex_idents: Option<String>,
}

/// Parameters for updating an existing event of interest.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateEventOfInterest {
    pub id: String,
    pub title: String,
    pub description: String,
    pub timestamp_ms: i64,
    pub end_timestamp_ms: Option<i64>,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub bbox_north: Option<f64>,
    pub bbox_south: Option<f64>,
    pub bbox_east: Option<f64>,
    pub bbox_west: Option<f64>,
    pub source: Option<String>,
    pub category: Option<String>,
    pub metadata: Option<String>,
    pub linked_hex_idents: Option<String>,
}

/// Query parameters for event of interest retrieval.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EventOfInterestQuery {
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    /// Filter by source (e.g., "user", "detector").
    pub source: Option<String>,
    /// Filter by category (e.g., "military", "emergency").
    pub category: Option<String>,
    pub limit: Option<usize>,
}

/// A named, persisted simulation scenario: a collection of timed tracks.
///
/// Scenarios are authored in the Simulation Agent panel — generate a trajectory,
/// add it, repeat — and replayed as a whole against one master clock.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Scenario {
    pub id: String,
    pub name: String,
    pub description: String,
    /// Receiver location the scenario was authored around. Informational: track
    /// coordinates are absolute, so a scenario replays wherever it was built.
    pub origin_lat: Option<f64>,
    pub origin_lng: Option<f64>,
    /// Comma-separated free-form labels, for future scenario libraries.
    pub tags: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    /// How many tracks belong to this scenario.
    ///
    /// Computed by the list query so the scenario picker can show a count
    /// without loading every track's waypoints.
    pub track_count: i64,
}

/// One aircraft within a scenario: a generated trajectory plus its timing.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScenarioTrack {
    pub id: String,
    pub scenario_id: String,
    /// Position within the scenario's track list.
    pub ordinal: i64,
    /// Playback is keyed by this, so it is unique within a scenario.
    pub hex_ident: String,
    pub callsign: String,
    /// "airliner" | "ga" | "helicopter" | "fighter".
    pub category: String,
    /// Seconds into the scenario's master clock at which this aircraft appears.
    pub start_offset_s: f64,
    /// The `DynamicWaypoint[]` array as JSON, stored verbatim.
    ///
    /// Deliberately opaque to the storage layer: the engine never parses it, so
    /// waypoint-schema additions need no migration here.
    pub waypoints_json: String,
    /// The `SimulateRequest` that produced this track, as JSON.
    ///
    /// `None` for hand-authored or imported tracks. Present ones can be
    /// regenerated, which is what makes a scenario editable rather than frozen.
    pub request_json: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// A scenario together with its tracks, ordered by `ordinal`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScenarioWithTracks {
    pub scenario: Scenario,
    pub tracks: Vec<ScenarioTrack>,
}

/// Parameters for creating a new scenario.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CreateScenario {
    pub name: String,
    /// Defaults to empty if not provided.
    pub description: Option<String>,
    pub origin_lat: Option<f64>,
    pub origin_lng: Option<f64>,
    pub tags: Option<String>,
}

/// Parameters for updating an existing scenario's metadata.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateScenario {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub origin_lat: Option<f64>,
    pub origin_lng: Option<f64>,
    pub tags: Option<String>,
}

/// Parameters for adding a track to a scenario.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CreateScenarioTrack {
    pub scenario_id: String,
    pub hex_ident: String,
    pub callsign: String,
    pub category: String,
    /// Defaults to 0.0 if not provided.
    pub start_offset_s: Option<f64>,
    pub waypoints_json: String,
    pub request_json: Option<String>,
}

/// Parameters for updating a scenario track.
///
/// Only the editable fields: waypoints change by regenerating, which replaces
/// the track rather than updating it in place.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateScenarioTrack {
    pub id: String,
    pub callsign: Option<String>,
    pub start_offset_s: Option<f64>,
    pub ordinal: Option<i64>,
}

/// Connection to a remote `adsb-data-server` over DuckDB's Quack protocol.
///
/// Used by the desktop app in `remote` mode: observed tables (positions,
/// raw_messages, flights, status_events) are read from the daemon that records
/// them, while authored tables (scenarios, events of interest) stay in a local
/// database this app owns.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RemoteConfig {
    /// Quack URI of the daemon, e.g. `quack:pi.lan:9494`.
    pub uri: String,
    /// Auth token issued by the daemon. Note it grants read **and** write
    /// access to every table -- treat it as homelab-grade on a trusted LAN.
    pub token: Option<String>,
    /// Override the host-based TLS heuristic. `None` disables SSL for local
    /// hosts only, matching DuckDB's own default.
    #[serde(default)]
    pub disable_ssl: Option<bool>,
}

/// Configuration for opening a storage handle.
#[derive(Debug, Clone)]
pub struct StorageConfig {
    /// Path to the DuckDB file. `None` for in-memory (tests).
    pub db_path: Option<std::path::PathBuf>,
    /// Source identifier for this receiver.
    pub source_id: String,
    /// Time gap in milliseconds that separates flights. Default: 3_600_000 (1 hour).
    /// Positions for the same hex_ident separated by more than this gap start a new flight.
    pub gap_threshold_ms: i64,
    /// Optional Quack sharing configuration. `None` keeps the database private.
    pub share: Option<ShareConfig>,
    /// Optional remote daemon to read observed data from. `None` is embedded
    /// mode: this process owns all seven tables.
    pub remote: Option<RemoteConfig>,
}

impl Default for StorageConfig {
    fn default() -> Self {
        Self {
            db_path: None,
            source_id: "unknown".to_string(),
            gap_threshold_ms: 3_600_000, // 1 hour
            share: None,
            remote: None,
        }
    }
}

/// Configuration for exposing the managed database over the Quack protocol.
///
/// Sharing is opt-in; `StorageConfig::share == None` means the database is
/// private to this process, exactly as before this existed.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShareConfig {
    /// Quack URI to bind. The port defaults to 9494 when omitted.
    pub uri: String,
    /// Auth token. `None` lets DuckDB generate a random one at serve time.
    pub token: Option<String>,
    /// Required by DuckDB to bind anything other than a local hostname.
    ///
    /// The Quack server does not terminate TLS itself, so binding off-host
    /// should be fronted by a TLS-terminating reverse proxy.
    pub allow_other_hostname: bool,
    /// Begin sharing as soon as storage opens.
    pub auto_start: bool,
    /// Limits applied to the instance just before it starts serving.
    #[serde(default)]
    pub limits: ShareLimits,
}

/// Limits a shared instance applies before `quack_serve`, so that what remote
/// clients run (the desktop's SQL workbook) cannot take the recorder down.
///
/// `None` leaves DuckDB's default. Each becomes a `SET GLOBAL`, which DuckDB
/// accepts before and after serving.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShareLimits {
    /// `memory_limit`, e.g. `"384MB"`. Bounds the **whole instance**,
    /// recording included: beyond it DuckDB spills to disk or fails the query,
    /// instead of the process being OOM-killed under a systemd `MemoryMax`.
    pub memory_limit: Option<String>,
    /// `quack_server_max_connections` (DuckDB default 1024). Counts **TCP
    /// connections**, not clients: a client opens one per CPU thread for
    /// read-ahead and the server keeps idle ones 300 s, so a small cap locks
    /// out a second desktop. Measured: 32 refused one after a 16-core client.
    pub max_connections: Option<u64>,
    /// `quack_server_stream_buffer_bytes` (default 256 MiB), the per-stream
    /// budget. DuckDB caps it at a quarter of `memory_limit`.
    pub stream_buffer_bytes: Option<u64>,
    /// Longest a client's query may run here, in seconds; older ones are
    /// cancelled by the server itself. Nothing else ends a query whose client
    /// died or quit: Quack runs it to the end (measured: still running after
    /// 390 s, past its idle and heartbeat timeouts). `None`: no limit.
    pub max_query_seconds: Option<u64>,
}

impl Default for ShareConfig {
    fn default() -> Self {
        Self {
            uri: "quack:localhost".to_string(),
            token: None,
            allow_other_hostname: false,
            auto_start: false,
            limits: ShareLimits::default(),
        }
    }
}

/// Connection details of a running Quack server, as returned by `quack_serve`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShareInfo {
    pub listen_uri: String,
    pub listen_url: String,
    /// Anyone holding this token has full read *and* write access to every
    /// table in the database — treat it as a credential, not an identifier.
    pub token: String,
}

/// Whether the database is currently exposed over Quack.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ShareStatus {
    /// Not shared. The default.
    Off,
    /// Shared and reachable at these coordinates.
    Active(ShareInfo),
    /// Sharing was requested but cannot run here — most commonly because the
    /// `quack` extension could not be installed (it is not statically linked
    /// into the bundled build and is fetched on first use).
    Unavailable { reason: String },
}

/// An airport as described by the flight-info source (adsbdb or hexdb).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Airport {
    pub icao: String,
    pub iata: Option<String>,
    pub name: Option<String>,
    pub city: Option<String>,
    pub country: Option<String>,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
}

/// Cached airframe details for one ICAO hex, looked up on the web.
///
/// `found == false` is a negative-cache row: the source did not know this
/// hex, and asking again on every click would only repeat that answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AircraftInfo {
    pub hex_ident: String,
    pub found: bool,
    pub icao_type: Option<String>,
    pub type_name: Option<String>,
    pub manufacturer: Option<String>,
    pub registration: Option<String>,
    pub owner: Option<String>,
    pub owner_country: Option<String>,
    pub photo_url: Option<String>,
    pub photo_thumb_url: Option<String>,
    /// Which web source answered (`"adsbdb"` or `"hexdb"`). `None` on rows
    /// cached before the fallback existed, which all came from adsbdb.
    #[serde(default)]
    pub provider: Option<String>,
    /// ICAO code of the operator (`EZY`), when the source gives one: lets a
    /// route without an airline borrow the airframe owner's name.
    #[serde(default)]
    pub operator_icao: Option<String>,
    pub fetched_at_ms: i64,
}

/// Cached route for one callsign, looked up on the web.
///
/// Keyed by callsign rather than hex: an airframe flies many routes, and a
/// callsign is what a route is filed under. Not a filed flight plan — only
/// the scheduled origin and destination.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FlightRoute {
    pub callsign: String,
    pub found: bool,
    pub airline_name: Option<String>,
    pub airline_icao: Option<String>,
    pub airline_iata: Option<String>,
    pub origin: Option<Airport>,
    pub destination: Option<Airport>,
    /// Airports between origin and destination, in order (multi-stop flights).
    #[serde(default)]
    pub stops: Vec<Airport>,
    /// When the source last updated this route (ISO 8601), if it says.
    #[serde(default)]
    pub updated_at: Option<String>,
    /// Which web source answered (`"adsbdb"` or `"hexdb"`); `None` = adsbdb.
    #[serde(default)]
    pub provider: Option<String>,
    pub fetched_at_ms: i64,
}

/// One finished SQL workbook job, kept so it can be found and run again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlHistoryEntry {
    /// The job's id.
    pub id: String,
    /// Title of the tab (session) it ran in.
    pub session_title: String,
    pub sql: String,
    /// `query` (a preview); `export` once exports exist.
    pub kind: String,
    /// `server` or `local` (see `workbook::Execution`).
    pub execution: String,
    /// Final job state: `succeeded`, `failed`, `cancelled`, `timed_out`.
    pub state: String,
    pub submitted_at_ms: i64,
    pub queue_ms: Option<i64>,
    pub exec_ms: Option<i64>,
    pub row_count: Option<i64>,
    pub truncated: bool,
    pub error: Option<String>,
}

/// A named SQL workbook query.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedSqlQuery {
    pub id: String,
    pub name: String,
    pub sql: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Creates a saved query (no `id`) or replaces the name and SQL of one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpsertSavedSqlQuery {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub sql: String,
}
