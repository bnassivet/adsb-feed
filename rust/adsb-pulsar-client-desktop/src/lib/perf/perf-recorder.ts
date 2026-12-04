/**
 * In-app performance recorder for load tests (docs/LOAD_TEST.md).
 *
 * Pure and clock-free: callers pass times in, so it tests without a browser.
 * One module-level instance (`perf`) because the probes live far apart --
 * the batch merge in AircraftTrackingContext, React <Profiler>s in page.tsx,
 * the frame loop in PerfOverlay -- and threading a context through all of
 * them would re-render what it measures. Every probe is a no-op unless
 * `enabled`, so the hot paths pay one boolean check when nobody is looking.
 *
 * Long tasks come from gaps between animation frames, not from
 * PerformanceObserver("longtask"): WKWebView, the Tauri webview on macOS,
 * does not implement it.
 */
import { percentile } from "@/bench/stats";

/** A frame this long is a visible stutter (3 missed vsyncs at 60 Hz). */
export const LONG_FRAME_MS = 50;

export interface CommitStats {
  count: number;
  p95_ms: number;
  max_ms: number;
}

/** One window of measurements, all durations in ms. NaN when nothing was measured. */
export interface PerfSnapshot {
  window_s: number;
  fps: number;
  frame_p50_ms: number;
  frame_p95_ms: number;
  frame_max_ms: number;
  long_frames: number;
  batches: number;
  batch_merge_p95_ms: number;
  batch_merge_max_ms: number;
  event_to_paint_p50_ms: number;
  event_to_paint_p95_ms: number;
  event_to_paint_max_ms: number;
  commits: Record<string, CommitStats>;
}

export class PerfRecorder {
  enabled = false;

  private windowStart = 0;
  private lastFrame: number | null = null;
  private frameMs: number[] = [];
  private mergeMs: number[] = [];
  private paintMs: number[] = [];
  private commitMs = new Map<string, number[]>();
  /** Arrival of the oldest batch not yet on screen. */
  private pendingArrival: number | null = null;
  private committedSincePending = false;

  /** A frame started at `nowMs` (requestAnimationFrame's timestamp). */
  frame(nowMs: number): void {
    if (!this.enabled) return;
    if (this.lastFrame !== null) this.frameMs.push(nowMs - this.lastFrame);
    this.lastFrame = nowMs;
    // React renders a Tauri-listener update in a later task, so the first
    // frame after a batch can still show the old state. Only a frame after
    // a commit paints the new one.
    if (this.pendingArrival !== null && this.committedSincePending) {
      this.paintMs.push(nowMs - this.pendingArrival);
      this.pendingArrival = null;
      this.committedSincePending = false;
    }
  }

  /** A batch arrived at `arrivedMs` and took `mergeMs` to merge into state. */
  batch(arrivedMs: number, mergeMs: number): void {
    if (!this.enabled) return;
    this.mergeMs.push(mergeMs);
    if (this.pendingArrival === null) this.pendingArrival = arrivedMs;
  }

  /** A React <Profiler> reported a commit of `id` taking `actualMs`. */
  commit(id: string, actualMs: number): void {
    if (!this.enabled) return;
    let xs = this.commitMs.get(id);
    if (!xs) this.commitMs.set(id, (xs = []));
    xs.push(actualMs);
    if (this.pendingArrival !== null) this.committedSincePending = true;
  }

  /** Summarise everything since the last take and start a new window. */
  take(nowMs: number): PerfSnapshot {
    const frameTotal = this.frameMs.reduce((a, b) => a + b, 0);
    const commits: Record<string, CommitStats> = {};
    for (const [id, xs] of this.commitMs) {
      commits[id] = { count: xs.length, p95_ms: percentile(xs, 95), max_ms: max(xs) };
    }
    const snapshot: PerfSnapshot = {
      window_s: (nowMs - this.windowStart) / 1000,
      fps: frameTotal > 0 ? (this.frameMs.length * 1000) / frameTotal : NaN,
      frame_p50_ms: percentile(this.frameMs, 50),
      frame_p95_ms: percentile(this.frameMs, 95),
      frame_max_ms: max(this.frameMs),
      long_frames: this.frameMs.filter((ms) => ms > LONG_FRAME_MS).length,
      batches: this.mergeMs.length,
      batch_merge_p95_ms: percentile(this.mergeMs, 95),
      batch_merge_max_ms: max(this.mergeMs),
      event_to_paint_p50_ms: percentile(this.paintMs, 50),
      event_to_paint_p95_ms: percentile(this.paintMs, 95),
      event_to_paint_max_ms: max(this.paintMs),
      commits,
    };
    this.windowStart = nowMs;
    this.frameMs = [];
    this.mergeMs = [];
    this.paintMs = [];
    this.commitMs = new Map();
    return snapshot;
  }
}

function max(xs: readonly number[]): number {
  return xs.length === 0 ? NaN : Math.max(...xs);
}

/** The app's one recorder. */
export const perf = new PerfRecorder();

/**
 * `<Profiler onRender={onPerfRender}>`. React calls it only in development
 * and profiling builds -- which is what `make up-load` runs (`tauri dev`).
 * A bundled release app reports no commit times.
 */
export function onPerfRender(id: string, _phase: string, actualDuration: number): void {
  perf.commit(id, actualDuration);
}
