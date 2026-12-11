"use client";
import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import { RADAR_BAND_WIDTH_NM } from "@/lib/detection-radar";
import { getStorageStats, getAircraftSummaryArrow, getFlightSummaryArrow, getTrajectoryBatchArrow, getAllTrajectoriesArrow, getTimeDistribution, getDetectionRange, getHourlyHeatmap, getRawMessageCount, getMessageTypeDistribution, getOpenSkyStateCount, queryOpenSkyHistoryArrow, queryOpenSkyTracksHistory } from "@/lib/commands";
import { arrowToTracks, arrowToFlightSummaries, arrowToAircraftSummaries, arrowToOpenSkyStateRows } from "@/lib/arrow-utils";
import { openSkyRowsToHistoryTracks, openSkyTrackRowsToRecords } from "@/lib/opensky-history-tracks";
import { countFlightSources, type DbFlightRow, type FlightSource } from "@/lib/db-flight-sources";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import type { AircraftSummary, AircraftTrack, DetectionRangeSector, FlightSummary, HourlyHeatmapCell, MessageTypeBucket, StorageStats, TimeDistributionBucket, TimeDistributionMetric, TimeGranularity, TimeRangePreset, RejectedPosition } from "@/lib/types";
import { useDisplayTz, type DisplayTzMode } from "@/hooks/useDisplayTz";
import { formatBytes, fromZonedInput, toZonedInput } from "@/lib/format";
import { granularityToNumBuckets } from "@/lib/db-history-analytics";
import { DBHistoryAnalytics } from "./DBHistoryAnalytics";
import { StatusTimeline } from "./StatusTimeline";
import { RejectedPositions } from "./RejectedPositions";
import { OpenSkyCreditsChart } from "./OpenSkyCreditsChart";
import { RateStatsView } from "./RateStatsPanel";
import { useDbRateStats } from "@/hooks/useDbRateStats";
import { browseReducer, initialBrowseState } from "@/lib/browse-reducer";
import { DataGrid, type GridGroup } from "./data-grid/DataGrid";
import { buildFlightColumns, SOURCE_CLASS, SOURCE_LABEL } from "./db-history/flightColumns";

/** Order of the per-source counts beside the flight total. */
const COUNT_ORDER: FlightSource[] = ["receiver", "mixed", "opensky"];

/** localStorage key of the "Include OpenSky flights" toggle. */
export const INCLUDE_OPENSKY_FLIGHTS_KEY = "adsb-dbhist-include-opensky";

interface Props {
  onLoadTracks: (tracks: AircraftTrack[]) => void;
  onClearTracks: () => void;
  dbHistoryCount: number;
  /** Called when summaries are fetched (for analytics) */
  onSummariesLoaded?: (summaries: AircraftSummary[]) => void;
  /** Called with time range when browse is triggered (for time distribution query) */
  onBrowse?: (startMs: number, endMs: number) => void;
  /** Receiver location for detection range analysis. */
  /**
   * The receiver whose radar to draw. Its stored location history places
   * every fix; `receiverLat/Lon` is only the fallback for fixes it does
   * not cover.
   */
  receiverSourceId?: string | null;
  receiverLat?: number | null;
  receiverLon?: number | null;
  /** Add selected tracks to analysis mode (additive). */
  onAddToAnalysis?: (tracks: AircraftTrack[]) => void;
  /** Switch the dashboard to analysis mode after loading. */
  onSwitchToAnalysis?: () => void;
  /** Rejected positions drawn on the map; owned by the page so they outlive this panel. */
  rejectedShown?: RejectedPosition[];
  onRejectedShownChange?: (shown: RejectedPosition[]) => void;
}

const flightKey = (f: FlightSummary) => f.flight_id;

/** Preset durations in ms. */
const PRESET_DURATIONS: Record<Exclude<TimeRangePreset, "custom">, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "48h": 48 * 60 * 60 * 1000,
  "1w": 7 * 24 * 60 * 60 * 1000,
  "2w": 14 * 24 * 60 * 60 * 1000,
  "1m": 30 * 24 * 60 * 60 * 1000,
  "3m": 90 * 24 * 60 * 60 * 1000,
};

const PRESETS: TimeRangePreset[] = ["24h", "48h", "1w", "2w", "1m", "3m", "custom"];

const TZ_MODES: { mode: DisplayTzMode; label: string }[] = [
  { mode: "local", label: "Local" },
  { mode: "utc", label: "UTC" },
  { mode: "source", label: "Source" },
];

export function DBHistoryContent({
  onLoadTracks,
  onClearTracks,
  dbHistoryCount,
  onSummariesLoaded,
  onBrowse,
  receiverSourceId,
  receiverLat,
  receiverLon,
  onAddToAnalysis,
  onSwitchToAnalysis,
  rejectedShown,
  onRejectedShownChange,
}: Props) {
  const { formatTime, resolvedTzName, zoneName, tzMode, setTzMode, sourceTzName } = useDisplayTz();
  // "Source" differs from Local only when dump1090's zone is set explicitly.
  const tzModes = TZ_MODES.filter((m) => m.mode !== "source" || sourceTzName !== "Local" || tzMode === "source");
  const [stats, setStats] = useState<StorageStats | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [browse, dispatch] = useReducer(browseReducer, initialBrowseState);
  const { browsing, loading, batchLoading, summaries, flightSummaries, flightRows, openSkyByFlight, timeBuckets, detectionSectors, heatmapCells, rawMessageCount, openSkyStateCount, messageTypeBuckets, selectedFlights } = browse;

  // Flight list: a DataGrid with one group. `dispatch` is stable, so the columns change
  // only with the display time zone.
  const flightColumns = useMemo(
    () => buildFlightColumns({ formatTime, onToggleSelected: flightId => dispatch({ type: "TOGGLE_FLIGHT", flightId }) }),
    [formatTime, dispatch],
  );
  const flightGroups = useMemo<GridGroup<DbFlightRow>[]>(
    () => [{ id: "flights", label: "Flights", rows: flightRows }],
    [flightRows],
  );
  // Flights the grid's search and filters leave, for "Select shown".
  const [shownFlightIds, setShownFlightIds] = useState<readonly string[]>([]);
  const sourceCounts = useMemo(() => countFlightSources(flightRows), [flightRows]);
  const flightById = useMemo(() => new Map(flightRows.map(f => [f.flight_id, f])), [flightRows]);
  // Off by default: OpenSky flights cost a query over every stored state in the range.
  const [includeOpenSky, setIncludeOpenSky] = useLocalStorage<boolean>(INCLUDE_OPENSKY_FLIGHTS_KEY, false);

  // Controlled time range state
  const now = Date.now();
  const [preset, setPreset] = useState<TimeRangePreset>("24h");
  const [startMs, setStartMs] = useState(() => now - PRESET_DURATIONS["24h"]);
  const [endMs, setEndMs] = useState(() => now);
  const [rejectedOpen, setRejectedOpen] = useState(false);
  const [ratesOpen, setRatesOpen] = useState(false);
  // Queries only while its section is open, over the browsed range.
  const rateStats = useDbRateStats(ratesOpen, { startMs, endMs });
  const [granularity, setGranularity] = useState<TimeGranularity>("1h");
  const [timeMetric, setTimeMetric] = useState<TimeDistributionMetric>("positions");

  useEffect(() => {
    getStorageStats().then((result) => {
      if (typeof result === "string") {
        setUnavailable(true);
      } else {
        setStats(result as StorageStats);
      }
    });
  }, []);

  const doBrowse = useCallback(async (start: number, end: number, gran: TimeGranularity = granularity, met: TimeDistributionMetric = timeMetric, withOpenSky: boolean = includeOpenSky) => {
    dispatch({ type: "START_BROWSE" });
    onBrowse?.(start, end);

    const numBuckets = granularityToNumBuckets(gran, end - start);
    const hasFallback = receiverLat != null && receiverLon != null;
    const hasReceiver = hasFallback || receiverSourceId != null;

    const promises: [
      Promise<AircraftSummary[] | string>,
      Promise<FlightSummary[] | string>,
      Promise<TimeDistributionBucket[] | string>,
      Promise<DetectionRangeSector[] | string>,
      Promise<HourlyHeatmapCell[] | string>,
      Promise<number | string>,
      Promise<MessageTypeBucket[]>,
      Promise<number>,
    ] = [
      getAircraftSummaryArrow(start, end)
        .then(bytes => bytes instanceof ArrayBuffer ? arrowToAircraftSummaries(bytes) : []),
      getFlightSummaryArrow({ start_ms: start, end_ms: end })
        .then(bytes => bytes instanceof ArrayBuffer ? arrowToFlightSummaries(bytes) : []),
      getTimeDistribution({ start_ms: start, end_ms: end, num_buckets: numBuckets, metric: met }),
      hasReceiver
        ? getDetectionRange({
            source_id: receiverSourceId ?? null,
            receiver_lat: hasFallback ? receiverLat : null,
            receiver_lon: hasFallback ? receiverLon : null,
            start_ms: start,
            end_ms: end,
            band_width_nm: RADAR_BAND_WIDTH_NM,
          })
        : Promise.resolve([]),
      getHourlyHeatmap({ start_ms: start, end_ms: end }),
      getRawMessageCount(start, end),
      // Same bucketing as the histogram so stacked bars line up with its totals.
      // Optional: a failure must not take the rest of the browse down with it.
      getMessageTypeDistribution({ start_ms: start, end_ms: end, num_buckets: numBuckets })
        .then((r) => (Array.isArray(r) ? r : []))
        .catch(() => []),
      // Optional too: a server without OpenSky recording answers 0 or fails.
      getOpenSkyStateCount(start, end)
        .then((n) => (typeof n === "number" ? n : 0))
        .catch(() => 0),
    ];

    // OpenSky flights, only when asked for: the recorded states merged with
    // the flights fetched from /tracks (the gap filler's backfills). Each read
    // is optional: a server without OpenSky recording fails or answers
    // nothing, and the receiver's flights still list.
    const openSkyFlights: Promise<AircraftTrack[]> = withOpenSky
      ? Promise.all([
          queryOpenSkyHistoryArrow(start, end)
            .then((bytes) => (bytes instanceof ArrayBuffer ? arrowToOpenSkyStateRows(bytes) : []))
            .catch(() => []),
          queryOpenSkyTracksHistory(start, end)
            .then((rows) => (Array.isArray(rows) ? openSkyTrackRowsToRecords(rows, start, end) : []))
            .catch(() => []),
        ]).then(([rows, waypoints]) => openSkyRowsToHistoryTracks(rows, undefined, waypoints))
      : Promise.resolve([]);

    const [[summaryResults, flightResults, timeResults, rangeResults, heatmapResults, rawCountResult, typeResults, openSkyCount], openSkyTracks] =
      await Promise.all([Promise.all(promises), openSkyFlights]);

    const sums = typeof summaryResults === "string" ? [] : (summaryResults as AircraftSummary[]);
    const flights = typeof flightResults === "string" ? [] : (flightResults as FlightSummary[]);
    const buckets = typeof timeResults === "string" ? [] : (timeResults as TimeDistributionBucket[]);
    const sectors = typeof rangeResults === "string" ? [] : (rangeResults as DetectionRangeSector[]);
    const heatmap = typeof heatmapResults === "string" ? [] : (heatmapResults as HourlyHeatmapCell[]);
    const rawCount = typeof rawCountResult === "number" ? rawCountResult : 0;

    dispatch({
      type: "BROWSE_RESULTS",
      summaries: sums,
      flightSummaries: flights,
      openSkyFlights: openSkyTracks,
      timeBuckets: buckets,
      detectionSectors: sectors,
      heatmapCells: heatmap,
      rawMessageCount: rawCount,
      openSkyStateCount: openSkyCount,
      messageTypeBuckets: typeResults,
    });
    onSummariesLoaded?.(sums);
  }, [granularity, timeMetric, onBrowse, onSummariesLoaded, receiverSourceId, receiverLat, receiverLon, dispatch, includeOpenSky]);

  function handlePresetClick(p: TimeRangePreset) {
    setPreset(p);
    if (p !== "custom") {
      const newEnd = Date.now();
      const newStart = newEnd - PRESET_DURATIONS[p];
      setStartMs(newStart);
      setEndMs(newEnd);
      doBrowse(newStart, newEnd);
    }
  }

  function handleBrowse() {
    doBrowse(startMs, endMs);
  }

  function handleRefreshBrowse() {
    if (preset !== "custom") {
      // Re-anchor to "now" so the window slides forward
      const newEnd = Date.now();
      const newStart = newEnd - PRESET_DURATIONS[preset];
      setStartMs(newStart);
      setEndMs(newEnd);
      doBrowse(newStart, newEnd);
    } else {
      doBrowse(startMs, endMs);
    }
  }

  function handleZoom(zoomStart: number, zoomEnd: number) {
    setPreset("custom");
    setStartMs(zoomStart);
    setEndMs(zoomEnd);
    doBrowse(zoomStart, zoomEnd);
  }

  function handleGranularityChange(g: TimeGranularity) {
    setGranularity(g);
    if (browsing) {
      doBrowse(startMs, endMs, g);
    }
  }

  function handleTimeMetricChange(m: TimeDistributionMetric) {
    setTimeMetric(m);
    if (browsing) {
      doBrowse(startMs, endMs, granularity, m);
    }
  }

  async function handleRefreshStats() {
    setRefreshing(true);
    const result = await getStorageStats();
    if (typeof result === "string") {
      setUnavailable(true);
    } else {
      setStats(result as StorageStats);
    }
    setRefreshing(false);
  }

  /** The OpenSky tracks that go with these rows: built at browse time, no query. */
  function openSkyTracksOf(rows: DbFlightRow[]): AircraftTrack[] {
    const seen = new Set<AircraftTrack>();
    for (const f of rows) for (const t of openSkyByFlight.get(f.flight_id) ?? []) seen.add(t);
    return [...seen];
  }

  async function handleLoadTrajectory(flight: DbFlightRow) {
    const tracks: AircraftTrack[] = [];
    if (flight.source !== "opensky") {
      const bytes = await getTrajectoryBatchArrow([
        [{ hex_ident: flight.hex_ident, start_ms: flight.first_seen_ms, end_ms: flight.last_seen_ms }, flight.flight_id],
      ]);
      if (bytes instanceof ArrayBuffer && bytes.byteLength > 0) tracks.push(...arrowToTracks(bytes, [flight]));
    }
    tracks.push(...openSkyTracksOf([flight]));
    if (tracks.length > 0) onLoadTracks(tracks);
  }

  function toggleSelectAll() {
    dispatch({ type: "TOGGLE_ALL" });
  }

  /** Chunk size for batched IPC — large enough to minimize round-trips, small enough to avoid one giant transfer. */
  const BATCH_CHUNK_SIZE = 1000;

  async function fetchSelectedTracks(selected: FlightSummary[]): Promise<AircraftTrack[]> {
    if (selected.length === 0) return [];

    // Single IPC call with Arrow binary — 1 Mutex acquisition, ~4x less data
    const queries: [{ hex_ident: string; start_ms?: number | null; end_ms?: number | null }, string][] =
      selected.map(f => [
        { hex_ident: f.hex_ident, start_ms: f.first_seen_ms, end_ms: f.last_seen_ms },
        f.flight_id,
      ]);

    const bytes = await getTrajectoryBatchArrow(queries);
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength === 0) return [];
    return arrowToTracks(bytes, selected);
  }

  /**
   * Chunked batch fetch: detects "select all" for fast-path single query,
   * otherwise splits into groups of BATCH_CHUNK_SIZE. Accumulates all tracks
   * and returns them in a single batch to avoid O(n²) marker cascades.
   */
  async function fetchSelectedTracksChunked(): Promise<AircraftTrack[]> {
    const rows = flightRows.filter(f => selectedFlights.has(f.flight_id));
    const receiverTracks = await fetchReceiverTracksChunked(rows.filter(f => f.source !== "opensky"));
    return [...receiverTracks, ...openSkyTracksOf(rows)];
  }

  /** The receiver's positions for these flights (Receiver and Mixed rows). */
  async function fetchReceiverTracksChunked(selected: FlightSummary[]): Promise<AircraftTrack[]> {
    if (selected.length === 0) return [];

    // Fast path: every receiver flight — single query joining positions with flights, filtered by time range
    if (selected.length === flightSummaries.length) {
      const bytes = await getAllTrajectoriesArrow(startMs, endMs);
      if (!(bytes instanceof ArrayBuffer) || bytes.byteLength === 0) return [];
      return arrowToTracks(bytes, flightSummaries);
    }

    // Small selections: single IPC call (no chunking overhead)
    if (selected.length <= BATCH_CHUNK_SIZE) {
      return fetchSelectedTracks(selected);
    }

    const allTracks: AircraftTrack[] = [];
    for (let i = 0; i < selected.length; i += BATCH_CHUNK_SIZE) {
      const chunk = selected.slice(i, i + BATCH_CHUNK_SIZE);
      const queries: [{ hex_ident: string; start_ms?: number | null; end_ms?: number | null }, string][] =
        chunk.map(f => [
          { hex_ident: f.hex_ident, start_ms: f.first_seen_ms, end_ms: f.last_seen_ms },
          f.flight_id,
        ]);

      const bytes = await getTrajectoryBatchArrow(queries);
      if (bytes instanceof ArrayBuffer && bytes.byteLength > 0) {
        const tracks = arrowToTracks(bytes, chunk);
        allTracks.push(...tracks);
      }
    }
    return allTracks;
  }

  async function handleBatchLoadToLive() {
    dispatch({ type: "SET_BATCH_LOADING", loading: true });
    const tracks = await fetchSelectedTracksChunked();
    if (tracks.length > 0) onLoadTracks(tracks);
    dispatch({ type: "SET_BATCH_LOADING", loading: false });
  }

  async function handleBatchLoadToAnalysis() {
    if (!onAddToAnalysis) return;
    dispatch({ type: "SET_BATCH_LOADING", loading: true });
    const tracks = await fetchSelectedTracksChunked();
    if (tracks.length > 0) {
      onAddToAnalysis(tracks);
      onSwitchToAnalysis?.();
    }
    dispatch({ type: "SET_BATCH_LOADING", loading: false });
  }

  if (unavailable) {
    return (
      <div className="px-3 py-2 text-xs text-slate-500 italic" data-testid="dbhist-unavailable">
        History unavailable
      </div>
    );
  }

  if (!stats) {
    return <div className="px-3 py-2 text-xs text-slate-500">Loading…</div>;
  }

  return (
    <div className="flex flex-col gap-1">
      {/* Stats — foldable section */}
      <details open className="group border-b border-slate-800" data-testid="dbhist-stats-section">
        <summary className="flex items-center gap-1.5 cursor-pointer select-none px-3 py-1.5 text-xs font-semibold text-slate-400 list-none [&::-webkit-details-marker]:hidden">
          <span className="text-[10px] transition-transform duration-150 group-open:rotate-90">▶</span>
          <span className="flex-1 text-[10px] uppercase tracking-wide text-slate-500">DB Stats</span>
          <button
            onClick={(e) => { e.preventDefault(); handleRefreshStats(); }}
            disabled={refreshing}
            aria-label="Refresh stats"
            title="Refresh stats"
            className="text-slate-500 hover:text-slate-300 transition disabled:opacity-40 leading-none"
          >
            {refreshing ? "…" : "↻"}
          </button>
        </summary>
        <div className="px-3 pb-1.5 text-xs text-slate-400 space-y-0.5">
          <div className="flex justify-between" data-testid="dbhist-row-count">
            <span>Records</span>
            <span className="text-slate-300">{stats.row_count.toLocaleString()}</span>
          </div>
          <div className="flex justify-between" data-testid="dbhist-flight-count">
            <span>Flights</span>
            <span className="text-slate-300">{stats.flight_count.toLocaleString()}</span>
          </div>
          <div className="flex justify-between" data-testid="dbhist-flight-size">
            <span>Flights size</span>
            <span className="text-slate-300">{formatBytes(stats.flight_size_bytes)}</span>
          </div>
          <div className="flex justify-between" data-testid="dbhist-raw-count">
            <span>Raw msgs</span>
            <span className="text-slate-300">{stats.raw_message_count.toLocaleString()}</span>
          </div>
          <div className="flex justify-between" data-testid="dbhist-raw-size">
            <span>Raw size</span>
            <span className="text-slate-300">{formatBytes(stats.raw_db_size_bytes)}</span>
          </div>
          {(stats.opensky_state_count ?? 0) > 0 && (
            <div className="flex justify-between" data-testid="dbhist-opensky-states" title="OpenSky state vectors recorded beside, never into, the receiver's positions">
              <span>OpenSky states</span>
              <span className="text-violet-300">{(stats.opensky_state_count ?? 0).toLocaleString()}</span>
            </div>
          )}
          {(stats.opensky_track_count ?? 0) > 0 && (
            <div className="flex justify-between" data-testid="dbhist-opensky-tracks" title="Flights fetched from OpenSky /tracks">
              <span>OpenSky tracks</span>
              <span className="text-violet-300">{(stats.opensky_track_count ?? 0).toLocaleString()}</span>
            </div>
          )}
          <div className="flex justify-between" data-testid="dbhist-db-size">
            <span>Total size</span>
            <span className="text-slate-300">{formatBytes(stats.db_size_bytes)}</span>
          </div>
          <div className="flex justify-between">
            <span>Oldest</span>
            <span className="text-slate-300">{stats.oldest_timestamp_ms !== null ? formatTime(stats.oldest_timestamp_ms) : "—"}</span>
          </div>
          <div className="flex justify-between">
            <span>Newest</span>
            <span className="text-slate-300">{stats.newest_timestamp_ms !== null ? formatTime(stats.newest_timestamp_ms) : "—"}</span>
          </div>
        </div>
      </details>

      {/* OpenSky credits: always the last 24 h, whatever range is loaded.
          Renders nothing when no OpenSky service answers. */}
      <OpenSkyCreditsChart />

      {/* Preset time range pills */}
      <div className="px-3 py-1">
        <div className="flex justify-between items-center mb-1">
          <span className="text-[10px] text-slate-500 uppercase">Time Range</span>
          {/* The display zone, shared with Settings: times, charts and the custom range follow it. */}
          <div role="group" aria-label="Display time zone" data-testid="dbhist-tz" className="ml-auto mr-1 flex gap-0.5">
            {tzModes.map(({ mode, label }) => (
              <button
                key={mode}
                type="button"
                onClick={() => setTzMode(mode)}
                aria-pressed={tzMode === mode}
                title={tzMode === mode ? zoneName : undefined}
                data-testid={`dbhist-tz-${mode}`}
                className={`px-1 py-0.5 text-[10px] rounded transition-colors ${
                  tzMode === mode ? "bg-cyan-900/60 text-cyan-300" : "text-slate-500 hover:text-slate-400"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {browsing && (
            <button
              onClick={handleRefreshBrowse}
              disabled={loading}
              data-testid="dbhist-refresh-btn"
              aria-label="Refresh time range"
              title="Refresh time range"
              className="text-slate-500 hover:text-slate-300 transition disabled:opacity-40 text-xs leading-none"
            >
              {loading ? "…" : "↻"}
            </button>
          )}
        </div>
        <div className="flex flex-wrap gap-0.5" data-testid="dbhist-presets">
          {PRESETS.map((p) => (
            <button
              key={p}
              onClick={() => handlePresetClick(p)}
              data-testid={`dbhist-preset-${p}`}
              className={`px-1.5 py-0.5 text-[10px] rounded transition-colors ${
                preset === p
                  ? "bg-cyan-900/60 text-cyan-300"
                  : "text-slate-500 hover:text-slate-400"
              }`}
            >
              {p === "custom" ? "Custom" : p}
            </button>
          ))}
        </div>
        <label
          className="mt-1 flex items-center gap-1 text-[10px] text-slate-400 cursor-pointer select-none"
          title="Also list flights built from stored OpenSky states, and mark receiver flights OpenSky also reported as Mixed. Reads every OpenSky state in the range."
        >
          <input
            type="checkbox"
            checked={includeOpenSky}
            onChange={(e) => {
              const on = e.target.checked;
              setIncludeOpenSky(on);
              if (browsing) doBrowse(startMs, endMs, granularity, timeMetric, on);
            }}
            data-testid="dbhist-include-opensky"
            className="accent-amber-500"
          />
          Include OpenSky flights
        </label>
      </div>

      {/* Custom datetime inputs — only visible when preset is "custom" */}
      {preset === "custom" && (
        <div className="px-3 pb-1 flex flex-col gap-1" data-testid="dbhist-custom-inputs">
          <div className="flex flex-wrap gap-1.5">
            <label className="flex-1 min-w-[140px] text-xs text-slate-400">
              Start
              <input
                type="datetime-local"
                value={toZonedInput(startMs, resolvedTzName)}
                onChange={(e) => {
                  const ms = fromZonedInput(e.target.value, resolvedTzName);
                  if (ms != null) setStartMs(ms);
                }}
                className="block w-full mt-0.5 px-1.5 py-0.5 text-xs bg-slate-800 border border-slate-600 rounded text-slate-200"
              />
            </label>
            <label className="flex-1 min-w-[140px] text-xs text-slate-400">
              End
              <input
                type="datetime-local"
                value={toZonedInput(endMs, resolvedTzName)}
                onChange={(e) => {
                  const ms = fromZonedInput(e.target.value, resolvedTzName);
                  if (ms != null) setEndMs(ms);
                }}
                className="block w-full mt-0.5 px-1.5 py-0.5 text-xs bg-slate-800 border border-slate-600 rounded text-slate-200"
              />
            </label>
          </div>
          <button
            onClick={handleBrowse}
            disabled={loading}
            data-testid="dbhist-browse-btn"
            className="px-2 py-0.5 text-xs bg-cyan-700 hover:bg-cyan-600 text-white rounded transition disabled:opacity-50"
          >
            {loading ? "Loading…" : "Browse"}
          </button>
        </div>
      )}

      {/* Results area */}
      {browsing && (
        <div className="flex flex-col gap-1 px-3 pb-2">
          {flightRows.length === 0 && !loading && (
            <p className="text-xs text-slate-500 italic">No aircraft found.</p>
          )}

          {flightRows.length > 0 && (
            <details className="group" data-testid="dbhist-track-list">
              <summary className="flex items-center gap-1.5 cursor-pointer select-none text-xs font-semibold text-slate-400 list-none [&::-webkit-details-marker]:hidden">
                <span className="text-[10px] transition-transform duration-150 group-open:rotate-90">▶</span>
                <span className="flex-1 flex flex-wrap items-baseline gap-x-1.5" data-testid="dbhist-flights-loaded">
                  <span>Flights ({flightRows.length})</span>
                  {COUNT_ORDER.filter((s) => sourceCounts[s] > 0).map((s) => (
                    <span
                      key={s}
                      data-testid={`dbhist-flights-loaded-${s}`}
                      className={`text-[10px] font-normal ${SOURCE_CLASS[s]}`}
                    >
                      {sourceCounts[s]} {SOURCE_LABEL[s]}
                    </span>
                  ))}
                </span>
                {dbHistoryCount > 0 && (
                  <button
                    onClick={(e) => { e.preventDefault(); onClearTracks(); }}
                    data-testid="dbhist-clear-btn"
                    className="text-[10px] text-slate-500 hover:text-red-400 hover:bg-red-900/20 px-1.5 py-0.5 rounded transition"
                    title="Clear loaded tracks from map"
                  >
                    Clear tracks ({dbHistoryCount})
                  </button>
                )}
              </summary>

              {/* Select All / batch actions */}
              <div className="mt-1 flex items-center gap-1.5 px-2">
                <label className="flex items-center gap-1 text-[10px] text-slate-500 cursor-pointer select-none" data-testid="dbhist-select-all">
                  <input
                    type="checkbox"
                    checked={selectedFlights.size === flightRows.length && flightRows.length > 0}
                    onChange={toggleSelectAll}
                    className="accent-cyan-500"
                  />
                  {selectedFlights.size === flightRows.length ? "Deselect all" : "Select all"}
                </label>
                {shownFlightIds.length < flightRows.length && shownFlightIds.length > 0 && (
                  <button
                    onClick={() => dispatch({ type: "SELECT_ONLY", flightIds: shownFlightIds })}
                    data-testid="dbhist-select-shown"
                    className="px-1.5 py-0.5 text-[10px] rounded text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition"
                    title="Select exactly the flights the search and filters leave (click again to clear)"
                  >
                    Select shown ({shownFlightIds.length})
                  </button>
                )}
                {selectedFlights.size > 0 && (
                  <span className="text-[10px] text-slate-500">({selectedFlights.size})</span>
                )}
                <div className="ml-auto flex gap-1">
                  <button
                    onClick={handleBatchLoadToLive}
                    disabled={selectedFlights.size === 0 || batchLoading}
                    data-testid="dbhist-load-to-live"
                    className="px-1.5 py-0.5 text-[10px] rounded transition disabled:opacity-30 text-blue-400 hover:bg-blue-900/30"
                    title="Load selected trajectories to Live overlay"
                  >
                    {batchLoading ? "…" : "→ Live"}
                  </button>
                  {onAddToAnalysis && (
                    <button
                      onClick={handleBatchLoadToAnalysis}
                      disabled={selectedFlights.size === 0 || batchLoading}
                      data-testid="dbhist-load-to-analysis"
                      className="px-1.5 py-0.5 text-[10px] rounded transition disabled:opacity-30 text-cyan-400 hover:bg-cyan-900/30"
                      title="Load selected trajectories to Analysis mode (additive)"
                    >
                      {batchLoading ? "…" : "→ Analysis"}
                    </button>
                  )}
                </div>
              </div>

              <div className="mt-1 h-64" data-testid="dbhist-flight-grid">
                <DataGrid<DbFlightRow>
                  columns={flightColumns}
                  groups={flightGroups}
                  getRowKey={flightKey}
                  showGroupHeaders={false}
                  onVisibleKeysChange={setShownFlightIds}
                  selectedKeys={selectedFlights}
                  rowTestId={({ key }) => `dbhist-load-${key}`}
                  rowClassName={(_, { selected }) =>
                    `cursor-pointer hover:bg-cyan-900/30 ${selected ? "bg-cyan-900/20" : ""}`
                  }
                  onRowClick={key => {
                    const f = flightById.get(key);
                    if (f) handleLoadTrajectory(f);
                  }}
                  storageKey="adsb-dbhist-flights"
                  defaultSort={{ id: "last", desc: true }}
                  emptyMessage="No flights"
                />
              </div>
            </details>
          )}

          {/* Analytics charts */}
          {(summaries.length > 0 || timeBuckets.length > 0) && (
            <DBHistoryAnalytics
              summaries={summaries}
              timeBuckets={timeBuckets}
              tzName={resolvedTzName}
              zoneName={zoneName}
              detectionSectors={detectionSectors}
              rangeMs={endMs - startMs}
              onZoom={handleZoom}
              granularity={granularity}
              onGranularityChange={handleGranularityChange}
              heatmapCells={heatmapCells}
              startMs={startMs}
              endMs={endMs}
              rawMessageCount={rawMessageCount}
              openSkyStateCount={openSkyStateCount}
              timeMetric={timeMetric}
              onTimeMetricChange={handleTimeMetricChange}
              flightSummaries={flightSummaries}
              messageTypeBuckets={messageTypeBuckets}
            />
          )}

          {/* Message Rates — statistics of per-second rates over the browsed
              range; the status-bar popover's DB view. Same level as Analytics.
              Queries nothing until opened. */}
          <details
            className="group border-t border-slate-800"
            data-testid="dbhist-message-rates"
            onToggle={(e) => setRatesOpen(e.currentTarget.open)}
          >
            <summary className="flex items-center gap-1.5 cursor-pointer select-none px-3 py-1.5 text-xs font-semibold text-slate-400 list-none [&::-webkit-details-marker]:hidden">
              <span className="text-[10px] transition-transform duration-150 group-open:rotate-90">▶</span>
              Message Rates
            </summary>
            <div className="px-3 pb-2">{ratesOpen && <RateStatsView state={rateStats} />}</div>
          </details>

        </div>
      )}

      {/* Rejected Positions — decode glitches the quarantine sweep set aside.
          Mounted only while open, so a closed section costs no query. */}
      <details
        className="group"
        data-testid="dbhist-rejected-positions"
        onToggle={(e) => setRejectedOpen(e.currentTarget.open)}
      >
        <summary className="flex items-center gap-1.5 cursor-pointer select-none px-3 py-1.5 text-xs font-semibold text-slate-400 list-none [&::-webkit-details-marker]:hidden">
          <span className="text-[10px] transition-transform duration-150 group-open:rotate-90">▶</span>
          Rejected Positions
        </summary>
        <div className="mt-1 px-3">
          {rejectedOpen && (
            <RejectedPositions
              startMs={startMs}
              endMs={endMs}
              formatTime={formatTime}
              shown={rejectedShown}
              onShownChange={onRejectedShownChange}
            />
          )}
        </div>
      </details>

      {/* Status Timeline — always visible, independent of browse state */}
      <details className="group" data-testid="dbhist-status-timeline">
        <summary className="flex items-center gap-1.5 cursor-pointer select-none px-3 py-1.5 text-xs font-semibold text-slate-400 list-none [&::-webkit-details-marker]:hidden">
          <span className="text-[10px] transition-transform duration-150 group-open:rotate-90">▶</span>
          Status Timeline
        </summary>
        <div className="mt-1 px-3">
          <StatusTimeline />
        </div>
      </details>
    </div>
  );
}
