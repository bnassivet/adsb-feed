import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { FiltersPanel } from "../Filters";
import type { WeatherControlsProps } from "../WeatherControls";
import { DEFAULT_FILTERS } from "@/lib/types";

// HistoryBrowser has its own tests; mock it here to avoid Tauri/DuckDB side effects
vi.mock("@/components/HistoryBrowser", () => ({
  HistoryBrowser: () => null,
}));

/** Every required FiltersPanel prop, and deliberately no `weather`. */
const baseProps = {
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
  showReceiver: true,
  onToggleReceiver: vi.fn(),
  showPositions: true,
  onTogglePositions: vi.fn(),
  showLabels: false,
  onToggleLabels: vi.fn(),
  hasReceiverLocation: true,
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
};

const weather: WeatherControlsProps = {
  show: false,
  onToggle: vi.fn(),
  level: 250,
  onLevelChange: vi.fn(),
  showBarbs: true,
  onToggleBarbs: vi.fn(),
  showParticles: false,
  onToggleParticles: vi.fn(),
  showField: false,
  onToggleField: vi.fn(),
  particlesOpacity: 1,
  onParticlesOpacityChange: vi.fn(),
  fieldOpacity: 0.55,
  onFieldOpacityChange: vi.fn(),
  levels: [850, 250],
  availability: "available",
  validTimeMs: 0,
  stale: false,
  nowMs: 0,
  attribution: "Weather data by Open-Meteo.com (CC BY 4.0)",
};

describe("FiltersPanel weather section", () => {
  it("shows the weather controls when weather props are given", () => {
    render(<FiltersPanel {...baseProps} weather={weather} />);

    expect(screen.getByText("Weather")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /winds aloft/i })).toBeInTheDocument();
  });

  it("has no weather section without them", () => {
    // `weather` is optional: every existing caller of FiltersPanel keeps working.
    render(<FiltersPanel {...baseProps} />);

    expect(screen.queryByText("Weather")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /winds aloft/i })).not.toBeInTheDocument();
  });
});

const airspaces = {
  show: false,
  onToggle: vi.fn(),
  count: 0,
  status: { cycles: [], expired: false, errors: [] },
  loading: false,
  error: null,
  onReload: vi.fn(),
  opacity: 0.6,
  onOpacityChange: vi.fn(),
  showHoverInfo: true,
  onToggleHoverInfo: vi.fn(),
  types: [],
  hiddenTypes: [],
  onHiddenTypesChange: vi.fn(),
};

describe("FiltersPanel airspace section", () => {

  it("shows the airspace controls when airspace props are given", () => {
    render(<FiltersPanel {...baseProps} airspaces={airspaces} />);
    expect(screen.getByText("Airspaces")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /airspaces \(openaip\)/i })).toBeInTheDocument();
  });

  it("has no airspace section without them", () => {
    render(<FiltersPanel {...baseProps} />);
    expect(screen.queryByRole("checkbox", { name: /airspaces \(openaip\)/i })).not.toBeInTheDocument();
  });
});

const metar = {
  show: false, onToggle: vi.fn(), count: 0, fetchedAtMs: null, nowMs: 0, stale: false, loading: false,
  error: null, onReload: vi.fn(), opacity: 0.8, onOpacityChange: vi.fn(), showHoverInfo: true,
  onToggleHoverInfo: vi.fn(), categories: [], hiddenCategories: [], onHiddenCategoriesChange: vi.fn(),
  transitionAltitudeFt: 5000, onTransitionAltitudeChange: vi.fn(),
};

describe("FiltersPanel METAR section", () => {

  it("shows the METAR controls when METAR props are given", () => {
    render(<FiltersPanel {...baseProps} metar={metar} />);
    expect(screen.getByText("METAR")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /metar stations/i })).toBeInTheDocument();
  });

  it("has no METAR section without them", () => {
    render(<FiltersPanel {...baseProps} />);
    expect(screen.queryByRole("checkbox", { name: /metar stations/i })).not.toBeInTheDocument();
  });
});

const radar = {
  show: false, onToggle: vi.fn(), validTimeMs: null, nowMs: 0, stale: false, loading: false, error: null,
  onReload: vi.fn(), opacity: 0.7, onOpacityChange: vi.fn(), scale: [],
  animate: false, onToggleAnimate: vi.fn(), frame: null, frameCount: 0,
};

describe("FiltersPanel radar section", () => {
  it("shows the radar controls when radar props are given", () => {
    render(<FiltersPanel {...baseProps} radar={radar} />);
    expect(screen.getByRole("checkbox", { name: /rain radar/i })).toBeInTheDocument();
  });
  it("has no radar section without them", () => {
    render(<FiltersPanel {...baseProps} />);
    expect(screen.queryByRole("checkbox", { name: /rain radar/i })).not.toBeInTheDocument();
  });
});

const sea = {
  seamarks: false, onToggleSeamarks: vi.fn(), seamarkOpacity: 0.9, onSeamarkOpacityChange: vi.fn(),
  depthColours: false, onToggleDepthColours: vi.fn(), depthContours: false, onToggleDepthContours: vi.fn(),
  depthOpacity: 0.35, onDepthOpacityChange: vi.fn(),
  seamarkHoverInfo: true, onToggleSeamarkHoverInfo: vi.fn(),
  seamarkDetails: { loading: false, count: 0, error: null, zoomedOut: true },
};

describe("FiltersPanel sea section", () => {
  it("shows the sea controls when sea props are given", () => {
    render(<FiltersPanel {...baseProps} sea={sea} />);
    expect(screen.getByRole("checkbox", { name: /seamarks/i })).toBeInTheDocument();
  });
  it("has no sea section without them", () => {
    render(<FiltersPanel {...baseProps} />);
    expect(screen.queryByRole("checkbox", { name: /seamarks/i })).toBeNull();
  });
});

const relief = { show: false, onToggle: vi.fn(), opacity: 0.6, onOpacityChange: vi.fn() };
const buildings = { show: false, onToggle: vi.fn(), opacity: 0.8, onOpacityChange: vi.fn() };

describe("FiltersPanel buildings section", () => {
  it("shows the buildings switch when buildings props are given", () => {
    render(<FiltersPanel {...baseProps} buildings={buildings} />);
    expect(screen.getByRole("checkbox", { name: /buildings/i })).toBeInTheDocument();
  });
  it("has no buildings section without them", () => {
    render(<FiltersPanel {...baseProps} />);
    expect(screen.queryByRole("checkbox", { name: /buildings/i })).toBeNull();
  });
});

describe("FiltersPanel relief section", () => {
  it("shows the relief switch when relief props are given", () => {
    render(<FiltersPanel {...baseProps} relief={relief} />);
    expect(screen.getByRole("checkbox", { name: /relief/i })).toBeInTheDocument();
  });
  it("has no relief section without them", () => {
    render(<FiltersPanel {...baseProps} />);
    expect(screen.queryByRole("checkbox", { name: /relief/i })).toBeNull();
  });
});

describe("FiltersPanel map layers", () => {
  it("groups weather and every map layer under Map Layers, in order", () => {
    render(<FiltersPanel {...baseProps} weather={weather} airspaces={airspaces} metar={metar} radar={radar} sea={sea} relief={relief} buildings={buildings} />);
    const parent = screen.getByText("Map Layers").closest("details")!;
    const nested = [...parent.querySelectorAll("details > summary")].map((s) => s.textContent?.replace("▶", "").trim());
    expect(nested).toEqual(["Map Layers", "Weather", "Rain radar", "METAR", "Airspaces", "Sea", "Relief", "Buildings", "3D view"]);
  });

  it("holds only the 3D view with no layer at all", () => {
    render(<FiltersPanel {...baseProps} />);
    const parent = screen.getByText("Map Layers").closest("details")!;
    const nested = [...parent.querySelectorAll("details > summary")].map((s) => s.textContent?.replace("▶", "").trim());
    expect(nested).toEqual(["Map Layers", "3D view"]);
  });

  it("holds a single layer when only one is given", () => {
    render(<FiltersPanel {...baseProps} relief={relief} />);
    const parent = screen.getByText("Map Layers").closest("details")!;
    expect(parent).toContainElement(screen.getByRole("checkbox", { name: /relief/i }));
  });
});


describe("FiltersPanel OpenSky Gap Filler", () => {
  const openSky = {
    show: false,
    onToggle: vi.fn(),
    mode: "gaps" as const,
    onModeChange: vi.fn(),
    areas: [],
    onDrawArea: vi.fn(),
    onRemoveArea: vi.fn(),
    watched: [],
    shownCount: 0,
    service: { status: null, availability: null },
    pendingEnabled: null,
    serviceError: null,
    watchError: null,
    onServiceToggle: vi.fn(),
    nowMs: 0,
  };

  const topLevel = (container: HTMLElement) =>
    [...container.querySelectorAll(":scope > div > details > summary")].map((s) => s.textContent?.replace("▶", "").trim());

  it("is a top-level section between Display Layers and Map Layers", () => {
    const { container } = render(<FiltersPanel {...baseProps} openSky={openSky} relief={relief} />);
    const titles = topLevel(container);
    const i = titles.indexOf("OpenSky Gap Filler");
    expect(i).toBeGreaterThan(-1);
    expect(titles[i - 1]).toBe("Display Layers");
    expect(titles[i + 1]).toBe("Map Layers");
  });

  it("is no longer nested under Map Layers", () => {
    render(<FiltersPanel {...baseProps} openSky={openSky} relief={relief} />);
    const parent = screen.getByText("Map Layers").closest("details")!;
    const nested = [...parent.querySelectorAll("details > summary")].map((s) => s.textContent?.replace("▶", "").trim());
    expect(nested).not.toContain("OpenSky");
  });

  it("adds nothing to Map Layers", () => {
    render(<FiltersPanel {...baseProps} openSky={openSky} />);
    expect(screen.getByText("OpenSky Gap Filler")).toBeInTheDocument();
    const parent = screen.getByText("Map Layers").closest("details")!;
    const nested = [...parent.querySelectorAll("details > summary")].map((s) => s.textContent?.replace("▶", "").trim());
    expect(nested).toEqual(["Map Layers", "3D view"]);
  });

  it("is absent without OpenSky", () => {
    render(<FiltersPanel {...baseProps} />);
    expect(screen.queryByText("OpenSky Gap Filler")).toBeNull();
  });
});

describe("FiltersPanel 3D view section", () => {
  it("offers the altitude exaggeration, since the map can be tilted", () => {
    render(<FiltersPanel {...baseProps} />);
    expect(screen.getByText("3D view")).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: /altitude exaggeration/i })).toBeInTheDocument();
  });
});
