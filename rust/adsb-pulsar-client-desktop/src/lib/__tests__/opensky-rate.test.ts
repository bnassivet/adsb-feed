import { describe, expect, it } from "vitest";
import { countNewReports, openSkyRate, rateWindowMs, type RateSample } from "../opensky-rate";
import type { OpenSkyState, StatesMessage } from "../opensky";

const NOW = 1_764_000_000_000;

function poll(states: Partial<OpenSkyState>[], fetched = NOW): StatesMessage {
  return {
    version: 1,
    fetched_ms: fetched,
    data_time: Math.floor(fetched / 1000),
    states: states.map((s) => ({
      state: { icao24: "3c6444", on_ground: false, ...s } as OpenSkyState,
      matched: [{ kind: "aircraft" }],
    })),
  };
}

describe("countNewReports", () => {
  it("counts every aircraft heard for the first time", () => {
    const { count, next } = countNewReports(new Map(), poll([{ icao24: "3c6444", last_contact: 100 }, { icao24: "39de4f", last_contact: 100 }]));
    expect(count).toBe(2);
    expect(next.get("3C6444")).toBe(100_000);
  });

  it("does not count a repeated report, counts a newer one", () => {
    const first = countNewReports(new Map(), poll([{ last_contact: 100 }]));
    expect(countNewReports(first.next, poll([{ last_contact: 100 }])).count).toBe(0);
    expect(countNewReports(first.next, poll([{ last_contact: 105 }])).count).toBe(1);
  });

  it("leaves the input map untouched", () => {
    const seen = new Map<string, number>();
    countNewReports(seen, poll([{ last_contact: 100 }]));
    expect(seen.size).toBe(0);
  });
});

describe("rateWindowMs", () => {
  it("is at least a minute", () => {
    expect(rateWindowMs(null)).toBe(60_000);
    expect(rateWindowMs(10)).toBe(60_000);
  });

  it("spans two polls when they are slower", () => {
    expect(rateWindowMs(45)).toBe(90_000);
  });
});

describe("openSkyRate", () => {
  const samples: RateSample[] = [
    { ms: NOW - 90_000, count: 50 },
    { ms: NOW - 40_000, count: 6 },
    { ms: NOW - 10_000, count: 6 },
  ];

  it("averages the reports inside the window over its length", () => {
    const r = openSkyRate(samples, NOW, 60_000);
    expect(r.perSec).toBeCloseTo(12 / 60);
    expect(r.inWindow).toEqual(samples.slice(1));
  });

  it("decays to zero once polls stop", () => {
    expect(openSkyRate(samples, NOW + 120_000, 60_000).perSec).toBe(0);
  });
});
