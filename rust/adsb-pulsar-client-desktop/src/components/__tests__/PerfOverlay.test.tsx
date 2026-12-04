import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { clearMockResponses, mockInvokeResponse } from "@/test/mocks/tauri";
import { PerfOverlay, PERF_OVERLAY_KEY, PERF_WINDOW_MS } from "../PerfOverlay";
import { perf } from "@/lib/perf/perf-recorder";
import type { AircraftTrack } from "@/lib/types";

function track(hex: string, points: number): AircraftTrack {
  return {
    hex_ident: hex, callsign: null, altitude: null, ground_speed: null, track: null,
    latitude: null, longitude: null, vertical_rate: null, squawk: null, is_on_ground: null,
    timestamp: "", positions: Array.from({ length: points }, () => [0, 0, null]),
    first_seen: 0, last_seen: 0, message_count: 0,
  } as AircraftTrack;
}

const live = new Map([["F00001", track("F00001", 30)], ["F00002", track("F00002", 20)]]);
const history = new Map<string, AircraftTrack>();
const metrics = { lines_lagged_total: 0, last_persist_ms: 12.5, hits_per_sec: 11_600 };

/** Arguments of every record_perf_sample call. */
let recorded: { sample: Record<string, unknown> }[] = [];

describe("PerfOverlay", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    clearMockResponses();
    recorded = [];
    mockInvokeResponse("record_perf_sample", (args: { sample: Record<string, unknown> }) => {
      recorded.push(args);
      return "/tmp/perf.jsonl";
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    perf.enabled = false;
  });

  it("is off by default: renders nothing and records nothing", () => {
    const { container } = render(<PerfOverlay liveTracks={live} historyTracks={history} metrics={metrics} />);
    expect(container).toBeEmptyDOMElement();
    expect(perf.enabled).toBe(false);
    act(() => vi.advanceTimersByTime(PERF_WINDOW_MS * 2));
    expect(recorded).toHaveLength(0);
  });

  it("defaultOn turns it on and enables the recorder", () => {
    render(<PerfOverlay liveTracks={live} historyTracks={history} metrics={metrics} defaultOn />);
    expect(screen.getByRole("region", { name: /performance/i })).toBeInTheDocument();
    expect(perf.enabled).toBe(true);
  });

  it("records one sample per window, with gauges and backend numbers", async () => {
    render(<PerfOverlay liveTracks={live} historyTracks={history} metrics={metrics} defaultOn stack="load" />);
    await act(async () => {
      vi.advanceTimersByTime(PERF_WINDOW_MS);
    });
    expect(recorded).toHaveLength(1);
    const sample = recorded[0].sample;
    expect(sample.stack).toBe("load");
    expect(sample.live_tracks).toBe(2);
    expect(sample.positions_held).toBe(50);
    expect(sample.last_persist_ms).toBe(12.5);
    expect(screen.getByText(/2 live/)).toBeInTheDocument();
  });

  it("Ctrl+Alt+P toggles it and remembers the choice", () => {
    render(<PerfOverlay liveTracks={live} historyTracks={history} metrics={metrics} />);
    act(() => {
      fireEvent.keyDown(window, { key: "p", code: "KeyP", ctrlKey: true, altKey: true });
    });
    expect(screen.getByRole("region", { name: /performance/i })).toBeInTheDocument();
    expect(localStorage.getItem(PERF_OVERLAY_KEY)).toBe("true");
    act(() => {
      fireEvent.keyDown(window, { key: "p", code: "KeyP", ctrlKey: true, altKey: true });
    });
    expect(screen.queryByRole("region", { name: /performance/i })).toBeNull();
    expect(perf.enabled).toBe(false);
  });

  it("a stored 'off' beats defaultOn", () => {
    localStorage.setItem(PERF_OVERLAY_KEY, "false");
    const { container } = render(<PerfOverlay liveTracks={live} historyTracks={history} metrics={metrics} defaultOn />);
    expect(container).toBeEmptyDOMElement();
  });

  it("stops the recorder on unmount", () => {
    const { unmount } = render(<PerfOverlay liveTracks={live} historyTracks={history} metrics={metrics} defaultOn />);
    expect(perf.enabled).toBe(true);
    unmount();
    expect(perf.enabled).toBe(false);
  });

  it("says so when recording fails, and keeps measuring", async () => {
    mockInvokeResponse("record_perf_sample", () => Promise.reject("disk full"));
    render(<PerfOverlay liveTracks={live} historyTracks={history} metrics={metrics} defaultOn />);
    await act(async () => {
      vi.advanceTimersByTime(PERF_WINDOW_MS);
    });
    expect(screen.getByText(/not recording/i)).toBeInTheDocument();
    expect(perf.enabled).toBe(true);
  });
});
