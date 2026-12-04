"use client";
/**
 * Load-test overlay (docs/LOAD_TEST.md): frame rate, event-to-paint latency,
 * React commit cost and the backend's flush numbers, every 5 s, also appended
 * to this stack's perf.jsonl for `make load-report`.
 *
 * Off by default; a load stack turns it on (NEXT_PUBLIC_ADSB_PERF_OVERLAY=on),
 * and Ctrl+Alt+P toggles it anywhere, remembered per stack.
 *
 * It reads the track Maps and the metrics only once per window, through refs,
 * so the overlay itself adds nothing to the per-flush cost it is measuring.
 */
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import { perf, type PerfSnapshot } from "@/lib/perf/perf-recorder";
import { buildPerfSample, trackGauges, type TrackGauges } from "@/lib/perf/perf-sample";
import type { AircraftTrack, MetricsSnapshot } from "@/lib/types";

/** Window over which the overlay summarises and records. */
export const PERF_WINDOW_MS = 5000;
export const PERF_OVERLAY_KEY = "adsb-perf-overlay";
/** Set by `stack.sh` for a load stack; inlined by Next when the dev server starts. */
export const PERF_OVERLAY_DEFAULT_ON = process.env.NEXT_PUBLIC_ADSB_PERF_OVERLAY === "on";

type Metrics = Partial<MetricsSnapshot> & { hits_per_sec?: number; pos_per_sec?: number };

export interface PerfOverlayProps {
  liveTracks: ReadonlyMap<string, AircraftTrack>;
  historyTracks: ReadonlyMap<string, AircraftTrack>;
  metrics: Metrics;
  /** On when nothing is stored yet (a load stack sets this). */
  defaultOn?: boolean;
  stack?: string;
}

interface View {
  perf: PerfSnapshot;
  gauges: TrackGauges;
  metrics: Metrics;
}

export function PerfOverlay({ liveTracks, historyTracks, metrics, defaultOn = false, stack = "" }: PerfOverlayProps) {
  const [stored, setStored] = useLocalStorage<boolean | null>(PERF_OVERLAY_KEY, null);
  const on = stored ?? defaultOn;
  const [view, setView] = useState<View | null>(null);
  const [recordError, setRecordError] = useState<string | null>(null);

  const inputs = useRef({ liveTracks, historyTracks, metrics, stack });
  useEffect(() => {
    inputs.current = { liveTracks, historyTracks, metrics, stack };
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.altKey && e.code === "KeyP") {
        e.preventDefault();
        setStored((prev) => !(prev ?? defaultOn));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [defaultOn, setStored]);

  useEffect(() => {
    if (!on) return;
    perf.enabled = true;
    perf.take(performance.now());
    let frame = requestAnimationFrame(function loop(ts) {
      perf.frame(ts);
      frame = requestAnimationFrame(loop);
    });
    const timer = setInterval(() => {
      const { liveTracks: live, historyTracks: hist, metrics: m, stack: s } = inputs.current;
      const snapshot = perf.take(performance.now());
      const gauges = trackGauges(live, hist);
      setView({ perf: snapshot, gauges, metrics: m });
      const sample = buildPerfSample(Date.now(), s, snapshot, m, gauges);
      invoke<string>("record_perf_sample", { sample }).then(
        () => setRecordError(null),
        (e: unknown) => setRecordError(String(e)),
      );
    }, PERF_WINDOW_MS);
    return () => {
      perf.enabled = false;
      cancelAnimationFrame(frame);
      clearInterval(timer);
    };
  }, [on]);

  if (!on) return null;
  return (
    <section
      aria-label="Performance"
      className="fixed bottom-10 left-2 z-[2000] rounded border border-gray-600 bg-gray-900/90 px-2 py-1 font-mono text-[11px] leading-4 text-gray-100 shadow-lg"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="font-semibold">perf · {PERF_WINDOW_MS / 1000}s</span>
        <button type="button" aria-label="Close performance overlay" onClick={() => setStored(false)} className="text-gray-400 hover:text-white">
          ×
        </button>
      </div>
      {view ? <Readout view={view} /> : <div className="text-gray-400">measuring…</div>}
      {recordError && <div className="text-amber-400">not recording: {recordError}</div>}
    </section>
  );
}

const fmt = (v: number | undefined, digits = 0) =>
  v === undefined || !Number.isFinite(v) ? "–" : v.toFixed(digits);

function Readout({ view: { perf: p, gauges: g, metrics: m } }: { view: View }) {
  const map = p.commits.map;
  return (
    <>
      <div>
        {fmt(p.fps)} fps · p95 {fmt(p.frame_p95_ms)} · max {fmt(p.frame_max_ms)} ms · {p.long_frames} long
      </div>
      <div>
        paint p95 {fmt(p.event_to_paint_p95_ms)} ms · merge p95 {fmt(p.batch_merge_p95_ms, 1)} ms · map commit p95{" "}
        {fmt(map?.p95_ms, 1)} ms
      </div>
      <div>
        {g.live_tracks} live · {g.history_tracks} hist · {g.positions_held.toLocaleString()} pts
      </div>
      <div>
        {fmt(m.hits_per_sec)} lines/s · lagged {fmt(m.lines_lagged_total)} · persist {fmt(m.last_persist_ms)} · emit{" "}
        {fmt(m.last_sink_ms, 1)} · flush max {fmt(m.max_flush_ms)} ms · {fmt((m.last_emit_payload_bytes ?? NaN) / 1024)} KB
      </div>
    </>
  );
}
