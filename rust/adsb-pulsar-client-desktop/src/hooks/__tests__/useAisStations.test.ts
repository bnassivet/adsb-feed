import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { clearMockResponses, emitMockEvent, mockInvokeResponse } from "@/test/mocks/tauri";
import { useAisStations, useAisStats, AIS_STATS_EVERY_MS } from "../useAisStations";
import { STATION_TTL_MS } from "@/lib/ais";
import { AIS_PRUNE_EVERY_MS } from "../useAisVessels";
import { aisMessage, station } from "@/lib/__tests__/ais-fixtures";

describe("useAisStations", () => {
  beforeEach(() => clearMockResponses());
  afterEach(() => vi.useRealTimers());

  it("seeds stations and messages, then follows their events", async () => {
    mockInvokeResponse("get_ais_stations", [station({ mmsi: 1 })]);
    mockInvokeResponse("get_ais_messages", [aisMessage({ received_ms: 1 })]);
    const { result } = renderHook(() => useAisStations());
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    expect(result.current.stations.size).toBe(1);
    act(() => emitMockEvent("adsb:ais-stations", [station({ mmsi: 2 })]));
    act(() => emitMockEvent("adsb:ais-messages", [aisMessage({ received_ms: 2 })]));
    expect(result.current.stations.size).toBe(2);
    expect(result.current.messages.map((m) => m.received_ms)).toEqual([1, 2]);
  });

  it("a late seed keeps the messages that arrived first, in time order", async () => {
    let resolve: ((v: unknown) => void) | null = null;
    mockInvokeResponse("get_ais_stations", []);
    mockInvokeResponse("get_ais_messages", () => new Promise((r) => (resolve = r)));
    const { result } = renderHook(() => useAisStations());
    await waitFor(() => expect(resolve).not.toBeNull());
    act(() => emitMockEvent("adsb:ais-messages", [aisMessage({ received_ms: 5 })]));
    // The seed already holds the batch's message: not doubled.
    await act(async () => resolve!([aisMessage({ received_ms: 4 }), aisMessage({ received_ms: 5 })]));
    expect(result.current.messages.map((m) => m.received_ms)).toEqual([4, 5]);
  });

  it("drops stations unheard for the TTL", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(STATION_TTL_MS + 10_000);
    mockInvokeResponse("get_ais_stations", []);
    mockInvokeResponse("get_ais_messages", []);
    const { result } = renderHook(() => useAisStations());
    act(() =>
      emitMockEvent("adsb:ais-stations", [
        station({ mmsi: 1, last_seen_ms: 0 }),
        station({ mmsi: 2, last_seen_ms: STATION_TTL_MS }),
      ]),
    );
    act(() => vi.advanceTimersByTime(AIS_PRUNE_EVERY_MS));
    expect([...result.current.stations.keys()]).toEqual([2]);
  });
});

describe("useAisStats", () => {
  beforeEach(() => clearMockResponses());
  afterEach(() => vi.useRealTimers());

  it("asks only while enabled, then again every few seconds", async () => {
    let calls = 0;
    mockInvokeResponse("get_ais_stats", () => ({ by_type: [], filtered: ++calls, rejected: 0, ignored_types: [] }));
    const { result, rerender } = renderHook(({ on }) => useAisStats(on), { initialProps: { on: false } });
    expect(result.current).toBeNull();
    expect(calls).toBe(0);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    rerender({ on: true });
    await act(async () => {});
    expect(result.current?.filtered).toBe(1);
    await act(async () => vi.advanceTimersByTime(AIS_STATS_EVERY_MS));
    expect(result.current?.filtered).toBe(2);
    rerender({ on: false });
    await act(async () => vi.advanceTimersByTime(AIS_STATS_EVERY_MS * 3));
    expect(calls).toBe(2);
  });
});
