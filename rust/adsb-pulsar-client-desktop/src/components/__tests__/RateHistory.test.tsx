import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { clearMockResponses, mockInvokeResponse } from "@/test/mocks/tauri";

// Recharts draws nothing under jsdom: fixed size, no entry animation.
vi.mock("recharts", async (orig) => {
  const actual = await orig<typeof import("recharts")>();
  return {
    ...actual,
    Line: (p: React.ComponentProps<typeof actual.Line>) => <actual.Line {...p} isAnimationActive={false} />,
    Area: (p: React.ComponentProps<typeof actual.Area>) => <actual.Area {...p} isAnimationActive={false} />,
    Bar: (p: React.ComponentProps<typeof actual.Bar>) => <actual.Bar {...p} isAnimationActive={false} />,
    ResponsiveContainer: ({ children }: { children: React.ReactElement<{ width?: number; height?: number }> }) => (
      <div style={{ width: 500, height: 150 }}>{React.cloneElement(children, { width: 500, height: 150 })}</div>
    ),
  };
});

import { RateHistoryChart } from "../RateHistoryChart";
import { RateStatsPanel } from "../RateStatsPanel";
import { CLOSE_DELAY_MS, RateHistoryPopover } from "../RateHistoryPopover";
import type { RateSample } from "@/lib/rate-history";
import type { RateStats, RateStatsQuery } from "@/lib/types";
import type { DbRateStats } from "@/hooks/useDbRateStats";

function samples(n: number, osky: number | null = null): RateSample[] {
  return Array.from({ length: n }, (_, i) => ({ t: i * 1000, hits: 100 + i, msgs: 80, pos: 10, osky }));
}

function stats(mean: number, extra: Partial<RateStats["summary"]> = {}): RateStats {
  return {
    resolution_s: 1,
    bucket_width_ms: 300_000,
    offline_gap_ms: 105_000,
    summary: {
      mean,
      stddev: 1.5,
      p05: 0.5,
      p50: mean,
      p95: mean * 2,
      max: mean * 3,
      active_seconds: 900,
      offline_seconds: 100,
      ...extra,
    },
    buckets: [
      { bucket_ms: 0, mean, stddev: 1, p05: 0.5, p50: mean, p95: mean * 2, max: mean * 3 },
      { bucket_ms: 300_000, mean, stddev: 1, p05: 0.5, p50: mean, p95: mean * 2, max: mean * 3 },
    ],
    histogram: [
      { lo: 0, hi: 10, count: 400 },
      { lo: 10, hi: 20, count: 500 },
    ],
  };
}

function dbStats(): DbRateStats {
  return { raw_messages: stats(30), positions: stats(5), opensky_states: { ...stats(0.2), resolution_s: 60 } };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  clearMockResponses();
  vi.useRealTimers();
});

describe("RateHistoryChart", () => {
  it("puts hits and msgs on the left axis and pos on the right one", () => {
    const { container } = render(<RateHistoryChart samples={samples(30)} windowMs={60_000} />);
    expect(container.querySelectorAll(".recharts-yAxis")).toHaveLength(2);
    const legend = screen.getByTestId("rate-legend");
    expect(within(legend).getByText("hits/s")).toBeInTheDocument();
    expect(within(legend).getByText("msgs/s")).toBeInTheDocument();
    expect(within(legend).getByText("pos/s")).toBeInTheDocument();
  });

  it("shows osky/s only when there is an OpenSky rate", () => {
    const { rerender } = render(<RateHistoryChart samples={samples(5)} windowMs={60_000} />);
    expect(screen.queryByText("osky/s")).not.toBeInTheDocument();
    rerender(<RateHistoryChart samples={samples(5, 0.3)} windowMs={60_000} />);
    expect(screen.getByText("osky/s")).toBeInTheDocument();
  });

  it("hides a series when its legend entry is clicked", async () => {
    const { container } = render(<RateHistoryChart samples={samples(10)} windowMs={60_000} />);
    const lines = () => container.querySelectorAll(".recharts-line").length;
    const before = lines();
    await userEvent.click(screen.getByRole("button", { name: /hits\/s/ }));
    expect(screen.getByRole("button", { name: /hits\/s/ })).toHaveAttribute("aria-pressed", "false");
    expect(lines()).toBe(before - 1);
  });

  it("says so when there is no history yet", () => {
    render(<RateHistoryChart samples={[]} windowMs={60_000} />);
    expect(screen.getByText(/collecting/i)).toBeInTheDocument();
  });
});

describe("RateStatsPanel", () => {
  it("tabulates mean, σ, P50, P95 and max per stream", () => {
    render(<RateStatsPanel stats={dbStats()} />);
    const row = screen.getByTestId("rate-stats-row-raw_messages");
    expect(row).toHaveTextContent("msgs/s");
    expect(row).toHaveTextContent("30.0"); // mean and P50
    expect(row).toHaveTextContent("1.50"); // σ
    expect(row).toHaveTextContent("60.0"); // P95
    expect(row).toHaveTextContent("90.0"); // max
    expect(row).toHaveTextContent("90%"); // 900 of 1000 s active
    expect(screen.getByTestId("rate-stats-row-positions")).toHaveTextContent("pos/s");
    expect(screen.getByTestId("rate-stats-row-opensky_states")).toHaveTextContent("osky/s");
  });

  it("states where the numbers come from and how they are aggregated", () => {
    render(<RateStatsPanel stats={dbStats()} />);
    const note = screen.getByTestId("rate-stats-source");
    expect(note).toHaveTextContent(/DuckDB/);
    expect(note).toHaveTextContent(/zeros included/i);
    // The threshold actually applied: the connection monitor's "lost" time.
    expect(note).toHaveTextContent(/silences of 105 s or more/i);
    expect(note).toHaveTextContent(/connection lost/i);
    expect(note).toHaveTextContent(/REC/);
    expect(note).toHaveTextContent(/5 min/); // bucket width
  });

  it("draws the band and the distribution for the chosen stream", async () => {
    const { container } = render(<RateStatsPanel stats={dbStats()} />);
    expect(container.querySelector(".recharts-area")).not.toBeNull();
    expect(container.querySelectorAll(".recharts-bar-rectangle").length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole("tab", { name: "pos/s" }));
    expect(screen.getByRole("tab", { name: "pos/s" })).toHaveAttribute("aria-selected", "true");
  });

  it("says when a stream has no data in the range", () => {
    const empty: RateStats = { ...stats(0), buckets: [], histogram: [], summary: { ...stats(0).summary, active_seconds: 0 } };
    render(<RateStatsPanel stats={{ ...dbStats(), raw_messages: empty }} />);
    expect(screen.getByTestId("rate-stats-row-raw_messages")).toHaveTextContent(/no data/i);
  });
});

describe("RateHistoryPopover", () => {
  function renderPopover(props: Partial<React.ComponentProps<typeof RateHistoryPopover>> = {}) {
    return render(
      <RateHistoryPopover samples={samples(30)} dbAvailable {...props}>
        <span>msgs/s: 8.3</span>
      </RateHistoryPopover>,
    );
  }

  it("opens on hover and closes after a short delay when the pointer leaves", async () => {
    vi.useFakeTimers();
    renderPopover();
    const trigger = screen.getByTestId("rate-popover-trigger");
    fireEvent.mouseEnter(trigger.parentElement!);
    expect(screen.getByRole("dialog", { name: /message rate/i })).toBeInTheDocument();
    fireEvent.mouseLeave(trigger.parentElement!);
    expect(screen.getByRole("dialog")).toBeInTheDocument(); // still there: grace period
    act(() => {
      vi.advanceTimersByTime(CLOSE_DELAY_MS);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("stays open when the pointer moves into the popover", () => {
    vi.useFakeTimers();
    renderPopover();
    const wrapper = screen.getByTestId("rate-popover-trigger").parentElement!;
    fireEvent.mouseEnter(wrapper);
    fireEvent.mouseLeave(wrapper);
    fireEvent.mouseEnter(wrapper); // re-entered through the popover, a descendant
    act(() => {
      vi.advanceTimersByTime(CLOSE_DELAY_MS * 2);
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("closes on Escape", () => {
    renderPopover();
    fireEvent.mouseEnter(screen.getByTestId("rate-popover-trigger").parentElement!);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens on keyboard focus", () => {
    renderPopover();
    fireEvent.focus(screen.getByTestId("rate-popover-trigger"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("starts in session mode and queries nothing", async () => {
    let queried = 0;
    mockInvokeResponse("get_rate_stats", () => {
      queried++;
      return stats(1);
    });
    renderPopover();
    fireEvent.mouseEnter(screen.getByTestId("rate-popover-trigger").parentElement!);
    await act(async () => {});
    expect(screen.getByRole("radio", { name: /session/i })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("rate-legend")).toBeInTheDocument();
    expect(queried).toBe(0);
  });

  it("queries DuckDB only once DB history is chosen explicitly", async () => {
    const metrics: string[] = [];
    mockInvokeResponse("get_rate_stats", ({ query }: { query: RateStatsQuery }) => {
      metrics.push(query.metric);
      return stats(1);
    });
    renderPopover();
    fireEvent.mouseEnter(screen.getByTestId("rate-popover-trigger").parentElement!);
    await userEvent.click(screen.getByRole("radio", { name: /db history/i }));
    await waitFor(() => expect(screen.getByTestId("rate-stats-source")).toBeInTheDocument());
    expect(metrics.sort()).toEqual(["opensky_states", "positions", "raw_messages"]);
    // DB ranges replace the session ones.
    expect(screen.getByRole("button", { name: "24 h" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "1 min" })).not.toBeInTheDocument();
  });

  it("remembers the chosen source", async () => {
    mockInvokeResponse("get_rate_stats", () => stats(1));
    const { unmount } = renderPopover();
    fireEvent.mouseEnter(screen.getByTestId("rate-popover-trigger").parentElement!);
    await userEvent.click(screen.getByRole("radio", { name: /db history/i }));
    unmount();
    renderPopover();
    fireEvent.mouseEnter(screen.getByTestId("rate-popover-trigger").parentElement!);
    expect(screen.getByRole("radio", { name: /db history/i })).toHaveAttribute("aria-checked", "true");
  });

  it("disables DB history without storage, and says why", () => {
    renderPopover({ dbAvailable: false });
    fireEvent.mouseEnter(screen.getByTestId("rate-popover-trigger").parentElement!);
    const db = screen.getByRole("radio", { name: /db history/i });
    expect(db).toBeDisabled();
    expect(db).toHaveAttribute("title", expect.stringMatching(/storage/i));
  });
});
