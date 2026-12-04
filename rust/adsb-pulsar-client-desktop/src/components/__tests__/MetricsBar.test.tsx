import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MetricsBar } from "../MetricsBar";
import type { MetricsWithRates } from "@/hooks/useMetrics";

function makeMetrics(overrides: Partial<MetricsWithRates> = {}): MetricsWithRates {
  return {
    messages_sent: 1000,
    messages_received: 6000,
    lines_received: 7000,
    messages_parsed: 5000,
    positions_parsed: 1000,
    errors: 0,
    bytes_received: 524288,
    bytes_sent: 262144,
    retry_queue_size: 0,
    reconnection_attempts: 0,
    elapsed_secs: 120,
    throughput_msg_per_sec: 8.3,
    hits_per_sec: 41.7,
    pos_per_sec: 2.5,
    ...overrides,
  };
}

describe("MetricsBar", () => {
  it("renders all metric values including hits/s", () => {
    render(<MetricsBar metrics={makeMetrics()} />);
    expect(screen.getByText("8.3")).toBeInTheDocument();
    expect(screen.getByText("41.7")).toBeInTheDocument();
    expect(screen.getByText("1,000")).toBeInTheDocument();
    expect(screen.getByText("512.0 KB")).toBeInTheDocument();
  });

  it("renders hits/s label", () => {
    render(<MetricsBar metrics={makeMetrics()} />);
    expect(screen.getByText("hits/s:")).toBeInTheDocument();
  });

  it("shows hits/s, msgs/s and pos/s with their values", () => {
    render(<MetricsBar metrics={makeMetrics()} />);
    expect(screen.getByText("hits/s:").nextElementSibling).toHaveTextContent("41.7");
    expect(screen.getByText("msgs/s:").nextElementSibling).toHaveTextContent("8.3");
    expect(screen.getByText("pos/s:").nextElementSibling).toHaveTextContent("2.5");
  });

  it("explains each rate in a tooltip", () => {
    render(<MetricsBar metrics={makeMetrics()} />);
    expect(screen.getByText("hits/s:").parentElement).toHaveAttribute(
      "title",
      "Every line received from the source, including heartbeats and non-MSG lines",
    );
    expect(screen.getByText("msgs/s:").parentElement).toHaveAttribute(
      "title",
      "MSG messages used to update aircraft information",
    );
    expect(screen.getByText("pos/s:").parentElement).toHaveAttribute(
      "title",
      "Messages carrying a position (latitude/longitude)",
    );
  });

  it("shows errors in red when > 0", () => {
    const { container } = render(<MetricsBar metrics={makeMetrics({ errors: 5 })} />);
    const errorEl = container.querySelector(".text-red-400");
    expect(errorEl).not.toBeNull();
    expect(errorEl!.textContent).toBe("5");
  });

  it("shows retry queue in yellow when > 0", () => {
    const { container } = render(<MetricsBar metrics={makeMetrics({ retry_queue_size: 10 })} />);
    const queueEl = container.querySelector(".text-yellow-400");
    expect(queueEl).not.toBeNull();
    expect(queueEl!.textContent).toBe("10");
  });

  it("shows normal styling when zero errors", () => {
    const { container } = render(<MetricsBar metrics={makeMetrics({ errors: 0 })} />);
    const redEl = container.querySelector(".text-red-400");
    expect(redEl).toBeNull();
  });

  it("does not render recording indicators when props are omitted", () => {
    render(<MetricsBar metrics={makeMetrics()} />);
    expect(screen.queryByText("REC Pos")).toBeNull();
    expect(screen.queryByText("REC Raw")).toBeNull();
  });

  it("renders recording indicators when props are provided", () => {
    render(
      <MetricsBar
        metrics={makeMetrics()}
        recordPositions={true}
        recordRaw={false}
        onToggleRecordPositions={() => {}}
        onToggleRecordRaw={() => {}}
      />
    );
    expect(screen.getByText("REC Pos")).toBeInTheDocument();
    expect(screen.getByText("REC Raw")).toBeInTheDocument();
  });

  it("shows green styling when recording is ON", () => {
    const { container } = render(
      <MetricsBar
        metrics={makeMetrics()}
        recordPositions={true}
        recordRaw={true}
        onToggleRecordPositions={() => {}}
        onToggleRecordRaw={() => {}}
      />
    );
    const greenDots = container.querySelectorAll(".bg-green-500");
    expect(greenDots.length).toBe(2);
  });

  it("shows grey styling when recording is OFF", () => {
    const { container } = render(
      <MetricsBar
        metrics={makeMetrics()}
        recordPositions={false}
        recordRaw={false}
        onToggleRecordPositions={() => {}}
        onToggleRecordRaw={() => {}}
      />
    );
    const greyDots = container.querySelectorAll(".bg-slate-600");
    expect(greyDots.length).toBe(2);
    expect(container.querySelectorAll(".bg-green-500").length).toBe(0);
  });

  it("calls toggle callbacks on click", async () => {
    const user = userEvent.setup();
    const onTogglePos = vi.fn();
    const onToggleRaw = vi.fn();

    render(
      <MetricsBar
        metrics={makeMetrics()}
        recordPositions={true}
        recordRaw={true}
        onToggleRecordPositions={onTogglePos}
        onToggleRecordRaw={onToggleRaw}
      />
    );

    await user.click(screen.getByText("REC Pos"));
    expect(onTogglePos).toHaveBeenCalledOnce();

    await user.click(screen.getByText("REC Raw"));
    expect(onToggleRaw).toHaveBeenCalledOnce();
  });

  // --- Reconnection indicator ---

  it("hides reconnects when attempts <= 1", () => {
    render(<MetricsBar metrics={makeMetrics({ reconnection_attempts: 1 })} />);
    expect(screen.queryByText("reconnects:")).toBeNull();
  });

  it("shows reconnects in amber when attempts > 1", () => {
    const { container } = render(<MetricsBar metrics={makeMetrics({ reconnection_attempts: 3 })} />);
    expect(screen.getByText("reconnects:")).toBeInTheDocument();
    const amberEl = container.querySelector(".text-amber-400");
    expect(amberEl).not.toBeNull();
    expect(amberEl!.textContent).toBe("3");
  });

  // --- Storage management UI ---

  it("shows DB button when storage is available", () => {
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="available"
        onReleaseStorage={() => {}}
        onExportDatabase={() => {}}
      />
    );
    expect(screen.getByText("DB")).toBeInTheDocument();
    expect(screen.getByText("Export DB")).toBeInTheDocument();
  });

  it("shows DB Released button when storage is released", () => {
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="released"
        onReclaimStorage={() => {}}
      />
    );
    expect(screen.getByText("DB Released")).toBeInTheDocument();
    expect(screen.queryByText("Export DB")).toBeNull();
  });

  it("hides DB buttons when storage is unavailable", () => {
    render(<MetricsBar metrics={makeMetrics()} storageStatus="unavailable" />);
    expect(screen.queryByText("DB")).toBeNull();
    expect(screen.queryByText("DB Released")).toBeNull();
    expect(screen.queryByText("Export DB")).toBeNull();
  });

  it("calls release callback on DB button click", async () => {
    const user = userEvent.setup();
    const onRelease = vi.fn();
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="available"
        onReleaseStorage={onRelease}
        onExportDatabase={() => {}}
      />
    );
    await user.click(screen.getByText("DB"));
    expect(onRelease).toHaveBeenCalledOnce();
  });

  it("calls reclaim callback on DB Released button click", async () => {
    const user = userEvent.setup();
    const onReclaim = vi.fn();
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="released"
        onReclaimStorage={onReclaim}
      />
    );
    await user.click(screen.getByText("DB Released"));
    expect(onReclaim).toHaveBeenCalledOnce();
  });

  it("calls export callback on Export DB click", async () => {
    const user = userEvent.setup();
    const onExport = vi.fn();
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="available"
        onReleaseStorage={() => {}}
        onExportDatabase={onExport}
      />
    );
    await user.click(screen.getByText("Export DB"));
    expect(onExport).toHaveBeenCalledOnce();
  });

  // --- Swap DB button ---

  it("shows Swap DB button when storage is available", () => {
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="available"
        onReleaseStorage={() => {}}
        onSwapDatabase={() => {}}
        onExportDatabase={() => {}}
      />
    );
    expect(screen.getByText("Swap DB")).toBeInTheDocument();
  });

  it("calls swap callback on Swap DB click", async () => {
    const user = userEvent.setup();
    const onSwap = vi.fn();
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="available"
        onReleaseStorage={() => {}}
        onSwapDatabase={onSwap}
        onExportDatabase={() => {}}
      />
    );
    await user.click(screen.getByText("Swap DB"));
    expect(onSwap).toHaveBeenCalledOnce();
  });

  it("shows Swapping... text and disables during swap", () => {
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="available"
        onReleaseStorage={() => {}}
        onSwapDatabase={() => {}}
        isSwapping={true}
        onExportDatabase={() => {}}
      />
    );
    expect(screen.getByText("Swapping...")).toBeInTheDocument();
    expect(screen.queryByText("Swap DB")).toBeNull();
  });

  it("hides Swap DB button when storage is released", () => {
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="released"
        onReclaimStorage={() => {}}
      />
    );
    expect(screen.queryByText("Swap DB")).toBeNull();
  });

  it("shows Exporting... text during export", () => {
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="available"
        onReleaseStorage={() => {}}
        onExportDatabase={() => {}}
        isExporting={true}
      />
    );
    expect(screen.getByText("Exporting...")).toBeInTheDocument();
    expect(screen.queryByText("Export DB")).toBeNull();
  });

  // --- Import DB button ---

  it("shows Import DB button when storage is available", () => {
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="available"
        onReleaseStorage={() => {}}
        onExportDatabase={() => {}}
        onImportDatabase={() => {}}
      />
    );
    expect(screen.getByText("Import DB")).toBeInTheDocument();
  });

  it("hides Import DB button when storage is unavailable", () => {
    render(<MetricsBar metrics={makeMetrics()} storageStatus="unavailable" />);
    expect(screen.queryByText("Import DB")).toBeNull();
  });

  it("hides Import DB button when storage is released", () => {
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="released"
        onReclaimStorage={() => {}}
      />
    );
    expect(screen.queryByText("Import DB")).toBeNull();
  });

  it("shows Importing... text when import is active", () => {
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="available"
        onReleaseStorage={() => {}}
        onExportDatabase={() => {}}
        onImportDatabase={() => {}}
        isImporting={true}
      />
    );
    expect(screen.getByText("Importing...")).toBeInTheDocument();
    expect(screen.queryByText("Import DB")).toBeNull();
  });

  it("calls import callback on Import DB click", async () => {
    const user = userEvent.setup();
    const onImport = vi.fn();
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="available"
        onReleaseStorage={() => {}}
        onExportDatabase={() => {}}
        onImportDatabase={onImport}
      />
    );
    await user.click(screen.getByText("Import DB"));
    expect(onImport).toHaveBeenCalledOnce();
  });
});

describe("MetricsBar — OpenSky credits", () => {
  const status = (used: number, over: Record<string, unknown> = {}) => ({
    version: 1,
    enabled: true,
    authenticated: true,
    state: "waiting" as const,
    watch: { icao24: 1, areas: 0, clients: 1 },
    interval_seconds: 24,
    cycle_cost: 1,
    credits: { daily_limit: 4000, states_used_24h: used, tracks_used_24h: 8, states_remaining: 3790 },
    consecutive_failures: 0,
    updated_at_ms: 1,
    ...over,
  });

  it("is absent while no OpenSky service has reported", () => {
    render(<MetricsBar metrics={makeMetrics()} />);
    expect(screen.queryByTestId("opensky-credits")).toBeNull();
  });

  it("shows the last 24 h against the daily limit", () => {
    render(<MetricsBar metrics={makeMetrics()} openSky={status(1234)} />);
    const counter = screen.getByTestId("opensky-credits");
    expect(counter).toHaveTextContent("OpenSky: 1,234 / 4,000 (24h)");
    expect(counter.title).toContain("OpenSky's own count: 3790 left");
    expect(counter.title).toContain("tracks: 8");
  });

  it("shows OpenSky's latest X-Rate-Limit-Remaining beside the count", () => {
    render(<MetricsBar metrics={makeMetrics()} openSky={status(192, { credits: { daily_limit: 8000, states_used_24h: 192, tracks_used_24h: 76, states_remaining: 7240, tracks_remaining: 7904 } })} />);
    expect(screen.getByTestId("opensky-credits")).toHaveTextContent("OpenSky: 192 / 8,000 (24h) · 7,240 left");
    expect(screen.getByTestId("opensky-credits-remaining")).toHaveAttribute(
      "title",
      expect.stringContaining("X-Rate-Limit-Remaining"),
    );
  });

  it("shows no remaining count before OpenSky has replied", () => {
    render(<MetricsBar metrics={makeMetrics()} openSky={status(5, { credits: { daily_limit: 8000, states_used_24h: 5, tracks_used_24h: 0, states_remaining: null } })} />);
    expect(screen.queryByTestId("opensky-credits-remaining")).toBeNull();
    expect(screen.getByTestId("opensky-credits")).not.toHaveTextContent(/left/);
  });

  it("turns amber from 70 % and red from 90 % or when rate limited", () => {
    const { rerender } = render(<MetricsBar metrics={makeMetrics()} openSky={status(2900)} />);
    expect(screen.getByTestId("opensky-credits-value")).toHaveClass("text-amber-400");
    rerender(<MetricsBar metrics={makeMetrics()} openSky={status(3700)} />);
    expect(screen.getByTestId("opensky-credits-value")).toHaveClass("text-red-400");
    rerender(<MetricsBar metrics={makeMetrics()} openSky={status(10, { state: "rate_limited" })} />);
    expect(screen.getByTestId("opensky-credits-value")).toHaveClass("text-red-400");
  });

  it("shows the OpenSky message rate beside the feed's rates", () => {
    render(<MetricsBar metrics={makeMetrics()} openSky={status(10)} openSkyRate={{ perSec: 0.35, total: 1234 }} />);
    const rate = screen.getByTestId("opensky-msg-rate");
    expect(rate).toHaveTextContent("osky/s: 0.35");
    expect(rate.title).toContain("1,234 distinct reports");
    expect(rate.title).toContain("60 s");
  });

  it("hides the rate while no OpenSky service has reported", () => {
    render(<MetricsBar metrics={makeMetrics()} openSkyRate={{ perSec: 1, total: 1 }} />);
    expect(screen.queryByTestId("opensky-msg-rate")).toBeNull();
  });

  it("opens the rate history when the rates are hovered", () => {
    render(
      <MetricsBar
        metrics={makeMetrics()}
        storageStatus="available"
        rateHistory={[{ t: 0, hits: 40, msgs: 8, pos: 2, osky: null }]}
      />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.mouseEnter(screen.getByText("msgs/s:"));
    expect(screen.getByRole("dialog", { name: /message rate/i })).toBeInTheDocument();
  });

  it("offers DB history only while storage is available", () => {
    render(<MetricsBar metrics={makeMetrics()} storageStatus="released" rateHistory={[]} />);
    fireEvent.mouseEnter(screen.getByText("msgs/s:"));
    expect(screen.getByRole("radio", { name: /db history/i })).toBeDisabled();
  });

  it("has no rate popover without a history", () => {
    render(<MetricsBar metrics={makeMetrics()} />);
    fireEvent.mouseEnter(screen.getByText("msgs/s:"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
