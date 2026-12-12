import { mergeFlightSources, type DbFlightRow } from "./db-flight-sources";
import type {
  AircraftSummary,
  AircraftTrack,
  DetectionRangeSector,
  FlightSummary,
  HourlyHeatmapCell,
  MessageTypeBucket,
  RangePreview,
  TimeDistributionBucket,
} from "./types";

/**
 * Where the panel is for the current range. Browse (and a preset) *previews*:
 * plain counts, no computation. Load fetches the flight list and analytics.
 */
export type BrowsePhase = "idle" | "previewing" | "previewed" | "loading" | "loaded";

export interface BrowseState {
  phase: BrowsePhase;
  /**
   * The latest preview request. An answer carrying another `seq` is for a
   * range no longer asked for, and is dropped.
   */
  seq: number;
  /**
   * The latest load request; 0 once a new preview starts, so a slow 3-month
   * load cannot land over a 24 h preview. A preview and a load of the same
   * range may run together (refresh, zoom).
   */
  loadSeq: number;
  /** The latest histogram-only request (granularity or metric change). */
  bucketsSeq: number;
  /** The range previewed, which Load loads; null before any preview. */
  range: { startMs: number; endMs: number } | null;
  /** The counts Browse returned; null before a preview or when it failed. */
  preview: RangePreview | null;
  previewError: string | null;
  batchLoading: boolean;
  summaries: AircraftSummary[];
  /** The receiver's recorded flights (the `flights` table): what the analytics count. */
  flightSummaries: FlightSummary[];
  /** The flight list: receiver flights, tagged Receiver or Mixed, then OpenSky-only flights. */
  flightRows: DbFlightRow[];
  /** OpenSky tracks to load with a flight row, by `flight_id` (see `mergeFlightSources`). */
  openSkyByFlight: Map<string, AircraftTrack[]>;
  timeBuckets: TimeDistributionBucket[];
  detectionSectors: DetectionRangeSector[];
  heatmapCells: HourlyHeatmapCell[];
  messageTypeBuckets: MessageTypeBucket[];
  selectedFlights: Set<string>;
}

/**
 * What one Load query brings. Each arrives on its own, in any order; a failed
 * query brings its empty value, so one failure never holds the others back.
 */
export type LoadPart =
  | {
      kind: "flights";
      flightSummaries: FlightSummary[];
      /** Flights built from stored OpenSky states; absent → none. */
      openSkyFlights?: AircraftTrack[];
    }
  | { kind: "summaries"; summaries: AircraftSummary[] }
  | { kind: "timeBuckets"; timeBuckets: TimeDistributionBucket[] }
  | { kind: "messageTypes"; messageTypeBuckets: MessageTypeBucket[] }
  | { kind: "detection"; detectionSectors: DetectionRangeSector[] }
  | { kind: "heatmap"; heatmapCells: HourlyHeatmapCell[] }
  /**
   * The range's counts, re-read by the load (`get_range_preview`), so the
   * preview tiles and the analytics describe one moment while the recorder
   * keeps writing. null when that query failed: the Browse preview stays.
   */
  | { kind: "preview"; preview: RangePreview | null };

/** A load part applied to the state; its `seq` already checked. */
function applyPart(state: BrowseState, part: LoadPart): BrowseState {
  switch (part.kind) {
    case "flights": {
      const merged = mergeFlightSources(part.flightSummaries, part.openSkyFlights ?? []);
      return {
        ...state,
        flightSummaries: part.flightSummaries,
        flightRows: merged.rows,
        openSkyByFlight: merged.openSkyByFlight,
        // The rows changed under any selection made on the earlier ones.
        selectedFlights: new Set(),
      };
    }
    case "summaries":
      return { ...state, summaries: part.summaries };
    case "timeBuckets":
      return { ...state, timeBuckets: part.timeBuckets };
    case "messageTypes":
      return { ...state, messageTypeBuckets: part.messageTypeBuckets };
    case "detection":
      return { ...state, detectionSectors: part.detectionSectors };
    case "heatmap":
      return { ...state, heatmapCells: part.heatmapCells };
    case "preview":
      return { ...state, preview: part.preview ?? state.preview };
  }
}

export type BrowseAction =
  | { type: "START_PREVIEW"; seq: number; startMs: number; endMs: number }
  | { type: "PREVIEW_RESULTS"; seq: number; preview: RangePreview }
  | { type: "PREVIEW_FAILED"; seq: number; error: string }
  | { type: "START_LOAD"; seq: number }
  /** Histogram data alone, after a granularity or metric change. */
  | { type: "START_TIME_BUCKETS"; seq: number }
  | {
      type: "TIME_BUCKETS";
      seq: number;
      /** The load (`BrowseState.loadSeq`) whose range the buckets were asked over. */
      rangeSeq: number;
      timeBuckets: TimeDistributionBucket[];
      messageTypeBuckets: MessageTypeBucket[];
    }
  /** One query of a load has answered: applied at once, so the flight list shows before the charts. */
  | { type: "LOAD_PART"; seq: number; part: LoadPart }
  /** Every query of the load has answered (each part failing on its own). */
  | { type: "LOAD_DONE"; seq: number }
  | { type: "TOGGLE_FLIGHT"; flightId: string }
  | { type: "TOGGLE_ALL" }
  /** Selection becomes exactly these flights, or empty if it already was (a toggle). */
  | { type: "SELECT_ONLY"; flightIds: readonly string[] }
  | { type: "CLEAR_SELECTION" }
  | { type: "SET_BATCH_LOADING"; loading: boolean };

/** Every field a load fills, empty: what a new preview resets. */
const NO_RESULTS = {
  summaries: [] as AircraftSummary[],
  flightSummaries: [] as FlightSummary[],
  flightRows: [] as DbFlightRow[],
  openSkyByFlight: new Map<string, AircraftTrack[]>(),
  timeBuckets: [] as TimeDistributionBucket[],
  detectionSectors: [] as DetectionRangeSector[],
  heatmapCells: [] as HourlyHeatmapCell[],
  messageTypeBuckets: [] as MessageTypeBucket[],
};

export const initialBrowseState: BrowseState = {
  phase: "idle",
  seq: 0,
  loadSeq: 0,
  bucketsSeq: 0,
  range: null,
  preview: null,
  previewError: null,
  batchLoading: false,
  ...NO_RESULTS,
  selectedFlights: new Set(),
};

export function browseReducer(
  state: BrowseState,
  action: BrowseAction,
): BrowseState {
  switch (action.type) {
    case "START_PREVIEW":
      // A new range: what an earlier load showed no longer describes it.
      return {
        ...state,
        ...NO_RESULTS,
        openSkyByFlight: new Map(),
        phase: "previewing",
        seq: action.seq,
        loadSeq: 0,
        range: { startMs: action.startMs, endMs: action.endMs },
        preview: null,
        previewError: null,
        selectedFlights: new Set(),
      };

    case "PREVIEW_RESULTS":
      if (action.seq !== state.seq) return state;
      // A load of the same range may have started meanwhile: keep its phase.
      return { ...state, phase: state.phase === "previewing" ? "previewed" : state.phase, preview: action.preview, previewError: null };

    case "PREVIEW_FAILED":
      if (action.seq !== state.seq) return state;
      return { ...state, phase: state.phase === "previewing" ? "previewed" : state.phase, preview: null, previewError: action.error };

    case "START_LOAD":
      // Results so far stay on screen until the new ones arrive, part by part.
      return { ...state, phase: "loading", loadSeq: action.seq };

    case "START_TIME_BUCKETS":
      return { ...state, bucketsSeq: action.seq };

    case "TIME_BUCKETS":
      if (action.seq !== state.bucketsSeq || action.rangeSeq !== state.loadSeq || state.phase !== "loaded") return state;
      return { ...state, timeBuckets: action.timeBuckets, messageTypeBuckets: action.messageTypeBuckets };

    case "LOAD_PART":
      if (action.seq !== state.loadSeq) return state;
      return applyPart(state, action.part);

    case "LOAD_DONE":
      if (action.seq !== state.loadSeq) return state;
      return { ...state, phase: "loaded" };

    case "TOGGLE_FLIGHT": {
      const next = new Set(state.selectedFlights);
      if (next.has(action.flightId)) next.delete(action.flightId);
      else next.add(action.flightId);
      return { ...state, selectedFlights: next };
    }

    case "TOGGLE_ALL": {
      if (state.selectedFlights.size === state.flightRows.length) {
        return { ...state, selectedFlights: new Set() };
      }
      return {
        ...state,
        selectedFlights: new Set(
          state.flightRows.map((f) => f.flight_id),
        ),
      };
    }

    case "SELECT_ONLY": {
      const next = new Set(action.flightIds);
      const same = next.size === state.selectedFlights.size && action.flightIds.every((id) => state.selectedFlights.has(id));
      return { ...state, selectedFlights: same ? new Set() : next };
    }

    case "CLEAR_SELECTION":
      return { ...state, selectedFlights: new Set() };

    case "SET_BATCH_LOADING":
      return { ...state, batchLoading: action.loading };

    default:
      return state;
  }
}
