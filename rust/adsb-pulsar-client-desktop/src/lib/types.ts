import type { CallsignMatcher } from "./callsign-match";
/** Aircraft position from a single SBS-1 message (mirrors Rust AircraftPosition). */
export interface AircraftPosition {
  hex_ident: string;
  callsign: string | null;
  altitude: number | null;
  ground_speed: number | null;
  track: number | null;
  latitude: number | null;
  longitude: number | null;
  vertical_rate: number | null;
  squawk: string | null;
  is_on_ground: boolean | null;
  timestamp: string;
  message_count: number;
  /**
   * Epoch ms of the message that carried latitude/longitude: dump1090's
   * "generated" time, the closest the feed gets to the transmission. Absent
   * without a position. Mirrors Rust `position_time_ms`.
   */
  position_time_ms?: number;
}

/**
 * Columnar position storage for batch-loaded tracks (DB history, imported).
 * Keeps Arrow Float64Array columns instead of materializing 1M [lat,lng,alt] tuples.
 * NaN in alt array represents null altitude.
 */
export class ColumnarPositions {
  readonly lat: Float64Array;
  readonly lng: Float64Array;
  readonly alt: Float64Array;
  readonly length: number;

  constructor(lat: Float64Array, lng: Float64Array, alt: Float64Array) {
    this.lat = lat;
    this.lng = lng;
    this.alt = alt;
    this.length = lat.length;
  }

  get(i: number): [number, number, number | null] {
    const a = this.alt[i];
    return [this.lat[i], this.lng[i], Number.isNaN(a) ? null : a];
  }

  *[Symbol.iterator](): Generator<[number, number, number | null]> {
    for (let i = 0; i < this.length; i++) {
      yield this.get(i);
    }
  }
}

/** Union type: live tracks use tuple arrays, batch tracks use columnar. */
export type Positions = [number, number, number | null][] | ColumnarPositions;

/** Type guard for columnar position data. */
export function isColumnar(p: Positions): p is ColumnarPositions {
  return p instanceof ColumnarPositions;
}

/** Accumulated track state for a single aircraft (built from multiple positions). */
export interface AircraftTrack {
  hex_ident: string;
  callsign: string | null;
  altitude: number | null;
  ground_speed: number | null;
  track: number | null;
  latitude: number | null;
  longitude: number | null;
  vertical_rate: number | null;
  squawk: string | null;
  is_on_ground: boolean | null;
  timestamp: string;
  /** Position history: tuple arrays for live tracks, ColumnarPositions for batch-loaded. */
  positions: Positions;
  /**
   * When each position was received (ms since epoch), index-aligned with
   * `positions`. Absent when the source has no per-point time (imported
   * GeoJSON, simulated tracks); never start one on a track that already has
   * positions, or every index after it is off by the backlog.
   */
  position_times?: number[] | Float64Array;
  /** Time of first detection (ms since epoch). Set once, never updated. */
  first_seen: number;
  /** Last update time for TTL expiry */
  last_seen: number;
  /** Total SBS-1 messages received for this aircraft (pre-throttle cumulative count). */
  message_count: number;
  /** When the last message carrying a POSITION arrived (ms since epoch). Unlike
   *  `last_seen`, which any message moves, this measures a reception gap: the
   *  OpenSky gap filler keys on it. Absent on tracks not built from the feed. */
  last_position_ms?: number;
  /** Optional unique track identifier. Used as Map key instead of hex_ident when set.
   *  Set to flight_id when loaded from DB history flight segmentation. */
  track_id?: string;
  /** Where the track came from when it is not the receiver: OpenSky's live
   *  tracks and OpenSky history. Absent means the receiver (or a file, a
   *  simulation): the source filter treats it as "receiver". */
  source?: "opensky";
  /** OpenSky history only: per position (index-aligned with `positions`),
   *  whether it came from a `/tracks` backfill rather than a polled state, so
   *  the map draws it as it draws a live gap fill. */
  opensky_backfilled?: boolean[];
}

/** Canonical key for an AircraftTrack — track_id when set (DB history flights), hex_ident otherwise. */
export function trackKey(t: AircraftTrack): string {
  return t.track_id ?? t.hex_ident;
}

/** Metrics snapshot from the Rust backend (DesktopMetrics = flattened MetricsSnapshot + bridge fields). */
export interface MetricsSnapshot {
  messages_sent: number;
  /** All TCP lines received from socket, including heartbeats (core library counter). */
  messages_received: number;
  /** Every line received, parsed or not (ingest-pipeline counter) — hits/s. */
  lines_received: number;
  /** MSG lines merged into an aircraft, MSG1–7; MSG8 is not merged (ingest-pipeline counter) — msgs/s. */
  messages_parsed: number;
  /** Merged lines carrying a latitude/longitude fix (ingest-pipeline counter) — pos/s. */
  positions_parsed: number;
  errors: number;
  bytes_received: number;
  bytes_sent: number;
  retry_queue_size: number;
  /** Number of TCP reconnection attempts since client start. */
  reconnection_attempts: number;
  elapsed_secs: number;
  throughput_msg_per_sec: number;
  // --- Load-test numbers (ingest IngestStats + the desktop's emit), on the
  // 1 s adsb:metrics event only; get_metrics leaves them at zero. ---
  /** Lines dropped because the ingest pipeline fell behind its input. */
  lines_lagged_total?: number;
  flushes_total?: number;
  /** Aircraft in the last flushed batch. */
  last_batch_size?: number;
  /** DuckDB write of the last batch's positions (writer task). */
  last_persist_ms?: number;
  /** DuckDB write of the last flush's raw lines. */
  last_raw_persist_ms?: number;
  /** Emitting the last batch to the webview. */
  last_sink_ms?: number;
  /** Longest flush (emit + wait for the writer's queue) in the last second:
   *  how long the receive loop stopped reading. */
  max_flush_ms?: number;
  /** Longest DuckDB write in the last second (writer task, off the loop). */
  max_persist_ms?: number;
  /** How long the last flush waited for room in the writer's queue. */
  last_queue_wait_ms?: number;
  /** Bytes of the last adsb:message payload. */
  last_emit_payload_bytes?: number;
}

/** Connection status (mirrors Rust ConnectionStatus). */
export type ConnectionStatus =
  | { status: "Disconnected" }
  | { status: "Connecting" }
  | { status: "Connected" }
  | { status: "Degraded" }
  | { status: "ConnectionLost" }
  | { status: "Error"; message: string };

/** Status response from get_status command. */
export interface StatusResponse {
  is_running: boolean;
  socket_status: ConnectionStatus;
  pulsar_status: ConnectionStatus;
}

/** Where the live SBS-1 feed comes from (mirrors Rust `SourceKind`). */
export type SourceKind = 'socket' | 'mqtt';

/** Client configuration (mirrors Rust Config). */
export interface Config {
  source_id: string;
  /**
   * `socket` connects straight to dump1090; `mqtt` subscribes to a feed another
   * process publishes, which is what lets the app run against a Raspberry Pi
   * with no Apache Pulsar involved.
   */
  source_kind: SourceKind;
  socket_host: string;
  socket_port: number;
  pulsar_broker: string;
  pulsar_topic: string;
  recv_buffer_size: number;
  socket_timeout_secs: number;
  socket_read_timeout_secs: number;
  initial_retry_delay_secs: number;
  max_retry_delay_secs: number;
  log_sample_rate: number;
  max_retry_queue_size: number;
  max_line_buffer_size: number;
  pulsar_batch_delay_ms: number;
  pulsar_batch_max_messages: number;
  test_mode: boolean;
  log_level: string;
  connection_mode: string;
  dump1090_tz: string;
  mqtt_broker: string;
  mqtt_port: number;
  mqtt_topic: string;
  mqtt_client_id: string;
  mqtt_qos: number;
  receiver_latitude: number | null;
  receiver_longitude: number | null;
  receiver_altitude: number | null;
}

/**
 * Where historical data lives (mirrors Rust `StorageMode`).
 *
 * Serde-tagged with **`mode`** — the union must match or every status renders
 * as the wrong variant, the same trap `ShareStatus` has with `state`.
 */
export type StorageMode =
  | { mode: "embedded" }
  | { mode: "remote"; uri: string; token?: string | null; disable_ssl?: boolean | null };

/** Filter state for the UI. */
export interface Filters {
  /** Raw input string; may contain comma-separated tokens for multi-ID filtering. */
  callsign: string;
  /** When true, `callsign` is one case-insensitive regular expression (see `lib/callsign-match.ts`). */
  callsignRegex: boolean;
  /**
   * A selected **combined** saved filter (`lib/saved-filters.ts`). A combination
   * cannot be written in the query text, so it is held by id and resolved to a
   * matcher (`combinedMatcher`) by the page. When set, `callsign` is empty.
   */
  savedFilterId?: string | null;
  /** Runtime only: the resolved matcher for `savedFilterId`. Never persisted or sent to the agent. */
  combinedMatcher?: CallsignMatcher | null;
  altitudeMin: number;
  altitudeMax: number;
  speedMin: number;
  speedMax: number;
  /** When true, the callsign/hex filter is also applied to imported tracks. */
  includeImportedInFilter: boolean;
  /** Which source's tracks pass: the receiver's, OpenSky's (live and history), or both.
   *  Absent (filters predating it) means "all". */
  source?: TrackSource;
  /** When false, OpenSky tracks skip the callsign/altitude/speed filters (the source
   *  filter still applies). Absent means true. */
  includeOpenSkyInFilter?: boolean;
}

/** The source filter's choices. Imported and DB History tracks are outside it. */
export type TrackSource = "all" | "receiver" | "opensky";

/** Quick-select time range for DB History queries. */
export type TimeRangePreset = "24h" | "48h" | "1w" | "2w" | "1m" | "3m" | "custom";

/** Granularity for the time distribution histogram buckets. */
export type TimeGranularity = "1h" | "4h" | "day" | "week" | "month";

/** Which metric the H3 density overlay displays. */
export type DensityMetric = "positions" | "aircraft" | "altitude" | "altitude_min" | "altitude_max";

/** Tooltip detail level for the H3 density overlay. */
export type DensityTooltipMode = "compact" | "extended" | "off";

/** How trajectory positions are colored: by each position's altitude or the track's latest altitude. */
export type AltitudeColorMode = "plot" | "track";

export type EventFilterMode = "all" | "upcoming" | "range";

/** Result of a map location pick (point click or area two-click drawing). */
export type MapPickResult =
  | { type: "point"; lat: number; lng: number }
  | { type: "area"; north: number; south: number; east: number; west: number };

/** Computes a bounding box from two arbitrary corner points. */
export function cornersToBox(
  lat1: number, lng1: number, lat2: number, lng2: number,
): { north: number; south: number; east: number; west: number } {
  return {
    north: Math.max(lat1, lat2),
    south: Math.min(lat1, lat2),
    east: Math.max(lng1, lng2),
    west: Math.min(lng1, lng2),
  };
}

/** Which view mode the dashboard is in: live monitoring or historical analysis. */
export type ActiveMode = "live" | "analysis";

/** Identifies a table section for per-section map visibility control. */
export type TrackSection = "live" | "history" | "dbHistory" | "imported" | "analysis" | "opensky";

/** Maps a Leaflet zoom level to the appropriate H3 resolution. */
export function zoomToH3Resolution(zoom: number): number {
  if (zoom <= 5) return 3;
  if (zoom === 6) return 4;
  if (zoom === 7) return 5;
  if (zoom <= 9) return 6;
  if (zoom <= 11) return 7;
  if (zoom <= 13) return 8;
  return 7;
}

// --- Historical query types (mirrors Rust adsb-data-engine types) ---

/** Row returned from DuckDB historical queries. */
export interface PositionRecord {
  hex_ident: string;
  callsign: string | null;
  latitude: number;
  longitude: number;
  altitude: number | null;
  ground_speed: number | null;
  track: number | null;
  vertical_rate: number | null;
  squawk: string | null;
  is_on_ground: boolean | null;
  timestamp_ms: number;
}

/** One stored OpenSky state vector (mirrors Rust OpenSkyStateRow). */
export interface OpenSkyStateRow {
  /** Lowercase hex, as OpenSky sends it. */
  icao24: string;
  /** When the position was measured, epoch seconds. */
  time_position_s: number;
  fetched_ms: number;
  data_time_s: number;
  callsign: string | null;
  latitude: number;
  longitude: number;
  altitude_ft: number | null;
  ground_speed_kt: number | null;
  track_deg: number | null;
  vertical_rate_fpm: number | null;
  on_ground: boolean | null;
  matched: string;
}

/**
 * One stored OpenSky flight fetched from `/tracks` (mirrors Rust
 * OpenSkyTrackRecord). `path_json` is OpenSky's waypoint list, verbatim.
 */
export interface OpenSkyTrackRow {
  /** Lowercase hex, as OpenSky sends it. */
  icao24: string;
  callsign: string | null;
  start_time_s: number;
  end_time_s: number;
  fetched_ms: number;
  waypoint_count: number;
  path_json: string;
}

/** Bounding box + time window query parameters. */
/** Window and page size for listing recorded weather snapshots. */
export interface WeatherSnapshotQuery {
  start_ms?: number | null;
  end_ms?: number | null;
  /** Defaults to 24 — a day of hourly snapshots. Capped at 1000. */
  limit?: number | null;
}

/**
 * Identifies one recorded snapshot.
 *
 * `source_id` is optional: a single-receiver node has only one, and where a
 * database holds several (through import) it disambiguates.
 */
export interface WeatherSnapshotKey {
  valid_time_ms: number;
  source_id?: string | null;
}

/**
 * A recorded snapshot's metadata, without its payload.
 *
 * `levels` is a comma-separated string (`"200,250,300"`), **not** JSON — it is
 * for filtering only. The levels the UI draws come from the parsed payload.
 */
export interface WeatherSnapshotMeta {
  source_id: string;
  /** The model hour this data describes. */
  valid_time_ms: number;
  /** When the weather service fetched it from the provider. */
  fetched_at_ms: number;
  /** When the recorder stored it — the only clock that process owns. */
  received_at_ms: number;
  source: string;
  model: string;
  /** Payload schema version. Reject anything unrecognised. */
  version: number;
  lat0: number;
  lon0: number;
  dlat: number;
  dlon: number;
  nlat: number;
  nlon: number;
  levels: string;
  /** Size of the omitted payload, in bytes. */
  payload_bytes: number;
}

/**
 * A recorded snapshot with its payload: the published JSON, verbatim.
 *
 * `payload` is a string and carries no type guarantee — parse it through
 * `parseRecordedSnapshot` rather than casting it to `WeatherSnapshot`.
 */
export interface WeatherSnapshotRecord {
  source_id: string;
  valid_time_ms: number;
  fetched_at_ms: number;
  received_at_ms: number;
  source: string;
  model: string;
  version: number;
  lat0: number;
  lon0: number;
  dlat: number;
  dlon: number;
  nlat: number;
  nlon: number;
  levels: string;
  payload: string;
}

export interface BboxQuery {
  north: number;
  south: number;
  east: number;
  west: number;
  start_ms?: number | null;
  end_ms?: number | null;
  limit: number;
}

/** Single-aircraft trajectory query. */
export interface TrajectoryQuery {
  hex_ident: string;
  start_ms?: number | null;
  end_ms?: number | null;
}

/** Summary of a single aircraft within a time window. */
export interface AircraftSummary {
  hex_ident: string;
  callsign: string | null;
  position_count: number;
  first_seen_ms: number;
  last_seen_ms: number;
  min_altitude: number | null;
  max_altitude: number | null;
}

/** Summary of a single flight segment (mirrors Rust FlightSummary). */
export interface FlightSummary {
  hex_ident: string;
  /** 0-based flight index per hex_ident within the query window. */
  flight_num: number;
  /** Unique identifier: "{hex_ident}_{flight_num}". */
  flight_id: string;
  callsign: string | null;
  position_count: number;
  first_seen_ms: number;
  last_seen_ms: number;
  min_altitude: number | null;
  max_altitude: number | null;
}

/** Query parameters for flight-segmented summary (mirrors Rust FlightSummaryQuery). */
export interface FlightSummaryQuery {
  start_ms?: number | null;
  end_ms?: number | null;
}

/** A single bucket in a time distribution histogram. */
export interface TimeDistributionBucket {
  bucket_ms: number;
  count: number;
}

/** Raw-message count for one (time bucket, SBS-1 transmission type) pair (mirrors Rust MessageTypeBucket). */
export interface MessageTypeBucket {
  bucket_ms: number;
  /** SBS-1 transmission type 1–8; null when the field could not be parsed. */
  transmission_type: number | null;
  count: number;
}

/** Which metric to count in each histogram bucket. */
export type TimeDistributionMetric = "positions" | "aircraft" | "raw_messages" | "flights" | "opensky_states";

/** Query parameters for time distribution (histogram). */
export interface TimeDistributionQuery {
  start_ms: number;
  end_ms: number;
  num_buckets: number;
  metric?: TimeDistributionMetric;
}

/** Stored stream a rate-statistics query measures (mirrors Rust `RateMetric`). */
export type RateMetric = "raw_messages" | "positions" | "opensky_states";

/** Query for message-rate statistics (mirrors Rust `RateStatsQuery`). */
export interface RateStatsQuery {
  start_ms: number;
  end_ms: number;
  num_buckets: number;
  metric: RateMetric;
  /** 0 = server default (24). */
  histogram_bins: number;
  /**
   * Silence at least this long is an outage. Leave unset: the desktop fills
   * in its connection monitor's "connection lost" threshold.
   */
  offline_gap_ms?: number;
}

/** Distribution of per-unit rates, in messages/s (mirrors Rust `RateSummary`). */
export interface RateSummary {
  mean: number;
  stddev: number;
  p05: number;
  p50: number;
  p95: number;
  max: number;
  /** Seconds in the statistics, quiet (zero-rate) seconds included. */
  active_seconds: number;
  /** Seconds left out as offline: silences of at least `RateStats.offline_gap_ms`. */
  offline_seconds: number;
}

export interface RateStatsBucket {
  bucket_ms: number;
  mean: number;
  stddev: number;
  p05: number;
  p50: number;
  p95: number;
  max: number;
}

/** One histogram bin: `lo <= rate < hi` (the last bin also takes the max). */
export interface HistogramBin {
  lo: number;
  hi: number;
  count: number;
}

/** Result of `get_rate_stats` (mirrors Rust `RateStats`). */
export interface RateStats {
  /** Counting unit in seconds: 1, or 60 for OpenSky. */
  resolution_s: number;
  bucket_width_ms: number;
  /** Outage threshold applied: the connection monitor's "connection lost" time. */
  offline_gap_ms: number;
  summary: RateSummary;
  buckets: RateStatsBucket[];
  histogram: HistogramBin[];
}

/** A receiver antenna's position (`adsb_data_engine::ReceiverPosition`). */
export interface ReceiverPosition {
  latitude: number;
  longitude: number;
  altitude_ft: number | null;
}

/** Who recorded a location period. */
export type LocationOrigin = "config" | "mqtt" | "cli" | "desktop" | "backfill";

/**
 * Where a receiver was during `[valid_from_ms, valid_to_ms)`; a null end
 * means it is still there. A receiver's history is a list of these (SCD2).
 */
export interface LocationPeriod {
  valid_from_ms: number;
  valid_to_ms: number | null;
  position: ReceiverPosition;
  origin: LocationOrigin;
  /** When this row was last written, not when it became valid. */
  recorded_at_ms: number;
  note: string | null;
}

/** A receiver the database knows, with where it is now. */
export interface ReceiverSummary {
  source_id: string;
  name: string | null;
  first_seen_ms: number;
  /** The open period, when the current location is known. */
  current: LocationPeriod | null;
  period_count: number;
}

/** An edit to one receiver's history (serde tag `kind`). */
export type LocationChange =
  | { kind: "observe"; position: ReceiverPosition; at_ms: number }
  | { kind: "move"; position: ReceiverPosition; at_ms: number }
  | { kind: "correct"; valid_from_ms: number; position: ReceiverPosition }
  | { kind: "remove"; valid_from_ms: number };

/** Query parameters for detection range analysis. */
export interface DetectionRangeQuery {
  /** Only this receiver's fixes; omitted = every receiver's. */
  source_id?: string | null;
  /**
   * Fallback position. Each fix is measured from its receiver's stored
   * location at the time; this is used only where no stored period covers it.
   */
  receiver_lat?: number | null;
  receiver_lon?: number | null;
  start_ms?: number | null;
  end_ms?: number | null;
  /** When set, each sector carries `band_counts` in bins of this width (NM). */
  band_width_nm?: number;
}

/** Query for positions quarantined as decode glitches. */
export interface RejectedPositionQuery {
  start_ms?: number | null;
  end_ms?: number | null;
  /** Most rows, newest first. Server default 500, capped at 5000. */
  limit?: number;
}

/** Why a position was set aside by the quarantine sweep. */
export type RejectionReason = "out_of_range" | "implausible_speed";

/** One position moved out of `positions` into `rejected_positions`. */
export interface RejectedPosition {
  hex_ident: string;
  callsign: string | null;
  latitude: number | null;
  longitude: number | null;
  altitude: number | null;
  timestamp_ms: number;
  source_id: string | null;
  reason: RejectionReason;
  /** From the receiver, when one was configured at rejection time. */
  distance_nm: number | null;
  rejected_at_ms: number;
  /** Speed rejects only: the lowest speed (kt) at which any neighbouring fix reaches it. */
  implied_speed_kt: number | null;
}

/** A page of rejected positions plus the total in the range. */
export interface RejectedPositionPage {
  total: number;
  rows: RejectedPosition[];
}

/** A single 10° azimuth sector in the detection range result. */
export interface DetectionRangeSector {
  /** Center bearing: 0, 10, 20, ..., 350. */
  bearing_deg: number;
  /** Maximum distance detected in this sector (nautical miles). */
  max_distance_nm: number;
  /** Number of positions observed in this sector. */
  position_count: number;
  /** Minimum altitude observed in this sector (feet), or null if no altitude data. */
  min_altitude: number | null;
  /** Maximum altitude observed in this sector (feet), or null if no altitude data. */
  max_altitude: number | null;
  /** Number of distinct flights observed in this sector. */
  flight_count: number;
  /**
   * Positions per distance bin (`band_width_nm` wide), trailing zeros trimmed.
   * Absent unless the query set `band_width_nm`.
   */
  band_counts?: number[];
}

/** Query parameters for hourly activity heatmap. */
export interface HourlyHeatmapQuery {
  start_ms: number;
  end_ms: number;
}

/** A single cell in the hourly activity heatmap (one day × one hour). */
export interface HourlyHeatmapCell {
  /** Midnight epoch ms of the calendar day (UTC). */
  day_ms: number;
  /** Hour of day (0–23). */
  hour: number;
  /** Number of distinct aircraft seen in this cell. */
  aircraft_count: number;
  /** Total number of position messages in this cell. */
  message_count: number;
  /** Total number of raw SBS-1 messages in this cell. */
  raw_message_count: number;
  /** Number of distinct flights in this cell. */
  flight_count: number;
}

/** Which metric the activity heatmap displays. */
export type HeatmapMetric = "aircraft" | "messages" | "raw_messages" | "flights";

/** Preview of a single table in an external database file. */
export interface TablePreview {
  row_count: number;
  oldest_timestamp_ms: number | null;
  newest_timestamp_ms: number | null;
}

/** Preview of an external database file before import. */
export interface ImportPreview {
  positions: TablePreview;
  raw_messages: TablePreview;
}

/** Result of a database import operation. */
export interface ImportResult {
  positions_imported: number;
  raw_messages_imported: number;
}

/** Storage availability status (mirrors Rust StorageAvailability). */
export type StorageAvailability = "available" | "released" | "unavailable";

/** Connection details of a running Quack server (mirrors Rust ShareInfo). */
export interface ShareInfo {
  listen_uri: string;
  listen_url: string;
  /**
   * Anyone holding this token has full read AND write access to every table —
   * the Quack server runs with permissive authorization. Treat it as a
   * credential, and never render it somewhere it could be shoulder-surfed.
   */
  token: string;
}

/**
 * Whether the database is exposed over Quack (mirrors Rust ShareStatus).
 *
 * Serde tags this with `state`, so the discriminant is `state`, not `type`.
 */
export type ShareStatus =
  | { state: "off" }
  | ({ state: "active" } & ShareInfo)
  | { state: "unavailable"; reason: string };

/** Recording state for independent DuckDB stream control (mirrors Rust RecordingState). */
export interface RecordingState {
  record_positions: boolean;
  record_raw: boolean;
}

/**
 * What a time range holds, counted without computing anything from it: the DB
 * History Browse step, shown before Load runs the analytics. Mirrors the
 * engine's `RangePreview`. `flight_count` uses the flight list's overlap rule,
 * so it is the length of the list Load returns.
 */
export interface RangePreview {
  aircraft_count: number;
  flight_count: number;
  position_count: number;
  raw_message_count: number;
  opensky_state_count: number;
  opensky_track_count: number;
  /** Waypoints those OpenSky tracks carry (sum of their `waypoint_count`). */
  opensky_track_position_count: number;
  /** First and last receiver position inside the range; null when empty. */
  first_ms: number | null;
  last_ms: number | null;
}

/** Storage statistics. */
export interface StorageStats {
  row_count: number;
  db_size_bytes: number;
  oldest_timestamp_ms: number | null;
  newest_timestamp_ms: number | null;
  raw_message_count: number;
  raw_db_size_bytes: number;
  flight_count: number;
  flight_size_bytes: number;
  status_event_count: number;
  /** Stored OpenSky state vectors: OpenSky's reports, never part of row_count. Absent from older servers. */
  opensky_state_count?: number;
  /** Stored OpenSky flights fetched from /tracks. */
  opensky_track_count?: number;
}

/** A single raw SBS-1 message stored for audit/replay (mirrors Rust RawSbsRecord). */
export interface RawSbsRecord {
  hex_ident: string;
  msg_type: string;
  transmission_type: number | null;
  timestamp: string;
  timestamp_ms: number;
  raw_message: string;
  source_id: string;
}

/** Query parameters for raw message retrieval (mirrors Rust RawMessageQuery). */
export interface RawMessageQuery {
  hex_ident: string;
  start_ms: number;
  end_ms: number;
}

/** Category of status event (mirrors Rust StatusEventType). */
export type StatusEventType = "feed" | "socket" | "pulsar" | "storage";

/** Status value within a status event (mirrors Rust StatusEventStatus). */
export type StatusEventStatus =
  | "AppStart"
  | "Started"
  | "Stopped"
  | "Connecting"
  | "Connected"
  | "Degraded"
  | "ConnectionLost"
  | "Disconnected"
  | "Released"
  | "Reclaimed"
  | "Error";

/** A status lifecycle event from the audit trail (mirrors Rust StatusEvent). */
export interface StatusEvent {
  timestamp_ms: number;
  event_type: StatusEventType;
  status: StatusEventStatus;
  detail: string | null;
  source_id: string | null;
}

/** Query parameters for status event retrieval (mirrors Rust StatusEventQuery). */
export interface StatusEventQuery {
  start_ms?: number | null;
  end_ms?: number | null;
  event_type?: StatusEventType | null;
  limit?: number | null;
}

// --- Events of Interest ---

export interface EventOfInterest {
  id: string;
  title: string;
  description: string;
  timestamp_ms: number;
  end_timestamp_ms: number | null;
  latitude: number | null;
  longitude: number | null;
  bbox_north: number | null;
  bbox_south: number | null;
  bbox_east: number | null;
  bbox_west: number | null;
  source: string;
  category: string | null;
  metadata: string | null;
  linked_hex_idents: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface CreateEventOfInterest {
  title: string;
  description: string;
  timestamp_ms: number;
  end_timestamp_ms?: number | null;
  latitude?: number | null;
  longitude?: number | null;
  bbox_north?: number | null;
  bbox_south?: number | null;
  bbox_east?: number | null;
  bbox_west?: number | null;
  source?: string | null;
  category?: string | null;
  metadata?: string | null;
  linked_hex_idents?: string | null;
}

export interface UpdateEventOfInterest {
  id: string;
  title: string;
  description: string;
  timestamp_ms: number;
  end_timestamp_ms?: number | null;
  latitude?: number | null;
  longitude?: number | null;
  bbox_north?: number | null;
  bbox_south?: number | null;
  bbox_east?: number | null;
  bbox_west?: number | null;
  source?: string | null;
  category?: string | null;
  metadata?: string | null;
  linked_hex_idents?: string | null;
}

export interface EventOfInterestQuery {
  start_ms?: number | null;
  end_ms?: number | null;
  source?: string | null;
  category?: string | null;
  limit?: number | null;
}

// --- Simulation scenarios ---
//
// Mirrors the `adsb-data-engine` serde output (snake_case). A scenario is a
// named, persisted collection of timed tracks — the artifact the Simulation
// Agent panel authors, as opposed to the session-only trajectories it generates.

export interface Scenario {
  id: string;
  name: string;
  description: string;
  origin_lat: number | null;
  origin_lng: number | null;
  tags: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  /** Number of tracks, computed by the list query. */
  track_count: number;
}

export interface ScenarioTrack {
  id: string;
  scenario_id: string;
  ordinal: number;
  /** Unique within its scenario — playback is keyed by this. */
  hex_ident: string;
  callsign: string;
  category: string;
  /** Seconds into the scenario's master clock at which this aircraft appears. */
  start_offset_s: number;
  /** `DynamicWaypoint[]` as JSON, stored verbatim by the engine. */
  waypoints_json: string;
  /** The `SimulateRequest` that produced this track. Null if hand-authored. */
  request_json: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface ScenarioWithTracks {
  scenario: Scenario;
  tracks: ScenarioTrack[];
}

export interface CreateScenario {
  name: string;
  description?: string | null;
  origin_lat?: number | null;
  origin_lng?: number | null;
  tags?: string | null;
}

export interface UpdateScenario {
  id: string;
  name: string;
  description?: string | null;
  origin_lat?: number | null;
  origin_lng?: number | null;
  tags?: string | null;
}

export interface CreateScenarioTrack {
  scenario_id: string;
  hex_ident: string;
  callsign: string;
  category: string;
  start_offset_s?: number | null;
  waypoints_json: string;
  request_json?: string | null;
}

/**
 * Only the editable fields; omitted ones keep their stored value.
 *
 * Waypoints are never edited in place — regenerating replaces the track.
 */
export interface UpdateScenarioTrack {
  id: string;
  callsign?: string | null;
  start_offset_s?: number | null;
  ordinal?: number | null;
}

export const DEFAULT_FILTERS: Filters = {
  callsign: "",
  callsignRegex: false,
  altitudeMin: 0,
  altitudeMax: 50000,
  speedMin: 0,
  speedMax: 600,
  includeImportedInFilter: false,
  source: "all",
  includeOpenSkyInFilter: true,
};

/**
 * Filters with the query (text or combined filter) and the ranges reset. The
 * regex mode and "include imported" are preferences, not filters: kept.
 */
export function clearFilters(f: Filters): Filters {
  return {
    ...DEFAULT_FILTERS,
    callsignRegex: f.callsignRegex,
    savedFilterId: null,
    includeImportedInFilter: f.includeImportedInFilter,
    includeOpenSkyInFilter: f.includeOpenSkyInFilter ?? true,
  };
}

/** Whether `clearFilters` would change anything that filters aircraft. */
export function hasActiveFilters(f: Filters): boolean {
  return (
    f.callsign.trim() !== "" ||
    !!f.savedFilterId ||
    f.altitudeMin !== DEFAULT_FILTERS.altitudeMin ||
    f.altitudeMax !== DEFAULT_FILTERS.altitudeMax ||
    f.speedMin !== DEFAULT_FILTERS.speedMin ||
    f.speedMax !== DEFAULT_FILTERS.speedMax ||
    (f.source ?? "all") !== "all"
  );
}

/** An airport from the flight-info source (adsbdb or hexdb). Mirrors `adsb_data_engine::Airport`. */
export interface Airport {
  icao: string;
  iata: string | null;
  name: string | null;
  city: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
}

/** Airframe details for one hex. `found: false` = the source does not know it. */
export interface AircraftInfo {
  hex_ident: string;
  found: boolean;
  icao_type: string | null;
  type_name: string | null;
  manufacturer: string | null;
  registration: string | null;
  owner: string | null;
  owner_country: string | null;
  photo_url: string | null;
  photo_thumb_url: string | null;
  /** Which source answered: "adsbdb" | "hexdb"; null/absent on older cache rows (adsbdb). */
  provider?: string | null;
  /** ICAO code of the operator ("EZY"), when the source gives one. */
  operator_icao?: string | null;
  fetched_at_ms: number;
}

/** Scheduled route for one callsign — not a filed flight plan. */
export interface FlightRoute {
  callsign: string;
  found: boolean;
  airline_name: string | null;
  airline_icao: string | null;
  airline_iata: string | null;
  origin: Airport | null;
  destination: Airport | null;
  /** Airports between origin and destination, in order (multi-stop flights). */
  stops?: Airport[];
  /** When the source last updated this route (ISO 8601), if it says. */
  updated_at?: string | null;
  /** Which source answered: "adsbdb" | "hexdb"; null/absent on older cache rows (adsbdb). */
  provider?: string | null;
  fetched_at_ms: number;
}

/** Answer of `get_flight_info`. Mirrors `adsb_data_server::flight_info::FlightInfo`. */
export interface FlightInfo {
  hex_ident: string;
  callsign: string | null;
  aircraft: AircraftInfo | null;
  route: FlightRoute | null;
  source: "cache" | "web" | "none";
  /** A refresh failed; cached data older than its TTL is shown. */
  stale: boolean;
  error: string | null;
  simulated: boolean;
  /** Every source asked for this answer ("adsbdb", "hexdb"), whether or not it knew. */
  sources?: string[];
}

// ---------------------------------------------------------------------------
// SQL workbook (adsb-data-engine/src/workbook, src-tauri/src/sql_workbook.rs)
// ---------------------------------------------------------------------------

export type SqlJobState = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out";

/** Where a remote session runs a query: pushed to the recorder, or pulled here. */
export type SqlExecution = "server" | "local";

export type SqlExportFormat = "csv" | "parquet" | "arrow" | "avro";

export type SqlJobKind = { kind: "query" } | { kind: "export"; format: SqlExportFormat; path: string };

/** A result column, typed by Arrow (e.g. `Int64`, `Utf8`). */
export interface SqlColumnInfo {
  name: string;
  data_type: string;
}

/** Everything known about a job, without its rows (Rust `JobInfo`). */
export interface SqlJobInfo {
  job_id: string;
  session_id: string;
  kind: SqlJobKind;
  sql: string;
  state: SqlJobState;
  execution: SqlExecution;
  submitted_at_ms: number;
  started_at_ms: number | null;
  finished_at_ms: number | null;
  queue_ms: number | null;
  exec_ms: number | null;
  /** Rows in the preview. */
  row_count: number | null;
  /** The result had more rows than the preview keeps. */
  truncated: boolean;
  columns: SqlColumnInfo[];
  /** Size of the written file, for a succeeded export. */
  output_bytes: number | null;
  error: string | null;
  /**
   * The remote session's connection was found gone (server restarted, out of
   * reach, or a stop it never answered): the session takes no further job.
   */
  session_lost: boolean;
}

export interface SqlSessionInfo {
  session_id: string;
  title: string;
  opened_at_ms: number;
  /** Runs against the recorder over Quack, not the embedded file. */
  remote: boolean;
}

/** A column a session can query, for completion. */
export interface SchemaColumn {
  database: string;
  schema: string;
  table: string;
  column: string;
  data_type: string;
}

export interface SqlHistoryEntry {
  id: string;
  session_title: string;
  sql: string;
  kind: string;
  execution: string;
  state: string;
  submitted_at_ms: number;
  queue_ms: number | null;
  exec_ms: number | null;
  row_count: number | null;
  truncated: boolean;
  error: string | null;
}

export interface SavedSqlQuery {
  id: string;
  name: string;
  sql: string;
  created_at_ms: number;
  updated_at_ms: number;
}

/** Creates a saved query without `id`, or renames / rewrites one. */
export interface UpsertSavedSqlQuery {
  id?: string;
  name: string;
  sql: string;
}
