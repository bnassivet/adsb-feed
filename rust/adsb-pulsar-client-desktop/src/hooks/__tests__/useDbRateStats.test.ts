import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { clearMockResponses, mockInvokeResponse } from "@/test/mocks/tauri";
import { DB_RATE_REFRESH_MS, useDbRateStats } from "../useDbRateStats";
import type { RateStats, RateStatsQuery } from "@/lib/types";

function stats(mean: number): RateStats {
  return {
    resolution_s: 1,
    bucket_width_ms: 60_000,
    offline_gap_ms: 60_000,
    summary: { mean, stddev: 0, p05: 0, p50: 0, p95: 0, max: 0, active_seconds: 1, offline_seconds: 0 },
    buckets: [],
    histogram: [],
  };
}

const MEANS = { raw_messages: 30, positions: 5, opensky_states: 0.2 };

/** Every query `get_rate_stats` received. */
let calls: RateStatsQuery[] = [];

function mockStats() {
  mockInvokeResponse("get_rate_stats", ({ query }: { query: RateStatsQuery }) => {
    calls.push(query);
    return stats(MEANS[query.metric]);
  });
}

afterEach(() => {
  clearMockResponses();
  calls = [];
  vi.useRealTimers();
});

describe("useDbRateStats", () => {
  it("queries nothing while disabled", async () => {
    mockStats();
    const { result } = renderHook(() => useDbRateStats(false, 6 * 3_600_000));
    await act(async () => {});
    expect(calls).toHaveLength(0);
    expect(result.current.stats).toBeNull();
  });

  it("fetches the three streams over the range once enabled", async () => {
    mockStats();
    const { result } = renderHook(() => useDbRateStats(true, 6 * 3_600_000));
    await waitFor(() => expect(result.current.stats).not.toBeNull());
    expect(result.current.stats!.raw_messages.summary.mean).toBe(30);
    expect(result.current.stats!.positions.summary.mean).toBe(5);
    expect(result.current.stats!.opensky_states.summary.mean).toBe(0.2);
    const queries = calls;
    expect(queries.map((q) => q.metric).sort()).toEqual(["opensky_states", "positions", "raw_messages"]);
    expect(queries[0].end_ms - queries[0].start_ms).toBe(6 * 3_600_000);
  });

  it("reports storage as unavailable rather than as an error", async () => {
    mockInvokeResponse("get_rate_stats", () => {
      throw "Storage not available";
    });
    const { result } = renderHook(() => useDbRateStats(true, 3_600_000));
    await waitFor(() => expect(result.current.unavailable).toBe(true));
    expect(result.current.error).toBeNull();
  });

  it("reports other failures as an error", async () => {
    mockInvokeResponse("get_rate_stats", () => {
      throw "Query error: boom";
    });
    const { result } = renderHook(() => useDbRateStats(true, 3_600_000));
    await waitFor(() => expect(result.current.error).toContain("boom"));
    expect(result.current.unavailable).toBe(false);
  });

  it("refreshes while enabled", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockStats();
    renderHook(() => useDbRateStats(true, 3_600_000));
    await waitFor(() => expect(calls).toHaveLength(3));
    await act(async () => {
      vi.advanceTimersByTime(DB_RATE_REFRESH_MS);
    });
    await waitFor(() => expect(calls).toHaveLength(6));
  });

  it("queries a fixed range as given, without refreshing it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockStats();
    renderHook(() => useDbRateStats(true, { startMs: 1_000_000, endMs: 4_600_000 }));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls.every((q) => q.start_ms === 1_000_000 && q.end_ms === 4_600_000)).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(DB_RATE_REFRESH_MS * 2);
    });
    expect(calls).toHaveLength(3);
  });

  it("re-queries when the fixed range changes", async () => {
    mockStats();
    const { rerender } = renderHook(({ w }) => useDbRateStats(true, w), {
      initialProps: { w: { startMs: 0, endMs: 60_000 } },
    });
    await waitFor(() => expect(calls).toHaveLength(3));
    rerender({ w: { startMs: 0, endMs: 120_000 } });
    await waitFor(() => expect(calls).toHaveLength(6));
    expect(calls[5].end_ms).toBe(120_000);
  });
});

