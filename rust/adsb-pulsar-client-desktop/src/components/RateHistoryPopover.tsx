"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { RateHistoryChart } from "./RateHistoryChart";
import { RateStatsView } from "./RateStatsPanel";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import { useDbRateStats } from "@/hooks/useDbRateStats";
import type { RateSample } from "@/lib/rate-history";

/** Grace period after the pointer leaves, so it can cross into the popover. */
export const CLOSE_DELAY_MS = 200;

type Source = "session" | "db";

const MIN = 60_000;
const HOUR = 3_600_000;

const RANGES: Record<Source, { label: string; ms: number }[]> = {
  session: [
    { label: "1 min", ms: MIN },
    { label: "5 min", ms: 5 * MIN },
    { label: "15 min", ms: 15 * MIN },
    { label: "1 h", ms: HOUR },
  ],
  db: [
    { label: "6 h", ms: 6 * HOUR },
    { label: "24 h", ms: 24 * HOUR },
    { label: "7 d", ms: 7 * 24 * HOUR },
  ],
};

const DEFAULT_RANGE: Record<Source, number> = { session: 5 * MIN, db: 24 * HOUR };

function pill(active: boolean): string {
  return `px-1.5 py-0.5 text-[10px] rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
    active ? "bg-cyan-900/60 text-cyan-300" : "text-slate-500 hover:text-slate-400"
  }`;
}

interface Props {
  /** The status-bar rates the popover hangs from. */
  children: ReactNode;
  /** Session history, from `useRateHistory` (kept by the page). */
  samples: RateSample[];
  /** DuckDB connected: DB history is disabled otherwise. */
  dbAvailable: boolean;
}

/**
 * Hover popover over the status bar's rates. Two sources, chosen explicitly:
 * the session's in-memory per-second curve, or statistics from DuckDB over
 * hours or days. DB queries run only in DB mode, and only while open.
 */
export function RateHistoryPopover({ children, samples, dbAvailable }: Props) {
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [storedSource, setSource] = useLocalStorage<Source>("adsb-rate-history-source", "session");
  const [sessionRange, setSessionRange] = useLocalStorage<number>(
    "adsb-rate-history-range-session",
    DEFAULT_RANGE.session,
  );
  const [dbRange, setDbRange] = useLocalStorage<number>("adsb-rate-history-range-db", DEFAULT_RANGE.db);

  const source: Source = storedSource === "db" && dbAvailable ? "db" : "session";
  const range = source === "db" ? dbRange : sessionRange;
  const setRange = source === "db" ? setDbRange : setSessionRange;
  const db = useDbRateStats(open && source === "db", dbRange);

  const cancelClose = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  const show = () => {
    cancelClose();
    setOpen(true);
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = setTimeout(() => setOpen(false), CLOSE_DELAY_MS);
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => cancelClose, []);

  return (
    <div className="relative" onMouseEnter={show} onMouseLeave={scheduleClose}>
      <div
        data-testid="rate-popover-trigger"
        tabIndex={0}
        aria-haspopup="dialog"
        aria-expanded={open}
        onFocus={show}
        onBlur={(e) => {
          if (!e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) scheduleClose();
        }}
        className="flex items-center gap-6 cursor-default rounded outline-none focus-visible:ring-1 focus-visible:ring-cyan-700"
      >
        {children}
      </div>
      {open && (
        <div
          role="dialog"
          aria-label="Message rate history"
          className="absolute bottom-full left-0 mb-2 z-[2000] w-[580px] p-2.5 rounded-md border border-slate-700 bg-slate-900/95 shadow-xl backdrop-blur text-slate-300"
        >
          <div className="flex items-center justify-between mb-2 gap-2">
            <div role="radiogroup" aria-label="Source" className="flex gap-0.5 p-0.5 rounded bg-slate-800/70">
              <button
                type="button"
                role="radio"
                aria-checked={source === "session"}
                onClick={() => setSource("session")}
                className={pill(source === "session")}
                title="Per-second rates kept in memory since the app started (up to 1 h)"
              >
                Session (memory)
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={source === "db"}
                disabled={!dbAvailable}
                onClick={() => setSource("db")}
                className={pill(source === "db")}
                title={
                  dbAvailable
                    ? "Statistics of recorded rates from DuckDB: mean, σ, percentiles, distribution"
                    : "History storage is not available (released or failed to open)"
                }
              >
                DB history
              </button>
            </div>
            <div className="flex gap-0.5">
              {RANGES[source].map((r) => (
                <button key={r.ms} type="button" onClick={() => setRange(r.ms)} className={pill(range === r.ms)}>
                  {r.label}
                </button>
              ))}
            </div>
          </div>

          {source === "session" ? (
            <RateHistoryChart samples={samples} windowMs={sessionRange} />
          ) : (
            <RateStatsView state={db} />
          )}
          {source === "db" && db.loading && db.stats && (
            <div className="absolute top-2.5 right-2.5 text-[9px] text-slate-600">refreshing…</div>
          )}
        </div>
      )}
    </div>
  );
}
