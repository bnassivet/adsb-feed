/** Typed wrappers around Tauri invoke() for all backend commands. */
import { invoke } from "@tauri-apps/api/core";
import type {
  RangePreview,
  AircraftSummary,
  BboxQuery,
  Config,
  CreateEventOfInterest,
  CreateScenario,
  CreateScenarioTrack,
  DetectionRangeQuery,
  LocationChange,
  LocationPeriod,
  OpenSkyStateRow,
  OpenSkyTrackRow,
  ReceiverSummary,
  DetectionRangeSector,
  RejectedPositionPage,
  RejectedPositionQuery,
  FlightInfo,
  EventOfInterest,
  EventOfInterestQuery,
  FlightSummary,
  FlightSummaryQuery,
  HourlyHeatmapCell,
  HourlyHeatmapQuery,
  ImportPreview,
  ImportResult,
  MetricsSnapshot,
  PositionRecord,
  RawMessageQuery,
  RawSbsRecord,
  RecordingState,
  Scenario,
  ScenarioTrack,
  ScenarioWithTracks,
  StatusEvent,
  StatusEventQuery,
  StatusResponse,
  ShareInfo,
  ShareStatus,
  StorageAvailability,
  StorageMode,
  StorageStats,
  MessageTypeBucket,
  RateStats,
  RateStatsQuery,
  TimeDistributionBucket,
  TimeDistributionQuery,
  TrajectoryQuery,
  UpdateEventOfInterest,
  UpdateScenario,
  UpdateScenarioTrack,
  WeatherSnapshotKey,
  WeatherSnapshotMeta,
  WeatherSnapshotQuery,
  WeatherSnapshotRecord,
} from "./types";
import type { WeatherAvailability, WeatherServiceView, WeatherSnapshot } from "./weather";
import type {
  CreditsReport,
  OpenSkyArea,
  OpenSkyServiceView,
  OpenSkyTrack,
  StatesMessage,
  WatchAccepted,
} from "./opensky";
import type {
  AisMessageRow,
  AisMessageView,
  AisPositionRow,
  AisStationRow,
  AisStats,
  AisVesselRow,
  Station,
  Vessel,
} from "./ais";
import type { CountryAirspaces } from "./airspace";
import type { MetarSnapshot } from "./metar";
import type { RadarFrames, RadarSnapshot } from "./radar";
import type { SeamarkSnapshot } from "./seamark";
import type { WhatIsHereResult } from "./terrain";

export async function startFeed(): Promise<void> {
  return invoke("start_feed");
}

export async function stopFeed(): Promise<void> {
  return invoke("stop_feed");
}

export async function getStatus(): Promise<StatusResponse> {
  return invoke("get_status");
}

export async function getMetrics(): Promise<MetricsSnapshot> {
  return invoke("get_metrics");
}

/** The stack this window was launched for (`ADSB_STACK`), or null if unnamed. */
export async function getStack(): Promise<string | null> {
  return invoke("get_stack");
}

/** Where an IndexedDB database lives on disk, as found by `locate_tile_cache`. */
export interface DatabaseLocation {
  /** Directory holding the database's files; null until the first tile is stored. */
  path: string | null;
  /** The webview data directories searched. */
  searched: string[];
}

/** Find the tile cache's IndexedDB on disk. Display only; the webview owns the files. */
export async function locateTileCache(dbName: string): Promise<DatabaseLocation> {
  return invoke("locate_tile_cache", { dbName });
}

/** The last good weather snapshot, or null before one has arrived. */
/** Every receiver's latest grid, by receiver id (empty before any arrives). */
export async function getReceiverWeatherSnapshots(): Promise<Record<string, WeatherSnapshot>> {
  return invoke("get_receiver_weather_snapshots");
}

export async function getWeatherSnapshot(): Promise<WeatherSnapshot | null> {
  return invoke("get_weather_snapshot");
}

/**
 * Weather snapshots on disk, newest first, **without** their payloads.
 *
 * Distinct from {@link getWeatherSnapshot}, which is the live one held in
 * memory. A snapshot is ~16 KB, so the listing reports `payload_bytes` rather
 * than the content; fetch one whole with {@link getWeatherAt}.
 */
export async function getWeatherHistory(
  query: WeatherSnapshotQuery,
): Promise<WeatherSnapshotMeta[]> {
  return invoke("get_weather_history", { query });
}

/**
 * One recorded snapshot, with its payload verbatim.
 *
 * `null` for a model hour that was never recorded — absent is not an error.
 */
export async function getWeatherAt(
  key: WeatherSnapshotKey,
): Promise<WeatherSnapshotRecord | null> {
  return invoke("get_weather_at", { key });
}

/** Whether the weather layer can have data, and if not, why. */
export async function getWeatherAvailability(): Promise<WeatherAvailability> {
  return invoke("get_weather_availability");
}

/** What the weather service last reported over MQTT (the query side). */
export async function getWeatherService(): Promise<WeatherServiceView> {
  return invoke("get_weather_service");
}

/**
 * Asks the weather service to enable or disable fetching (the command side).
 * Resolves when the service has accepted the setting -- not when it has acted
 * on it: that arrives as an `adsb:weather-service` event.
 */
export async function setWeatherServiceEnabled(enabled: boolean): Promise<void> {
  return invoke("set_weather_service_enabled", { enabled });
}

export async function getConfig(): Promise<Config> {
  return invoke("get_config");
}

export async function saveConfig(config: Config): Promise<void> {
  return invoke("save_config", { config });
}

export async function validateConfig(config: Config): Promise<void> {
  return invoke("validate_config", { config });
}

// --- Historical query commands ---

export async function queryBbox(
  query: BboxQuery
): Promise<PositionRecord[]> {
  return invoke("query_bbox", { query });
}

export async function queryBboxArrow(
  query: BboxQuery
): Promise<ArrayBuffer> {
  return invoke("query_bbox_arrow", { query });
}

export async function getTrajectory(
  query: TrajectoryQuery
): Promise<PositionRecord[]> {
  return invoke("get_trajectory", { query });
}

export async function getTrajectoryBatchArrow(
  queries: [TrajectoryQuery, string][]
): Promise<ArrayBuffer> {
  return invoke("get_trajectories_batch_arrow", { queries });
}

export async function getAllTrajectoriesArrow(
  startMs?: number | null,
  endMs?: number | null
): Promise<ArrayBuffer> {
  return invoke("get_all_trajectories_arrow", {
    startMs: startMs ?? null,
    endMs: endMs ?? null,
  });
}

export async function getAircraftSummary(
  startMs?: number | null,
  endMs?: number | null
): Promise<AircraftSummary[]> {
  return invoke("get_aircraft_summary", {
    startMs: startMs ?? null,
    endMs: endMs ?? null,
  });
}

export async function getFlightSummary(
  query: FlightSummaryQuery
): Promise<FlightSummary[]> {
  return invoke("get_flight_summary", { query });
}

/** One summary row per aircraft in the window, as Arrow IPC: no cap on the row count. */
export async function getAircraftSummaryArrow(
  startMs?: number | null,
  endMs?: number | null
): Promise<ArrayBuffer> {
  return invoke("get_aircraft_summary_arrow", {
    startMs: startMs ?? null,
    endMs: endMs ?? null,
  });
}

export async function getFlightSummaryArrow(
  query: FlightSummaryQuery
): Promise<ArrayBuffer> {
  return invoke("get_flight_summary_arrow", { query });
}

export async function getTimeDistribution(
  query: TimeDistributionQuery
): Promise<TimeDistributionBucket[]> {
  return invoke("get_time_distribution", { query });
}

/** Message-rate statistics (mean, σ, percentiles, histogram) for one stored stream. */
export async function getRateStats(query: RateStatsQuery): Promise<RateStats> {
  return invoke("get_rate_stats", { query });
}

export async function getStorageStats(): Promise<StorageStats> {
  return invoke("get_storage_stats");
}

export async function getDetectionRange(
  query: DetectionRangeQuery
): Promise<DetectionRangeSector[]> {
  return invoke("get_detection_range", { query });
}

/** Every receiver the database knows, with its current location. */
export async function listReceivers(): Promise<ReceiverSummary[]> {
  return invoke("list_receivers");
}

/** One receiver's location history, oldest first. */
export async function getReceiverLocations(sourceId: string): Promise<LocationPeriod[]> {
  return invoke("get_receiver_locations", { sourceId });
}

/**
 * Edits one receiver's location history. Resolves to the new history, or
 * null when the edit changed nothing; rejects with the rule it broke.
 */
export async function applyReceiverChange(
  sourceId: string,
  change: LocationChange,
  note?: string
): Promise<LocationPeriod[] | null> {
  return invoke("apply_receiver_change", { sourceId, change, note: note ?? null });
}

/** Positions quarantined as decode glitches, newest first, with the range total. */
export async function getRejectedPositions(
  query: RejectedPositionQuery
): Promise<RejectedPositionPage> {
  return invoke("get_rejected_positions", { query });
}

/** Raw-message counts per (time bucket, transmission type). `metric` is ignored. */
export async function getMessageTypeDistribution(
  query: TimeDistributionQuery
): Promise<MessageTypeBucket[]> {
  return invoke("get_message_type_distribution", { query });
}

export async function getHourlyHeatmap(
  query: HourlyHeatmapQuery
): Promise<HourlyHeatmapCell[]> {
  return invoke("get_hourly_heatmap", { query });
}

/** What `[startMs, endMs]` holds, counted only: the DB History Browse step. */
export async function getRangePreview(startMs: number, endMs: number): Promise<RangePreview> {
  return invoke("get_range_preview", { startMs, endMs });
}

export async function getRawMessageCount(
  startMs?: number | null,
  endMs?: number | null
): Promise<number> {
  return invoke("get_raw_message_count", {
    startMs: startMs ?? null,
    endMs: endMs ?? null,
  });
}

/** One aircraft's recorded OpenSky states, position time in the window (epoch ms), oldest first. */
export async function getOpenSkyAircraftStates(
  icao24: string,
  startMs: number,
  endMs: number,
): Promise<OpenSkyStateRow[]> {
  return invoke("get_opensky_aircraft_states", { icao24, startMs, endMs });
}

/**
 * Every aircraft's stored OpenSky states in a window (epoch ms), grouped by
 * icao24, oldest first, as Arrow IPC: up to 500,000 rows by default. The only
 * bulk read of OpenSky states; decode with `arrowToOpenSkyStateRows`.
 */
export async function queryOpenSkyHistoryArrow(
  startMs: number,
  endMs: number,
  limit?: number | null
): Promise<ArrayBuffer> {
  return invoke("query_opensky_history_arrow", { startMs, endMs, limit: limit ?? null });
}

/**
 * Every stored OpenSky flight fetched from `/tracks` (the gap filler's
 * backfills) that overlaps a window (epoch ms): up to 5,000 by default.
 * Merged with the states by `openSkyTrackRowsToRecords`.
 */
export async function queryOpenSkyTracksHistory(
  startMs: number,
  endMs: number,
  limit?: number | null
): Promise<OpenSkyTrackRow[]> {
  return invoke("query_opensky_tracks_history", { startMs, endMs, limit: limit ?? null });
}

/** Stored OpenSky state vectors whose position time is in the range (epoch ms). */
export async function getOpenSkyStateCount(
  startMs?: number | null,
  endMs?: number | null
): Promise<number> {
  return invoke("get_opensky_state_count", {
    startMs: startMs ?? null,
    endMs: endMs ?? null,
  });
}

export async function getRawMessages(
  query: RawMessageQuery
): Promise<RawSbsRecord[]> {
  return invoke("get_raw_messages", { query });
}

export async function getRawMessagesArrow(
  query: RawMessageQuery
): Promise<ArrayBuffer> {
  return invoke("get_raw_messages_arrow", { query });
}

/**
 * Streams one aircraft's raw SBS-1 lines as `adsb:raw-messages` on every
 * flush (the details panel's Messages table); null stops it. Independent of
 * raw recording.
 */
export async function setRawWatch(hexIdent: string | null): Promise<void> {
  return invoke("set_raw_watch", { hexIdent });
}

// --- Recording state commands ---

export async function getRecordingState(): Promise<RecordingState> {
  return invoke("get_recording_state");
}

export async function setRecordingState(
  recording: RecordingState
): Promise<void> {
  return invoke("set_recording_state", { recording });
}

// --- Storage management commands ---

/** Storage mode currently in effect. */
export async function getStorageMode(): Promise<StorageMode> {
  return invoke<StorageMode>("get_storage_mode");
}

/**
 * Switch between embedded and remote storage.
 *
 * Applies immediately — the two modes open different database files, so the
 * history views change as soon as this resolves. Rejects with a readable
 * message if the daemon cannot be reached; storage is left unavailable rather
 * than silently reverted, because mode is explicit configuration.
 */
export async function setStorageMode(mode: StorageMode): Promise<StorageAvailability> {
  return invoke<StorageAvailability>("set_storage_mode", { mode });
}

export async function getStorageStatus(): Promise<StorageAvailability> {
  return invoke("get_storage_status");
}

export async function releaseStorage(): Promise<void> {
  return invoke("release_storage");
}

export async function reclaimStorage(): Promise<void> {
  return invoke("reclaim_storage");
}

export async function exportDatabase(targetPath: string): Promise<void> {
  return invoke("export_database", { targetPath });
}

// --- Quack sharing commands ---

/**
 * Expose the DuckDB database over Quack so other DuckDB clients can ATTACH.
 *
 * Idempotent — calling it while already sharing returns the running server's
 * details rather than starting a second one.
 */
export async function startSharing(): Promise<ShareInfo> {
  return invoke("start_sharing");
}

/** Stop exposing the database. No-op when sharing is not active. */
export async function stopSharing(): Promise<void> {
  return invoke("stop_sharing");
}

/** Current sharing state. Reports `off` when storage itself is unavailable. */
export async function sharingStatus(): Promise<ShareStatus> {
  return invoke("sharing_status");
}

export async function previewImportDatabase(path: string): Promise<ImportPreview> {
  return invoke("preview_import_database", { path });
}

export async function importDatabase(path: string): Promise<ImportResult> {
  return invoke("import_database", { path });
}

export async function swapDatabase(): Promise<string> {
  return invoke("swap_database");
}

// --- Status timeline commands ---

export async function getStatusTimeline(
  query: StatusEventQuery
): Promise<StatusEvent[]> {
  return invoke("get_status_timeline", { query });
}

// --- Events of interest commands ---

export async function createEventOfInterest(
  event: CreateEventOfInterest
): Promise<EventOfInterest> {
  return invoke("create_event_of_interest", { event });
}

export async function getEventsOfInterest(
  query: EventOfInterestQuery
): Promise<EventOfInterest[]> {
  return invoke("get_events_of_interest", { query });
}

export async function getEventOfInterest(
  id: string
): Promise<EventOfInterest> {
  return invoke("get_event_of_interest", { id });
}

export async function updateEventOfInterest(
  event: UpdateEventOfInterest
): Promise<EventOfInterest> {
  return invoke("update_event_of_interest", { event });
}

export async function deleteEventOfInterest(id: string): Promise<void> {
  return invoke("delete_event_of_interest", { id });
}

// --- Simulation scenario commands ---
//
// Every one of these rejects with "Storage not available" when DuckDB init
// failed or the connection was released; callers surface that as a disabled
// scenario UI rather than an error.

export async function listScenarios(): Promise<Scenario[]> {
  return invoke("list_scenarios");
}

export async function getScenario(id: string): Promise<ScenarioWithTracks> {
  return invoke("get_scenario", { id });
}

export async function createScenario(
  scenario: CreateScenario
): Promise<Scenario> {
  return invoke("create_scenario", { scenario });
}

export async function updateScenario(
  scenario: UpdateScenario
): Promise<Scenario> {
  return invoke("update_scenario", { scenario });
}

export async function deleteScenario(id: string): Promise<void> {
  return invoke("delete_scenario", { id });
}

export async function createScenarioTrack(
  track: CreateScenarioTrack
): Promise<ScenarioTrack> {
  return invoke("create_scenario_track", { track });
}

export async function updateScenarioTrack(
  track: UpdateScenarioTrack
): Promise<ScenarioTrack> {
  return invoke("update_scenario_track", { track });
}

export async function deleteScenarioTrack(id: string): Promise<void> {
  return invoke("delete_scenario_track", { id });
}

export async function reorderScenarioTracks(
  scenarioId: string,
  trackIds: string[]
): Promise<void> {
  // Tauri converts snake_case command args from camelCase automatically.
  return invoke("reorder_scenario_tracks", { scenarioId, trackIds });
}

/**
 * OpenAIP airspaces for the configured countries (`ADSB_OPENAIP_COUNTRIES`),
 * cached by Rust per AIRAC cycle. Never rejects for a missing key or an
 * outage: each country carries its own `origin` and `error`.
 */
export async function getAirspaces(): Promise<CountryAirspaces[]> {
  return invoke("get_airspaces");
}

/**
 * Latest METAR per station within `radiusNm` of a point (the receiver), from
 * AviationWeather.gov via Rust's in-memory cache. `force` bypasses the
 * 5-minute cache but not its 60 s floor. A failed refresh resolves with the
 * previous reports and an `error`, rather than rejecting.
 */
export async function getMetars(lat: number, lng: number, radiusNm: number, force: boolean): Promise<MetarSnapshot> {
  return invoke("get_metars", { lat, lng, radiusNm, force });
}

/**
 * Météo-France rain radar around a point (the receiver): the latest 5-minute
 * image as a coloured Web Mercator PNG with its bounds and colour scale. A
 * failed refresh resolves with the previous image and an `error`.
 */
export async function getRadar(lat: number, lng: number, radiusNm: number, force: boolean): Promise<RadarSnapshot> {
  return invoke("get_radar", { lat, lng, radiusNm, force });
}

/**
 * The last hour of radar images that `get_radar` kept, oldest first, for the
 * animation. Downloads nothing; frames in `knownMs` come back without their image.
 */
export async function getRadarFrames(lat: number, lng: number, radiusNm: number, knownMs: number[]): Promise<RadarFrames> {
  return invoke("get_radar_frames", { lat, lng, radiusNm, knownMs });
}

/**
 * Seamark descriptions (OpenStreetMap tags via Overpass) for the 2° cells
 * under a view. Cached on disk for a week per cell; a first load can take a
 * minute. Rejects a view wider than six cells.
 */
export async function getSeamarks(south: number, west: number, north: number, east: number): Promise<SeamarkSnapshot> {
  return invoke("get_seamarks", { south, west, north, east });
}

/** Ground height under a point, metres (0 at sea), from Terrarium tiles cached on disk. */
export async function getGroundElevation(lat: number, lng: number): Promise<number> {
  return invoke("get_ground_elevation", { lat, lng });
}

/**
 * Airframe and route of one live aircraft from the web (adsbdb), cached in
 * DuckDB. Never fails as a whole: problems come back in `error`.
 */
export async function getFlightInfo(hexIdent: string, callsign: string | null): Promise<FlightInfo> {
  return invoke("get_flight_info", { hexIdent, callsign });
}

/** The aircraft's photo thumbnail as a `data:` URL, or null. Call `getFlightInfo` first. */
export async function getAircraftPhoto(hexIdent: string): Promise<string | null> {
  return invoke("get_aircraft_photo", { hexIdent });
}

/** Ground height and sea depth at a point, each with its own error. */
export async function whatIsHere(lat: number, lng: number): Promise<WhatIsHereResult> {
  return invoke("what_is_here", { lat, lng });
}

// ── OpenSky gap filler ──────────────────────────────────────────────────────
// Every call goes through Rust to the OpenSky service's control API, so the
// webview needs no CSP entry for it. What the service then does arrives as
// `adsb:opensky` (polls) and `adsb:opensky-service` (status) events.

/** What the OpenSky service last reported over MQTT. */
export async function getOpenSkyService(): Promise<OpenSkyServiceView> {
  return invoke("get_opensky_service");
}

/** The last OpenSky poll the backend holds, or null. */
export async function getOpenSkyStates(): Promise<StatesMessage | null> {
  return invoke("get_opensky_states");
}

/** Sets and renews this desktop's watch list (a 60 s lease at the service). */
export async function setOpenSkyWatch(
  icao24: string[],
  areas: OpenSkyArea[],
): Promise<WatchAccepted> {
  return invoke("set_opensky_watch", { icao24, areas });
}

/** Drops this desktop's watch list at once. */
export async function clearOpenSkyWatch(): Promise<void> {
  return invoke("clear_opensky_watch");
}

/** Pauses or resumes the service's polling; confirmed by its status. */
export async function setOpenSkyEnabled(enabled: boolean): Promise<void> {
  return invoke("set_opensky_enabled", { enabled });
}

/** OpenSky credits spent per hour, last 24 h. */
export async function getOpenSkyCredits(): Promise<CreditsReport> {
  return invoke("get_opensky_credits");
}

export interface OpenSkyTrackReply {
  /** null when OpenSky has no such flight. */
  track: OpenSkyTrack | null;
  /** Served from storage (a settled past flight already recorded): no credits spent. */
  stored: boolean;
}

/**
 * An aircraft's OpenSky track: its live flight (4 credits), or with `time`
 * (epoch s, last 30 days) the flight it was on then (4 credits within a day,
 * about 30 beyond) -- or nothing, when that past flight is already stored.
 */
export async function getOpenSkyTrack(icao24: string, time?: number): Promise<OpenSkyTrackReply> {
  return invoke("get_opensky_track", time === undefined ? { icao24 } : { icao24, time });
}

// ── AIS (ships) ─────────────────────────────────────────────────────────────

/** Every ship in the live picture (for a Live AIS tab mounting between batches). */
export async function getAisVessels(): Promise<Vessel[]> {
  return invoke("get_ais_vessels");
}

/** Every base station and aid to navigation in the live picture. */
export async function getAisStations(): Promise<Station[]> {
  return invoke("get_ais_stations");
}

/** The last text, binary and link-management messages, oldest first. */
export async function getAisMessages(): Promise<AisMessageView[]> {
  return invoke("get_ais_messages");
}

/** Messages received per type since the app started. */
export async function getAisStats(): Promise<AisStats> {
  return invoke("get_ais_stats");
}

/** Recorded stations heard in a time range (epoch ms). */
export async function queryAisStationsHistory(startMs: number, endMs: number): Promise<AisStationRow[]> {
  return invoke("query_ais_stations_history", { startMs, endMs });
}

/** Recorded AIS messages in a time range (epoch ms), newest first. */
export async function queryAisMessagesHistory(
  startMs: number,
  endMs: number,
  types?: number[] | null,
  limit?: number | null,
): Promise<AisMessageRow[]> {
  return invoke("query_ais_messages_history", { startMs, endMs, types: types ?? null, limit: limit ?? null });
}

/** Recorded ship positions in a time range (epoch ms), optionally of one MMSI. */
export async function queryAisTracksHistory(
  startMs: number,
  endMs: number,
  mmsi?: number | null,
  limit?: number | null,
): Promise<AisPositionRow[]> {
  return invoke("query_ais_tracks_history", { startMs, endMs, mmsi: mmsi ?? null, limit: limit ?? null });
}

/** Vessels seen in a time range (epoch ms), with their static data. */
export async function queryAisVesselsHistory(
  startMs: number,
  endMs: number,
): Promise<AisVesselRow[]> {
  return invoke("query_ais_vessels_history", { startMs, endMs });
}
