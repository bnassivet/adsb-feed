import { describe, it, expect } from "vitest";
import {
  browseReducer,
  initialBrowseState,
  type BrowseAction,
  type BrowseState,
} from "../browse-reducer";
import type { AircraftTrack, FlightSummary, RangePreview } from "../types";
import { mergeFlightSources } from "../db-flight-sources";

const flight1: FlightSummary = {
  hex_ident: "A1B2C3",
  flight_num: 0,
  flight_id: "A1B2C3_0",
  callsign: "TEST1",
  position_count: 42,
  first_seen_ms: 1000,
  last_seen_ms: 2000,
  min_altitude: 30000,
  max_altitude: 35000,
};

const flight2: FlightSummary = {
  hex_ident: "D4E5F6",
  flight_num: 0,
  flight_id: "D4E5F6_0",
  callsign: "TEST2",
  position_count: 10,
  first_seen_ms: 3000,
  last_seen_ms: 4000,
  min_altitude: 20000,
  max_altitude: 25000,
};

describe("browseReducer", () => {
  const preview: RangePreview = {
    aircraft_count: 2,
    flight_count: 2,
    position_count: 52,
    raw_message_count: 99,
    opensky_state_count: 0,
    opensky_track_count: 0,
    opensky_track_position_count: 0,
    first_ms: 1000,
    last_ms: 4000,
  };

  /** The counts re-read by a load, later than the Browse preview. */
  const loadTimePreview: RangePreview = { ...preview, position_count: 54, raw_message_count: 101, opensky_state_count: 12 };

  /** Every part a load answers for request `seq`, in the order they may arrive. */
  const loadParts = (seq: number, over: { preview?: RangePreview | null } = {}): BrowseAction[] => [
    { type: "LOAD_PART", seq, part: { kind: "flights", flightSummaries: [flight1, flight2] } },
    { type: "LOAD_PART", seq, part: { kind: "summaries", summaries: [] } },
    { type: "LOAD_PART", seq, part: { kind: "timeBuckets", timeBuckets: [{ bucket_ms: 0, count: 5 }] } },
    { type: "LOAD_PART", seq, part: { kind: "detection", detectionSectors: [] } },
    { type: "LOAD_PART", seq, part: { kind: "heatmap", heatmapCells: [] } },
    { type: "LOAD_PART", seq, part: { kind: "preview", preview: over.preview === undefined ? loadTimePreview : over.preview } },
    { type: "LOAD_PART", seq, part: { kind: "messageTypes", messageTypeBuckets: [{ bucket_ms: 0, transmission_type: 3, count: 99 }] } },
    { type: "LOAD_DONE", seq },
  ];
  /** The state after every part of load `seq`, then its end. */
  const loadResults = (st: BrowseState, seq: number, over: { preview?: RangePreview | null } = {}): BrowseState =>
    loadParts(seq, over).reduce(browseReducer, st);

  /** Previewed, then loaded, under request 2. */
  const loaded = (): BrowseState => {
    let st = browseReducer(initialBrowseState, { type: "START_PREVIEW", seq: 1, startMs: 0, endMs: 10_000 });
    st = browseReducer(st, { type: "PREVIEW_RESULTS", seq: 1, preview });
    st = browseReducer(st, { type: "START_LOAD", seq: 2 });
    return loadResults(st, 2);
  };

  describe("preview", () => {
    it("START_PREVIEW enters previewing", () => {
      const next = browseReducer(initialBrowseState, { type: "START_PREVIEW", seq: 1, startMs: 0, endMs: 10_000 });
      expect(next.phase).toBe("previewing");
      expect(next.preview).toBeNull();
    });

    it("PREVIEW_RESULTS keeps the counts and enters previewed", () => {
      let st = browseReducer(initialBrowseState, { type: "START_PREVIEW", seq: 1, startMs: 0, endMs: 10_000 });
      st = browseReducer(st, { type: "PREVIEW_RESULTS", seq: 1, preview });
      expect(st.phase).toBe("previewed");
      expect(st.preview).toEqual(preview);
      expect(st.previewError).toBeNull();
    });

    it("PREVIEW_FAILED keeps the error and still allows a load", () => {
      let st = browseReducer(initialBrowseState, { type: "START_PREVIEW", seq: 1, startMs: 0, endMs: 10_000 });
      st = browseReducer(st, { type: "PREVIEW_FAILED", seq: 1, error: "Storage not available" });
      expect(st.phase).toBe("previewed");
      expect(st.preview).toBeNull();
      expect(st.previewError).toBe("Storage not available");
    });

    it("a new preview clears what an earlier load showed", () => {
      const st = browseReducer({ ...loaded(), selectedFlights: new Set(["A1B2C3_0"]) }, { type: "START_PREVIEW", seq: 3, startMs: 0, endMs: 10_000 });
      expect(st.phase).toBe("previewing");
      expect(st.flightSummaries).toEqual([]);
      expect(st.flightRows).toEqual([]);
      expect(st.timeBuckets).toEqual([]);
      expect(st.preview).toBeNull();
      expect(st.selectedFlights.size).toBe(0);
    });

    it("keeps the range it previews: Load loads that range", () => {
      const st = browseReducer(initialBrowseState, { type: "START_PREVIEW", seq: 1, startMs: 5, endMs: 9 });
      expect(st.range).toEqual({ startMs: 5, endMs: 9 });
    });

    it("a preview answering during a load (refresh, zoom) leaves the load running", () => {
      let st = browseReducer(initialBrowseState, { type: "START_PREVIEW", seq: 1, startMs: 0, endMs: 10_000 });
      st = browseReducer(st, { type: "START_LOAD", seq: 2 });
      st = browseReducer(st, { type: "PREVIEW_RESULTS", seq: 1, preview });
      expect(st.phase).toBe("loading");
      expect(st.preview).toEqual(preview);
      st = loadResults(st, 2);
      expect(st.phase).toBe("loaded");
    });

    it("a preview answering after the load leaves it loaded", () => {
      let st = browseReducer(initialBrowseState, { type: "START_PREVIEW", seq: 1, startMs: 0, endMs: 10_000 });
      st = browseReducer(st, { type: "START_LOAD", seq: 2 });
      st = loadResults(st, 2);
      st = browseReducer(st, { type: "PREVIEW_RESULTS", seq: 1, preview });
      expect(st.phase).toBe("loaded");
    });

    it("ignores a preview answer for an earlier request", () => {
      let st = browseReducer(initialBrowseState, { type: "START_PREVIEW", seq: 1, startMs: 0, endMs: 10_000 });
      st = browseReducer(st, { type: "START_PREVIEW", seq: 2, startMs: 0, endMs: 10_000 });
      st = browseReducer(st, { type: "PREVIEW_RESULTS", seq: 1, preview });
      expect(st.phase).toBe("previewing");
      expect(st.preview).toBeNull();
    });
  });

  describe("load", () => {
    it("START_LOAD keeps the preview and the results shown so far", () => {
      const st = browseReducer(loaded(), { type: "START_LOAD", seq: 3 });
      expect(st.phase).toBe("loading");
      expect(st.preview).toEqual(loadTimePreview);
      expect(st.flightSummaries).toEqual([flight1, flight2]);
    });

    it("a load's parts set every result field and clear the selection", () => {
      let st = browseReducer({ ...initialBrowseState, selectedFlights: new Set(["old"]) }, { type: "START_LOAD", seq: 1 });
      st = loadResults(st, 1);
      expect(st.phase).toBe("loaded");
      expect(st.messageTypeBuckets).toEqual([{ bucket_ms: 0, transmission_type: 3, count: 99 }]);
      expect(st.flightSummaries).toEqual([flight1, flight2]);
      expect(st.selectedFlights.size).toBe(0);
    });

    it("the counts a load re-read replace the preview's, so every figure is of one moment", () => {
      expect(loaded().preview).toEqual(loadTimePreview);
    });

    it("a load whose count query failed keeps the preview", () => {
      let st = browseReducer(initialBrowseState, { type: "START_PREVIEW", seq: 1, startMs: 0, endMs: 10_000 });
      st = browseReducer(st, { type: "PREVIEW_RESULTS", seq: 1, preview });
      st = browseReducer(st, { type: "START_LOAD", seq: 2 });
      st = loadResults(st, 2, { preview: null });
      expect(st.preview).toEqual(preview);
    });

    it("lists the flights while the charts are still loading", () => {
      let st = browseReducer(initialBrowseState, { type: "START_LOAD", seq: 1 });
      st = browseReducer(st, { type: "LOAD_PART", seq: 1, part: { kind: "flights", flightSummaries: [flight1, flight2] } });
      expect(st.phase).toBe("loading");
      expect(st.flightRows.map((r) => r.flight_id)).toEqual(["A1B2C3_0", "D4E5F6_0"]);
      expect(st.timeBuckets).toEqual([]);
    });

    it("applies each chart's part as it arrives, in any order", () => {
      let st = browseReducer(initialBrowseState, { type: "START_LOAD", seq: 1 });
      st = browseReducer(st, { type: "LOAD_PART", seq: 1, part: { kind: "heatmap", heatmapCells: [{ day_ms: 0, hour: 3, aircraft_count: 1, message_count: 2, raw_message_count: 3, flight_count: 1 }] } });
      expect(st.heatmapCells).toHaveLength(1);
      expect(st.flightRows).toEqual([]);
      expect(st.phase).toBe("loading");
    });

    it("is loaded only once every part has answered (LOAD_DONE)", () => {
      let st = browseReducer(initialBrowseState, { type: "START_LOAD", seq: 1 });
      const parts = loadParts(1);
      for (const a of parts.slice(0, -1)) st = browseReducer(st, a);
      expect(st.phase).toBe("loading");
      st = browseReducer(st, parts[parts.length - 1]);
      expect(st.phase).toBe("loaded");
    });

    it("drops the parts and the end of a superseded load", () => {
      let st = browseReducer(initialBrowseState, { type: "START_LOAD", seq: 1 });
      st = browseReducer(st, { type: "START_LOAD", seq: 2 });
      st = browseReducer(st, { type: "LOAD_PART", seq: 1, part: { kind: "flights", flightSummaries: [flight1] } });
      st = browseReducer(st, { type: "LOAD_DONE", seq: 1 });
      expect(st.flightRows).toEqual([]);
      expect(st.phase).toBe("loading");
    });

    it("ignores a load answer once another range was asked for", () => {
      let st = browseReducer(initialBrowseState, { type: "START_LOAD", seq: 1 });
      st = browseReducer(st, { type: "START_PREVIEW", seq: 2, startMs: 0, endMs: 10_000 });
      st = loadResults(st, 1);
      expect(st.phase).toBe("previewing");
      expect(st.flightSummaries).toEqual([]);
    });
  });

  describe("TIME_BUCKETS", () => {
    const buckets = [{ bucket_ms: 0, count: 1 }, { bucket_ms: 60_000, count: 2 }];
    const types = [{ bucket_ms: 60_000, transmission_type: 1, count: 2 }];

    it("replaces only the histogram data, keeping the selection", () => {
      const before = { ...loaded(), selectedFlights: new Set(["A1B2C3_0"]) };
      let st = browseReducer(before, { type: "START_TIME_BUCKETS", seq: 1 });
      st = browseReducer(st, { type: "TIME_BUCKETS", seq: 1, rangeSeq: 2, timeBuckets: buckets, messageTypeBuckets: types });
      expect(st.timeBuckets).toEqual(buckets);
      expect(st.messageTypeBuckets).toEqual(types);
      expect(st.flightSummaries).toBe(before.flightSummaries);
      expect(st.selectedFlights).toBe(before.selectedFlights);
      expect(st.phase).toBe("loaded");
    });

    it("keeps the latest of two requests", () => {
      let st = browseReducer(loaded(), { type: "START_TIME_BUCKETS", seq: 1 });
      st = browseReducer(st, { type: "START_TIME_BUCKETS", seq: 2 });
      st = browseReducer(st, { type: "TIME_BUCKETS", seq: 2, rangeSeq: 2, timeBuckets: buckets, messageTypeBuckets: types });
      st = browseReducer(st, { type: "TIME_BUCKETS", seq: 1, rangeSeq: 2, timeBuckets: [], messageTypeBuckets: [] });
      expect(st.timeBuckets).toEqual(buckets);
    });

    it("ignores buckets asked for over a range that is no longer shown", () => {
      let st = browseReducer(loaded(), { type: "START_TIME_BUCKETS", seq: 1 });
      st = browseReducer(st, { type: "START_PREVIEW", seq: 3, startMs: 0, endMs: 10_000 });
      st = browseReducer(st, { type: "TIME_BUCKETS", seq: 1, rangeSeq: 2, timeBuckets: buckets, messageTypeBuckets: types });
      expect(st.timeBuckets).toEqual([]);
    });
  });

  describe("TOGGLE_FLIGHT", () => {
    it("adds flight to selection when not present", () => {
      const state: BrowseState = {
        ...initialBrowseState,
        flightSummaries: [flight1, flight2],
        flightRows: mergeFlightSources([flight1, flight2], []).rows,
        selectedFlights: new Set(),
      };
      const next = browseReducer(state, {
        type: "TOGGLE_FLIGHT",
        flightId: "A1B2C3_0",
      });
      expect(next.selectedFlights.has("A1B2C3_0")).toBe(true);
      expect(next.selectedFlights.size).toBe(1);
    });

    it("removes flight from selection when already present", () => {
      const state: BrowseState = {
        ...initialBrowseState,
        flightSummaries: [flight1, flight2],
        flightRows: mergeFlightSources([flight1, flight2], []).rows,
        selectedFlights: new Set(["A1B2C3_0", "D4E5F6_0"]),
      };
      const next = browseReducer(state, {
        type: "TOGGLE_FLIGHT",
        flightId: "A1B2C3_0",
      });
      expect(next.selectedFlights.has("A1B2C3_0")).toBe(false);
      expect(next.selectedFlights.has("D4E5F6_0")).toBe(true);
    });

    it("does not mutate original set", () => {
      const original = new Set(["A1B2C3_0"]);
      const state: BrowseState = {
        ...initialBrowseState,
        selectedFlights: original,
      };
      browseReducer(state, { type: "TOGGLE_FLIGHT", flightId: "D4E5F6_0" });
      expect(original.size).toBe(1);
    });
  });

  describe("TOGGLE_ALL", () => {
    it("selects all when none selected", () => {
      const state: BrowseState = {
        ...initialBrowseState,
        flightSummaries: [flight1, flight2],
        flightRows: mergeFlightSources([flight1, flight2], []).rows,
        selectedFlights: new Set(),
      };
      const next = browseReducer(state, { type: "TOGGLE_ALL" });
      expect(next.selectedFlights.size).toBe(2);
      expect(next.selectedFlights.has("A1B2C3_0")).toBe(true);
      expect(next.selectedFlights.has("D4E5F6_0")).toBe(true);
    });

    it("deselects all when all selected", () => {
      const state: BrowseState = {
        ...initialBrowseState,
        flightSummaries: [flight1, flight2],
        flightRows: mergeFlightSources([flight1, flight2], []).rows,
        selectedFlights: new Set(["A1B2C3_0", "D4E5F6_0"]),
      };
      const next = browseReducer(state, { type: "TOGGLE_ALL" });
      expect(next.selectedFlights.size).toBe(0);
    });

    it("selects all when partially selected", () => {
      const state: BrowseState = {
        ...initialBrowseState,
        flightSummaries: [flight1, flight2],
        flightRows: mergeFlightSources([flight1, flight2], []).rows,
        selectedFlights: new Set(["A1B2C3_0"]),
      };
      const next = browseReducer(state, { type: "TOGGLE_ALL" });
      expect(next.selectedFlights.size).toBe(2);
    });
  });

  describe("flight sources", () => {
    const oskyTrack = {
      hex_ident: "3C6444",
      track_id: "osky:3C6444_0",
      callsign: "DLH9LF",
      positions: [[47, -2, 35000]],
      first_seen: 1,
      last_seen: 2,
      message_count: 1,
      source: "opensky",
    } as AircraftTrack;

    it("lists OpenSky flights after the receiver's, keeping flightSummaries the receiver's alone", () => {
      const next = browseReducer(initialBrowseState, {
        type: "LOAD_PART",
        seq: 0,
        part: { kind: "flights", flightSummaries: [flight1], openSkyFlights: [oskyTrack] },
      });
      expect(next.flightSummaries).toEqual([flight1]);
      expect(next.flightRows.map((r) => [r.flight_id, r.source])).toEqual([
        ["A1B2C3_0", "receiver"],
        ["osky:3C6444_0", "opensky"],
      ]);
      expect(next.openSkyByFlight.get("osky:3C6444_0")).toEqual([oskyTrack]);

      const all = browseReducer(next, { type: "TOGGLE_ALL" });
      expect([...all.selectedFlights].sort()).toEqual(["A1B2C3_0", "osky:3C6444_0"]);
    });
  });

  describe("CLEAR_SELECTION", () => {
    it("empties selectedFlights", () => {
      const state: BrowseState = {
        ...initialBrowseState,
        selectedFlights: new Set(["A1B2C3_0"]),
      };
      const next = browseReducer(state, { type: "CLEAR_SELECTION" });
      expect(next.selectedFlights.size).toBe(0);
    });
  });

  describe("SET_BATCH_LOADING", () => {
    it("sets batchLoading to true", () => {
      const next = browseReducer(initialBrowseState, {
        type: "SET_BATCH_LOADING",
        loading: true,
      });
      expect(next.batchLoading).toBe(true);
    });

    it("sets batchLoading to false", () => {
      const state = { ...initialBrowseState, batchLoading: true };
      const next = browseReducer(state, {
        type: "SET_BATCH_LOADING",
        loading: false,
      });
      expect(next.batchLoading).toBe(false);
    });
  });

  describe("initial state", () => {
    it("has expected defaults", () => {
      expect(initialBrowseState.phase).toBe("idle");
      expect(initialBrowseState.preview).toBeNull();
      expect(initialBrowseState.range).toBeNull();
      expect(initialBrowseState.batchLoading).toBe(false);
      expect(initialBrowseState.flightSummaries).toEqual([]);
      expect(initialBrowseState.selectedFlights.size).toBe(0);
    });
  });

  describe("SELECT_ONLY", () => {
    const base: BrowseState = { ...initialBrowseState, flightSummaries: [flight1, flight2] };

    it("replaces the selection with exactly the given flights", () => {
      const next = browseReducer({ ...base, selectedFlights: new Set(["A1B2C3_0"]) }, { type: "SELECT_ONLY", flightIds: ["D4E5F6_0"] });
      expect([...next.selectedFlights]).toEqual(["D4E5F6_0"]);
    });

    it("clears the selection when it is already exactly those flights", () => {
      const next = browseReducer({ ...base, selectedFlights: new Set(["D4E5F6_0"]) }, { type: "SELECT_ONLY", flightIds: ["D4E5F6_0"] });
      expect(next.selectedFlights.size).toBe(0);
    });
  });
});

