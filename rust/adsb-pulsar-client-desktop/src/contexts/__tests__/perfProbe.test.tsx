import { describe, it, expect, beforeEach, afterEach } from "vitest";
import React from "react";
import { renderHook, act } from "@testing-library/react";
import { mockInvokeResponse, clearMockResponses, emitMockEvent } from "@/test/mocks/tauri";
import { AircraftTrackingProvider, useAircraftTrackingContext } from "../AircraftTrackingContext";
import { perf } from "@/lib/perf/perf-recorder";
import type { AircraftPosition } from "@/lib/types";

function wrapper({ children }: { children: React.ReactNode }) {
  return <AircraftTrackingProvider>{children}</AircraftTrackingProvider>;
}

const pos = (hex: string): AircraftPosition => ({
  hex_ident: hex, callsign: null, altitude: 35000, ground_speed: 450, track: 90,
  latitude: 45.5, longitude: -73.5, vertical_rate: 0, squawk: null, is_on_ground: false,
  timestamp: "2026-12-03 10:30:00", message_count: 1,
});

async function emitBatch(batch: AircraftPosition[]) {
  await act(async () => {}); // let useTauriEvent's async listen() register
  act(() => emitMockEvent("adsb:message", batch));
}

describe("batch merge probe", () => {
  beforeEach(() => {
    localStorage.clear();
    clearMockResponses();
    mockInvokeResponse("query_bbox_arrow", new ArrayBuffer(0));
    perf.take(0);
  });
  afterEach(() => {
    perf.enabled = false;
  });

  it("reports each batch's merge to the recorder while it is enabled", async () => {
    perf.enabled = true;
    const { result } = renderHook(() => useAircraftTrackingContext(), { wrapper });
    await emitBatch([pos("F00001"), pos("F00002")]);
    expect(result.current.tracks.size).toBe(2);
    const s = perf.take(1000);
    expect(s.batches).toBe(1);
    expect(s.batch_merge_max_ms).toBeGreaterThanOrEqual(0);
  });

  it("costs nothing measurable while disabled", async () => {
    renderHook(() => useAircraftTrackingContext(), { wrapper });
    await emitBatch([pos("F00001")]);
    expect(perf.take(1000).batches).toBe(0);
  });
});
