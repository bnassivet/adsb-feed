import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { useCopilotTools, type DisplayToolsConfig } from "../useCopilotTools";
import type { WeatherSnapshot } from "@/lib/weather";
import { allSavedFilters } from "@/lib/saved-filters";

// Capture all tool registrations from useFrontendTool calls
const registeredTools = new Map<
  string,
  { handler: (...args: unknown[]) => unknown; parameters?: unknown; description?: string }
>();

// Mirror production v2 semantics: useFrontendTool registers via useEffect with
// deps [name, available, copilotkit, ...extraDeps]. Calling the hook multiple
// times with the same name (e.g. on every render) does NOT replace the handler
// — the first registration wins. Tests that rely on "latest handler wins" are
// lying about production behavior and will hide stale-closure bugs.
// Render-only registrations (useRenderTool): the agent's own tool calls, which
// are streamed to the chat for display and never executed here.
const registeredRenderers = new Map<string, (props: Record<string, unknown>) => unknown>();

vi.mock("@copilotkit/react-core/v2", () => ({
  useRenderTool: (opts: { name: string; render: (props: Record<string, unknown>) => unknown }) => {
    if (!registeredRenderers.has(opts.name)) registeredRenderers.set(opts.name, opts.render);
  },
  useFrontendTool: (opts: {
    name: string;
    handler: (...args: unknown[]) => unknown;
    parameters?: unknown;
    description?: string;
  }) => {
    if (registeredTools.has(opts.name)) return;
    registeredTools.set(opts.name, {
      handler: opts.handler,
      parameters: opts.parameters,
      description: opts.description,
    });
  },
}));

vi.mock("@/lib/commands", () => ({
  getStorageStats: vi.fn(),
  getAircraftSummary: vi.fn(),
  getFlightSummary: vi.fn(),
  getStatus: vi.fn(),
  getMetrics: vi.fn(),
  getTrajectory: vi.fn(),
  startFeed: vi.fn(),
  stopFeed: vi.fn(),
  getEventsOfInterest: vi.fn().mockResolvedValue([
    { id: "e1", title: "Test Event", category: "test", timestamp_ms: 1000 },
  ]),
  createEventOfInterest: vi.fn().mockResolvedValue({
    id: "e2", title: "New Event", category: null, timestamp_ms: 2000,
  }),
}));

function makeConfig(overrides: Partial<DisplayToolsConfig> = {}): DisplayToolsConfig {
  return {
    connectionStatus: "connected",
    mapTheme: "dark",
    sidebarOpen: true,
    activeMode: "live",
    showHistory: false,
    showDensity: false,
    showSimulation: false,
    showImported: true,
    receiverLocation: { lat: 45.5, lng: -73.6 },
    agentTrajectories: [],
    showReceiver: true,
    showPositions: true,
    showLabels: false,
    showRangeLines: false,
    showEvents: true,
    liveColorMode: "track",
    historyColorMode: "track",
    densityMetric: "positions",
    densityTooltipMode: "compact",
    densityAltitudeMin: 0,
    densityAltitudeMax: 50000,
    eventFilterMode: "all",
    eventUpcomingDays: 7,
    eventTimeRangeStart: 1000,
    eventTimeRangeEnd: 2000,
    trackHistoryHours: 24,
    historySliderMin: 0,
    historySliderMax: 24,
    setHistoryTimeRange: vi.fn(),
    setMapTheme: vi.fn(),
    setSidebarOpen: vi.fn(),
    setActiveMode: vi.fn(),
    setShowHistory: vi.fn(),
    setShowDensity: vi.fn(),
    setShowSimulation: vi.fn(),
    setShowImported: vi.fn(),
    setAgentTrajectories: vi.fn(),
    setShowReceiver: vi.fn(),
    setShowPositions: vi.fn(),
    setShowLabels: vi.fn(),
    setShowRangeLines: vi.fn(),
    setShowEvents: vi.fn(),
    setLiveColorMode: vi.fn(),
    setHistoryColorMode: vi.fn(),
    setDensityMetric: vi.fn(),
    setDensityTooltipMode: vi.fn(),
    setDensityAltitudeMin: vi.fn(),
    setDensityAltitudeMax: vi.fn(),
    setEventFilterMode: vi.fn(),
    setEventUpcomingDays: vi.fn(),
    setEventTimeRangeStart: vi.fn(),
    setEventTimeRangeEnd: vi.fn(),
    // Track navigation config
    tracks: [
      { hex_ident: "A1B2C3", callsign: "UAL123", latitude: 48.8, longitude: 2.3, altitude: 35000, ground_speed: 450, track: 90, vertical_rate: 500, squawk: "1200", is_on_ground: false, timestamp: "2024-01-01T00:00:00Z", positions: [[48.8, 2.3, 35000]], first_seen: 1000, last_seen: 3000, message_count: 10 },
      { hex_ident: "D4E5F6", callsign: "BAW456", latitude: 51.5, longitude: -0.1, altitude: 28000, ground_speed: 380, track: 180, vertical_rate: null, squawk: "7700", is_on_ground: false, timestamp: "2024-01-01T00:00:00Z", positions: [[51.5, -0.1, 28000]], first_seen: 1000, last_seen: 2000, message_count: 5 },
      { hex_ident: "G7H8I9", callsign: "RYR789", latitude: 40.6, longitude: -73.8, altitude: 0, ground_speed: 15, track: 350, vertical_rate: null, squawk: "1200", is_on_ground: true, timestamp: "2024-01-01T00:00:00Z", positions: [], first_seen: 500, last_seen: 2500, message_count: 20 },
    ],
    setSelectedHexIdents: vi.fn(),
    setLastSelectedHexIdent: vi.fn(),
    setActiveFilters: vi.fn(),
    activeFilters: { callsign: "", callsignRegex: false, altitudeMin: 0, altitudeMax: 50000, speedMin: 0, speedMax: 600, includeImportedInFilter: false },
    flyTo: vi.fn(),
    savedFilters: allSavedFilters([
      { id: "u1", name: "Majors", pattern: "^(UAL|BAW)\\d+$", description: "United + BA" },
      { id: "u2", name: "Not majors", combine: { op: "or", terms: [{ ref: "u1", not: true }] } },
    ]),
    ...overrides,
  };
}

function getHandler(name: string): (...args: unknown[]) => unknown {
  const tool = registeredTools.get(name);
  if (!tool) throw new Error(`Tool "${name}" not registered`);
  return tool.handler;
}

describe("useCopilotTools — display control tools", () => {
  let config: DisplayToolsConfig;

  beforeEach(() => {
    registeredTools.clear();
    config = makeConfig();
    renderHook(() => useCopilotTools(config));
  });

  it("registers all 32 client tools", () => {
    // 21 display/query tools + 9 simulation-scenario tools + 2 weather tools.
    // The 7 backend tools the app used to declare now live in the agent
    // (server_tools.py) — see "backend tools are the agent's, not the app's".
    expect(registeredTools.size).toBe(33);
  });

  describe("weather tools", () => {
    const HOUR = 3_600_000;
    const VIEW_MS = Date.now() - 48 * HOUR;

    /** A 2x2 grid bracketing the receiver at 45.5, -73.6. */
    function snapshot(validTimeMs: number): WeatherSnapshot {
      return {
        version: 1,
        source: "open-meteo",
        attribution: "Weather data by Open-Meteo.com (CC BY 4.0)",
        model: "best_match",
        fetched_at_ms: validTimeMs,
        valid_time_ms: validTimeMs,
        grid: { lat0: 45, lon0: -74, dlat: 1, dlon: 1, nlat: 2, nlon: 2 },
        surface: {
          wind_dir_deg: [270, 270, 270, 270],
          wind_speed_kt: [10, 10, 10, 10],
          mslp_hpa: [1013, 1013, 1013, 1013],
        },
        levels: {
          "250": { wind_dir_deg: [250, 250, 250, 250], wind_speed_kt: [100, 100, 100, 100] },
        },
      };
    }

    function weather(overrides: Record<string, unknown> = {}) {
      return {
        snapshot: snapshot(VIEW_MS - 20 * 60_000),
        availability: "available",
        show: true,
        level: 250,
        showBarbs: true,
        showParticles: false,
        setShowWeather: vi.fn(),
        setWeatherLevel: vi.fn(),
        setShowWeatherBarbs: vi.fn(),
        setShowWeatherParticles: vi.fn(),
        ...overrides,
      } as unknown as DisplayToolsConfig["weather"];
    }

    /** Re-registers the tools against a config carrying weather. */
    function render(weatherConfig: DisplayToolsConfig["weather"]) {
      registeredTools.clear();
      renderHook(() => useCopilotTools(makeConfig({ weather: weatherConfig })));
    }

    async function call(name: string, args: unknown = {}) {
      return JSON.parse((await getHandler(name)(args)) as string);
    }

    it("reads the wind from the snapshot the map is drawing", async () => {
      // The invariant: the agent sees what the map shows. Leaving it live-only
      // reproduces the bug in prose, which is worse -- text carries no visual
      // cue that it is the wrong day.
      render(weather({ isLive: false, viewTimeMs: VIEW_MS }));

      const result = await call("getWindAloft");

      expect(result.speedKt).toBe(100);
      expect(result.fromDeg).toBe(250);
    });

    it("measures the recorded hour against the time on screen", async () => {
      // windReport reports validity and staleness against the wall clock, so a
      // perfectly good recorded hour would be handed to the agent as "valid 2 d
      // ago, stale: true".
      render(weather({ isLive: false, viewTimeMs: VIEW_MS }));

      const result = await call("getWindAloft");

      expect(result.validity).toMatch(/model hour 20 min earlier/);
      expect(result.stale).toBe(false);
    });

    it("says nothing was recorded rather than waiting for a snapshot", async () => {
      // "No weather snapshot has arrived yet" is a live sentence: it invites
      // the agent to wait for something that is never coming.
      render(weather({ snapshot: null, isLive: false, viewTimeMs: VIEW_MS }));

      const result = await call("getWindAloft");

      expect(result.error).toMatch(/recorded/i);
      expect(result.error).not.toMatch(/arrived yet/i);
    });

    it("works on a socket source while browsing recorded weather", async () => {
      // Recorded weather comes out of DuckDB, not MQTT.
      render(weather({ availability: "unsupported_source", isLive: false, viewTimeMs: VIEW_MS }));

      expect((await call("getWindAloft")).speedKt).toBe(100);
      expect(await call("setWeatherLayer", { enabled: true })).not.toHaveProperty("error");
    });

    it("still refuses on a socket source while live", async () => {
      // The live branch must not regress.
      render(weather({ availability: "unsupported_source" }));

      expect((await call("getWindAloft")).error).toMatch(/MQTT/);
      expect((await call("setWeatherLayer", { enabled: true })).error).toMatch(/MQTT/);
    });

    it("reads the live snapshot against the wall clock as before", async () => {
      render(weather({ snapshot: snapshot(Date.now() - 20 * 60_000) }));

      const result = await call("getWindAloft");

      expect(result.speedKt).toBe(100);
      expect(result.validity).toMatch(/valid 20 min ago/);
    });
  });

  describe("backend tools are the agent's, not the app's", () => {
    /* AG-UI: "RunAgentInput.tools is only for these client-provided tools. It
       is not intended to contain every tool available to the backend agent."
       These are defined, advertised (/info capabilities) and executed by the
       Python agent -- see adsb-agent/src/adsb_agent/server_tools.py, which
       this list mirrors. Registering one here would put a dead handler in the
       app and resend its schema on every chat turn. Their wording is pinned on
       the Python side (test_server_tools.py,
       test_simulation_tool_disambiguation.py). */
    const BACKEND_TOOLS = [
      "getStorageStats",
      "getAircraftSummary",
      "getFlightSummary",
      "getTrajectory",
      "getTimeDistribution",
      "getHourlyHeatmap",
      "getEventsOfInterest",
      "getCurrentDateTime",
      "generateSimulatedTrajectory",
    ];

    it.each(BACKEND_TOOLS)("does not register %s as a frontend tool", (name) => {
      expect(registeredTools.has(name)).toBe(false);
    });

    /* The agent streams its own calls (TOOL_CALL_* + TOOL_CALL_RESULT) to the
       chat. CopilotKit never executes a call that already has a result, so the
       app only draws them: a card for these five, a chip for any other call. */
    const CARDS: [string, string][] = [
      ["getStorageStats", "StorageStatsCard"],
      ["getAircraftSummary", "AircraftSummaryTable"],
      ["getFlightSummary", "FlightSummaryTable"],
      ["getTrajectory", "TrajectoryCard"],
      ["getEventsOfInterest", "EventsCard"],
    ];

    it.each(CARDS)("renders %s calls as %s", (name, component) => {
      const render = registeredRenderers.get(name);
      expect(render).toBeDefined();
      const el = render!({ name, status: "complete", result: "[]", parameters: {} }) as {
        type: { name: string };
        props: { status: string; result: string };
      };
      expect(el.type.name).toBe(component);
      expect(el.props).toMatchObject({ status: "complete", result: "[]" });
    });

    it("maps CopilotKit's statuses onto the cards'", () => {
      const render = registeredRenderers.get("getStorageStats")!;
      const status = (s: string) =>
        (render({ name: "getStorageStats", status: s, parameters: {} }) as {
          props: { status: string };
        }).props.status;
      expect(status("inProgress")).toBe("in_progress");
      expect(status("executing")).toBe("executing");
      expect(status("complete")).toBe("complete");
    });

    it("draws every other tool call as a chip", () => {
      const render = registeredRenderers.get("*");
      expect(render).toBeDefined();
      const el = render!({
        name: "getHourlyHeatmap",
        status: "complete",
        parameters: { startMs: 1 },
        result: "{}",
      }) as { type: { name: string }; props: Record<string, unknown> };
      expect(el.type.name).toBe("ToolCallChip");
      expect(el.props).toMatchObject({
        name: "getHourlyHeatmap",
        status: "complete",
        parameters: { startMs: 1 },
      });
      expect(el.props).not.toHaveProperty("result");
    });
  });

  describe("simulation agent tools", () => {
    it("keeps toggleDemoFlights from absorbing generation requests", () => {
      const desc = registeredTools.get("toggleDemoFlights")?.description ?? "";
      expect(desc.toLowerCase()).toContain("built-in");
      expect(desc.toLowerCase()).toContain("creates no aircraft");
      // The alternative must be named at the point of confusion.
      expect(desc).toContain("generateSimulatedTrajectory");
    });

    it("registers applySimulatedTrajectory to receive the payload", () => {
      expect(registeredTools.has("applySimulatedTrajectory")).toBe(true);
    });

    it("stores generated aircraft on the page", async () => {
      const aircraft = [
        { hex_ident: "SIM-A1", callsign: "HELI001", category: "helicopter", waypoints: [{ t_offset_s: 0 }] },
      ];
      await getHandler("applySimulatedTrajectory")({ aircraft, summary: "1 aircraft" });
      expect(config.setAgentTrajectories).toHaveBeenCalledWith(aircraft);
    });

    it("drops aircraft that carry no waypoints", async () => {
      await getHandler("applySimulatedTrajectory")({
        aircraft: [{ hex_ident: "SIM-EMPTY", callsign: "X", category: "ga", waypoints: [] }],
      });
      expect(config.setAgentTrajectories).toHaveBeenCalledWith([]);
    });

    it("does not touch the demo-flights layer toggle", async () => {
      /* Regression: enabling `showSimulation` here also launched all 20
         hardcoded demo flights alongside the requested aircraft. */
      await getHandler("applySimulatedTrajectory")({
        aircraft: [
          { hex_ident: "SIM-A1", callsign: "H", category: "helicopter", waypoints: [{ t_offset_s: 0 }] },
        ],
      });
      expect(config.setShowSimulation).not.toHaveBeenCalled();
    });

    it("handles a missing aircraft list without throwing", async () => {
      await getHandler("applySimulatedTrajectory")({});
      expect(config.setAgentTrajectories).toHaveBeenCalledWith([]);
    });
  });

  describe("count-question tool descriptions", () => {
    function descOf(name: string): string {
      const desc = registeredTools.get(name)?.description;
      if (!desc) throw new Error(`Tool "${name}" missing description`);
      return desc;
    }

    it("searchLiveFlights is labeled Live and advertises total for active-count questions", () => {
      const desc = descOf("searchLiveFlights");
      expect(desc).toMatch(/\bLive\b/);
      expect(desc).toMatch(/\btotal\b/);
      expect(desc.toLowerCase()).toContain("how many");
    });
  });

  describe("getConnectionStatus", () => {
    it("returns connection status and display state from config", async () => {
      const result = JSON.parse(await getHandler("getConnectionStatus")());
      expect(result.connectionStatus).toBe("connected");
      expect(result.activeMode).toBe("live");
      expect(result.mapTheme).toBe("dark");
      expect(result.sidebarOpen).toBe(true);
    });
  });

  describe("toggleSidebar", () => {
    it("toggles when no explicit value provided", async () => {
      const result = JSON.parse(await getHandler("toggleSidebar")({}));
      expect(result.sidebarOpen).toBe(false); // was true, toggled
      expect(config.setSidebarOpen).toHaveBeenCalledWith(false);
    });

    it("sets explicit value", async () => {
      const result = JSON.parse(await getHandler("toggleSidebar")({ open: true }));
      expect(result.sidebarOpen).toBe(true);
      expect(config.setSidebarOpen).toHaveBeenCalledWith(true);
    });
  });

  describe("setMapTheme", () => {
    it("sets theme to light", async () => {
      const result = JSON.parse(await getHandler("setMapTheme")({ theme: "light" }));
      expect(result.mapTheme).toBe("light");
      expect(config.setMapTheme).toHaveBeenCalledWith("light");
    });
  });

  describe("setActiveMode", () => {
    it("switches to analysis mode", async () => {
      const result = JSON.parse(await getHandler("setActiveMode")({ mode: "analysis" }));
      expect(result.activeMode).toBe("analysis");
      expect(config.setActiveMode).toHaveBeenCalledWith("analysis");
    });
  });

  describe("toggleDemoFlights", () => {
    it("toggles when no explicit value provided", async () => {
      const result = JSON.parse(await getHandler("toggleDemoFlights")({}));
      expect(result.demoFlights).toBe(true); // was false, toggled
      expect(config.setShowSimulation).toHaveBeenCalled();
    });

    it("sets explicit enable", async () => {
      const result = JSON.parse(await getHandler("toggleDemoFlights")({ enabled: true }));
      expect(result.demoFlights).toBe(true);
      expect(config.setShowSimulation).toHaveBeenCalled();
    });

    it("sets explicit disable", async () => {
      registeredTools.clear();
      config = makeConfig({ showSimulation: true });
      renderHook(() => useCopilotTools(config));
      const result = JSON.parse(await getHandler("toggleDemoFlights")({ enabled: false }));
      expect(result.demoFlights).toBe(false);
    });
  });

  describe("setLayerVisibility", () => {
    it("sends weather requests to setWeatherLayer, which owns that layer", () => {
      expect(registeredTools.get("setLayerVisibility")?.description).toMatch(/setWeatherLayer/);
    });

    it("sets only provided layers", async () => {
      const result = JSON.parse(
        await getHandler("setLayerVisibility")({ history: true, density: true })
      );
      expect(result.updated.history).toBe(true);
      expect(result.updated.density).toBe(true);
      expect(config.setShowHistory).toHaveBeenCalled();
      expect(config.setShowDensity).toHaveBeenCalled();
      // Others not called
      expect(config.setShowSimulation).not.toHaveBeenCalled();
      expect(config.setShowImported).not.toHaveBeenCalled();
    });

    it("toggles live track positions without touching other layers", async () => {
      const result = JSON.parse(
        await getHandler("setLayerVisibility")({ positions: false })
      );
      expect(result.updated).toEqual({ positions: false });
      expect(config.setShowPositions).toHaveBeenCalledOnce();
      const updater = vi.mocked(config.setShowPositions).mock.calls[0][0];
      expect(updater(true)).toBe(false);
      expect(config.setShowHistory).not.toHaveBeenCalled();
    });

    it("toggles live track labels without touching other layers", async () => {
      const result = JSON.parse(
        (await getHandler("setLayerVisibility")({ labels: true })) as string
      );
      expect(result.updated).toEqual({ labels: true });
      expect(config.setShowLabels).toHaveBeenCalledOnce();
      const updater = vi.mocked(config.setShowLabels).mock.calls[0][0];
      expect(updater(false)).toBe(true);
      expect(config.setShowPositions).not.toHaveBeenCalled();
    });

    it("toggles range lines without touching other layers", async () => {
      const result = JSON.parse(
        (await getHandler("setLayerVisibility")({ rangeLines: true })) as string
      );
      expect(result.updated).toEqual({ rangeLines: true });
      expect(config.setShowRangeLines).toHaveBeenCalledOnce();
      const updater = vi.mocked(config.setShowRangeLines).mock.calls[0][0];
      expect(updater(false)).toBe(true);
      expect(config.setShowLabels).not.toHaveBeenCalled();
    });

    it("describes range lines as receiver-to-selected-aircraft distance and bearing", () => {
      const tool = registeredTools.get("setLayerVisibility");
      expect(tool?.description).toMatch(/rangeLines/);
      const shape = (tool?.parameters as { shape: Record<string, { description?: string }> }).shape;
      expect(shape.rangeLines.description).toMatch(/receiver/i);
      expect(shape.rangeLines.description).toMatch(/selected aircraft/i);
    });

    it("describes labels as hex ident / callsign beside live aircraft", () => {
      const tool = registeredTools.get("setLayerVisibility");
      expect(tool?.description).toMatch(/labels/);
      const shape = (tool?.parameters as { shape: Record<string, { description?: string }> }).shape;
      expect(shape.labels.description).toMatch(/callsign/i);
      expect(shape.labels.description).toMatch(/live aircraft/i);
    });

    it("tells positions (live trails) apart from history in its schema", () => {
      const tool = registeredTools.get("setLayerVisibility");
      expect(tool?.description).toMatch(/positions/);
      const shape = (tool?.parameters as { shape: Record<string, { description?: string }> }).shape;
      expect(shape.positions.description).toMatch(/live aircraft/i);
      expect(shape.history.description).toMatch(/no longer live/i);
    });

    it("handles all layers at once", async () => {
      await getHandler("setLayerVisibility")({
        history: true, density: false, simulation: true,
        imported: false, receiver: true, events: false,
      });
      expect(config.setShowHistory).toHaveBeenCalled();
      expect(config.setShowDensity).toHaveBeenCalled();
      expect(config.setShowSimulation).toHaveBeenCalled();
      expect(config.setShowImported).toHaveBeenCalled();
      expect(config.setShowReceiver).toHaveBeenCalled();
      expect(config.setShowEvents).toHaveBeenCalled();
    });
  });

  describe("setHistoryWindow", () => {
    it("shows the last 4 hours of a 24 h history", async () => {
      const result = JSON.parse(
        (await getHandler("setHistoryWindow")({ depthHours: 4 })) as string,
      );
      expect(config.setHistoryTimeRange).toHaveBeenCalledWith(20, 24);
      expect(result).toMatchObject({ fromHoursAgo: 4, toHoursAgo: 0, retentionHours: 24, clamped: false });
    });

    it("accepts a window that ends in the past", async () => {
      await getHandler("setHistoryWindow")({ depthHours: 4, endHoursAgo: 2 });
      expect(config.setHistoryTimeRange).toHaveBeenCalledWith(18, 22);
    });

    it("turns the history layer on, since a window on a hidden layer shows nothing", async () => {
      const result = JSON.parse((await getHandler("setHistoryWindow")({ depthHours: 4 })) as string);
      expect(config.setShowHistory).toHaveBeenCalledOnce();
      expect(vi.mocked(config.setShowHistory).mock.calls[0][0](false)).toBe(true);
      expect(result.historyLayerShown).toBe(true);
    });

    it("clamps to retention and explains how to go deeper", async () => {
      registeredTools.clear();
      config = makeConfig({ trackHistoryHours: 2, historySliderMax: 2 });
      renderHook(() => useCopilotTools(config));
      const result = JSON.parse((await getHandler("setHistoryWindow")({ depthHours: 4 })) as string);
      expect(config.setHistoryTimeRange).toHaveBeenCalledWith(0, 2);
      expect(result).toMatchObject({ fromHoursAgo: 2, clamped: true, retentionHours: 2 });
      expect(result.note).toMatch(/Settings/);
    });

    it("rejects a non-positive depth without touching the slider", async () => {
      const result = JSON.parse((await getHandler("setHistoryWindow")({ depthHours: 0 })) as string);
      expect(result.error).toBeTruthy();
      expect(config.setHistoryTimeRange).not.toHaveBeenCalled();
    });

    it("reads the latest retention, not the value captured at registration", async () => {
      registeredTools.clear();
      let cfg = makeConfig();
      const { rerender } = renderHook(() => useCopilotTools(cfg));
      cfg = makeConfig({ trackHistoryHours: 48, historySliderMax: 48 });
      rerender();
      await getHandler("setHistoryWindow")({ depthHours: 4 });
      expect(cfg.setHistoryTimeRange).toHaveBeenCalledWith(44, 48);
    });

    it("is what setLayerVisibility points to for history depth", () => {
      expect(registeredTools.get("setLayerVisibility")?.description).toMatch(/setHistoryWindow/);
      expect(registeredTools.get("setHistoryWindow")?.description).toMatch(/hours/i);
    });
  });

  describe("setColorMode", () => {
    it("sets live color mode only", async () => {
      const result = JSON.parse(
        await getHandler("setColorMode")({ liveColorMode: "plot" })
      );
      expect(result.liveColorMode).toBe("plot");
      expect(result.historyColorMode).toBe("track"); // unchanged, from config
      expect(config.setLiveColorMode).toHaveBeenCalledWith("plot");
      expect(config.setHistoryColorMode).not.toHaveBeenCalled();
    });

    it("sets both color modes", async () => {
      await getHandler("setColorMode")({ liveColorMode: "plot", historyColorMode: "plot" });
      expect(config.setLiveColorMode).toHaveBeenCalledWith("plot");
      expect(config.setHistoryColorMode).toHaveBeenCalledWith("plot");
    });
  });

  describe("setDensityConfig", () => {
    it("sets metric only", async () => {
      const result = JSON.parse(
        await getHandler("setDensityConfig")({ metric: "aircraft" })
      );
      expect(result.metric).toBe("aircraft");
      expect(config.setDensityMetric).toHaveBeenCalledWith("aircraft");
      expect(config.setDensityAltitudeMin).not.toHaveBeenCalled();
    });

    it("sets altitude range", async () => {
      await getHandler("setDensityConfig")({ altitudeMin: 1000, altitudeMax: 30000 });
      expect(config.setDensityAltitudeMin).toHaveBeenCalledWith(1000);
      expect(config.setDensityAltitudeMax).toHaveBeenCalledWith(30000);
    });

    it("turns density tooltips off", async () => {
      const result = JSON.parse(
        await getHandler("setDensityConfig")({ tooltipMode: "off" })
      );
      expect(result.tooltipMode).toBe("off");
      expect(config.setDensityTooltipMode).toHaveBeenCalledWith("off");
    });

    it("accepts off in the tooltipMode schema", () => {
      const schema = registeredTools.get("setDensityConfig")!.parameters as {
        safeParse: (v: unknown) => { success: boolean };
      };
      expect(schema.safeParse({ tooltipMode: "off" }).success).toBe(true);
      expect(schema.safeParse({ tooltipMode: "bogus" }).success).toBe(false);
    });
  });

  describe("setEventFilter", () => {
    it("sets filter mode", async () => {
      const result = JSON.parse(
        await getHandler("setEventFilter")({ mode: "upcoming" })
      );
      expect(result.mode).toBe("upcoming");
      expect(config.setEventFilterMode).toHaveBeenCalledWith("upcoming");
    });

    it("sets upcoming days", async () => {
      await getHandler("setEventFilter")({ upcomingDays: 14 });
      expect(config.setEventUpcomingDays).toHaveBeenCalledWith(14);
    });

    it("sets time range", async () => {
      await getHandler("setEventFilter")({ timeRangeStartMs: 5000, timeRangeEndMs: 10000 });
      expect(config.setEventTimeRangeStart).toHaveBeenCalledWith(5000);
      expect(config.setEventTimeRangeEnd).toHaveBeenCalledWith(10000);
    });
  });

  describe("createEventOfInterest", () => {
    it("calls command with required params and returns event", async () => {
      const result = JSON.parse(
        await getHandler("createEventOfInterest")({
          title: "New Event",
          latitude: 48.8,
          longitude: 2.3,
        })
      );
      expect(result.id).toBe("e2");
      expect(result.title).toBe("New Event");
    });
  });

  describe("selectAircraft", () => {
    it("selects aircraft by hex ident", async () => {
      const result = JSON.parse(
        await getHandler("selectAircraft")({ hexIdent: "A1B2C3" })
      );
      expect(result.selected).toBe("A1B2C3");
      expect(config.setSelectedHexIdents).toHaveBeenCalled();
      expect(config.setLastSelectedHexIdent).toHaveBeenCalledWith("A1B2C3");
    });

    it("returns not found for unknown hex ident", async () => {
      const result = JSON.parse(
        await getHandler("selectAircraft")({ hexIdent: "ZZZZZZ" })
      );
      expect(result.error).toBeDefined();
      expect(config.setSelectedHexIdents).not.toHaveBeenCalled();
    });
  });

  describe("setFilters", () => {
    it("sets callsign filter", async () => {
      const result = JSON.parse(
        await getHandler("setFilters")({ callsign: "UAL" })
      );
      expect(result.callsign).toBe("UAL");
      expect(config.setActiveFilters).toHaveBeenCalled();
    });

    it("sets altitude range", async () => {
      const result = JSON.parse(
        await getHandler("setFilters")({ altitudeMin: 10000, altitudeMax: 40000 })
      );
      expect(result.altitudeMin).toBe(10000);
      expect(result.altitudeMax).toBe(40000);
    });

    it("preserves existing filters for unset fields", async () => {
      const result = JSON.parse(
        await getHandler("setFilters")({ callsign: "BAW" })
      );
      // Should carry forward the existing altitude values
      expect(result.altitudeMin).toBe(0);
      expect(result.altitudeMax).toBe(50000);
    });

    it("sets regex mode for the callsign filter", async () => {
      const result = JSON.parse(
        await getHandler("setFilters")({ callsign: "^AF", callsignRegex: true })
      );
      expect(result.callsign).toBe("^AF");
      expect(result.callsignRegex).toBe(true);
    });

    it("refuses an invalid callsign regex without changing filters", async () => {
      const result = JSON.parse(
        await getHandler("setFilters")({ callsign: "AF(", callsignRegex: true })
      );
      expect(result.error).toMatch(/invalid regular expression/i);
      expect(config.setActiveFilters).not.toHaveBeenCalled();
    });

    it("applies a saved filter by name (case-insensitive) in regex mode", async () => {
      const result = JSON.parse(await getHandler("setFilters")({ savedFilter: "majors", altitudeMin: 1000 }));
      expect(result.callsign).toBe("^(UAL|BAW)\\d+$");
      expect(result.callsignRegex).toBe(true);
      expect(result.altitudeMin).toBe(1000);
      expect(config.setActiveFilters).toHaveBeenCalledWith(result);
    });

    it("refuses an unknown saved filter and lists the available names", async () => {
      const result = JSON.parse(await getHandler("setFilters")({ savedFilter: "nope" }));
      expect(result.error).toMatch(/unknown saved filter/i);
      expect(result.available).toContain("Majors");
      expect(result.available).toContain("Military — callsigns (NATO/EU)");
      expect(config.setActiveFilters).not.toHaveBeenCalled();
    });

    it("refuses savedFilter together with callsign", async () => {
      const result = JSON.parse(await getHandler("setFilters")({ savedFilter: "Majors", callsign: "AFR" }));
      expect(result.error).toMatch(/not both/i);
      expect(config.setActiveFilters).not.toHaveBeenCalled();
    });

    it("selects a combined saved filter by id and empties the query", async () => {
      const result = JSON.parse(await getHandler("setFilters")({ savedFilter: "Military — hex or callsign (NATO/EU)" }));
      expect(result.savedFilterId).toBe("builtin:military");
      expect(result.callsign).toBe("");
      expect(config.setActiveFilters).toHaveBeenCalledWith(result);
    });

    it("refuses a combined filter whose source is missing", async () => {
      config.savedFilters = [{ id: "x", name: "Broken", combine: { op: "or", terms: [{ ref: "gone" }] } }];
      const result = JSON.parse(await getHandler("setFilters")({ savedFilter: "Broken" }));
      expect(result.error).toMatch(/missing/i);
      expect(config.setActiveFilters).not.toHaveBeenCalled();
    });

    it("a callsign query replaces a selected combined filter", async () => {
      config.activeFilters = { ...config.activeFilters, savedFilterId: "u2" };
      const result = JSON.parse(await getHandler("setFilters")({ callsign: "BAW" }));
      expect(result.callsign).toBe("BAW");
      expect(result.savedFilterId).toBeNull();
    });

    it("keeps a selected combined filter when only ranges change", async () => {
      config.activeFilters = { ...config.activeFilters, savedFilterId: "u2" };
      const result = JSON.parse(await getHandler("setFilters")({ altitudeMin: 1000 }));
      expect(result.savedFilterId).toBe("u2");
    });

    it("clears filters when called with empty args", async () => {
      const result = JSON.parse(
        await getHandler("setFilters")({})
      );
      expect(result.callsign).toBe("");
      expect(result.altitudeMin).toBe(0);
      expect(result.altitudeMax).toBe(50000);
    });
  });

  describe("panMapTo", () => {
    it("calls flyTo with coordinates and zoom", async () => {
      const result = JSON.parse(
        await getHandler("panMapTo")({ latitude: 48.8, longitude: 2.3, zoom: 10 })
      );
      expect(result.latitude).toBe(48.8);
      expect(result.longitude).toBe(2.3);
      expect(result.zoom).toBe(10);
      expect(config.flyTo).toHaveBeenCalledWith(48.8, 2.3, 10);
    });

    it("uses default zoom when not provided", async () => {
      const result = JSON.parse(
        await getHandler("panMapTo")({ latitude: 51.5, longitude: -0.1 })
      );
      expect(result.zoom).toBe(12);
      expect(config.flyTo).toHaveBeenCalledWith(51.5, -0.1, 12);
    });
  });

  describe("centerMapOn", () => {
    const ok = { centered: true as const, count: 1, latitude: 48.8, longitude: 2.3, zoom: 9 };

    it("centers on the selection", async () => {
      const centerOnSelection = vi.fn(() => ({ ...ok, count: 2 }));
      registeredTools.clear();
      renderHook(() => useCopilotTools(makeConfig({ centerOnSelection, centerOn: vi.fn() })));
      const result = JSON.parse(await getHandler("centerMapOn")({ target: "selection" }) as string);
      expect(centerOnSelection).toHaveBeenCalled();
      expect(result).toEqual({ ...ok, count: 2 });
    });

    it("finds a track by callsign and centers on its key", async () => {
      const centerOn = vi.fn(() => ok);
      registeredTools.clear();
      renderHook(() => useCopilotTools(makeConfig({ centerOn, centerOnSelection: vi.fn() })));
      const result = JSON.parse(await getHandler("centerMapOn")({ target: "track", id: "baw456" }) as string);
      expect(centerOn).toHaveBeenCalledWith([{ kind: "track", key: "D4E5F6" }]);
      expect(result.centered).toBe(true);
    });

    it("says so, without centering, for an unknown aircraft", async () => {
      const centerOn = vi.fn(() => ok);
      registeredTools.clear();
      renderHook(() => useCopilotTools(makeConfig({ centerOn, centerOnSelection: vi.fn() })));
      const result = JSON.parse(await getHandler("centerMapOn")({ target: "track", id: "NOPE" }) as string);
      expect(centerOn).not.toHaveBeenCalled();
      expect(result.centered).toBe(false);
      expect(result.reason).toMatch(/NOPE/);
    });

    it("passes vessels by MMSI and receivers by id (none = the receiver shown)", async () => {
      const centerOn = vi.fn(() => ok);
      registeredTools.clear();
      renderHook(() => useCopilotTools(makeConfig({ centerOn, centerOnSelection: vi.fn() })));
      await getHandler("centerMapOn")({ target: "vessel", id: "227000001" });
      await getHandler("centerMapOn")({ target: "receiver" });
      await getHandler("centerMapOn")({ target: "receiver", id: "pi-north" });
      expect(centerOn).toHaveBeenNthCalledWith(1, [{ kind: "vessel", mmsi: 227000001 }]);
      expect(centerOn).toHaveBeenNthCalledWith(2, [{ kind: "receiver", id: undefined }]);
      expect(centerOn).toHaveBeenNthCalledWith(3, [{ kind: "receiver", id: "pi-north" }]);
    });

    it("rejects a vessel id that is not an MMSI", async () => {
      const centerOn = vi.fn(() => ok);
      registeredTools.clear();
      renderHook(() => useCopilotTools(makeConfig({ centerOn, centerOnSelection: vi.fn() })));
      const result = JSON.parse(await getHandler("centerMapOn")({ target: "vessel", id: "Belle Ile" }) as string);
      expect(centerOn).not.toHaveBeenCalled();
      expect(result.centered).toBe(false);
    });

    it("reports when the map cannot center", async () => {
      const result = JSON.parse(await getHandler("centerMapOn")({ target: "selection" }) as string);
      expect(result).toEqual({ centered: false, reason: expect.any(String) });
    });

    it("owns centering on objects; panMapTo keeps explicit coordinates", () => {
      const center = registeredTools.get("centerMapOn")?.description ?? "";
      const pan = registeredTools.get("panMapTo")?.description ?? "";
      expect(center).toMatch(/selected aircraft/i);
      expect(center).toMatch(/recenter|center on/i);
      expect(pan).toMatch(/coordinates/i);
      expect(pan).not.toMatch(/aircraft/i);
      expect(pan).toMatch(/centerMapOn/);
    });
  });

  describe("setCameraMode", () => {
    const ok = { changed: true as const, mode: "follow" as const, aircraft: "BAW456" };

    it("follows an aircraft found by callsign, by its key", async () => {
      const setCameraMode = vi.fn(() => ok);
      registeredTools.clear();
      renderHook(() => useCopilotTools(makeConfig({ setCameraMode })));
      const result = JSON.parse(await getHandler("setCameraMode")({ mode: "follow", id: "baw456" }) as string);
      expect(setCameraMode).toHaveBeenCalledWith("follow", "D4E5F6");
      expect(result).toEqual(ok);
    });

    it("uses the selected aircraft without an id, and stops", async () => {
      const setCameraMode = vi.fn(() => ok);
      registeredTools.clear();
      renderHook(() => useCopilotTools(makeConfig({ setCameraMode })));
      await getHandler("setCameraMode")({ mode: "focus" });
      await getHandler("setCameraMode")({ mode: "stop" });
      expect(setCameraMode).toHaveBeenNthCalledWith(1, "focus", null);
      expect(setCameraMode).toHaveBeenNthCalledWith(2, "stop", null);
    });

    it("says so, without changing anything, for an unknown aircraft", async () => {
      const setCameraMode = vi.fn(() => ok);
      registeredTools.clear();
      renderHook(() => useCopilotTools(makeConfig({ setCameraMode })));
      const result = JSON.parse(await getHandler("setCameraMode")({ mode: "follow", id: "NOPE" }) as string);
      expect(setCameraMode).not.toHaveBeenCalled();
      expect(result).toEqual({ changed: false, reason: expect.stringMatching(/NOPE/) });
    });

    it("adds an aircraft to the running focus, and removes it", async () => {
      const setCameraMode = vi.fn(() => ({ changed: true as const, mode: "add" as const, aircraft: "BAW456" }));
      registeredTools.clear();
      renderHook(() => useCopilotTools(makeConfig({ setCameraMode })));
      await getHandler("setCameraMode")({ mode: "add", id: "BAW456" });
      await getHandler("setCameraMode")({ mode: "remove", id: "baw456" });
      await getHandler("setCameraMode")({ mode: "add" });
      expect(setCameraMode).toHaveBeenNthCalledWith(1, "add", "D4E5F6");
      expect(setCameraMode).toHaveBeenNthCalledWith(2, "remove", "D4E5F6");
      expect(setCameraMode).toHaveBeenNthCalledWith(3, "add", null);
    });

    it("tells how to add to the focus", () => {
      expect(registeredTools.get("setCameraMode")?.description ?? "").toMatch(/add .*to (the )?focus/i);
    });

    it("reports when the map has no camera modes", async () => {
      const result = JSON.parse(await getHandler("setCameraMode")({ mode: "focus" }) as string);
      expect(result).toEqual({ changed: false, reason: expect.any(String) });
    });

    it("owns the camera's follow and focus; not OpenSky, not a one-off recentre", () => {
      const cam = registeredTools.get("setCameraMode")?.description ?? "";
      const center = registeredTools.get("centerMapOn")?.description ?? "";
      expect(cam).toMatch(/follow/i);
      expect(cam).toMatch(/keep .* in view/i);
      expect(cam).toMatch(/stop/i);
      expect(cam).toMatch(/not .*OpenSky/i);
      expect(cam).toMatch(/centerMapOn/);
      expect(center).not.toMatch(/follow/i);
    });
  });

  describe("searchLiveFlights", () => {
    it("returns all tracks when called with no filters", async () => {
      const result = JSON.parse(await getHandler("searchLiveFlights")({}));
      expect(result.total).toBe(3);
      expect(result.showing).toBe(3);
      expect(result.flights).toHaveLength(3);
    });

    it("returns flight summary fields", async () => {
      const result = JSON.parse(await getHandler("searchLiveFlights")({}));
      const flight = result.flights.find((f: { hex_ident: string }) => f.hex_ident === "A1B2C3");
      expect(flight).toMatchObject({
        hex_ident: "A1B2C3",
        callsign: "UAL123",
        altitude: 35000,
        ground_speed: 450,
        track: 90,
        latitude: 48.8,
        longitude: 2.3,
        vertical_rate: 500,
        squawk: "1200",
        is_on_ground: false,
        message_count: 10,
        first_seen: 1000,
        last_seen: 3000,
        positionCount: 1,
      });
    });

    it("filters by callsign substring (case-insensitive)", async () => {
      const result = JSON.parse(await getHandler("searchLiveFlights")({ callsign: "ual" }));
      expect(result.total).toBe(1);
      expect(result.flights[0].hex_ident).toBe("A1B2C3");
    });

    it("filters by hex ident substring", async () => {
      const result = JSON.parse(await getHandler("searchLiveFlights")({ callsign: "d4e5" }));
      expect(result.total).toBe(1);
      expect(result.flights[0].hex_ident).toBe("D4E5F6");
    });

    it("filters by callsign regex when callsignRegex is set", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ callsign: "^(ual|ryr)\\d+$", callsignRegex: true })
      );
      expect(result.total).toBe(2);
      expect(result.flights.map((f: { hex_ident: string }) => f.hex_ident).sort()).toEqual(["A1B2C3", "G7H8I9"]);
    });

    it("returns an error for an invalid callsign regex", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ callsign: "UAL(", callsignRegex: true })
      );
      expect(result.error).toMatch(/invalid regular expression/i);
    });

    it("searches with a saved filter", async () => {
      const result = JSON.parse(await getHandler("searchLiveFlights")({ savedFilter: "Majors" }));
      expect(result.total).toBe(2);
      expect(result.flights.map((f: { hex_ident: string }) => f.hex_ident).sort()).toEqual(["A1B2C3", "D4E5F6"]);
    });

    it("returns an error for an unknown saved filter", async () => {
      const result = JSON.parse(await getHandler("searchLiveFlights")({ savedFilter: "nope" }));
      expect(result.error).toMatch(/unknown saved filter/i);
      expect(result.available).toContain("Majors");
    });

    it("searches with a combined saved filter (NOT Majors)", async () => {
      const result = JSON.parse(await getHandler("searchLiveFlights")({ savedFilter: "not majors" }));
      expect(result.total).toBe(1);
      expect(result.flights[0].hex_ident).toBe("G7H8I9");
    });

    it("advertises a savedFilter parameter on both callsign tools", () => {
      for (const name of ["searchLiveFlights", "setFilters"]) {
        const tool = registeredTools.get(name);
        const shape = (tool?.parameters as { shape: Record<string, { description?: string }> }).shape;
        expect(shape.savedFilter?.description).toMatch(/saved filter/i);
      }
    });

    it("advertises a callsignRegex parameter on both callsign tools", () => {
      for (const name of ["searchLiveFlights", "setFilters"]) {
        const tool = registeredTools.get(name);
        const shape = (tool?.parameters as { shape: Record<string, { description?: string }> }).shape;
        expect(shape.callsignRegex?.description).toMatch(/regular expression/i);
      }
    });

    it("filters by altitude range", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ altitudeMin: 30000, altitudeMax: 40000 })
      );
      expect(result.total).toBe(1);
      expect(result.flights[0].hex_ident).toBe("A1B2C3");
    });

    it("filters by speed range", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ speedMin: 400 })
      );
      expect(result.total).toBe(1);
      expect(result.flights[0].hex_ident).toBe("A1B2C3");
    });

    it("filters by onGround=true", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ onGround: true })
      );
      expect(result.total).toBe(1);
      expect(result.flights[0].hex_ident).toBe("G7H8I9");
    });

    it("filters by onGround=false", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ onGround: false })
      );
      expect(result.total).toBe(2);
      expect(result.flights.map((f: { hex_ident: string }) => f.hex_ident)).toContain("A1B2C3");
      expect(result.flights.map((f: { hex_ident: string }) => f.hex_ident)).toContain("D4E5F6");
    });

    it("filters by squawk exact match", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ squawk: "7700" })
      );
      expect(result.total).toBe(1);
      expect(result.flights[0].hex_ident).toBe("D4E5F6");
    });

    it("filters by heading range", async () => {
      // BAW456 has track=180, should be in 170-190 range
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ headingMin: 170, headingMax: 190 })
      );
      expect(result.total).toBe(1);
      expect(result.flights[0].hex_ident).toBe("D4E5F6");
    });

    it("filters by wrapping heading range (northbound: 340-20)", async () => {
      // RYR789 has track=350, should match 340-20 (wrapping range)
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ headingMin: 340, headingMax: 20 })
      );
      expect(result.total).toBe(1);
      expect(result.flights[0].hex_ident).toBe("G7H8I9");
    });

    it("sorts by altitude descending", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ sortBy: "altitude", sortOrder: "desc" })
      );
      expect(result.flights[0].hex_ident).toBe("A1B2C3"); // 35000
      expect(result.flights[1].hex_ident).toBe("D4E5F6"); // 28000
    });

    it("sorts by altitude ascending", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ sortBy: "altitude", sortOrder: "asc" })
      );
      expect(result.flights[0].altitude).toBeLessThanOrEqual(result.flights[1].altitude);
    });

    it("sorts by speed descending by default", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ sortBy: "speed" })
      );
      expect(result.flights[0].ground_speed).toBeGreaterThanOrEqual(result.flights[1].ground_speed!);
    });

    it("sorts by messages", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ sortBy: "messages", sortOrder: "desc" })
      );
      expect(result.flights[0].hex_ident).toBe("G7H8I9"); // 20 messages
    });

    it("sorts by recent (last_seen)", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ sortBy: "recent", sortOrder: "desc" })
      );
      expect(result.flights[0].hex_ident).toBe("A1B2C3"); // last_seen: 3000
    });

    it("respects limit parameter", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({ limit: 1 })
      );
      expect(result.total).toBe(3);
      expect(result.showing).toBe(1);
      expect(result.flights).toHaveLength(1);
    });

    it("combines multiple filters", async () => {
      const result = JSON.parse(
        await getHandler("searchLiveFlights")({
          onGround: false,
          altitudeMin: 30000,
          squawk: "1200",
        })
      );
      expect(result.total).toBe(1);
      expect(result.flights[0].hex_ident).toBe("A1B2C3");
    });

    it("sees tracks that arrived AFTER first render (no stale closure)", async () => {
      // Regression for the stale-closure bug: useFrontendTool's useEffect
      // registers the handler once on mount, so handlers must read live state
      // via a ref — not by capturing config.tracks in the closure. Without
      // the configRef pattern, the handler returns the snapshot from first
      // render (empty) forever, no matter what subsequent renders provide.
      registeredTools.clear();
      const emptyCfg = makeConfig({ tracks: [] });
      const { rerender } = renderHook((c: DisplayToolsConfig) => useCopilotTools(c), {
        initialProps: emptyCfg,
      });
      // Aircraft arrive after the chat opened: re-render with three tracks.
      rerender(makeConfig());
      const result = JSON.parse(await getHandler("searchLiveFlights")({}));
      expect(result.total).toBe(3);
    });
  });
});
