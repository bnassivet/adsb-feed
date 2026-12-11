import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { clearMockResponses, emitMockEvent, mockInvokeResponse } from "@/test/mocks/tauri";
import { useAisVessels, AIS_PRUNE_EVERY_MS } from "../useAisVessels";
import { VESSEL_TTL_MS } from "@/lib/ais";
import { vessel } from "@/lib/__tests__/ais-fixtures";

describe("useAisVessels", () => {
  beforeEach(() => clearMockResponses());
  afterEach(() => vi.useRealTimers());

  it("seeds from the backend, then merges adsb:ais batches", async () => {
    mockInvokeResponse("get_ais_vessels", [vessel({ mmsi: 1 }), vessel({ mmsi: 2 })]);
    const { result } = renderHook(() => useAisVessels());
    await waitFor(() => expect(result.current.size).toBe(2));
    act(() => emitMockEvent("adsb:ais", [vessel({ mmsi: 2, sog_kn: 3, last_seen_ms: 5_000 }), vessel({ mmsi: 3 })]));
    expect(result.current.size).toBe(3);
    expect(result.current.get(2)?.sog_kn).toBe(3);
  });

  it("does not let an older seed overwrite a newer batch", async () => {
    let resolve: ((v: unknown) => void) | null = null;
    mockInvokeResponse("get_ais_vessels", () => new Promise((r) => (resolve = r)));
    const { result } = renderHook(() => useAisVessels());
    await waitFor(() => expect(resolve).not.toBeNull());
    act(() => emitMockEvent("adsb:ais", [vessel({ mmsi: 1, sog_kn: 9, last_seen_ms: 2_000 })]));
    await act(async () => resolve!([vessel({ mmsi: 1, sog_kn: 1, last_seen_ms: 1_000 }), vessel({ mmsi: 4 })]));
    expect(result.current.get(1)?.sog_kn).toBe(9);
    expect(result.current.has(4)).toBe(true);
  });

  it("keeps working when the backend has no ships to give", async () => {
    mockInvokeResponse("get_ais_vessels", () => Promise.reject("no feed"));
    const { result } = renderHook(() => useAisVessels());
    act(() => emitMockEvent("adsb:ais", [vessel({ mmsi: 1 })]));
    expect(result.current.size).toBe(1);
  });

  it("drops ships unheard for the TTL", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(VESSEL_TTL_MS + 10_000);
    mockInvokeResponse("get_ais_vessels", []);
    const { result } = renderHook(() => useAisVessels());
    act(() =>
      emitMockEvent("adsb:ais", [vessel({ mmsi: 1, last_seen_ms: 0 }), vessel({ mmsi: 2, last_seen_ms: VESSEL_TTL_MS })]),
    );
    act(() => vi.advanceTimersByTime(AIS_PRUNE_EVERY_MS));
    expect([...result.current.keys()]).toEqual([2]);
  });
});
