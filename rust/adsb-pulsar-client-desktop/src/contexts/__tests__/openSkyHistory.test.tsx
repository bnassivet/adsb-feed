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

describe("OpenSky in track history", () => {
  let windows: { startMs: number; endMs: number }[];

  beforeEach(() => {
    localStorage.clear();
    clearMockResponses();
    windows = [];
    mockInvokeResponse("query_bbox_arrow", new ArrayBuffer(0));
    // Arrow only: no JSON `query_opensky_history` mock, so using it loads nothing.
    mockInvokeResponse("query_opensky_history_arrow", (args: unknown) => {
      windows.push(args as { startMs: number; endMs: number });
      return oneStateIPC(nowS() - 600);
    });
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
});
