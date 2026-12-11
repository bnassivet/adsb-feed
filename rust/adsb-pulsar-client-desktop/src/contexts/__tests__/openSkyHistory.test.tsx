import { describe, it, expect, beforeEach } from "vitest";
import React from "react";
import { renderHook, act, waitFor } from "@testing-library/react";
import { tableToIPC, makeTable, vectorFromArray, Float64, Utf8, Bool, Int64 } from "apache-arrow";
import { mockInvokeResponse, clearMockResponses } from "@/test/mocks/tauri";
import {
  AircraftTrackingProvider,
  useAircraftTrackingContext,
  INCLUDE_OPENSKY_HISTORY_KEY,
} from "../AircraftTrackingContext";

function wrapper({ children }: { children: React.ReactNode }) {
  return <AircraftTrackingProvider>{children}</AircraftTrackingProvider>;
}

const nowS = () => Math.floor(Date.now() / 1000);

/** One stored state for 3c6444, as `query_opensky_history_arrow` sends it. */
function oneStateIPC(timePositionS: number): ArrayBuffer {
  const table = makeTable({
    icao24: vectorFromArray(["3c6444"], new Utf8()),
    time_position_s: vectorFromArray([BigInt(timePositionS)], new Int64()),
    fetched_ms: vectorFromArray([BigInt(0)], new Int64()),
    data_time_s: vectorFromArray([BigInt(0)], new Int64()),
    callsign: vectorFromArray(["DLH9LF"], new Utf8()),
    latitude: vectorFromArray([47], new Float64()),
    longitude: vectorFromArray([-2], new Float64()),
    altitude_ft: vectorFromArray([35000], new Float64()),
    ground_speed_kt: vectorFromArray([450], new Float64()),
    track_deg: vectorFromArray([270], new Float64()),
    vertical_rate_fpm: vectorFromArray([null], new Float64()),
    on_ground: vectorFromArray([false], new Bool()),
    matched: vectorFromArray(["icao24"], new Utf8()),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- makeTable generics don't match Vector types
  } as any);
  const bytes = tableToIPC(table, "stream");
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** A stored /tracks flight of `icao24`, waypoints at `times` (epoch s). */
function trackRow(icao24: string, times: number[]) {
  return {
    icao24,
    callsign: "AFR123",
    start_time_s: times[0],
    end_time_s: times[times.length - 1],
    fetched_ms: Date.now(),
    waypoint_count: times.length,
    path_json: JSON.stringify(times.map((time) => ({ time, latitude: 48, longitude: -1, altitude_ft: 30000, track_deg: 90, on_ground: false }))),
  };
}

describe("OpenSky in track history", () => {
  let windows: { startMs: number; endMs: number }[];

  beforeEach(() => {
    localStorage.clear();
    clearMockResponses();
    windows = [];
    mockInvokeResponse("query_bbox_arrow", new ArrayBuffer(0));
    // Arrow is the only bulk read of OpenSky states.
    mockInvokeResponse("query_opensky_history_arrow", (args: unknown) => {
      windows.push(args as { startMs: number; endMs: number });
      return oneStateIPC(nowS() - 600);
    });
    mockInvokeResponse("query_opensky_tracks_history", []);
  });

  it("is off by default and loads nothing from OpenSky", async () => {
    const { result } = renderHook(() => useAircraftTrackingContext(), { wrapper });
    expect(result.current.includeOpenSkyHistory).toBe(false);
    await act(async () => {});
    expect(windows).toHaveLength(0);
    expect(result.current.history.size).toBe(0);
  });

  it("switched on, loads the history window's OpenSky tracks; off, drops them", async () => {
    const { result } = renderHook(() => useAircraftTrackingContext(), { wrapper });
    act(() => result.current.setIncludeOpenSkyHistory(true));
    await waitFor(() => expect(result.current.history.has("osky:3C6444_0")).toBe(true));
    expect(windows[0].endMs - windows[0].startMs).toBe(result.current.trackHistoryHours * 3_600_000);
    expect(localStorage.getItem(INCLUDE_OPENSKY_HISTORY_KEY)).toBe("true");

    act(() => result.current.setIncludeOpenSkyHistory(false));
    await waitFor(() => expect(result.current.history.has("osky:3C6444_0")).toBe(false));
  });

  it("adds the flights fetched from /tracks, merged with the states", async () => {
    mockInvokeResponse("query_opensky_tracks_history", [
      trackRow("3c6444", [nowS() - 1200, nowS() - 900]),
      trackRow("39de4f", [nowS() - 300, nowS() - 240]),
    ]);
    const { result } = renderHook(() => useAircraftTrackingContext(), { wrapper });
    act(() => result.current.setIncludeOpenSkyHistory(true));
    await waitFor(() => expect(result.current.history.has("osky:39DE4F_0")).toBe(true));
    // The waypoints and the state of 3c6444 are one flight.
    expect(result.current.history.get("osky:3C6444_0")?.positions).toHaveLength(3);
    expect(result.current.history.has("osky:3C6444_1")).toBe(false);
  });

  it("still loads the states when the stored flights cannot be read", async () => {
    mockInvokeResponse("query_opensky_tracks_history", () => {
      throw new Error("Storage not available");
    });
    const { result } = renderHook(() => useAircraftTrackingContext(), { wrapper });
    act(() => result.current.setIncludeOpenSkyHistory(true));
    await waitFor(() => expect(result.current.history.has("osky:3C6444_0")).toBe(true));
  });
});
