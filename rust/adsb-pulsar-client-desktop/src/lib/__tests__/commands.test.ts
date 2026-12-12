import { describe, it, expect, beforeEach } from "vitest";
import {
  mockInvokeResponse,
  clearMockResponses,
} from "@/test/mocks/tauri";
import {
  queryBbox,
  getTrajectory,
  getAircraftSummary,
  getTimeDistribution,
  getRateStats,
  getStorageStats,
  getOpenSkyStateCount,
  getRangePreview,
  getDetectionRange,
  getRejectedPositions,
  getRecordingState,
  setRecordingState,
  setRawWatch,
  getOpenSkyAircraftStates,
  getStorageStatus,
  releaseStorage,
  startSharing,
  stopSharing,
  sharingStatus,
  reclaimStorage,
  exportDatabase,
  previewImportDatabase,
  importDatabase,
  swapDatabase,
  getStatusTimeline,
  createEventOfInterest,
  getEventsOfInterest,
  getEventOfInterest,
  updateEventOfInterest,
  deleteEventOfInterest,
  getAllTrajectoriesArrow,
  getAircraftSummaryArrow,
  queryOpenSkyHistoryArrow,
  queryOpenSkyTracksHistory,
} from "../commands";
import type {
  BboxQuery,
  TrajectoryQuery,
  PositionRecord,
  AircraftSummary,
  RecordingState,
  StorageStats,
  TimeDistributionBucket,
  TimeDistributionQuery,
  DetectionRangeQuery,
  DetectionRangeSector,
  ImportPreview,
  ImportResult,
  StatusEvent,
  StatusEventQuery,
  EventOfInterest,
} from "../types";

const samplePosition: PositionRecord = {
  hex_ident: "A1B2C3",
  callsign: "TEST123",
  latitude: 45.5,
  longitude: -73.5,
  altitude: 35000,
  ground_speed: 450,
  track: 90,
  vertical_rate: 0,
  squawk: "1200",
  is_on_ground: false,
  timestamp_ms: 1705315800000,
};

const sampleSummary: AircraftSummary = {
  hex_ident: "A1B2C3",
  callsign: "TEST123",
  position_count: 42,
  first_seen_ms: 1705315800000,
  last_seen_ms: 1705316100000,
  min_altitude: 30000,
  max_altitude: 35000,
};

const sampleStats: StorageStats = {
  row_count: 1000,
  db_size_bytes: 1128000,
  oldest_timestamp_ms: 1705315800000,
  newest_timestamp_ms: 1705316100000,
  raw_message_count: 5000,
  raw_db_size_bytes: 1000000,
  flight_count: 42,
  flight_size_bytes: 6720,
  status_event_count: 5,
};

describe("Historical query commands", () => {
  beforeEach(() => {
    clearMockResponses();
  });

  describe("queryBbox", () => {
    it("sends query params and returns position records", async () => {
      mockInvokeResponse("query_bbox", [samplePosition]);

      const query: BboxQuery = {
        north: 47,
        south: 45,
        east: -72,
        west: -75,
        limit: 100,
      };

      const result = await queryBbox(query);
      expect(result).toEqual([samplePosition]);
    });

    it("returns empty array for no matches", async () => {
      mockInvokeResponse("query_bbox", []);

      const result = await queryBbox({
        north: 0,
        south: -1,
        east: 0,
        west: -1,
        limit: 100,
      });
      expect(result).toEqual([]);
    });
  });

  describe("getTrajectory", () => {
    it("returns ordered positions for a single aircraft", async () => {
      const pos2 = { ...samplePosition, timestamp_ms: 1705315860000 };
      mockInvokeResponse("get_trajectory", [samplePosition, pos2]);

      const query: TrajectoryQuery = { hex_ident: "A1B2C3" };
      const result = await getTrajectory(query);

      expect(result).toHaveLength(2);
      expect(result[0].timestamp_ms).toBeLessThan(result[1].timestamp_ms);
    });

    it("supports time window parameters", async () => {
      mockInvokeResponse("get_trajectory", [samplePosition]);

      const query: TrajectoryQuery = {
        hex_ident: "A1B2C3",
        start_ms: 1705315000000,
        end_ms: 1705316000000,
      };
      const result = await getTrajectory(query);
      expect(result).toHaveLength(1);
    });
  });

  describe("getAllTrajectoriesArrow", () => {
    it("invokes get_all_trajectories_arrow with null defaults", async () => {
      const fakeBuffer = new ArrayBuffer(8);
      mockInvokeResponse("get_all_trajectories_arrow", fakeBuffer);

      const result = await getAllTrajectoriesArrow();
      expect(result).toBe(fakeBuffer);
    });

    it("passes time bounds to backend", async () => {
      const fakeBuffer = new ArrayBuffer(8);
      mockInvokeResponse("get_all_trajectories_arrow", fakeBuffer);

      const result = await getAllTrajectoriesArrow(1000, 2000);
      expect(result).toBe(fakeBuffer);
    });
  });

  describe("getAircraftSummary", () => {
    it("returns aircraft summaries", async () => {
      mockInvokeResponse("get_aircraft_summary", [sampleSummary]);

      const result = await getAircraftSummary();
      expect(result).toEqual([sampleSummary]);
      expect(result[0].position_count).toBe(42);
    });

    it("accepts time window parameters", async () => {
      mockInvokeResponse("get_aircraft_summary", [sampleSummary]);

      const result = await getAircraftSummary(1705315000000, 1705316000000);
      expect(result).toHaveLength(1);
    });
  });

  describe("getAircraftSummaryArrow", () => {
    it("sends the window, nulls when open, and returns the Arrow bytes", async () => {
      const sent: unknown[] = [];
      const bytes = new ArrayBuffer(8);
      mockInvokeResponse("get_aircraft_summary_arrow", (args: unknown) => {
        sent.push(args);
        return bytes;
      });
      expect(await getAircraftSummaryArrow(1_000, 2_000)).toBe(bytes);
      await getAircraftSummaryArrow();
      expect(sent).toEqual([{ startMs: 1_000, endMs: 2_000 }, { startMs: null, endMs: null }]);
    });
  });

  describe("getRateStats", () => {
    it("sends the query under `query` and returns the stats", async () => {
      const stats = {
        resolution_s: 1,
        bucket_width_ms: 60_000,
        offline_gap_ms: 105_000,
        summary: { mean: 1, stddev: 0, p05: 1, p50: 1, p95: 1, max: 1, active_seconds: 60, offline_seconds: 0 },
        buckets: [],
        histogram: [],
      };
      mockInvokeResponse("get_rate_stats", (args: unknown) => {
        expect(args).toEqual({
          query: { start_ms: 0, end_ms: 60_000, num_buckets: 1, metric: "positions", histogram_bins: 0 },
        });
        return stats;
      });
      const result = await getRateStats({
        start_ms: 0,
        end_ms: 60_000,
        num_buckets: 1,
        metric: "positions",
        histogram_bins: 0,
      });
      expect(result.summary.active_seconds).toBe(60);
    });
  });

  describe("getTimeDistribution", () => {
    it("sends query and returns buckets", async () => {
      const buckets: TimeDistributionBucket[] = [
        { bucket_ms: 1705315800000, count: 5 },
        { bucket_ms: 1705315860000, count: 3 },
      ];
      mockInvokeResponse("get_time_distribution", buckets);

      const query: TimeDistributionQuery = {
        start_ms: 1705315800000,
        end_ms: 1705316100000,
        num_buckets: 24,
      };

      const result = await getTimeDistribution(query);
      expect(result).toHaveLength(2);
      expect(result[0].bucket_ms).toBe(1705315800000);
      expect(result[0].count).toBe(5);
    });

    it("returns empty array for no data", async () => {
      mockInvokeResponse("get_time_distribution", []);

      const result = await getTimeDistribution({
        start_ms: 0,
        end_ms: 1000,
        num_buckets: 10,
      });
      expect(result).toEqual([]);
    });
  });

  describe("getStorageStats", () => {
    it("returns storage statistics", async () => {
      mockInvokeResponse("get_storage_stats", sampleStats);

      const result = await getStorageStats();
      expect(result.row_count).toBe(1000);
      expect(result.db_size_bytes).toBe(1128000);
      expect(result.oldest_timestamp_ms).toBe(1705315800000);
      expect(result.newest_timestamp_ms).toBe(1705316100000);
    });
  });

  describe("queryOpenSkyHistoryArrow", () => {
    it("sends the window and limit, and returns the Arrow bytes", async () => {
      const sent: unknown[] = [];
      const bytes = new ArrayBuffer(8);
      mockInvokeResponse("query_opensky_history_arrow", (args: unknown) => {
        sent.push(args);
        return bytes;
      });
      expect(await queryOpenSkyHistoryArrow(1_000, 2_000)).toBe(bytes);
      await queryOpenSkyHistoryArrow(1_000, 2_000, 10);
      expect(sent).toEqual([
        { startMs: 1_000, endMs: 2_000, limit: null },
        { startMs: 1_000, endMs: 2_000, limit: 10 },
      ]);
    });
  });

  describe("queryOpenSkyTracksHistory", () => {
    it("sends the window and limit, and returns the stored flights", async () => {
      const sent: unknown[] = [];
      const rows = [{ icao24: "3c6444", callsign: null, start_time_s: 1, end_time_s: 2, fetched_ms: 3, waypoint_count: 0, path_json: "[]" }];
      mockInvokeResponse("query_opensky_tracks_history", (args: unknown) => {
        sent.push(args);
        return rows;
      });
      expect(await queryOpenSkyTracksHistory(1_000, 2_000)).toEqual(rows);
      await queryOpenSkyTracksHistory(1_000, 2_000, 10);
      expect(sent).toEqual([
        { startMs: 1_000, endMs: 2_000, limit: null },
        { startMs: 1_000, endMs: 2_000, limit: 10 },
      ]);
    });
  });

  describe("getRangePreview", () => {
    it("sends the range in epoch ms and returns the counts", async () => {
      let sent: unknown;
      const preview = {
        aircraft_count: 2, flight_count: 3, position_count: 40, raw_message_count: 90,
        opensky_state_count: 0, opensky_track_count: 0, first_ms: 1_100, last_ms: 1_900,
      };
      mockInvokeResponse("get_range_preview", (args: unknown) => {
        sent = args;
        return preview;
      });
      expect(await getRangePreview(1_000, 2_000)).toEqual(preview);
      expect(sent).toEqual({ startMs: 1_000, endMs: 2_000 });
    });
  });

  describe("getOpenSkyStateCount", () => {
    it("sends the range in epoch ms, nulls when open", async () => {
      let sent: unknown;
      mockInvokeResponse("get_opensky_state_count", (args: unknown) => {
        sent = args;
        return 42;
      });
      expect(await getOpenSkyStateCount(1_000, 2_000)).toBe(42);
      expect(sent).toEqual({ startMs: 1_000, endMs: 2_000 });
      await getOpenSkyStateCount();
      expect(sent).toEqual({ startMs: null, endMs: null });
    });
  });

  describe("getRejectedPositions", () => {
    it("returns the page with its total", async () => {
      mockInvokeResponse("get_rejected_positions", {
        total: 12,
        rows: [
          {
            hex_ident: "4CAE9A", callsign: null, latitude: 83.72, longitude: 58.21,
            altitude: 39000, timestamp_ms: 1763741658505, source_id: "dev",
            reason: "out_of_range", distance_nm: 2402.3, rejected_at_ms: 1763741999000,
          },
        ],
      });
      const page = await getRejectedPositions({ start_ms: 0, end_ms: 2, limit: 1 });
      expect(page.total).toBe(12);
      expect(page.rows[0].reason).toBe("out_of_range");
      expect(page.rows[0].distance_nm).toBe(2402.3);
    });
  });

  describe("getDetectionRange", () => {
    it("sends query params and returns sectors", async () => {
      const sectors: DetectionRangeSector[] = [
        { bearing_deg: 0, max_distance_nm: 120.5, position_count: 42, min_altitude: 1000, max_altitude: 40000, flight_count: 5 },
        { bearing_deg: 90, max_distance_nm: 85.2, position_count: 18, min_altitude: null, max_altitude: null, flight_count: 3 },
      ];
      mockInvokeResponse("get_detection_range", sectors);

      const query: DetectionRangeQuery = {
        receiver_lat: 45.5,
        receiver_lon: -73.5,
        start_ms: 1705315800000,
        end_ms: 1705316100000,
      };

      const result = await getDetectionRange(query);
      expect(result).toHaveLength(2);
      expect(result[0].bearing_deg).toBe(0);
      expect(result[0].max_distance_nm).toBe(120.5);
      expect(result[0].position_count).toBe(42);
    });

    it("returns empty array for no data", async () => {
      mockInvokeResponse("get_detection_range", []);

      const result = await getDetectionRange({
        receiver_lat: 0,
        receiver_lon: 0,
      });
      expect(result).toEqual([]);
    });
  });

  describe("getRecordingState", () => {
    it("returns the current recording state", async () => {
      const state: RecordingState = { record_positions: true, record_raw: false };
      mockInvokeResponse("get_recording_state", state);

      const result = await getRecordingState();
      expect(result.record_positions).toBe(true);
      expect(result.record_raw).toBe(false);
    });
  });

  describe("setRecordingState", () => {
    it("sends recording state to backend", async () => {
      mockInvokeResponse("set_recording_state", undefined);

      await expect(
        setRecordingState({ record_positions: false, record_raw: true })
      ).resolves.toBeUndefined();
    });
  });

  describe("setRawWatch", () => {
    it("names the aircraft to stream, camelCased for Tauri", async () => {
      let sent: unknown;
      mockInvokeResponse("set_raw_watch", (args: unknown) => {
        sent = args;
      });
      await setRawWatch("A1B2C3");
      expect(sent).toEqual({ hexIdent: "A1B2C3" });
    });

    it("sends null to stop streaming", async () => {
      let sent: unknown;
      mockInvokeResponse("set_raw_watch", (args: unknown) => {
        sent = args;
      });
      await setRawWatch(null);
      expect(sent).toEqual({ hexIdent: null });
    });
  });

  describe("getOpenSkyAircraftStates", () => {
    it("asks for one aircraft's recorded OpenSky states in a window", async () => {
      let sent: unknown;
      mockInvokeResponse("get_opensky_aircraft_states", (args: unknown) => {
        sent = args;
        return [];
      });
      await expect(getOpenSkyAircraftStates("A1B2C3", 1_000, 2_000)).resolves.toEqual([]);
      expect(sent).toEqual({ icao24: "A1B2C3", startMs: 1_000, endMs: 2_000 });
    });
  });

  // --- Storage management commands ---

  describe("getStorageStatus", () => {
    it("returns available status", async () => {
      mockInvokeResponse("get_storage_status", "available");
      const result = await getStorageStatus();
      expect(result).toBe("available");
    });

    it("returns released status", async () => {
      mockInvokeResponse("get_storage_status", "released");
      const result = await getStorageStatus();
      expect(result).toBe("released");
    });

    it("returns unavailable status", async () => {
      mockInvokeResponse("get_storage_status", "unavailable");
      const result = await getStorageStatus();
      expect(result).toBe("unavailable");
    });
  });

  describe("releaseStorage", () => {
    it("sends release command to backend", async () => {
      mockInvokeResponse("release_storage", undefined);
      await expect(releaseStorage()).resolves.toBeUndefined();
    });
  });

  describe("reclaimStorage", () => {
    it("sends reclaim command to backend", async () => {
      mockInvokeResponse("reclaim_storage", undefined);
      await expect(reclaimStorage()).resolves.toBeUndefined();
    });
  });

  describe("startSharing", () => {
    it("returns the coordinates a client needs to ATTACH", async () => {
      mockInvokeResponse("start_sharing", {
        listen_uri: "quack:localhost:9494",
        listen_url: "http://localhost:9494",
        token: "ABC123",
      });
      const info = await startSharing();
      expect(info.listen_uri).toBe("quack:localhost:9494");
      expect(info.token).toBe("ABC123");
    });
  });

  describe("stopSharing", () => {
    it("sends stop command to backend", async () => {
      mockInvokeResponse("stop_sharing", undefined);
      await expect(stopSharing()).resolves.toBeUndefined();
    });
  });

  describe("sharingStatus", () => {
    it("reports off", async () => {
      mockInvokeResponse("sharing_status", { state: "off" });
      expect(await sharingStatus()).toEqual({ state: "off" });
    });

    // The discriminant is `state`, not `type` — serde tags it that way, and
    // getting this wrong silently renders every status as "off".
    it("reports active with the connection details flattened alongside the tag", async () => {
      mockInvokeResponse("sharing_status", {
        state: "active",
        listen_uri: "quack:localhost:9494",
        listen_url: "http://localhost:9494",
        token: "ABC123",
      });
      const status = await sharingStatus();
      expect(status.state).toBe("active");
      if (status.state === "active") {
        expect(status.listen_url).toBe("http://localhost:9494");
      }
    });

    it("reports unavailable with the reason", async () => {
      mockInvokeResponse("sharing_status", {
        state: "unavailable",
        reason: "no network",
      });
      const status = await sharingStatus();
      if (status.state === "unavailable") {
        expect(status.reason).toBe("no network");
      } else {
        throw new Error("expected unavailable");
      }
    });
  });

  describe("exportDatabase", () => {
    it("sends target path to backend", async () => {
      mockInvokeResponse("export_database", undefined);
      await expect(exportDatabase("/tmp/export.db")).resolves.toBeUndefined();
    });
  });

  describe("previewImportDatabase", () => {
    it("sends path and returns import preview", async () => {
      const preview: ImportPreview = {
        positions: { row_count: 100, oldest_timestamp_ms: 1705315800000, newest_timestamp_ms: 1705316100000 },
        raw_messages: { row_count: 500, oldest_timestamp_ms: 1705315800000, newest_timestamp_ms: 1705316100000 },
      };
      mockInvokeResponse("preview_import_database", preview);

      const result = await previewImportDatabase("/tmp/source.db");
      expect(result.positions.row_count).toBe(100);
      expect(result.raw_messages.row_count).toBe(500);
    });
  });

  describe("importDatabase", () => {
    it("sends path and returns import result", async () => {
      const importResult: ImportResult = { positions_imported: 50, raw_messages_imported: 200 };
      mockInvokeResponse("import_database", importResult);

      const result = await importDatabase("/tmp/source.db");
      expect(result.positions_imported).toBe(50);
      expect(result.raw_messages_imported).toBe(200);
    });
  });

  describe("swapDatabase", () => {
    it("returns the snapshot path", async () => {
      const snapshotPath = "/data/snapshots/adsb_history_2026-03-15T10-30-00.000.db";
      mockInvokeResponse("swap_database", snapshotPath);

      const result = await swapDatabase();
      expect(result).toBe(snapshotPath);
    });
  });

  // --- Status timeline commands ---

  describe("getStatusTimeline", () => {
    it("sends query and returns status events", async () => {
      const events: StatusEvent[] = [
        { timestamp_ms: 1705316100000, event_type: "feed", status: "Started", detail: null, source_id: "desktop" },
        { timestamp_ms: 1705315800000, event_type: "socket", status: "Connected", detail: "no message for 0s", source_id: "desktop" },
      ];
      mockInvokeResponse("get_status_timeline", events);

      const query: StatusEventQuery = {
        start_ms: 1705315800000,
        end_ms: 1705316100000,
      };

      const result = await getStatusTimeline(query);
      expect(result).toHaveLength(2);
      expect(result[0].event_type).toBe("feed");
      expect(result[0].status).toBe("Started");
      expect(result[1].event_type).toBe("socket");
    });

    it("returns empty array for no events", async () => {
      mockInvokeResponse("get_status_timeline", []);

      const result = await getStatusTimeline({});
      expect(result).toEqual([]);
    });

    it("supports type filter", async () => {
      const events: StatusEvent[] = [
        { timestamp_ms: 1705316100000, event_type: "storage", status: "Released", detail: null, source_id: null },
      ];
      mockInvokeResponse("get_status_timeline", events);

      const result = await getStatusTimeline({ event_type: "storage" });
      expect(result).toHaveLength(1);
      expect(result[0].status).toBe("Released");
    });
  });

  describe("events of interest", () => {
    const sampleEvent: EventOfInterest = {
      id: "test-uuid",
      title: "Test Event",
      description: "A test event",
      timestamp_ms: 1705315800000,
      end_timestamp_ms: null,
      latitude: 45.5,
      longitude: -73.6,
      bbox_north: null,
      bbox_south: null,
      bbox_east: null,
      bbox_west: null,
      source: "user",
      category: null,
      metadata: null,
      linked_hex_idents: null,
      created_at_ms: 1705315800000,
      updated_at_ms: 1705315800000,
    };

    it("createEventOfInterest invokes correct command", async () => {
      mockInvokeResponse("create_event_of_interest", sampleEvent);

      const result = await createEventOfInterest({
        title: "Test Event",
        description: "A test event",
        timestamp_ms: 1705315800000,
        latitude: 45.5,
        longitude: -73.6,
      });
      expect(result.id).toBe("test-uuid");
      expect(result.title).toBe("Test Event");
      expect(result.source).toBe("user");
    });

    it("getEventsOfInterest invokes correct command", async () => {
      mockInvokeResponse("get_events_of_interest", [sampleEvent]);

      const result = await getEventsOfInterest({});
      expect(result).toHaveLength(1);
      expect(result[0].title).toBe("Test Event");
    });

    it("getEventOfInterest invokes correct command", async () => {
      mockInvokeResponse("get_event_of_interest", sampleEvent);

      const result = await getEventOfInterest("test-uuid");
      expect(result.id).toBe("test-uuid");
    });

    it("updateEventOfInterest invokes correct command", async () => {
      const updated = { ...sampleEvent, title: "Updated" };
      mockInvokeResponse("update_event_of_interest", updated);

      const result = await updateEventOfInterest({
        id: "test-uuid",
        title: "Updated",
        description: "A test event",
        timestamp_ms: 1705315800000,
      });
      expect(result.title).toBe("Updated");
    });

    it("deleteEventOfInterest invokes correct command", async () => {
      mockInvokeResponse("delete_event_of_interest", undefined);

      await expect(deleteEventOfInterest("test-uuid")).resolves.toBeUndefined();
    });
  });
});

describe("locateTileCache", () => {
  beforeEach(() => clearMockResponses());

  it("sends the database name as dbName (Tauri camelCases db_name)", async () => {
    let seen: unknown;
    mockInvokeResponse("locate_tile_cache", (args: unknown) => {
      seen = args;
      return { path: "/x/IndexedDB/A", searched: ["/x"] };
    });
    const { locateTileCache } = await import("../commands");
    await expect(locateTileCache("adsb-tile-cache-prod")).resolves.toEqual({
      path: "/x/IndexedDB/A",
      searched: ["/x"],
    });
    expect(seen).toEqual({ dbName: "adsb-tile-cache-prod" });
  });
});
