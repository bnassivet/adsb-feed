"use client";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { RADAR_BAND_WIDTH_NM } from "@/lib/detection-radar";
import { getStorageStats, getAircraftSummaryArrow, getFlightSummaryArrow, getTrajectoryBatchArrow, getAllTrajectoriesArrow, getTimeDistribution, getDetectionRange, getHourlyHeatmap, getMessageTypeDistribution, getRangePreview, queryOpenSkyHistoryArrow, queryOpenSkyTracksHistory } from "@/lib/commands";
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
import { browseReducer, initialBrowseState, type LoadPart } from "@/lib/browse-reducer";
import { DataGrid, type GridGroup } from "./data-grid/DataGrid";
import { buildFlightColumns, SOURCE_CLASS, SOURCE_LABEL } from "./db-history/flightColumns";
import { RangePreview } from "./db-history/RangePreview";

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
  /** Called with the time range when it is loaded (Load, not the Browse preview). */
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
  const { phase, preview, previewError, range, batchLoading, summaries, flightSummaries, flightRows, openSkyByFlight, timeBuckets, detectionSectors, heatmapCells, messageTypeBuckets, selectedFlights } = browse;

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
  // Every OpenSky track the load built, once each: the OpenSky duration figures.
  const loadedOpenSkyTracks = useMemo(() => [...new Set([...openSkyByFlight.values()].flat())], [openSkyByFlight]);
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
  const [granularity, setGranularity] = useState<TimeGranularity>("1h");
  const [timeMetric, setTimeMetric] = useState<TimeDistributionMetric>("positions");

  // Browse previewed (or is previewing) a range: the results area shows.
  const browsing = phase !== "idle";
  const loaded = phase === "loaded";
  const loading = phase === "loading";
  // Analytics describe the range that was loaded, not the inputs being edited.
  const shownStartMs = range?.startMs ?? startMs;
  const shownEndMs = range?.endMs ?? endMs;
  // Message Rates: only once loaded and while open, over the loaded range.
  const rateStats = useDbRateStats(ratesOpen && loaded, { startMs: shownStartMs, endMs: shownEndMs });
  // Request counters: an answer for an older request is dropped by the reducer.
  const seqRef = useRef(0);
  const bucketsSeqRef = useRef(0);

  useEffect(() => {
    getStorageStats().then((result) => {
      if (typeof result === "string") {
        setUnavailable(true);
      } else {
        setStats(result as StorageStats);
      }
    });
  }, []);

  /** Browse: what the range holds, counted only. Clears what an earlier load showed. */
  const doPreview = useCallback(async (start: number, end: number) => {
    const seq = ++seqRef.current;
    dispatch({ type: "START_PREVIEW", seq, startMs: start, endMs: end });
    try {
      const result = await getRangePreview(start, end);
      dispatch({ type: "PREVIEW_RESULTS", seq, preview: result });
    } catch (e) {
      dispatch({ type: "PREVIEW_FAILED", seq, error: e instanceof Error ? e.message : String(e) });
    }
  }, [dispatch]);

  /**
   * Load: the flight list and every analytics query over the range. Each
   * answer is shown as it arrives (`LOAD_PART`), so the flight list does not
   * wait for the slowest chart; `LOAD_DONE` once all have answered. A failed
   * query shows as empty and never holds the others back.
   */
  const doLoad = useCallback(async (start: number, end: number, gran: TimeGranularity = granularity, met: TimeDistributionMetric = timeMetric, withOpenSky: boolean = includeOpenSky) => {
    const seq = ++seqRef.current;
    dispatch({ type: "START_LOAD", seq });
    onBrowse?.(start, end);

    const numBuckets = granularityToNumBuckets(gran, end - start);
    const hasFallback = receiverLat != null && receiverLon != null;
    const hasReceiver = hasFallback || receiverSourceId != null;
    /** `value` once it answers, `fallback` if it fails or answers an error string. */
    const settle = <T,>(p: Promise<T | string>, fallback: T): Promise<T> =>
      p.then((v) => (typeof v === "string" ? fallback : v), () => fallback);
    const part = (p: LoadPart) => dispatch({ type: "LOAD_PART", seq, part: p });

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

    const summaries = settle(
      getAircraftSummaryArrow(start, end).then((bytes) => (bytes instanceof ArrayBuffer ? arrowToAircraftSummaries(bytes) : [])),
      [] as AircraftSummary[],
    );
    await Promise.all([
      // The flight list: the receiver's flights with the OpenSky ones, if asked.
      Promise.all([
        settle(
          getFlightSummaryArrow({ start_ms: start, end_ms: end })
            .then((bytes) => (bytes instanceof ArrayBuffer ? arrowToFlightSummaries(bytes) : [])),
          [] as FlightSummary[],
        ),
        openSkyFlights,
      ]).then(([flightSummaries, openSky]) => part({ kind: "flights", flightSummaries, openSkyFlights: openSky })),
      summaries.then((s) => part({ kind: "summaries", summaries: s })),
      settle(getTimeDistribution({ start_ms: start, end_ms: end, num_buckets: numBuckets, metric: met }), [] as TimeDistributionBucket[])
        .then((timeBuckets) => part({ kind: "timeBuckets", timeBuckets })),
      // Same bucketing as the histogram so stacked bars line up with its totals.
      settle(getMessageTypeDistribution({ start_ms: start, end_ms: end, num_buckets: numBuckets }), [] as MessageTypeBucket[])
        .then((r) => part({ kind: "messageTypes", messageTypeBuckets: Array.isArray(r) ? r : [] })),
      (hasReceiver
        ? settle(getDetectionRange({
            source_id: receiverSourceId ?? null,
            receiver_lat: hasFallback ? receiverLat : null,
            receiver_lon: hasFallback ? receiverLon : null,
            start_ms: start,
            end_ms: end,
            band_width_nm: RADAR_BAND_WIDTH_NM,
          }), [] as DetectionRangeSector[])
        : Promise.resolve([] as DetectionRangeSector[])
      ).then((detectionSectors) => part({ kind: "detection", detectionSectors })),
      settle(getHourlyHeatmap({ start_ms: start, end_ms: end }), [] as HourlyHeatmapCell[])
        .then((heatmapCells) => part({ kind: "heatmap", heatmapCells })),
      // The range's counts again, at load time, so the preview tiles and the
      // analytics describe one moment. Optional: on failure the preview stays.
      getRangePreview(start, end)
        .then((p) => (p && typeof p === "object" ? p : null), () => null)
        .then((preview) => part({ kind: "preview", preview })),
    ]);
    dispatch({ type: "LOAD_DONE", seq });
    onSummariesLoaded?.(await summaries);
  }, [granularity, timeMetric, onBrowse, onSummariesLoaded, receiverSourceId, receiverLat, receiverLon, dispatch, includeOpenSky]);

  /** The histogram alone, after a granularity or metric change: nothing else is fetched again. */
  async function doTimeBuckets(gran: TimeGranularity, met: TimeDistributionMetric) {
    if (!range) return;
    const seq = ++bucketsSeqRef.current;
    const rangeSeq = browse.loadSeq;
    dispatch({ type: "START_TIME_BUCKETS", seq });
    const { startMs: start, endMs: end } = range;
    const numBuckets = granularityToNumBuckets(gran, end - start);
    const [timeResults, typeResults] = await Promise.all([
      getTimeDistribution({ start_ms: start, end_ms: end, num_buckets: numBuckets, metric: met })
        .catch(() => [] as TimeDistributionBucket[]),
      getMessageTypeDistribution({ start_ms: start, end_ms: end, num_buckets: numBuckets })
        .then((r) => (Array.isArray(r) ? r : []))
        .catch(() => [] as MessageTypeBucket[]),
    ]);
    dispatch({
      type: "TIME_BUCKETS",
      seq,
      rangeSeq,
      timeBuckets: Array.isArray(timeResults) ? timeResults : [],
      messageTypeBuckets: typeResults,
    });
  }

  /** A new range that is already worth loading (refresh of a loaded range, zoom): counts and data together. */
  function previewAndLoad(start: number, end: number) {
    doPreview(start, end);
    doLoad(start, end);
  }

  function handlePresetClick(p: TimeRangePreset) {
    setPreset(p);
    if (p !== "custom") {
      const newEnd = Date.now();
      const newStart = newEnd - PRESET_DURATIONS[p];
      setStartMs(newStart);
      setEndMs(newEnd);
      doPreview(newStart, newEnd);
    }
  }

  function handleBrowse() {
    doPreview(startMs, endMs);
  }

  function handleLoad() {
    if (range) doLoad(range.startMs, range.endMs);
  }

  function handleRefreshBrowse() {
    // A preset re-anchors to "now" so the window slides forward.
    let start = startMs;
    let end = endMs;
    if (preset !== "custom") {
      end = Date.now();
      start = end - PRESET_DURATIONS[preset];
      setStartMs(start);
      setEndMs(end);
    }
    // Refresh keeps the step the panel is at: a preview stays a preview.
    if (loaded || loading) previewAndLoad(start, end);
    else doPreview(start, end);
  }

  function handleZoom(zoomStart: number, zoomEnd: number) {
    // Zooming narrows a range already loaded, so it loads directly.
    setPreset("custom");
    setStartMs(zoomStart);
    setEndMs(zoomEnd);
    previewAndLoad(zoomStart, zoomEnd);
  }

  function handleGranularityChange(g: TimeGranularity) {
    setGranularity(g);
    if (loaded) doTimeBuckets(g, timeMetric);
  }

  function handleTimeMetricChange(m: TimeDistributionMetric) {
    setTimeMetric(m);
    if (loaded) doTimeBuckets(granularity, m);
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
      const bytes = await getAllTrajectoriesArrow(shownStartMs, shownEndMs);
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
              disabled={loading || phase === "previewing"}
              data-testid="dbhist-refresh-btn"
              aria-label="Refresh time range"
              title="Refresh time range"
              className="text-slate-500 hover:text-slate-300 transition disabled:opacity-40 text-xs leading-none"
            >
              {loading || phase === "previewing" ? "…" : "↻"}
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
              if (loaded && range) doLoad(range.startMs, range.endMs, granularity, timeMetric, on);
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
            disabled={phase === "previewing"}
            data-testid="dbhist-browse-btn"
            title="Count what the range holds; Load then fetches flights and analytics"
            className="px-2 py-0.5 text-xs bg-slate-700 hover:bg-slate-600 text-white rounded transition disabled:opacity-50"
          >
            {phase === "previewing" ? "Counting…" : "Browse"}
          </button>
        </div>
      )}

      {/* Browse: the range's counts, then Load */}
      {browsing && (
        <RangePreview
          preview={preview}
          error={previewError}
          phase={phase}
          formatTime={formatTime}
          onLoad={handleLoad}
        />
      )}

      {/* Results area */}
      {browsing && (
        <div className="flex flex-col gap-1 px-3 pb-2">
          {flightRows.length === 0 && loaded && (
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
              rangeMs={shownEndMs - shownStartMs}
              onZoom={handleZoom}
              granularity={granularity}
              onGranularityChange={handleGranularityChange}
              heatmapCells={heatmapCells}
              startMs={shownStartMs}
              endMs={shownEndMs}
              openSkyTracks={loadedOpenSkyTracks}
              openSky={preview && {
                states: preview.opensky_state_count,
                tracks: preview.opensky_track_count,
                trackPositions: preview.opensky_track_position_count,
              }}
              timeMetric={timeMetric}
              onTimeMetricChange={handleTimeMetricChange}
              flightSummaries={flightSummaries}
              messageTypeBuckets={messageTypeBuckets}
            />
          )}

          {/* Message Rates — statistics of per-second rates over the loaded
              range; the status-bar popover's DB view. Same level as Analytics.
              Queries nothing until opened, and nothing before Load. */}
          <details
            className="group border-t border-slate-800"
            data-testid="dbhist-message-rates"
            onToggle={(e) => setRatesOpen(e.currentTarget.open)}
          >
            <summary className="flex items-center gap-1.5 cursor-pointer select-none px-3 py-1.5 text-xs font-semibold text-slate-400 list-none [&::-webkit-details-marker]:hidden">
              <span className="text-[10px] transition-transform duration-150 group-open:rotate-90">▶</span>
              Message Rates
            </summary>
            <div className="px-3 pb-2">
              {ratesOpen && (loaded
                ? <RateStatsView state={rateStats} />
                : <p className="text-[10px] text-slate-500 italic" data-testid="dbhist-rates-wait">Load the range to see its message rates.</p>)}
            </div>
          </details>

        </div>
      )}

      {/* Rejected Positions — decode glitches the quarantine sweep set aside,
          over the loaded range. Mounted only while open and loaded, so a
          closed section, or a range not loaded yet, costs no query. */}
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
          {rejectedOpen && !(loaded && range) && (
            <p className="text-[10px] text-slate-500 italic pb-1" data-testid="dbhist-rejected-wait">Load a range to see its rejected positions.</p>
          )}
          {rejectedOpen && loaded && range && (
            <RejectedPositions
              startMs={range.startMs}
              endMs={range.endMs}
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
