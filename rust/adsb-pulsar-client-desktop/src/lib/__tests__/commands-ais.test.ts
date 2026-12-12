import { describe, it, expect, beforeEach } from "vitest";
import { mockInvokeResponse, clearMockResponses } from "@/test/mocks/tauri";
import {
  getAisMessages,
  getAisStations,
  getAisStats,
  getAisVessels,
  queryAisMessagesHistory,
  queryAisStationsHistory,
  queryAisTracksHistory,
  queryAisVesselsHistory,
} from "@/lib/commands";

describe("AIS commands", () => {
  beforeEach(() => clearMockResponses());

  it("getAisVessels returns the live picture", async () => {
    mockInvokeResponse("get_ais_vessels", [{ mmsi: 1 }]);
    expect(await getAisVessels()).toEqual([{ mmsi: 1 }]);
  });

  it("queryAisTracksHistory sends the window, MMSI and limit with null defaults", async () => {
    const sent: unknown[] = [];
    mockInvokeResponse("query_ais_tracks_history", (args: unknown) => {
      sent.push(args);
      return [];
    });
    await queryAisTracksHistory(1, 2);
    await queryAisTracksHistory(1, 2, 227000001, 10);
    expect(sent).toEqual([
      { startMs: 1, endMs: 2, mmsi: null, limit: null },
      { startMs: 1, endMs: 2, mmsi: 227000001, limit: 10 },
    ]);
  });

  it("queryAisVesselsHistory sends the window", async () => {
    const sent: unknown[] = [];
    mockInvokeResponse("query_ais_vessels_history", (args: unknown) => {
      sent.push(args);
      return [];
    });
    await queryAisVesselsHistory(5, 6);
    expect(sent).toEqual([{ startMs: 5, endMs: 6 }]);
  });

  it("the live stations, messages and stats come from their own commands", async () => {
    mockInvokeResponse("get_ais_stations", [{ mmsi: 2 }]);
    mockInvokeResponse("get_ais_messages", [{ mmsi: 3 }]);
    mockInvokeResponse("get_ais_stats", { filtered: 4 });
    expect(await getAisStations()).toEqual([{ mmsi: 2 }]);
    expect(await getAisMessages()).toEqual([{ mmsi: 3 }]);
    expect(await getAisStats()).toEqual({ filtered: 4 });
  });

  it("queryAisStationsHistory sends the window", async () => {
    const sent: unknown[] = [];
    mockInvokeResponse("query_ais_stations_history", (args: unknown) => {
      sent.push(args);
      return [];
    });
    await queryAisStationsHistory(5, 6);
    expect(sent).toEqual([{ startMs: 5, endMs: 6 }]);
  });

  it("queryAisMessagesHistory sends the window, types and limit with null defaults", async () => {
    const sent: unknown[] = [];
    mockInvokeResponse("query_ais_messages_history", (args: unknown) => {
      sent.push(args);
      return [];
    });
    await queryAisMessagesHistory(1, 2);
    await queryAisMessagesHistory(1, 2, [8, 14], 50);
    expect(sent).toEqual([
      { startMs: 1, endMs: 2, types: null, limit: null },
      { startMs: 1, endMs: 2, types: [8, 14], limit: 50 },
    ]);
  });
});
