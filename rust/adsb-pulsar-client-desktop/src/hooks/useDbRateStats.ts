"use client";
import { useEffect, useState } from "react";
import { getRateStats } from "@/lib/commands";
import type { RateMetric, RateStats } from "@/lib/types";

/** Refresh period while the DB statistics are shown. */
export const DB_RATE_REFRESH_MS = 60_000;

/** Buckets in the band chart: 5 min over 24 h, 75 s over 6 h. */
export const DB_RATE_BUCKETS = 288;

const METRICS: RateMetric[] = ["raw_messages", "positions", "opensky_states"];

export type DbRateStats = Record<RateMetric, RateStats>;

export interface DbRateStatsState {
  stats: DbRateStats | null;
  loading: boolean;
  /** A failed query, other than storage being unavailable. */
  error: string | null;
  /** No DuckDB connection (init failed, or released). */
  unavailable: boolean;
}

const STORAGE_UNAVAILABLE = "Storage not available";

/** A fixed span (DB History's browsed range), as opposed to "the last N ms". */
export interface FixedRange {
  startMs: number;
  endMs: number;
}

/**
 * Rate statistics from DuckDB for each stored stream, over either the last
 * `range` ms (refreshed every minute) or a fixed span (queried once per
 * span). Queries **only while `enabled`**: the popover enables it when the
 * user explicitly picks *DB history*, DB History when its section is open.
 */
export function useDbRateStats(enabled: boolean, range: number | FixedRange): DbRateStatsState {
  // The effect keys on numbers, never on the object: a caller passing an
  // inline `{ startMs, endMs }` would otherwise re-run it on every render,
  // and each run sets state, which renders again.
  const fixed = typeof range === "number" ? null : range;
  const rangeMs = fixed ? fixed.endMs - fixed.startMs : (range as number);
  const fixedEnd = fixed ? fixed.endMs : null;
  const [state, setState] = useState<DbRateStatsState>({
    stats: null,
    loading: false,
    error: null,
    unavailable: false,
  });

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const load = async () => {
      setState((s) => ({ ...s, loading: true }));
      const end = fixedEnd ?? Date.now();
      try {
        const results = await Promise.all(
          METRICS.map((metric) =>
            getRateStats({
              start_ms: end - rangeMs,
              end_ms: end,
              num_buckets: DB_RATE_BUCKETS,
              metric,
              histogram_bins: 0,
            }),
          ),
        );
        if (!live) return;
        const stats = Object.fromEntries(METRICS.map((m, i) => [m, results[i]])) as DbRateStats;
        setState({ stats, loading: false, error: null, unavailable: false });
      } catch (e) {
        if (!live) return;
        const msg = String(e);
        const unavailable = msg.includes(STORAGE_UNAVAILABLE);
        setState({ stats: null, loading: false, error: unavailable ? null : msg, unavailable });
      }
    };
    load();
    // A fixed span in the past does not change; only "the last N" moves.
    const timer = fixedEnd === null ? setInterval(load, DB_RATE_REFRESH_MS) : null;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [enabled, rangeMs, fixedEnd]);

  return state;
}
