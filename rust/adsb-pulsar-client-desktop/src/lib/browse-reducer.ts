import { mergeFlightSources, type DbFlightRow } from "./db-flight-sources";
import type {
  AircraftSummary,
  AircraftTrack,
  DetectionRangeSector,
  FlightSummary,
  HourlyHeatmapCell,
  MessageTypeBucket,
  TimeDistributionBucket,
} from "./types";

export interface BrowseState {
  browsing: boolean;
  loading: boolean;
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
  rawMessageCount: number;
  /** OpenSky state vectors stored over the browsed range. */
  openSkyStateCount: number;
  messageTypeBuckets: MessageTypeBucket[];
  selectedFlights: Set<string>;
}

export type BrowseAction =
  | { type: "START_BROWSE" }
  | {
      type: "BROWSE_RESULTS";
      summaries: AircraftSummary[];
      flightSummaries: FlightSummary[];
      /** Flights built from stored OpenSky states; absent → none. */
      openSkyFlights?: AircraftTrack[];
      timeBuckets: TimeDistributionBucket[];
      detectionSectors: DetectionRangeSector[];
      heatmapCells: HourlyHeatmapCell[];
      rawMessageCount: number;
      /** Optional like messageTypeBuckets; absent → 0. */
      openSkyStateCount?: number;
      /** Optional so callers predating the type breakdown still type-check; absent → []. */
      messageTypeBuckets?: MessageTypeBucket[];
    }
  | { type: "TOGGLE_FLIGHT"; flightId: string }
  | { type: "TOGGLE_ALL" }
  /** Selection becomes exactly these flights, or empty if it already was (a toggle). */
  | { type: "SELECT_ONLY"; flightIds: readonly string[] }
  | { type: "CLEAR_SELECTION" }
  | { type: "SET_BATCH_LOADING"; loading: boolean };

export const initialBrowseState: BrowseState = {
  browsing: false,
  loading: false,
  batchLoading: false,
  summaries: [],
  flightSummaries: [],
  flightRows: [],
  openSkyByFlight: new Map(),
  timeBuckets: [],
  detectionSectors: [],
  heatmapCells: [],
  rawMessageCount: 0,
  openSkyStateCount: 0,
  messageTypeBuckets: [],
  selectedFlights: new Set(),
};

export function browseReducer(
  state: BrowseState,
  action: BrowseAction,
): BrowseState {
  switch (action.type) {
    case "START_BROWSE":
      return { ...state, browsing: true, loading: true };

    case "BROWSE_RESULTS": {
      const merged = mergeFlightSources(action.flightSummaries, action.openSkyFlights ?? []);
      return {
        ...state,
        loading: false,
        browsing: true,
        summaries: action.summaries,
        flightSummaries: action.flightSummaries,
        flightRows: merged.rows,
        openSkyByFlight: merged.openSkyByFlight,
        timeBuckets: action.timeBuckets,
        detectionSectors: action.detectionSectors,
        heatmapCells: action.heatmapCells,
        rawMessageCount: action.rawMessageCount,
        openSkyStateCount: action.openSkyStateCount ?? 0,
        messageTypeBuckets: action.messageTypeBuckets ?? [],
        selectedFlights: new Set(),
      };
    }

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
