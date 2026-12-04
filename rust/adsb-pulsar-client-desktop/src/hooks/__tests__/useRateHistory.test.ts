import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { emitMockEvent } from "@/test/mocks/tauri";
import { useRateHistory } from "../useRateHistory";
import type { MetricsSnapshot } from "@/lib/types";

function snapshot(elapsed: number, lines: number, messages: number, positions: number): MetricsSnapshot {
  return {
    messages_sent: 0,
    messages_received: 0,
    lines_received: lines,
    messages_parsed: messages,
    positions_parsed: positions,
    errors: 0,
    bytes_received: 0,
    bytes_sent: 0,
    retry_queue_size: 0,
    reconnection_attempts: 0,
    elapsed_secs: elapsed,
    throughput_msg_per_sec: 0,
  };
}

async function setup(osky: number | null = null) {
  const hook = renderHook(({ o }) => useRateHistory(o), {
    initialProps: { o: osky },
    wrapper: StrictMode,
  });
  await act(async () => {}); // let listen() register
  const emit = (s: MetricsSnapshot) => act(() => emitMockEvent("adsb:metrics", s));
  return { ...hook, emit };
}

describe("useRateHistory", () => {
  it("adds one per-second sample per tick, from the counter deltas", async () => {
    const { result, emit } = await setup();
    emit(snapshot(10, 1000, 500, 100));
    emit(snapshot(11, 1150, 600, 120));
    emit(snapshot(12, 1250, 650, 125));
    expect(result.current.map((s) => [s.hits, s.msgs, s.pos])).toEqual([
      [150, 100, 20],
      [100, 50, 5],
    ]);
  });

  it("records the OpenSky rate current at each tick", async () => {
    const { result, emit, rerender } = await setup(null);
    emit(snapshot(1, 0, 0, 0));
    emit(snapshot(2, 1, 1, 1));
    rerender({ o: 0.4 });
    emit(snapshot(3, 2, 2, 2));
    expect(result.current.map((s) => s.osky)).toEqual([null, 0.4]);
  });

  it("breaks the line when the feed restarts", async () => {
    const { result, emit } = await setup();
    emit(snapshot(100, 100, 100, 100));
    emit(snapshot(101, 110, 110, 110));
    emit(snapshot(1, 5, 5, 5)); // restarted
    emit(snapshot(2, 15, 15, 15));
    expect(result.current.map((s) => s.msgs)).toEqual([10, null, 10]);
  });
});
