/**
 * Message-rate history: the pure half of the status bar's rate popover.
 *
 * Session mode keeps one sample per `adsb:metrics` tick (1 s) in memory.
 * A sample is the per-second delta of each cumulative counter between two
 * ticks, so it is a true 1 s rate, not the status bar's windowed average.
 * DB mode reads statistics computed by DuckDB (`get_rate_stats`) and only
 * reshapes them here.
 */
import type { RateStats } from "./types";

/** One point of the session chart. `null` values break the line (a gap). */
export interface RateSample {
  t: number;
  hits: number | null;
  msgs: number | null;
  pos: number | null;
  osky: number | null;
}

/** The cumulative counters a sample is derived from (a slice of `MetricsSnapshot`). */
export interface CounterSnapshot {
  elapsed_secs: number;
  lines_received: number;
  messages_parsed: number;
  positions_parsed: number;
}

/** A sample that breaks the line: the feed restarted between two ticks. */
export const GAP: RateSample = { t: 0, hits: null, msgs: null, pos: null, osky: null };

/** One hour at one sample per second. */
export const SESSION_CAPACITY = 3600;

/** Points actually drawn: more than this is averaged down. */
export const MAX_DRAWN_POINTS = 300;

function isGap(s: RateSample): boolean {
  return s.hits === null && s.msgs === null && s.pos === null;
}

/**
 * The sample between two metrics ticks:
 * - `undefined` when there is nothing to add: no previous running tick, or
 *   time did not advance;
 * - a gap when the feed stopped (elapsed drops to 0) or restarted (elapsed
 *   went back): its counters started over, and a delta across that would be
 *   meaningless, while joining the line across it would hide the outage.
 */
export function rateSampleFrom(
  prev: CounterSnapshot | null,
  next: CounterSnapshot,
  t: number,
  osky: number | null,
): RateSample | undefined {
  if (!prev || prev.elapsed_secs <= 0) return undefined;
  if (next.elapsed_secs < prev.elapsed_secs) return { ...GAP, t };
  const dt = next.elapsed_secs - prev.elapsed_secs;
  if (dt <= 0) return undefined;
  const rate = (a: number, b: number) => Math.max(0, (b - a) / dt);
  return {
    t,
    hits: rate(prev.lines_received, next.lines_received),
    msgs: rate(prev.messages_parsed, next.messages_parsed),
    pos: rate(prev.positions_parsed, next.positions_parsed),
    osky,
  };
}

/** Appends, dropping the oldest beyond `capacity`. Consecutive gaps collapse to one. */
export function appendSample(buf: RateSample[], s: RateSample, capacity = SESSION_CAPACITY): RateSample[] {
  if (isGap(s) && buf.length > 0 && isGap(buf[buf.length - 1])) return buf;
  const next = [...buf, s];
  return next.length > capacity ? next.slice(next.length - capacity) : next;
}

/** Samples within the last `windowMs` before `now`. */
export function sliceWindow(buf: RateSample[], now: number, windowMs: number): RateSample[] {
  const from = now - windowMs;
  let i = 0;
  while (i < buf.length && buf[i].t < from) i++;
  return i === 0 ? buf : buf.slice(i);
}

function mean(values: (number | null)[]): number | null {
  let sum = 0;
  let n = 0;
  for (const v of values) {
    if (v !== null) {
      sum += v;
      n++;
    }
  }
  return n === 0 ? null : sum / n;
}

/**
 * Averages consecutive samples so at most `maxPoints` are drawn. A bucket
 * holding a gap becomes a gap, so a restart stays visible however far out
 * the chart is zoomed.
 */
export function downsample(buf: RateSample[], maxPoints = MAX_DRAWN_POINTS): RateSample[] {
  if (buf.length <= maxPoints) return buf;
  const size = Math.ceil(buf.length / maxPoints);
  const out: RateSample[] = [];
  for (let i = 0; i < buf.length; i += size) {
    const chunk = buf.slice(i, i + size);
    if (chunk.some(isGap)) {
      out.push({ ...GAP, t: chunk[0].t });
      continue;
    }
    out.push({
      t: chunk[0].t,
      hits: mean(chunk.map((s) => s.hits)),
      msgs: mean(chunk.map((s) => s.msgs)),
      pos: mean(chunk.map((s) => s.pos)),
      osky: mean(chunk.map((s) => s.osky)),
    });
  }
  return out;
}

/** A row of the DB band chart: a P5–P95 range (Recharts `Area` with a pair), mean and median. */
export interface BandRow {
  t: number;
  mean: number;
  p50: number;
  band: [number, number];
  max: number;
}

export function toBandRows(stats: RateStats): BandRow[] {
  return stats.buckets.map((b) => ({ t: b.bucket_ms, mean: b.mean, p50: b.p50, band: [b.p05, b.p95], max: b.max }));
}

/** A rate for a table cell: more decimals for small values, "–" for none. */
export function formatRate(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  if (v >= 1000) return Math.round(v).toLocaleString("en-US");
  if (v >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

/**
 * An axis tick: as short as the value allows ("135", "2.5", "13k", "605k"). Ticks are
 * round numbers, so the table's fixed decimals ("135.0") only widen the axis.
 */
export function formatTick(v: number): string {
  const trim = (x: number, digits: number) => String(Number(x.toFixed(digits)));
  // Scaled values keep 3 significant digits at most: "1.5k", "13k", "605k".
  const scaled = (x: number, unit: string) => `${trim(x, x >= 10 ? 0 : 1)}${unit}`;
  const a = Math.abs(v);
  if (a >= 1_000_000) return scaled(v / 1_000_000, "M");
  if (a >= 1_000) return scaled(v / 1_000, "k");
  return trim(v, 2);
}

/**
 * Y-axis width in px. `formatTick` keeps every label to 4 characters
 * ("0.25", "240", "1.5k"), which fits 9 px ticks with room for the tick mark.
 * Fixed rather than Recharts' `width="auto"`, which measures text in the
 * browser and renders no axis at all under jsdom. Charts must not use a
 * negative left margin: that is what clipped "135.0" before.
 */
export const Y_AXIS_WIDTH = 38;
