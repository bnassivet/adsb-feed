import { describe, it, expect, vi } from "vitest";
import { DEFAULT_RESOLUTION_TABLE } from "@/lib/h3-zoom-resolution";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FiltersPanel } from "../Filters";
import { DEFAULT_FILTERS } from "@/lib/types";
import { BUILTIN_FILTERS, allSavedFilters } from "@/lib/saved-filters";
import { DEFAULT_TRACK_INTENSITY } from "@/lib/track-intensity";

// HistoryBrowser has its own tests; mock it here to avoid Tauri/DuckDB side effects
vi.mock("@/components/HistoryBrowser", () => ({
  HistoryBrowser: () => null,
}));

function renderFilters(overrides = {}) {
  const defaultProps = {
    filters: DEFAULT_FILTERS,
    onChange: vi.fn(),
    trackCount: 42,
    showHistory: false,
    onToggleHistory: vi.fn(),
    historyCount: 10,
    showDensity: false,
    onToggleDensity: vi.fn(),
    densityMetric: "positions" as const,
    onDensityMetricChange: vi.fn(),
    densityAltitudeMin: 0,
    densityAltitudeMax: 50000,
    onDensityAltitudeChange: vi.fn(),
    densityTooltipMode: "compact" as const,
    onDensityTooltipModeChange: vi.fn(),
    liveColorMode: "track" as const,
    onLiveColorModeChange: vi.fn(),
    historyColorMode: "track" as const,
    onHistoryColorModeChange: vi.fn(),
    importedCount: 0,
    showImported: false,
    onToggleImported: vi.fn(),
    onClearImported: vi.fn(),
    includeImportedInDensity: false,
    onToggleIncludeImportedInDensity: vi.fn(),
    includeOpenSkyInDensity: false,
    onToggleIncludeOpenSkyInDensity: vi.fn(),
    onImportTracks: vi.fn(),
    showReceiver: true,
    onToggleReceiver: vi.fn(),
    hasReceiverLocation: true,
    showPositions: true,
    onTogglePositions: vi.fn(),
    showLabels: false,
    onToggleLabels: vi.fn(),
    historySliderMin: 0,
    historySliderMax: 24,
    historySliderRange: 24,
    onHistoryTimeChange: vi.fn(),
    showEvents: false,
    onToggleEvents: vi.fn(),
    eventsCount: 0,
    eventFilterMode: "all" as const,
    onEventFilterModeChange: vi.fn(),
    eventUpcomingDays: 7,
    onEventUpcomingDaysChange: vi.fn(),
    eventTimeRangeStart: Date.now(),
    eventTimeRangeEnd: Date.now() + 86400000,
    onEventTimeRangeChange: vi.fn(),
    ...overrides,
  };
  return { ...render(<FiltersPanel {...defaultProps} />), props: defaultProps };
}

describe("FiltersPanel", () => {
  describe("Show track labels", () => {
    it("renders unchecked when labels are hidden", () => {
      renderFilters({ showLabels: false });
      expect(screen.getByRole("checkbox", { name: /show track labels/i })).not.toBeChecked();
    });

    it("renders checked when labels are shown", () => {
      renderFilters({ showLabels: true });
      expect(screen.getByRole("checkbox", { name: /show track labels/i })).toBeChecked();
    });

    it("calls onToggleLabels when clicked", async () => {
      const user = userEvent.setup();
      const { props } = renderFilters();
      await user.click(screen.getByRole("checkbox", { name: /show track labels/i }));
      expect(props.onToggleLabels).toHaveBeenCalledOnce();
    });
  });

  describe("Show track positions", () => {
    it("renders checked when positions are shown", () => {
      renderFilters({ showPositions: true });
      expect(screen.getByRole("checkbox", { name: /show track positions/i })).toBeChecked();
    });

    it("renders unchecked when positions are hidden", () => {
      renderFilters({ showPositions: false });
      expect(screen.getByRole("checkbox", { name: /show track positions/i })).not.toBeChecked();
    });

    it("calls onTogglePositions when clicked", async () => {
      const user = userEvent.setup();
      const { props } = renderFilters();
      await user.click(screen.getByRole("checkbox", { name: /show track positions/i }));
      expect(props.onTogglePositions).toHaveBeenCalledOnce();
    });
  });

  it("renders with default filters", () => {
    renderFilters();
    expect(screen.getByPlaceholderText("Search... (comma-separated)")).toBeInTheDocument();
    expect(screen.getByText("Search & Filters")).toBeInTheDocument();
  });

  it("callsign input calls onChange", async () => {
    const user = userEvent.setup();
    const { props } = renderFilters();
    const input = screen.getByPlaceholderText("Search... (comma-separated)");
    await user.type(input, "A");
    expect(props.onChange).toHaveBeenCalled();
    // Check that the last call includes the typed character
    const lastCall = props.onChange.mock.calls[props.onChange.mock.calls.length - 1][0];
    expect(lastCall.callsign).toContain("A");
  });

  it("altitude filter renders dual-handle slider with formatted label", () => {
    renderFilters();
    // RangeSlider renders "0 ft – 50,000 ft" (em dash), not the old "Altitude: 0 - 50,000 ft"
    expect(screen.getByText("0 ft – 50,000 ft")).toBeInTheDocument();
  });

  it("speed filter renders dual-handle slider with formatted label", () => {
    renderFilters();
    // RangeSlider renders "0 kts – 600 kts" (em dash)
    expect(screen.getByText("0 kts – 600 kts")).toBeInTheDocument();
  });

  it("displays shown / total aircraft when the total is given", () => {
    renderFilters({ trackCount: 12, totalCount: 40 });
    expect(screen.getByTestId("filters-track-ratio")).toHaveTextContent("Showing 12/40 aircraft");
  });

  it("displays track count", () => {
    renderFilters({ trackCount: 42 });
    expect(screen.getByText("42")).toBeInTheDocument();
    expect(screen.getByText("42").parentElement).toHaveTextContent(/Tracking:\s*42\s*aircraft/);
  });

  it("density toggle calls handler", async () => {
    const user = userEvent.setup();
    const onToggleDensity = vi.fn();
    renderFilters({ onToggleDensity });
    const checkbox = screen.getByText("H3 density heatmap").closest("label")!.querySelector("input")!;
    await user.click(checkbox);
    expect(onToggleDensity).toHaveBeenCalledTimes(1);
  });

  it("density metric radio buttons include min/max altitude options", () => {
    renderFilters({ showDensity: true });
    expect(screen.getByText("Min altitude")).toBeInTheDocument();
    expect(screen.getByText("Max altitude")).toBeInTheDocument();
  });

  it("selecting min altitude metric calls handler", async () => {
    const user = userEvent.setup();
    const onDensityMetricChange = vi.fn();
    renderFilters({ showDensity: true, onDensityMetricChange });
    const radio = screen.getByText("Min altitude").closest("label")!.querySelector("input")!;
    await user.click(radio);
    expect(onDensityMetricChange).toHaveBeenCalledWith("altitude_min");
  });

  it("selecting max altitude metric calls handler", async () => {
    const user = userEvent.setup();
    const onDensityMetricChange = vi.fn();
    renderFilters({ showDensity: true, onDensityMetricChange });
    const radio = screen.getByText("Max altitude").closest("label")!.querySelector("input")!;
    await user.click(radio);
    expect(onDensityMetricChange).toHaveBeenCalledWith("altitude_max");
  });

  it("renders color coding section with live and history selects", () => {
    renderFilters();
    expect(screen.getByText("Color coding")).toBeInTheDocument();
    expect(screen.getByLabelText("Live tracks")).toBeInTheDocument();
    expect(screen.getByLabelText("History tracks")).toBeInTheDocument();
  });

  it("live color mode select calls handler on change", async () => {
    const user = userEvent.setup();
    const onLiveColorModeChange = vi.fn();
    renderFilters({ onLiveColorModeChange });
    const select = screen.getByLabelText("Live tracks");
    await user.selectOptions(select, "plot");
    expect(onLiveColorModeChange).toHaveBeenCalledWith("plot");
  });

  it("history color mode select calls handler on change", async () => {
    const user = userEvent.setup();
    const onHistoryColorModeChange = vi.fn();
    renderFilters({ onHistoryColorModeChange });
    const select = screen.getByLabelText("History tracks");
    await user.selectOptions(select, "plot");
    expect(onHistoryColorModeChange).toHaveBeenCalledWith("plot");
  });
});

describe("imported tracks section", () => {
  it("shows imported toggle when importedCount > 0", () => {
    renderFilters({ importedCount: 5, showImported: true });
    expect(screen.getByText(/Show imported/)).toBeInTheDocument();
    expect(screen.getByText("(5)")).toBeInTheDocument();
  });

  it("hides imported section when importedCount is 0", () => {
    renderFilters({ importedCount: 0 });
    expect(screen.queryByText(/Show imported/)).not.toBeInTheDocument();
  });

  it("calls onClearImported when clear button clicked", async () => {
    const user = userEvent.setup();
    const onClearImported = vi.fn();
    renderFilters({ importedCount: 3, showImported: true, onClearImported });
    await user.click(screen.getByText("Clear"));
    expect(onClearImported).toHaveBeenCalledOnce();
  });

  it("calls onToggleImported when checkbox toggled", async () => {
    const user = userEvent.setup();
    const onToggleImported = vi.fn();
    renderFilters({ importedCount: 2, showImported: false, onToggleImported });
    const checkbox = screen.getByText(/Show imported/).closest("label")!.querySelector("input")!;
    await user.click(checkbox);
    expect(onToggleImported).toHaveBeenCalledOnce();
  });
});

describe("include imported in filters (callsign/hex)", () => {
  it("hides 'Include Imported in filters' checkbox when no imported tracks", () => {
    renderFilters({ importedCount: 0 });
    expect(screen.queryByText(/Include Imported in filters/)).not.toBeInTheDocument();
  });

  it("shows 'Include Imported in filters' checkbox when imported tracks exist", () => {
    renderFilters({ importedCount: 3 });
    expect(screen.getByText(/Include Imported in filters/)).toBeInTheDocument();
  });

  it("checkbox is unchecked by default (includeImportedInFilter: false)", () => {
    renderFilters({ importedCount: 3, filters: { ...DEFAULT_FILTERS, includeImportedInFilter: false } });
    const label = screen.getByText(/Include Imported in filters/).closest("label")!;
    const checkbox = label.querySelector("input")!;
    expect(checkbox).not.toBeChecked();
  });

  it("checkbox is checked when includeImportedInFilter is true", () => {
    renderFilters({ importedCount: 3, filters: { ...DEFAULT_FILTERS, includeImportedInFilter: true } });
    const label = screen.getByText(/Include Imported in filters/).closest("label")!;
    const checkbox = label.querySelector("input")!;
    expect(checkbox).toBeChecked();
  });

  it("clicking checkbox calls onChange with includeImportedInFilter toggled to true", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderFilters({
      importedCount: 3,
      filters: { ...DEFAULT_FILTERS, includeImportedInFilter: false },
      onChange,
    });
    const label = screen.getByText(/Include Imported in filters/).closest("label")!;
    await user.click(label.querySelector("input")!);
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ includeImportedInFilter: true }),
    );
  });
});

describe("include imported in density", () => {
  it("shows checkbox when density is ON and imported tracks exist", () => {
    renderFilters({
      showDensity: true,
      importedCount: 5,
      includeImportedInDensity: false,
      onToggleIncludeImportedInDensity: vi.fn(),
    });
    expect(screen.getByText(/Include imported/)).toBeInTheDocument();
  });

  it("hides checkbox when density is OFF", () => {
    renderFilters({
      showDensity: false,
      importedCount: 5,
      includeImportedInDensity: false,
      onToggleIncludeImportedInDensity: vi.fn(),
    });
    expect(screen.queryByText(/Include imported/)).not.toBeInTheDocument();
  });

  it("hides checkbox when no imported tracks", () => {
    renderFilters({
      showDensity: true,
      importedCount: 0,
      includeImportedInDensity: false,
      onToggleIncludeImportedInDensity: vi.fn(),
    });
    expect(screen.queryByText(/Include imported/)).not.toBeInTheDocument();
  });

  it("calls toggle handler when checkbox clicked", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    renderFilters({
      showDensity: true,
      importedCount: 3,
      includeImportedInDensity: false,
      onToggleIncludeImportedInDensity: onToggle,
    });
    const checkbox = screen.getByText(/Include imported/).closest("label")!.querySelector("input")!;
    await user.click(checkbox);
    expect(onToggle).toHaveBeenCalledOnce();
  });
});

describe("include OpenSky in density", () => {
  it("shows an unchecked checkbox when density is ON, even with no imported tracks", () => {
    renderFilters({ showDensity: true, importedCount: 0 });
    const checkbox = screen.getByText(/Include OpenSky/).closest("label")!.querySelector("input")!;
    expect(checkbox).not.toBeChecked();
  });

  it("hides the checkbox when density is OFF", () => {
    renderFilters({ showDensity: false });
    expect(screen.queryByText(/Include OpenSky/)).not.toBeInTheDocument();
  });

  it("calls the toggle handler when clicked", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    renderFilters({ showDensity: true, onToggleIncludeOpenSkyInDensity: onToggle });
    await user.click(screen.getByText(/Include OpenSky/).closest("label")!.querySelector("input")!);
    expect(onToggle).toHaveBeenCalledOnce();
  });
});

describe("H3 cell size per zoom", () => {
  const editorProps = {
    densityResolutions: DEFAULT_RESOLUTION_TABLE,
    densityResolutionZoom: 9,
    onDensityResolutionChange: vi.fn(),
    onDensityResolutionReset: vi.fn(),
  };

  it("shows the editor while density is on", () => {
    renderFilters({ showDensity: true, ...editorProps });
    expect(screen.getByText(/Cell size per zoom/)).toBeInTheDocument();
    expect(screen.getByLabelText("H3 resolution at zoom 9").closest("[aria-current]")).not.toBeNull();
  });

  it("hides it while density is off", () => {
    renderFilters({ showDensity: false, ...editorProps });
    expect(screen.queryByText(/Cell size per zoom/)).not.toBeInTheDocument();
  });

  it("hides it without a handler", () => {
    renderFilters({ showDensity: true });
    expect(screen.queryByText(/Cell size per zoom/)).not.toBeInTheDocument();
  });
});

describe("history time range slider", () => {
  it("shows time slider even when showHistory is false, so the window can be set beforehand", () => {
    renderFilters({ showHistory: false, historySliderRange: 24, historySliderMin: 6, historySliderMax: 18 });
    expect(screen.getByText("18h ago – 6h ago")).toBeInTheDocument();
  });

  it("shows time slider when showHistory is true", () => {
    renderFilters({ showHistory: true, historySliderRange: 24, historySliderMin: 0, historySliderMax: 24 });
    // At full range (0, 24) the label is "24h ago – now"
    expect(screen.getByText("24h ago – now")).toBeInTheDocument();
  });

  it("shows correct label for narrowed range", () => {
    // sliderMin=6, sliderMax=18 → "18h ago – 6h ago"
    renderFilters({ showHistory: true, historySliderRange: 24, historySliderMin: 6, historySliderMax: 18 });
    expect(screen.getByText("18h ago – 6h ago")).toBeInTheDocument();
  });

  it("counts history tracks in the selected window against the total", () => {
    renderFilters({ historyCount: 120, historyWindowCount: 45, historySliderMin: 6, historySliderMax: 18 });
    expect(screen.getByText("(45/120 past)")).toBeInTheDocument();
  });

  it("counts the window even when history is not shown", () => {
    renderFilters({ showHistory: false, historyCount: 120, historyWindowCount: 45 });
    expect(screen.getByText("(45/120 past)")).toBeInTheDocument();
  });

  it("falls back to the total when no window count is given", () => {
    renderFilters({ historyCount: 10 });
    expect(screen.getByText("(10/10 past)")).toBeInTheDocument();
  });

  it("hides slider when historySliderRange is 0", () => {
    renderFilters({ showHistory: true, historySliderRange: 0 });
    expect(screen.queryByText("now")).not.toBeInTheDocument();
  });
});

describe("density altitude range", () => {
  it("shows altitude range slider when density is ON", () => {
    renderFilters({ showDensity: true });
    // The density altitude slider shows "0 ft – 50,000 ft" label inside the density section
    // There are TWO altitude sliders: one in Search & Filters, one in Density Overlay
    const labels = screen.getAllByText("0 ft – 50,000 ft");
    expect(labels.length).toBe(2);
  });

  it("hides altitude range slider when density is OFF", () => {
    renderFilters({ showDensity: false });
    // Only one altitude slider (in Search & Filters)
    const labels = screen.getAllByText("0 ft – 50,000 ft");
    expect(labels.length).toBe(1);
  });

  it("shows custom range when min/max are non-default", () => {
    renderFilters({
      showDensity: true,
      densityAltitudeMin: 10000,
      densityAltitudeMax: 40000,
    });
    expect(screen.getByText("10,000 ft – 40,000 ft")).toBeInTheDocument();
  });
});

describe("events of interest toggle", () => {
  it("renders Show events toggle with count", () => {
    renderFilters({ showEvents: false, eventsCount: 5 });
    expect(screen.getByText(/Show events/)).toBeInTheDocument();
    expect(screen.getByText("(5)")).toBeInTheDocument();
  });

  it("calls onToggleEvents when checkbox clicked", async () => {
    const user = userEvent.setup();
    const onToggleEvents = vi.fn();
    renderFilters({ showEvents: false, onToggleEvents });
    const checkbox = screen.getByText(/Show events/).closest("label")!.querySelector("input")!;
    await user.click(checkbox);
    expect(onToggleEvents).toHaveBeenCalledOnce();
  });

  it("shows filter mode radios when showEvents is true", () => {
    renderFilters({ showEvents: true });
    expect(screen.getByText("All events")).toBeInTheDocument();
    expect(screen.getByText("Upcoming")).toBeInTheDocument();
    expect(screen.getByText("Time range")).toBeInTheDocument();
  });

  it("hides filter mode radios when showEvents is false", () => {
    renderFilters({ showEvents: false });
    expect(screen.queryByText("All events")).not.toBeInTheDocument();
    expect(screen.queryByText("Upcoming")).not.toBeInTheDocument();
  });

  it("calls onEventFilterModeChange when radio selected", async () => {
    const user = userEvent.setup();
    const onEventFilterModeChange = vi.fn();
    renderFilters({ showEvents: true, eventFilterMode: "all", onEventFilterModeChange });
    const radio = screen.getByText("Upcoming").closest("label")!.querySelector("input")!;
    await user.click(radio);
    expect(onEventFilterModeChange).toHaveBeenCalledWith("upcoming");
  });

  it("shows upcoming days input when mode is upcoming", () => {
    renderFilters({ showEvents: true, eventFilterMode: "upcoming", eventUpcomingDays: 7 });
    expect(screen.getByText("Next")).toBeInTheDocument();
    expect(screen.getByDisplayValue("7")).toBeInTheDocument();
    expect(screen.getByText("days")).toBeInTheDocument();
  });

  it("hides upcoming days input when mode is not upcoming", () => {
    renderFilters({ showEvents: true, eventFilterMode: "all" });
    expect(screen.queryByText("days")).not.toBeInTheDocument();
  });

  it("shows datetime inputs when mode is range", () => {
    renderFilters({ showEvents: true, eventFilterMode: "range" });
    const datetimeInputs = screen.getAllByDisplayValue(/.+/);
    const dtInputs = datetimeInputs.filter(el => el.getAttribute("type") === "datetime-local");
    expect(dtInputs.length).toBe(2);
  });

  it("hides datetime inputs when mode is not range", () => {
    renderFilters({ showEvents: true, eventFilterMode: "all" });
    const allInputs = document.querySelectorAll('input[type="datetime-local"]');
    expect(allInputs.length).toBe(0);
  });
  describe("track intensity", () => {
    const value = { ...DEFAULT_TRACK_INTENSITY, unselected: 0.3 };

    it("shows four sliders under Display Layers, as percentages", () => {
      renderFilters({ trackIntensity: { value, onChange: vi.fn() } });
      expect((screen.getByLabelText("Selected tracks intensity") as HTMLInputElement).value).toBe("100");
      expect((screen.getByLabelText("Not selected tracks intensity") as HTMLInputElement).value).toBe("30");
      expect((screen.getByLabelText("On focus tracks intensity") as HTMLInputElement).value).toBe("100");
      expect((screen.getByLabelText("Out of focus tracks intensity") as HTMLInputElement).value).toBe(
        String(Math.round(DEFAULT_TRACK_INTENSITY.unfocused * 100)),
      );
      expect(screen.getByLabelText("Not selected tracks intensity").closest("label")).toHaveTextContent("30%");
    });

    it("sits in its own fold under Display Layers, closed until opened", () => {
      renderFilters({ trackIntensity: { value, onChange: vi.fn() } });
      const fold = screen.getByLabelText("Selected tracks intensity").closest("details")!;
      expect(fold.querySelector(":scope > summary")).toHaveTextContent("Track intensity");
      expect(fold.open).toBe(false);
      expect(fold.parentElement!.closest("details")!.querySelector(":scope > summary")).toHaveTextContent("Display Layers");
    });

    it("reports the changed field alone, as a 0..1 value", () => {
      const onChange = vi.fn();
      renderFilters({ trackIntensity: { value, onChange } });
      fireEvent.change(screen.getByLabelText("Out of focus tracks intensity"), { target: { value: "12" } });
      expect(onChange).toHaveBeenCalledWith({ unfocused: 0.12 });
    });

    it("is absent without a handler", () => {
      renderFilters();
      expect(screen.queryByLabelText("Selected tracks intensity")).toBeNull();
    });
  });

  describe("density intensity", () => {
    it("shows the current intensity as a percentage", () => {
      renderFilters({ showDensity: true, densityIntensity: 2, onDensityIntensityChange: vi.fn() });
      const slider = screen.getByLabelText("H3 density intensity") as HTMLInputElement;
      expect(slider.value).toBe("200");
      expect(screen.getByText("200%")).toBeInTheDocument();
    });

    it("reports the new intensity as a factor", () => {
      const onDensityIntensityChange = vi.fn();
      renderFilters({ showDensity: true, densityIntensity: 1, onDensityIntensityChange });
      const slider = screen.getByLabelText("H3 density intensity");
      fireEvent.change(slider, { target: { value: "250" } });
      expect(onDensityIntensityChange).toHaveBeenCalledWith(2.5);
    });

    it("is hidden while the density layer is off", () => {
      renderFilters({ showDensity: false, densityIntensity: 1, onDensityIntensityChange: vi.fn() });
      expect(screen.queryByLabelText("H3 density intensity")).toBeNull();
    });
  });

  describe("density tooltip mode", () => {
    it("offers Off, Compact and Extended, in that order", () => {
      renderFilters({ showDensity: true });
      const radios = Array.from(
        document.querySelectorAll<HTMLInputElement>('input[name="density-tooltip-mode"]'),
      );
      expect(radios.map((r) => r.closest("label")?.textContent?.trim())).toEqual([
        "Off",
        "Compact",
        "Extended",
      ]);
    });

    it("selecting Tooltip Off reports the off mode", async () => {
      const user = userEvent.setup();
      const { props } = renderFilters({ showDensity: true });
      await user.click(screen.getByLabelText("Off"));
      expect(props.onDensityTooltipModeChange).toHaveBeenCalledWith("off");
    });

    it("checks the Tooltip Off radio when mode is off", () => {
      renderFilters({ showDensity: true, densityTooltipMode: "off" });
      expect(screen.getByLabelText("Off")).toBeChecked();
      expect(screen.getByLabelText("Compact")).not.toBeChecked();
    });
  });

  describe("callsign regex toggle", () => {
    it("is off by default", () => {
      renderFilters();
      expect(screen.getByRole("button", { name: /use regular expression/i })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
    });

    it("turns regex mode on, keeping the query", async () => {
      const user = userEvent.setup();
      const { props } = renderFilters({ filters: { ...DEFAULT_FILTERS, callsign: "^AFR" } });
      await user.click(screen.getByRole("button", { name: /use regular expression/i }));
      expect(props.onChange).toHaveBeenCalledWith({
        ...DEFAULT_FILTERS,
        callsign: "^AFR",
        callsignRegex: true,
      });
    });

    it("shows the regex placeholder in regex mode", () => {
      renderFilters({ filters: { ...DEFAULT_FILTERS, callsignRegex: true } });
      expect(screen.getByPlaceholderText(/regex/i)).toBeInTheDocument();
    });

    it("flags an invalid pattern without blocking input", () => {
      renderFilters({ filters: { ...DEFAULT_FILTERS, callsign: "AFR(", callsignRegex: true } });
      expect(screen.getByRole("textbox", { name: /callsign/i })).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByRole("alert")).toHaveTextContent(/invalid/i);
    });

    it("does not flag regex syntax in substring mode", () => {
      renderFilters({ filters: { ...DEFAULT_FILTERS, callsign: "AFR(" } });
      expect(screen.getByRole("textbox", { name: /callsign/i })).not.toHaveAttribute("aria-invalid", "true");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  describe("saved filters", () => {
    it("is absent without saved-filter props", () => {
      renderFilters();
      expect(screen.queryByRole("combobox", { name: /saved filters/i })).not.toBeInTheDocument();
    });

    it("renders the picker and applies a default filter through onChange", async () => {
      const user = userEvent.setup();
      const { props } = renderFilters({
        savedFilters: { list: allSavedFilters([]), onSave: vi.fn(), onDelete: vi.fn() },
      });
      await user.selectOptions(screen.getByRole("combobox", { name: /saved filters/i }), BUILTIN_FILTERS[1].id);
      expect(props.onChange).toHaveBeenCalledWith({
        ...DEFAULT_FILTERS,
        callsign: BUILTIN_FILTERS[1].pattern,
        callsignRegex: true,
        savedFilterId: null,
      });
    });
  });

  describe("with a combined filter selected", () => {
    const withCombo = { ...DEFAULT_FILTERS, savedFilterId: "builtin:military" };

    it("shows the combination instead of an empty query", () => {
      renderFilters({
        filters: withCombo,
        savedFilters: { list: allSavedFilters([]), onSave: vi.fn(), onDelete: vi.fn() },
      });
      expect(screen.getByRole("textbox", { name: /callsign/i })).toHaveAttribute(
        "placeholder",
        expect.stringMatching(/combined filter/i),
      );
    });

    it("typing replaces the combination with the query", async () => {
      const user = userEvent.setup();
      const { props } = renderFilters({ filters: withCombo });
      await user.type(screen.getByRole("textbox", { name: /callsign/i }), "A");
      expect(props.onChange).toHaveBeenCalledWith({ ...DEFAULT_FILTERS, callsign: "A", savedFilterId: null });
    });
  });

  describe("clear filters button", () => {
    it("is disabled when nothing is filtered", () => {
      renderFilters();
      expect(screen.getByRole("button", { name: /clear filters/i })).toBeDisabled();
    });

    it("resets query, combination and ranges, keeping regex mode and the imported option", async () => {
      const user = userEvent.setup();
      const { props } = renderFilters({
        filters: {
          ...DEFAULT_FILTERS,
          callsign: "",
          callsignRegex: true,
          savedFilterId: "builtin:military",
          altitudeMin: 5000,
          speedMax: 300,
          includeImportedInFilter: true,
        },
      });
      await user.click(screen.getByRole("button", { name: /clear filters/i }));
      expect(props.onChange).toHaveBeenCalledWith({
        ...DEFAULT_FILTERS,
        callsignRegex: true,
        savedFilterId: null,
        includeImportedInFilter: true,
      });
    });

    it("is enabled by a query alone", () => {
      renderFilters({ filters: { ...DEFAULT_FILTERS, callsign: "AFR" } });
      expect(screen.getByRole("button", { name: /clear filters/i })).toBeEnabled();
    });
  });
});

describe("OpenSky in track history", () => {
  it("is offered under Show history and reports its toggle", async () => {
    const onToggle = vi.fn();
    renderFilters({ includeOpenSkyHistory: false, onToggleIncludeOpenSkyHistory: onToggle });
    const box = screen.getByRole("checkbox", { name: /include opensky/i });
    expect(box).not.toBeChecked();
    await userEvent.setup().click(box);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("is absent without a handler", () => {
    renderFilters();
    expect(screen.queryByRole("checkbox", { name: /include opensky/i })).toBeNull();
  });
});

describe("source filter and OpenSky", () => {
  it("offers All / Receiver / OpenSky and reports the choice", async () => {
    const onChange = vi.fn();
    renderFilters({ onChange });
    const group = screen.getByRole("group", { name: /source/i });
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
    expect(group).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "OpenSky" }));
    expect(onChange).toHaveBeenCalledWith({ ...DEFAULT_FILTERS, source: "opensky" });
  });

  it("shows a legacy filter without a source as All", () => {
    const legacy = { ...DEFAULT_FILTERS };
    delete legacy.source;
    renderFilters({ filters: legacy });
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  });

  it("toggles applying the filters to OpenSky tracks", async () => {
    const onChange = vi.fn();
    renderFilters({ onChange });
    const box = screen.getByRole("checkbox", { name: /apply filters to opensky/i });
    expect(box).toBeChecked();
    await userEvent.setup().click(box);
    expect(onChange).toHaveBeenCalledWith({ ...DEFAULT_FILTERS, includeOpenSkyInFilter: false });
  });
});
