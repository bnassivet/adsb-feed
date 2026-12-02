import { describe, it, expect, beforeEach } from "vitest";
import React from "react";
import { renderHook, act, waitFor } from "@testing-library/react";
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

describe("OpenSky in track history", () => {
  let windows: { startMs: number; endMs: number }[];

  beforeEach(() => {
    localStorage.clear();
    clearMockResponses();
    windows = [];
    mockInvokeResponse("query_bbox", []);
    mockInvokeResponse("query_opensky_history", (args: unknown) => {
      windows.push(args as { startMs: number; endMs: number });
      return [
        {
          icao24: "3c6444", time_position_s: nowS() - 600, fetched_ms: 0, data_time_s: 0,
          callsign: "DLH9LF", latitude: 47, longitude: -2, altitude_ft: 35000,
          ground_speed_kt: 450, track_deg: 270, vertical_rate_fpm: null, on_ground: false, matched: "icao24",
        },
      ];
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
