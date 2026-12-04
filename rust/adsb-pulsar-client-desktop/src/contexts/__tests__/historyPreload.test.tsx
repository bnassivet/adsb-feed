import { describe, it, expect, beforeEach } from "vitest";
import React, { StrictMode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { tableToIPC, makeTable, vectorFromArray, Float64, Utf8, Bool, Int64 } from "apache-arrow";
import { mockInvokeResponse, clearMockResponses } from "@/test/mocks/tauri";
import { AircraftTrackingProvider, useAircraftTrackingContext } from "../AircraftTrackingContext";

function positionsIPC(rows: { hex: string; ts: number }[]): ArrayBuffer {
  const table = makeTable({
    hex_ident: vectorFromArray(rows.map((r) => r.hex), new Utf8()),
    callsign: vectorFromArray(rows.map(() => "LD0001"), new Utf8()),
    latitude: vectorFromArray(rows.map(() => 47.2), new Float64()),
    longitude: vectorFromArray(rows.map(() => -1.5), new Float64()),
    altitude: vectorFromArray(rows.map(() => 35000), new Float64()),
    ground_speed: vectorFromArray(rows.map(() => 450), new Float64()),
    track: vectorFromArray(rows.map(() => 90), new Float64()),
    vertical_rate: vectorFromArray(rows.map(() => 0), new Float64()),
    squawk: vectorFromArray(rows.map(() => null), new Utf8()),
    is_on_ground: vectorFromArray(rows.map(() => false), new Bool()),
    timestamp_ms: vectorFromArray(rows.map((r) => BigInt(r.ts)), new Int64()),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- makeTable generics don't match Vector types
  } as any);
  const bytes = tableToIPC(table, "stream");
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function strictWrapper({ children }: { children: React.ReactNode }) {
  return (
    <StrictMode>
      <AircraftTrackingProvider>{children}</AircraftTrackingProvider>
    </StrictMode>
  );
}

describe("startup history preload", () => {
  let arrowCalls = 0;

  beforeEach(() => {
    localStorage.clear();
    clearMockResponses();
    arrowCalls = 0;
    // No `query_bbox` mock: the JSON command must not be used.
    const now = Date.now();
    mockInvokeResponse("query_bbox_arrow", () => {
      arrowCalls += 1;
      return positionsIPC([
        { hex: "F00001", ts: now - 60_000 },
        { hex: "F00001", ts: now - 30_000 },
        { hex: "F00002", ts: now - 10_000 },
      ]);
    });
  });

  it("loads history once over Arrow, even when StrictMode mounts the provider twice", async () => {
    const { result } = renderHook(() => useAircraftTrackingContext(), { wrapper: strictWrapper });

    await waitFor(() => expect(result.current.history.size).toBe(2));
    expect(arrowCalls).toBe(1);
    const hexes = [...result.current.history.values()].map((t) => t.hex_ident).sort();
    expect(hexes).toEqual(["F00001", "F00002"]);
  });
});
