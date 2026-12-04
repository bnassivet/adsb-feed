/**
 * One line of `perf.jsonl`: the frontend's window of measurements, the
 * backend's last `adsb:metrics`, and how much the app is holding -- flat,
 * so `scripts/load-report.py` reads it without knowing its shape.
 */
import type { AircraftTrack, MetricsSnapshot } from "@/lib/types";
import type { PerfSnapshot } from "./perf-recorder";

export interface TrackGauges {
  live_tracks: number;
  history_tracks: number;
  /** Trail points held by live and history tracks. Most render costs grow
   *  with this, not with the aircraft count. */
  positions_held: number;
}

export type PerfSample = Record<string, number | string | null>;

export function trackGauges(
  live: ReadonlyMap<string, AircraftTrack>,
  history: ReadonlyMap<string, AircraftTrack>,
): TrackGauges {
  let positions = 0;
  for (const t of live.values()) positions += t.positions.length;
  for (const t of history.values()) positions += t.positions.length;
  return { live_tracks: live.size, history_tracks: history.size, positions_held: positions };
}

/** Backend fields worth a load report, all from `adsb:metrics`. */
const BACKEND_KEYS = [
  "lines_received", "messages_parsed", "positions_parsed", "hits_per_sec", "pos_per_sec",
  "throughput_msg_per_sec", "lines_lagged_total", "flushes_total", "last_batch_size",
  "last_persist_ms", "last_raw_persist_ms", "last_sink_ms", "max_flush_ms",
  "max_persist_ms", "last_queue_wait_ms",
  "last_emit_payload_bytes",
] as const;

/** NaN means "not measured"; JSON would write it as null anyway, say so. */
const num = (v: number): number | null => (Number.isFinite(v) ? v : null);

export function buildPerfSample(
  tMs: number,
  stack: string,
  perf: PerfSnapshot,
  metrics: Partial<MetricsSnapshot> & { hits_per_sec?: number; pos_per_sec?: number },
  gauges: TrackGauges,
): PerfSample {
  const sample: PerfSample = { t_ms: tMs, stack };
  const { commits, ...frontend } = perf;
  for (const [k, v] of Object.entries(frontend)) sample[k] = num(v);
  for (const [id, c] of Object.entries(commits)) {
    sample[`commit_${id}_count`] = c.count;
    sample[`commit_${id}_p95_ms`] = num(c.p95_ms);
    sample[`commit_${id}_max_ms`] = num(c.max_ms);
  }
  const backend = metrics as Record<string, unknown>;
  for (const k of BACKEND_KEYS) {
    if (typeof backend[k] === "number") sample[k] = num(backend[k] as number);
  }
  return { ...sample, ...gauges };
}
