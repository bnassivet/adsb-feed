import { StrictMode, type ReactNode } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { clearMockResponses, emitMockEvent, mockInvokeResponse } from "@/test/mocks/tauri";
import { useAircraftMessages, type UseAircraftMessagesArgs } from "../useAircraftMessages";
import type { OpenSkyStateRow, RawMessageQuery, RawSbsRecord } from "@/lib/types";
import type { StatesMessage } from "@/lib/opensky";

const line = (hex: string, t: string) => `MSG,3,1,1,${hex},1,2024/01/15,${t},2024/01/15,${t},,35000,,,45.5,-73.5,,,,,,0`;

function rec(hex: string, timestamp_ms: number): RawSbsRecord {
  return {
    hex_ident: hex,
    msg_type: "MSG",
    transmission_type: 3,
    timestamp: "",
    timestamp_ms,
    raw_message: line(hex, `10:30:0${timestamp_ms % 10}.000`),
    source_id: "s",
  };
}

const strict = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;

/** Every set_raw_watch call, in order, and every raw-message query. */
let watches: (string | null)[];
let queries: RawMessageQuery[];
let recorded: RawSbsRecord[];
let openSkyRecorded: OpenSkyStateRow[];
let openSkyQueries: { icao24: string; startMs: number; endMs: number }[];

function osRow(icao24: string, time_position_s: number, matched = "icao24"): OpenSkyStateRow {
  return {
    icao24,
    time_position_s,
    fetched_ms: time_position_s * 1000 + 500,
    data_time_s: time_position_s,
    callsign: null,
    latitude: 45,
    longitude: -73,
    altitude_ft: 30000,
    ground_speed_kt: null,
    track_deg: null,
    vertical_rate_fpm: null,
    on_ground: false,
    matched,
  };
}

function poll(icao24: string, time_position: number, matched: StatesMessage["states"][number]["matched"] = [{ kind: "aircraft" }]): StatesMessage {
  return {
    version: 1,
    fetched_ms: time_position * 1000 + 500,
    data_time: time_position,
    states: [{ state: { icao24, time_position, latitude: 45, longitude: -73, on_ground: false }, matched }],
  };
}

beforeEach(() => {
  clearMockResponses();
  watches = [];
  queries = [];
  recorded = [];
  openSkyRecorded = [];
  openSkyQueries = [];
  mockInvokeResponse("get_opensky_aircraft_states", (args: { icao24: string; startMs: number; endMs: number }) => {
    openSkyQueries.push(args);
    return openSkyRecorded.filter((r) => r.icao24 === args.icao24.toLowerCase());
  });
  mockInvokeResponse("set_raw_watch", (args: { hexIdent: string | null }) => {
    watches.push(args.hexIdent);
  });
  mockInvokeResponse("get_raw_messages", (args: { query: RawMessageQuery }) => {
    queries.push(args.query);
    return recorded.filter((r) => r.hex_ident === args.query.hex_ident);
  });
});

const base: UseAircraftMessagesArgs = { hex: "A1B2C3", enabled: true, live: true, startMs: 0, endMs: 9_999 };

describe("useAircraftMessages", () => {
  it("does nothing while disabled: no watch, no query", async () => {
    const { result } = renderHook(() => useAircraftMessages({ ...base, enabled: false }), { wrapper: strict });
    await act(async () => {});
    expect(watches).toEqual([]);
    expect(queries).toEqual([]);
    expect(result.current.rows).toEqual([]);
  });

  it("backfills the recorded messages, then appends live lines for the same aircraft", async () => {
    recorded = [rec("A1B2C3", 1), rec("A1B2C3", 2)];
    const { result } = renderHook(() => useAircraftMessages(base), { wrapper: strict });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.status).toBe("ready");

    act(() => emitMockEvent("adsb:raw-messages", [rec("A1B2C3", 2), rec("A1B2C3", 3)]));
    expect(result.current.rows.map((r) => r.timeMs)).toEqual([1, 2, 3]);
  });

  it("ignores live lines for another aircraft", async () => {
    const { result } = renderHook(() => useAircraftMessages(base), { wrapper: strict });
    await waitFor(() => expect(result.current.status).toBe("ready"));
    act(() => emitMockEvent("adsb:raw-messages", [rec("DDEEFF", 3)]));
    expect(result.current.rows).toEqual([]);
  });

  it("watches the aircraft while enabled and live, under StrictMode, and unwatches on unmount", async () => {
    const { unmount } = renderHook(() => useAircraftMessages(base), { wrapper: strict });
    await act(async () => {});
    expect(watches.at(-1)).toBe("A1B2C3");
    unmount();
    await act(async () => {});
    expect(watches.at(-1)).toBeNull();
  });

  it("unwatches when disabled (the section is folded)", async () => {
    const { rerender } = renderHook((p: UseAircraftMessagesArgs) => useAircraftMessages(p), { initialProps: base });
    await act(async () => {});
    rerender({ ...base, enabled: false });
    await act(async () => {});
    expect(watches).toEqual(["A1B2C3", null]);
  });

  it("starts over for a newly selected aircraft", async () => {
    recorded = [rec("A1B2C3", 1), rec("DDEEFF", 5)];
    const { result, rerender } = renderHook((p: UseAircraftMessagesArgs) => useAircraftMessages(p), { initialProps: base });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    rerender({ ...base, hex: "DDEEFF" });
    await waitFor(() => expect(result.current.rows.map((r) => r.timeMs)).toEqual([5]));
    expect(watches.at(-1)).toBe("DDEEFF");
  });

  it("queries a recorded track over its own time span and never watches it", async () => {
    recorded = [rec("A1B2C3", 1)];
    const { result } = renderHook(() => useAircraftMessages({ ...base, live: false, startMs: 100, endMs: 200 }), { wrapper: strict });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(queries.at(-1)).toEqual({ hex_ident: "A1B2C3", start_ms: 100, end_ms: 200 });
    expect(watches).toEqual([]);
    act(() => emitMockEvent("adsb:raw-messages", [rec("A1B2C3", 3)]));
    expect(result.current.rows).toHaveLength(1);
  });

  it("keeps streaming when the recorded history cannot be read", async () => {
    mockInvokeResponse("get_raw_messages", () => {
      throw new Error("Storage not available");
    });
    const { result } = renderHook(() => useAircraftMessages(base), { wrapper: strict });
    await waitFor(() => expect(result.current.error).toBe("Storage not available"));
    act(() => emitMockEvent("adsb:raw-messages", [rec("A1B2C3", 3)]));
    expect(result.current.rows).toHaveLength(1);
  });

  it("adds the aircraft's recorded OpenSky states, tagged as OpenSky", async () => {
    recorded = [rec("A1B2C3", 1)];
    openSkyRecorded = [osRow("a1b2c3", 5), osRow("ddeeff", 6)];
    const { result } = renderHook(() => useAircraftMessages({ ...base, live: false, startMs: 100, endMs: 9_000 }), { wrapper: strict });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.rows.map((r) => r.source)).toEqual(["receiver", "opensky"]);
    expect(openSkyQueries.at(-1)).toEqual({ icao24: "A1B2C3", startMs: 100, endMs: 9_000 });
  });

  it("appends this aircraft's states from each live OpenSky poll", async () => {
    const { result } = renderHook(() => useAircraftMessages(base), { wrapper: strict });
    await waitFor(() => expect(result.current.status).toBe("ready"));
    act(() => emitMockEvent("adsb:opensky", poll("a1b2c3", 7)));
    act(() => emitMockEvent("adsb:opensky", poll("a1b2c3", 7))); // a frozen position, polled again
    act(() => emitMockEvent("adsb:opensky", poll("ddeeff", 8)));
    expect(result.current.rows.map((r) => [r.source, r.timeMs])).toEqual([["opensky", 7_000]]);
  });

  it("ignores OpenSky polls for a recorded track", async () => {
    const { result } = renderHook(() => useAircraftMessages({ ...base, live: false }), { wrapper: strict });
    await waitFor(() => expect(result.current.status).toBe("ready"));
    act(() => emitMockEvent("adsb:opensky", poll("a1b2c3", 7)));
    expect(result.current.rows).toEqual([]);
  });

  it("still lists receiver lines when OpenSky states cannot be read", async () => {
    recorded = [rec("A1B2C3", 1)];
    mockInvokeResponse("get_opensky_aircraft_states", () => {
      throw new Error("Storage not available");
    });
    const { result } = renderHook(() => useAircraftMessages(base), { wrapper: strict });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(result.current.error).toBeNull();
  });

  it("lists this aircraft's OpenSky states whatever the poll was for: followed, area or both", async () => {
    openSkyRecorded = [osRow("a1b2c3", 5, "area:lfrs"), osRow("a1b2c3", 6, "icao24"), osRow("a1b2c3", 7, "area:lfrs,icao24")];
    const { result } = renderHook(() => useAircraftMessages(base), { wrapper: strict });
    await waitFor(() => expect(result.current.rows).toHaveLength(3));
    expect(result.current.rows.map((r) => r.timeMs)).toEqual([5_000, 6_000, 7_000]);

    act(() => emitMockEvent("adsb:opensky", poll("a1b2c3", 8, [{ kind: "area", id: "lfrs" }])));
    expect(result.current.rows).toHaveLength(4);
  });
});
