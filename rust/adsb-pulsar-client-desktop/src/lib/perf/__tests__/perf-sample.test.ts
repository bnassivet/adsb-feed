import { describe, it, expect } from "vitest";
import { trackGauges, buildPerfSample } from "../perf-sample";
import type { AircraftTrack } from "@/lib/types";
import type { PerfSnapshot } from "../perf-recorder";

function track(hex: string, points: number): AircraftTrack {
  return {
    hex_ident: hex, callsign: null, altitude: null, ground_speed: null, track: null,
    latitude: null, longitude: null, vertical_rate: null, squawk: null, is_on_ground: null,
    timestamp: "", positions: Array.from({ length: points }, () => [0, 0, null]),
    first_seen: 0, last_seen: 0, message_count: 0,
  } as AircraftTrack;
}

const perf: PerfSnapshot = {
  window_s: 5, fps: 58.2, frame_p50_ms: 16.7, frame_p95_ms: 22, frame_max_ms: 80, long_frames: 1,
  batches: 10, batch_merge_p95_ms: 3, batch_merge_max_ms: 4,
  event_to_paint_p50_ms: 40, event_to_paint_p95_ms: NaN, event_to_paint_max_ms: 90,
  commits: { map: { count: 10, p95_ms: 12, max_ms: 15 } },
};

describe("trackGauges", () => {
  it("counts tracks and every trail point they hold", () => {
    const live = new Map([["A", track("A", 10)], ["B", track("B", 5)]]);
    const history = new Map([["C", track("C", 100)]]);
    expect(trackGauges(live, history)).toEqual({ live_tracks: 2, history_tracks: 1, positions_held: 115 });
  });
});

describe("buildPerfSample", () => {
  const sample = buildPerfSample(
    1_700_000_000_000, "load", perf,
    { lines_lagged_total: 3, last_persist_ms: 120, max_flush_ms: 200, max_persist_ms: 900, last_queue_wait_ms: 0, last_emit_payload_bytes: 700_000, hits_per_sec: 11_600 } as never,
    { live_tracks: 2000, history_tracks: 0, positions_held: 50_000 },
  );

  it("is flat: frontend, backend and gauges side by side", () => {
    expect(sample.t_ms).toBe(1_700_000_000_000);
    expect(sample.stack).toBe("load");
    expect(sample.fps).toBe(58.2);
    expect(sample.lines_lagged_total).toBe(3);
    expect(sample.last_persist_ms).toBe(120);
    expect(sample.last_emit_payload_bytes).toBe(700_000);
    expect(sample.max_persist_ms).toBe(900);
    expect(sample.last_queue_wait_ms).toBe(0);
    expect(sample.hits_per_sec).toBe(11_600);
    expect(sample.live_tracks).toBe(2000);
    expect(sample.positions_held).toBe(50_000);
  });

  it("flattens commits per profiler id", () => {
    expect(sample.commit_map_p95_ms).toBe(12);
    expect(sample.commit_map_max_ms).toBe(15);
    expect(sample.commit_map_count).toBe(10);
  });

  it("writes an unmeasured value as null, which JSON can carry", () => {
    expect(sample.event_to_paint_p95_ms).toBeNull();
    expect(JSON.parse(JSON.stringify(sample)).event_to_paint_p95_ms).toBeNull();
  });

  it("leaves absent backend fields out rather than inventing zeros", () => {
    expect("last_sink_ms" in sample).toBe(false);
  });
});
