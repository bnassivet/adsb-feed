import { describe, it, expect } from "vitest";
import { PerfRecorder, LONG_FRAME_MS } from "../perf-recorder";

function enabled(): PerfRecorder {
  const r = new PerfRecorder();
  r.enabled = true;
  return r;
}

/** Frames every `dt` ms from `start`, `n` of them; returns the last time. */
function frames(r: PerfRecorder, start: number, dt: number, n: number): number {
  let t = start;
  for (let i = 0; i < n; i++) {
    t += dt;
    r.frame(t);
  }
  return t;
}

describe("PerfRecorder", () => {
  it("does nothing while disabled", () => {
    const r = new PerfRecorder();
    r.frame(0);
    r.frame(16);
    r.batch(0, 5);
    r.commit("map", 3);
    const s = r.take(1000);
    expect(s.batches).toBe(0);
    expect(Number.isNaN(s.frame_p95_ms)).toBe(true);
    expect(s.commits).toEqual({});
  });

  it("measures a steady 60 Hz as ~60 fps with no long frames", () => {
    const r = enabled();
    r.take(0);
    r.frame(0);
    const end = frames(r, 0, 1000 / 60, 60);
    const s = r.take(end);
    expect(s.fps).toBeGreaterThan(58);
    expect(s.fps).toBeLessThan(62);
    expect(s.frame_p95_ms).toBeCloseTo(16.67, 1);
    expect(s.long_frames).toBe(0);
  });

  it("counts stutters and reports the worst frame", () => {
    const r = enabled();
    r.take(0);
    r.frame(0);
    let t = frames(r, 0, 16, 10);
    t += 120;
    r.frame(t);
    t = frames(r, t, 16, 10);
    t += LONG_FRAME_MS + 1;
    r.frame(t);
    const s = r.take(t);
    expect(s.long_frames).toBe(2);
    expect(s.frame_max_ms).toBe(120);
  });

  it("event-to-paint closes on the first frame after the batch AND a commit", () => {
    const r = enabled();
    r.take(0);
    r.batch(100, 4);
    r.frame(110); // React has not committed yet: this frame shows old data
    r.commit("map", 6);
    r.frame(130); // first frame after the commit
    r.frame(146);
    const s = r.take(200);
    expect(s.event_to_paint_max_ms).toBe(30);
    expect(s.event_to_paint_p50_ms).toBe(30);
  });

  it("measures from the earliest batch when several land before a paint", () => {
    const r = enabled();
    r.take(0);
    r.batch(100, 1);
    r.batch(150, 1);
    r.commit("map", 2);
    r.frame(170);
    expect(r.take(200).event_to_paint_max_ms).toBe(70);
  });

  it("summarises batch merge cost and commit durations per profiler id", () => {
    const r = enabled();
    r.take(0);
    for (const ms of [1, 2, 3, 40]) r.batch(0, ms);
    r.commit("map", 10);
    r.commit("map", 30);
    r.commit("table", 5);
    const s = r.take(1000);
    expect(s.batches).toBe(4);
    expect(s.batch_merge_max_ms).toBe(40);
    expect(s.commits.map).toEqual({ count: 2, p95_ms: 29, max_ms: 30 });
    expect(s.commits.table.count).toBe(1);
  });

  it("take() starts a new window", () => {
    const r = enabled();
    r.take(0);
    r.batch(0, 5);
    r.commit("map", 5);
    expect(r.take(1000).batches).toBe(1);
    const s = r.take(2000);
    expect(s.batches).toBe(0);
    expect(s.commits).toEqual({});
    expect(s.window_s).toBe(1);
  });
});

describe("onPerfRender", () => {
  it("is a React <Profiler> onRender that records the commit on the shared recorder", async () => {
    const { perf, onPerfRender } = await import("../perf-recorder");
    perf.enabled = true;
    perf.take(0);
    onPerfRender("map", "update", 12.5);
    expect(perf.take(1000).commits.map).toEqual({ count: 1, p95_ms: 12.5, max_ms: 12.5 });
    perf.enabled = false;
  });
});
