import { describe, expect, it } from "vitest";
import {
  appendSample,
  downsample,
  formatRate,
  formatTick,
  Y_AXIS_WIDTH,
  GAP,
  rateSampleFrom,
  sliceWindow,
  toBandRows,
  type CounterSnapshot,
  type RateSample,
} from "../rate-history";
import type { RateStats } from "../types";

function snap(elapsed: number, lines: number, msgs: number, pos: number): CounterSnapshot {
  return { elapsed_secs: elapsed, lines_received: lines, messages_parsed: msgs, positions_parsed: pos };
}

function sample(t: number, msgs: number | null = 1): RateSample {
  return { t, hits: msgs, msgs, pos: msgs, osky: null };
}

describe("rateSampleFrom", () => {
  it("is the per-second delta of each counter between two ticks", () => {
    const s = rateSampleFrom(snap(10, 100, 50, 10), snap(12, 140, 70, 14), 5_000, 0.5);
    expect(s).toEqual({ t: 5_000, hits: 20, msgs: 10, pos: 2, osky: 0.5 });
  });

  it("is undefined when time has not advanced (a repeated tick)", () => {
    expect(rateSampleFrom(snap(10, 1, 1, 1), snap(10, 2, 2, 2), 0, null)).toBeUndefined();
  });

  it("is undefined without a previous tick", () => {
    expect(rateSampleFrom(null, snap(1, 1, 1, 1), 0, null)).toBeUndefined();
  });

  it("is a gap when the feed restarted (elapsed went back)", () => {
    expect(rateSampleFrom(snap(300, 9, 9, 9), snap(2, 1, 1, 1), 7_000, null)).toEqual({ ...GAP, t: 7_000 });
  });

  it("is a gap when the feed stops (elapsed drops to 0)", () => {
    expect(rateSampleFrom(snap(5, 1, 1, 1), snap(0, 0, 0, 0), 3_000, null)).toEqual({ ...GAP, t: 3_000 });
  });

  it("is undefined while the feed stays stopped, and on the first tick after", () => {
    expect(rateSampleFrom(snap(0, 0, 0, 0), snap(0, 0, 0, 0), 0, null)).toBeUndefined();
    expect(rateSampleFrom(snap(0, 0, 0, 0), snap(1, 9, 9, 9), 0, null)).toBeUndefined();
  });
});

describe("appendSample", () => {
  it("keeps at most `capacity` samples, dropping the oldest", () => {
    let buf: RateSample[] = [];
    for (let i = 0; i < 5; i++) buf = appendSample(buf, sample(i), 3);
    expect(buf.map((s) => s.t)).toEqual([2, 3, 4]);
  });

  it("does not stack consecutive gaps", () => {
    let buf = appendSample([], { ...GAP, t: 1 });
    buf = appendSample(buf, { ...GAP, t: 2 });
    expect(buf).toHaveLength(1);
  });
});

describe("sliceWindow", () => {
  it("keeps the samples within the last windowMs", () => {
    const buf = [sample(0), sample(5_000), sample(9_000), sample(10_000)];
    expect(sliceWindow(buf, 10_000, 5_000).map((s) => s.t)).toEqual([5_000, 9_000, 10_000]);
  });
});

describe("downsample", () => {
  it("returns the input when it already fits", () => {
    const buf = [sample(0), sample(1)];
    expect(downsample(buf, 10)).toBe(buf);
  });

  it("averages consecutive samples into at most maxPoints", () => {
    const buf = [sample(0, 1), sample(1, 3), sample(2, 5), sample(3, 7)];
    const out = downsample(buf, 2);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ t: 0, msgs: 2 });
    expect(out[1]).toMatchObject({ t: 2, msgs: 6 });
  });

  it("keeps a gap visible: a bucket holding a restart becomes a gap", () => {
    const buf = [sample(0), { ...GAP, t: 1 }, sample(2), sample(3)];
    const out = downsample(buf, 2);
    expect(out[0].msgs).toBeNull();
    expect(out[1].msgs).toBe(1);
  });
});

describe("toBandRows", () => {
  it("maps buckets to a P5-P95 range plus mean and median", () => {
    const stats: RateStats = {
      resolution_s: 1,
      bucket_width_ms: 60_000,
      offline_gap_ms: 60_000,
      summary: { mean: 0, stddev: 0, p05: 0, p50: 0, p95: 0, max: 0, active_seconds: 0, offline_seconds: 0 },
      buckets: [{ bucket_ms: 60_000, mean: 2, stddev: 1, p05: 0.5, p50: 2, p95: 4, max: 6 }],
      histogram: [],
    };
    expect(toBandRows(stats)).toEqual([{ t: 60_000, mean: 2, p50: 2, band: [0.5, 4], max: 6 }]);
  });
});

describe("formatRate", () => {
  it("uses fewer decimals as the value grows", () => {
    expect(formatRate(0.123)).toBe("0.12");
    expect(formatRate(12.34)).toBe("12.3");
    expect(formatRate(1234.5)).toBe("1,235");
    expect(formatRate(null)).toBe("–");
  });
});

describe("formatTick", () => {
  it("drops useless decimals so a 3-digit axis stays narrow", () => {
    expect(formatTick(0)).toBe("0");
    expect(formatTick(135)).toBe("135");
    expect(formatTick(0.25)).toBe("0.25");
    expect(formatTick(2.5)).toBe("2.5");
  });

  it("shortens thousands", () => {
    expect(formatTick(2000)).toBe("2k");
    expect(formatTick(12_000)).toBe("12k");
    expect(formatTick(1_500)).toBe("1.5k");
    expect(formatTick(604_800)).toBe("605k"); // a 7-day histogram bin
    expect(formatTick(2_500_000)).toBe("2.5M");
  });
});

describe("Y axis labels fit the axis", () => {
  // ~5.5 px per digit at the charts' 9 px tick size, plus 8 px for the tick mark.
  const fits = (label: string) => label.length * 5.5 + 8 <= Y_AXIS_WIDTH;
  it.each([0.25, 2.5, 45, 135, 240, 999, 1_500, 12_500, 150_000, 604_800, 2_500_000])("%d", (v) => {
    expect(fits(formatTick(v))).toBe(true);
  });
});

