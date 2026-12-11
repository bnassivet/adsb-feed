import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ModeTabs } from "../ModeTabs";

function renderTabs(overrides: Partial<Parameters<typeof ModeTabs>[0]> = {}) {
  const defaults = {
    activeMode: "live" as const,
    onModeChange: vi.fn(),
    liveCount: 42,
    analysisCount: 5,
    onClearAnalysis: vi.fn(),
  };
  const props = { ...defaults, ...overrides };
  const result = render(<ModeTabs {...props} />);
  return { ...result, ...props };
}

describe("ModeTabs", () => {
  it("shows displayed/total aircraft when totals are given", () => {
    renderTabs({ liveCount: 10, liveTotal: 40, analysisCount: 3, analysisTotal: 3 });
    expect(screen.getByTestId("mode-tab-live")).toHaveTextContent("Live (10/40)");
    expect(screen.getByTestId("mode-tab-analysis")).toHaveTextContent("Analysis (3/3)");
    expect(screen.getByTestId("mode-tab-live")).toHaveAttribute("title", "10 aircraft shown out of 40 (filters)");
  });

  it("renders both tabs with correct counts", () => {
    renderTabs({ liveCount: 10, analysisCount: 3 });
    expect(screen.getByTestId("mode-tab-live")).toHaveTextContent("Live (10)");
    expect(screen.getByTestId("mode-tab-analysis")).toHaveTextContent("Analysis (3)");
  });

  it("active Live tab has blue styling", () => {
    renderTabs({ activeMode: "live" });
    expect(screen.getByTestId("mode-tab-live").className).toContain("text-blue-300");
    expect(screen.getByTestId("mode-tab-analysis").className).toContain("text-slate-500");
  });

  it("active Analysis tab has cyan styling", () => {
    renderTabs({ activeMode: "analysis" });
    expect(screen.getByTestId("mode-tab-analysis").className).toContain("text-cyan-300");
    expect(screen.getByTestId("mode-tab-live").className).toContain("text-slate-500");
  });

  it("clicking Live tab calls onModeChange with 'live'", async () => {
    const user = userEvent.setup();
    const { onModeChange } = renderTabs({ activeMode: "analysis" });
    await user.click(screen.getByTestId("mode-tab-live"));
    expect(onModeChange).toHaveBeenCalledWith("live");
  });

  it("clicking Analysis tab calls onModeChange with 'analysis'", async () => {
    const user = userEvent.setup();
    const { onModeChange } = renderTabs({ activeMode: "live" });
    await user.click(screen.getByTestId("mode-tab-analysis"));
    expect(onModeChange).toHaveBeenCalledWith("analysis");
  });

  it("'Clear all' button visible on Analysis tab when count > 0", () => {
    renderTabs({ activeMode: "analysis", analysisCount: 3 });
    expect(screen.getByTestId("mode-tabs-clear-analysis")).toBeInTheDocument();
  });

  it("'Clear all' button hidden in Live mode", () => {
    renderTabs({ activeMode: "live", analysisCount: 3 });
    expect(screen.queryByTestId("mode-tabs-clear-analysis")).not.toBeInTheDocument();
  });

  it("'Clear all' button hidden when analysis count is 0", () => {
    renderTabs({ activeMode: "analysis", analysisCount: 0 });
    expect(screen.queryByTestId("mode-tabs-clear-analysis")).not.toBeInTheDocument();
  });

  it("'Clear all' button calls onClearAnalysis", async () => {
    const user = userEvent.setup();
    const { onClearAnalysis } = renderTabs({ activeMode: "analysis", analysisCount: 5 });
    await user.click(screen.getByTestId("mode-tabs-clear-analysis"));
    expect(onClearAnalysis).toHaveBeenCalledTimes(1);
  });

  it("has no SQL tab unless the SQL panel is docked here", () => {
    renderTabs();
    expect(screen.queryByTestId("mode-tab-sql")).toBeNull();
  });

  it("shows a SQL tab that is selected on click, the map mode staying as it was", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const { onModeChange } = renderTabs({ sqlTab: { active: false, onSelect } });
    await user.click(screen.getByTestId("mode-tab-sql"));
    expect(onSelect).toHaveBeenCalled();
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("while SQL is shown, only the SQL tab is highlighted and its controls replace Clear all", () => {
    renderTabs({
      activeMode: "analysis",
      analysisCount: 3,
      sqlTab: { active: true, onSelect: vi.fn(), controls: <button>sql controls</button> },
    });
    expect(screen.getByTestId("mode-tab-sql").className).toContain("text-emerald-300");
    expect(screen.getByTestId("mode-tab-analysis").className).toContain("text-slate-500");
    expect(screen.queryByTestId("mode-tabs-clear-analysis")).toBeNull();
    expect(screen.getByRole("button", { name: "sql controls" })).toBeInTheDocument();
  });

  it("going back to a mode tab from SQL reports that mode, even the current one", async () => {
    const user = userEvent.setup();
    const { onModeChange } = renderTabs({ activeMode: "live", sqlTab: { active: true, onSelect: vi.fn() } });
    await user.click(screen.getByTestId("mode-tab-live"));
    expect(onModeChange).toHaveBeenCalledWith("live");
  });

  describe("AIS tabs", () => {
    const ais = (over: Partial<NonNullable<Parameters<typeof ModeTabs>[0]["aisTabs"]>> = {}) => ({
      active: null,
      onSelect: vi.fn(),
      liveCount: 5,
      analysisCount: 2,
      ...over,
    });

    it("are absent unless asked for", () => {
      renderTabs();
      expect(screen.queryByTestId("mode-tab-ais-live")).toBeNull();
      expect(screen.queryByTestId("mode-tab-ais-analysis")).toBeNull();
    });

    it("show Live AIS and Analysis AIS with their counts, between the aircraft tabs and SQL", () => {
      renderTabs({ aisTabs: ais(), sqlTab: { active: false, onSelect: vi.fn() } });
      expect(screen.getByTestId("mode-tab-ais-live")).toHaveTextContent("Live AIS (5)");
      expect(screen.getByTestId("mode-tab-ais-analysis")).toHaveTextContent("Analysis AIS (2)");
      const ids = screen.getAllByRole("button").map((b) => b.dataset.testid);
      expect(ids).toEqual(["mode-tab-live", "mode-tab-analysis", "mode-tab-ais-live", "mode-tab-ais-analysis", "mode-tab-sql"]);
    });

    it("report which AIS tab was clicked, the aircraft mode untouched", async () => {
      const user = userEvent.setup();
      const tabs = ais();
      const { onModeChange } = renderTabs({ aisTabs: tabs });
      await user.click(screen.getByTestId("mode-tab-ais-analysis"));
      await user.click(screen.getByTestId("mode-tab-ais-live"));
      expect(tabs.onSelect.mock.calls).toEqual([["analysis"], ["live"]]);
      expect(onModeChange).not.toHaveBeenCalled();
    });

    it("while an AIS tab is shown, only it is highlighted and Clear all is hidden", () => {
      renderTabs({ activeMode: "analysis", analysisCount: 3, aisTabs: ais({ active: "live" }) });
      expect(screen.getByTestId("mode-tab-ais-live").className).toContain("text-teal-300");
      expect(screen.getByTestId("mode-tab-ais-analysis").className).toContain("text-slate-500");
      expect(screen.getByTestId("mode-tab-analysis").className).toContain("text-slate-500");
      expect(screen.queryByTestId("mode-tabs-clear-analysis")).toBeNull();
    });

    it("SQL wins if both claim the bottom area", () => {
      renderTabs({ aisTabs: ais({ active: "analysis" }), sqlTab: { active: true, onSelect: vi.fn() } });
      expect(screen.getByTestId("mode-tab-sql").className).toContain("text-emerald-300");
      expect(screen.getByTestId("mode-tab-ais-analysis").className).toContain("text-slate-500");
    });

    it("show the Analysis AIS controls only on that tab", () => {
      const { rerender, ...props } = renderTabs({ aisTabs: ais({ active: "live", analysisControls: <button>ais clear</button> }) });
      expect(screen.queryByRole("button", { name: "ais clear" })).toBeNull();
      rerender(<ModeTabs {...props} aisTabs={ais({ active: "analysis", analysisControls: <button>ais clear</button> })} />);
      expect(screen.getByRole("button", { name: "ais clear" })).toBeInTheDocument();
    });
  });
});
