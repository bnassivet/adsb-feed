"use client";
/**
 * Registers CopilotKit frontend tools that map agent tool calls
 * to Tauri IPC commands and UI display controls. Each tool name
 * matches a definition in the Python agent's tools.py so the LLM
 * can invoke them and CopilotKit routes execution here.
 *
 * Phase 3: Each tool includes a `render` callback that displays
 * a rich card component in the chat instead of raw JSON.
 */
import { createElement, useEffect, useRef } from "react";
import {
  useFrontendTool,
  useRenderTool,
  type ReactFrontendTool,
} from "@copilotkit/react-core/v2";
import { z } from "zod";
import {
  getStatus,
  getMetrics,
  startFeed,
  stopFeed,
  createEventOfInterest,
  getScenario as getScenarioCommand,
} from "@/lib/commands";
import {
  AircraftSummaryTable,
  EventsCard,
  FlightSummaryTable,
  StorageStatsCard,
  ToolCallChip,
  TrajectoryCard,
  FeedStatusCard,
  FeedMetricsCard,
  ActionConfirmCard,
  DisplaySettingCard,
  LiveFlightsCard,
  ScenarioCard,
} from "@/components/chat";
import type { AgentTrajectory } from "@/lib/simulation-data";
import type {
  ActiveMode,
  AircraftTrack,
  AltitudeColorMode,
  CreateScenario,
  DensityMetric,
  DensityTooltipMode,
  EventFilterMode,
  Filters,
  Scenario,
  ScenarioTrack,
} from "@/lib/types";
import { trackKey } from "@/lib/types";
import { historyWindowToSlider } from "@/lib/history-time-filter";
import { compileCallsignQuery } from "@/lib/callsign-match";
import { applySavedFilter, combinedMatcher, findSavedFilter, type SavedFilter } from "@/lib/saved-filters";
import { trackRefById, type CenterResult, type EntityRef } from "@/lib/center-on";
import type { CameraModeRequest, CameraModeResult } from "@/lib/camera-mode";

/** Shared by `searchLiveFlights` and `setFilters`, so both tools describe regex mode the same way. */
const CALLSIGN_REGEX_PARAM =
  "When true, `callsign` is ONE case-insensitive JavaScript regular expression tested against the callsign and the hex ident (e.g. '^(AFR|BAW)\\d+$'; use | for alternatives, commas are part of the pattern). Default false: substring match.";

function invalidCallsignRegex(message: string): string {
  return JSON.stringify({ error: `Invalid regular expression for callsign: ${message}` });
}

/** Shared by `searchLiveFlights` and `setFilters`. Names are listed in the agent context. */
const SAVED_FILTER_PARAM =
  "Name of a saved filter (see the 'Saved callsign/hex regex filters' context, e.g. 'Military — hex or callsign (NATO/EU)'): a regex, or a combination of saved filters with OR/AND/XOR/NOT, tested against callsign and hex. Case-insensitive name. Do not combine with `callsign`.";

/**
 * Resolves `savedFilter` to the saved filter, or a JSON error string.
 * `undefined` name → `null` (nothing to apply).
 */
function resolveSavedFilter(
  name: string | undefined,
  callsign: string | undefined,
  saved: readonly SavedFilter[] | undefined,
): SavedFilter | null | string {
  if (name === undefined) return null;
  if (callsign !== undefined) {
    return JSON.stringify({ error: "Pass either savedFilter or callsign, not both" });
  }
  const found = findSavedFilter(saved ?? [], name);
  if (!found) {
    return JSON.stringify({
      error: `Unknown saved filter '${name}'`,
      available: (saved ?? []).map((f) => f.name),
    });
  }
  return found;
}
import {
  availableLevels,
  describeRecordedValidity,
  describeValidity,
  isOffHour,
  isStale,
  levelLabel,
  resolveWeatherLevel,
  windReport,
  type WeatherAvailability,
  type WeatherLevel,
  type WeatherSnapshot,
} from "@/lib/weather";

/**
 * The weather layer's state and setters, supplied by page.tsx.
 *
 * Optional on `DisplayToolsConfig` for the same reason as `scenarios`: the
 * weather tools report weather as unavailable rather than throwing.
 */
export interface WeatherToolsConfig {
  snapshot: WeatherSnapshot | null;
  availability: WeatherAvailability;
  /**
   * False while the view is showing recorded weather. Optional, defaulting to
   * live, so a caller that omits it cannot silently change live behaviour.
   */
  isLive?: boolean;
  /** The instant on screen while browsing; null while live. */
  viewTimeMs?: number | null;
  show: boolean;
  level: WeatherLevel;
  showBarbs: boolean;
  showParticles: boolean;
  setShowWeather: (v: boolean) => void;
  setWeatherLevel: (v: WeatherLevel) => void;
  setShowWeatherBarbs: (v: boolean) => void;
  setShowWeatherParticles: (v: boolean) => void;
}

const WEATHER_NEEDS_MQTT =
  "Weather is not available: it arrives over the MQTT live source, and the app is reading " +
  "dump1090 directly. Switch Settings → Connection → Feed Source to MQTT subscription.";

/** How current the held snapshot is, as the chat should read it out. */
function weatherValidity(snapshot: WeatherSnapshot | null, nowMs: number): string {
  if (!snapshot) return "waiting for the first weather snapshot";
  const validity = describeValidity(snapshot.valid_time_ms, nowMs);
  return isStale(snapshot, nowMs) ? `${validity} (stale)` : validity;
}

/**
 * The scenario CRUD surface, supplied by `useScenarios`.
 *
 * Optional so a caller without a scenario layer (and the existing tool tests)
 * keeps working — the scenario tools then report that scenarios are
 * unavailable rather than throwing.
 */
export interface ScenarioToolsConfig {
  scenarios: Scenario[];
  activeScenarioId: string | null;
  tracks: ScenarioTrack[];
  storageUnavailable: boolean;
  selectScenario: (id: string | null) => void;
  createScenario: (scenario: CreateScenario) => Promise<Scenario>;
  renameScenario: (id: string, name: string) => Promise<void>;
  setDescription: (id: string, description: string) => Promise<void>;
  removeScenario: (id: string) => Promise<void>;
  addTrajectory: (
    trajectory: AgentTrajectory,
    startOffsetS?: number,
    request?: unknown | null,
  ) => Promise<ScenarioTrack>;
  removeTrack: (trackId: string) => Promise<void>;
  setTrackOffset: (trackId: string, startOffsetS: number) => Promise<void>;
}

/** Display state + setters passed from page.tsx for UI control tools. */
export interface DisplayToolsConfig {
  // Read-only state
  connectionStatus: string;
  mapTheme: "light" | "dark";
  sidebarOpen: boolean;
  activeMode: ActiveMode;
  showHistory: boolean;
  showDensity: boolean;
  showSimulation: boolean;
  showImported: boolean;
  /** Receiver location, so the agent can anchor generated routes to the antenna. */
  receiverLocation: { lat: number; lng: number } | null;
  /** Agent-generated trajectories currently playing back. */
  agentTrajectories: AgentTrajectory[];
  showReceiver: boolean;
  showPositions: boolean;
  showLabels: boolean;
  showRangeLines: boolean;
  showEvents: boolean;
  liveColorMode: AltitudeColorMode;
  historyColorMode: AltitudeColorMode;
  densityMetric: DensityMetric;
  densityTooltipMode: DensityTooltipMode;
  densityAltitudeMin: number;
  densityAltitudeMax: number;
  eventFilterMode: EventFilterMode;
  eventUpcomingDays: number;
  eventTimeRangeStart: number;
  eventTimeRangeEnd: number;
  /** History retention in hours (Settings → Track History); the deepest window available. */
  trackHistoryHours: number;
  /** History layer time-window slider positions, 0..trackHistoryHours (see history-time-filter.ts). */
  historySliderMin: number;
  historySliderMax: number;
  // Setters
  setHistoryTimeRange: (min: number, max: number) => void;
  setMapTheme: (v: "light" | "dark") => void;
  setSidebarOpen: (v: boolean) => void;
  setActiveMode: (v: ActiveMode) => void;
  setShowHistory: (fn: (prev: boolean) => boolean) => void;
  setShowDensity: (fn: (prev: boolean) => boolean) => void;
  setShowSimulation: (fn: (prev: boolean) => boolean) => void;
  setShowImported: (fn: (prev: boolean) => boolean) => void;
  setAgentTrajectories: (v: AgentTrajectory[]) => void;
  setShowReceiver: (fn: (prev: boolean) => boolean) => void;
  setShowPositions: (fn: (prev: boolean) => boolean) => void;
  setShowLabels: (fn: (prev: boolean) => boolean) => void;
  setShowRangeLines: (fn: (prev: boolean) => boolean) => void;
  setShowEvents: (fn: (prev: boolean) => boolean) => void;
  setLiveColorMode: (v: AltitudeColorMode) => void;
  setHistoryColorMode: (v: AltitudeColorMode) => void;
  setDensityMetric: (v: DensityMetric) => void;
  setDensityTooltipMode: (v: DensityTooltipMode) => void;
  setDensityAltitudeMin: (v: number) => void;
  setDensityAltitudeMax: (v: number) => void;
  setEventFilterMode: (v: EventFilterMode) => void;
  setEventUpcomingDays: (v: number) => void;
  setEventTimeRangeStart: (v: number) => void;
  setEventTimeRangeEnd: (v: number) => void;
  // Track navigation
  tracks: AircraftTrack[];
  setSelectedHexIdents: (v: Set<string>) => void;
  setLastSelectedHexIdent: (v: string | null) => void;
  activeFilters: Filters;
  setActiveFilters: (v: Filters) => void;
  /** Saved regex filters (defaults + the user's), applied by name. */
  savedFilters?: SavedFilter[];
  flyTo: (lat: number, lng: number, zoom: number) => void;
  /** Centers the map on entities (lib/center-on.ts); the tool says it cannot without it. */
  centerOn?: (refs: EntityRef[]) => CenterResult;
  /** Centers the map on the current selection. */
  centerOnSelection?: () => CenterResult;
  /**
   * Starts or stops a camera mode (lib/camera-mode.ts) on a track key, or on
   * the selected aircraft with null. The tool says it cannot without it.
   */
  setCameraMode?: (mode: CameraModeRequest, key: string | null) => CameraModeResult;
  /** Saved simulation scenarios. Absent when the scenario layer is not mounted. */
  scenarios?: ScenarioToolsConfig;
  /** The weather layer. Absent when the page does not provide one. */
  weather?: WeatherToolsConfig;
}

/** Map CopilotKit ToolCallStatus strings to our card status prop. */
type RenderStatus = "in_progress" | "executing" | "complete";
function toCardStatus(s: string): RenderStatus {
  if (s === "complete") return "complete";
  if (s === "executing") return "executing";
  return "in_progress";
}

/**
 * The agent's own tools that have a result card. The agent streams its calls
 * (TOOL_CALL_* + TOOL_CALL_RESULT) to the chat for display; CopilotKit never
 * executes a call that already has a result, so these are render-only
 * registrations -- never useFrontendTool (see the BACKEND_TOOLS test). Every
 * other call, the agent's or the app's, without a render of its own gets a
 * ToolCallChip from the wildcard renderer.
 */
const SERVER_TOOL_CARDS = [
  ["getStorageStats", StorageStatsCard],
  ["getAircraftSummary", AircraftSummaryTable],
  ["getFlightSummary", FlightSummaryTable],
  ["getTrajectory", TrajectoryCard],
  ["getEventsOfInterest", EventsCard],
] as const;

/** Any parameters: these renderers only display what the agent sent. */
const ANY_PARAMETERS = z.object({}).passthrough();

/** Card renderers for the agent's tools, plus a chip for every other call. */
function useAgentToolRenderers() {
  for (const [name, Card] of SERVER_TOOL_CARDS) {
    // A fixed list in a fixed order, so the hook calls are stable across renders.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useRenderTool(
      {
        name,
        parameters: ANY_PARAMETERS,
        render: (props) =>
          createElement(Card, { status: toCardStatus(props.status), result: props.result }),
      },
      [],
    );
  }
  useRenderTool(
    {
      name: "*",
      render: (props: { name: string; status: string; parameters?: Record<string, unknown> }) =>
        createElement(ToolCallChip, {
          name: props.name,
          status: props.status,
          parameters: props.parameters,
        }),
    },
    [],
  );
}

/**
 * Wraps useFrontendTool so every handler is guaranteed to:
 *   - return a string (CopilotKit feeds that string back to the LLM as the
 *     tool result message; undefined/null becomes "" and the LLM is left to
 *     guess what happened)
 *   - never throw (an exception short-circuits CopilotKit's follow-up
 *     runAgent, so the LLM only sees the tool call with no result and
 *     hedges with "no data available")
 *   - emit a brief console breadcrumb so future failures are diagnosable
 *     from Tauri devtools without redeploying.
 */
function useSafeFrontendTool<T extends Record<string, unknown> = Record<string, unknown>>(
  tool: ReactFrontendTool<T>,
) {
  const original = tool.handler;
  const wrapped: ReactFrontendTool<T> = {
    ...tool,
    handler: original
      ? async (args, ctx) => {
          try {
            const result = await original(args, ctx);
            const out =
              typeof result === "string"
                ? result
                : result == null
                  ? ""
                  : JSON.stringify(result);
            console.debug(`[copilot-tool] ${tool.name} ok len=${out.length}`);
            return out;
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.warn(`[copilot-tool] ${tool.name} threw:`, msg);
            return JSON.stringify({ error: msg });
          }
        }
      : undefined,
  };
  useFrontendTool(wrapped);
}

export function useCopilotTools(config: DisplayToolsConfig) {
  // CopilotKit's useFrontendTool registers via useEffect with deps that do
  // NOT include the tool object — so the handler closure captured on first
  // render lives forever. Reading state through this ref (updated on every
  // render) lets handlers always see current values without re-registering.
  const configRef = useRef(config);
  // Sync in an effect (not during render) so it is Rules-of-React safe. Handlers read
  // configRef.current only when invoked (user/agent-triggered, well after commit), so the
  // one-render sync delay is irrelevant.
  useEffect(() => {
    configRef.current = config;
  });

  useAgentToolRenderers();

  useSafeFrontendTool({
    name: "getFeedStatus",
    description:
      "Get the current feed connection status (socket and Pulsar connection states, running/stopped).",
    handler: async () => {
      const status = await getStatus();
      return JSON.stringify(status);
    },
    render: (props) =>
      createElement(FeedStatusCard, {
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "getFeedMetrics",
    description:
      "Get feed performance metrics: messages received/sent, errors, uptime, throughput.",
    handler: async () => {
      const m = await getMetrics();
      return JSON.stringify(m);
    },
    render: (props) =>
      createElement(FeedMetricsCard, {
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "createEventOfInterest",
    description:
      "Create a new event of interest marker. Requires a title and location. Only call when the user explicitly asks to create an event.",
    parameters: z.object({
      title: z.string().describe("Event title"),
      description: z.string().optional().describe("Event description"),
      latitude: z.number().describe("Latitude in degrees"),
      longitude: z.number().describe("Longitude in degrees"),
      category: z.string().optional().describe("Event category"),
      linkedHexIdents: z.string().optional().describe("Comma-separated ICAO hex identifiers of linked aircraft"),
    }),
    handler: async (args: {
      title: string;
      description?: string;
      latitude: number;
      longitude: number;
      category?: string;
      linkedHexIdents?: string;
    }) => {
      const event = await createEventOfInterest({
        title: args.title,
        description: args.description ?? "",
        timestamp_ms: Date.now(),
        latitude: args.latitude,
        longitude: args.longitude,
        category: args.category ?? null,
        linked_hex_idents: args.linkedHexIdents ?? null,
      });
      return JSON.stringify(event);
    },
    render: (props) =>
      createElement(ActionConfirmCard, {
        action: "start",
        status: toCardStatus(props.status),
        result: props.status === "complete" ? "Event created successfully." : props.result,
      }),
  });

  // --- Track navigation tools ---

  useSafeFrontendTool({
    name: "selectAircraft",
    description:
      "Select and highlight an aircraft on the map by its ICAO hex identifier. The aircraft must be currently visible in the tracked list.",
    parameters: z.object({
      hexIdent: z.string().describe("ICAO hex identifier (e.g. 'A1B2C3')"),
    }),
    handler: async (args: { hexIdent: string }) => {
      const found = configRef.current.tracks.find(
        (t) => trackKey(t) === args.hexIdent
      );
      if (!found) {
        return JSON.stringify({
          error: `Aircraft ${args.hexIdent} not found in current tracks`,
        });
      }
      configRef.current.setSelectedHexIdents(new Set([args.hexIdent]));
      configRef.current.setLastSelectedHexIdent(args.hexIdent);
      return JSON.stringify({
        selected: args.hexIdent,
        callsign: found.callsign ?? null,
        altitude: found.altitude,
        position:
          found.latitude != null && found.longitude != null
            ? { lat: found.latitude, lng: found.longitude }
            : null,
      });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Select Aircraft",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "searchLiveFlights",
    description:
      "Live — currently tracked aircraft (in-memory). Search, count, and list active flights. Filter by callsign, altitude/speed/heading ranges, squawk, or airborne/ground status; sort by altitude/speed/callsign/messages/recency. Returns { total, showing, flights } — use the total field to answer 'how many planes are flying right now' or 'how many active flights'. Call with no parameters to list all active flights. Returns total: 0 if the data feed is stopped.",
    parameters: z.object({
      callsign: z.string().optional().describe("Substring match on callsign or hex ident (case-insensitive); comma-separated for several"),
      callsignRegex: z.boolean().optional().describe(CALLSIGN_REGEX_PARAM),
      savedFilter: z.string().optional().describe(SAVED_FILTER_PARAM),
      altitudeMin: z.number().optional().describe("Minimum altitude in feet"),
      altitudeMax: z.number().optional().describe("Maximum altitude in feet"),
      speedMin: z.number().optional().describe("Minimum ground speed in knots"),
      speedMax: z.number().optional().describe("Maximum ground speed in knots"),
      onGround: z.boolean().optional().describe("Filter by ground status: true=on ground, false=airborne"),
      squawk: z.string().optional().describe("Exact squawk code match (e.g. '7700')"),
      headingMin: z.number().optional().describe("Minimum track heading in degrees (0-360)"),
      headingMax: z.number().optional().describe("Maximum track heading in degrees (0-360)"),
      sortBy: z.enum(["altitude", "speed", "callsign", "messages", "recent"]).optional().describe("Sort field"),
      sortOrder: z.enum(["asc", "desc"]).optional().describe("Sort direction (default: desc)"),
      limit: z.number().optional().describe("Maximum results to return (default: 20)"),
    }),
    handler: async (args: {
      callsign?: string;
      callsignRegex?: boolean;
      savedFilter?: string;
      altitudeMin?: number;
      altitudeMax?: number;
      speedMin?: number;
      speedMax?: number;
      onGround?: boolean;
      squawk?: string;
      headingMin?: number;
      headingMax?: number;
      sortBy?: "altitude" | "speed" | "callsign" | "messages" | "recent";
      sortOrder?: "asc" | "desc";
      limit?: number;
    }) => {
      let filtered = [...configRef.current.tracks];

      // Callsign/hex filter: substring (default), regex, or a saved filter — same rules as the Filters panel
      const saved = resolveSavedFilter(args.savedFilter, args.callsign, configRef.current.savedFilters);
      if (typeof saved === "string") return saved;
      if (saved) {
        const res = combinedMatcher(configRef.current.savedFilters ?? [], saved.id);
        if ("error" in res) return JSON.stringify({ error: res.error });
        filtered = filtered.filter((t) => res.matcher(t.callsign, t.hex_ident));
      } else if (args.callsign) {
        const { matcher, error } = compileCallsignQuery(args.callsign, args.callsignRegex ?? false);
        if (error) return invalidCallsignRegex(error);
        if (matcher) filtered = filtered.filter((t) => matcher(t.callsign, t.hex_ident));
      }

      // Altitude range
      if (args.altitudeMin !== undefined) {
        filtered = filtered.filter((t) => t.altitude != null && t.altitude >= args.altitudeMin!);
      }
      if (args.altitudeMax !== undefined) {
        filtered = filtered.filter((t) => t.altitude != null && t.altitude <= args.altitudeMax!);
      }

      // Speed range
      if (args.speedMin !== undefined) {
        filtered = filtered.filter((t) => t.ground_speed != null && t.ground_speed >= args.speedMin!);
      }
      if (args.speedMax !== undefined) {
        filtered = filtered.filter((t) => t.ground_speed != null && t.ground_speed <= args.speedMax!);
      }

      // On ground filter
      if (args.onGround !== undefined) {
        filtered = filtered.filter((t) => t.is_on_ground === args.onGround);
      }

      // Squawk exact match
      if (args.squawk) {
        filtered = filtered.filter((t) => t.squawk === args.squawk);
      }

      // Heading range
      if (args.headingMin !== undefined && args.headingMax !== undefined) {
        filtered = filtered.filter((t) => {
          if (t.track == null) return false;
          if (args.headingMin! <= args.headingMax!) {
            return t.track >= args.headingMin! && t.track <= args.headingMax!;
          }
          // Wrapping range (e.g. 350-10 = northbound)
          return t.track >= args.headingMin! || t.track <= args.headingMax!;
        });
      } else if (args.headingMin !== undefined) {
        filtered = filtered.filter((t) => t.track != null && t.track >= args.headingMin!);
      } else if (args.headingMax !== undefined) {
        filtered = filtered.filter((t) => t.track != null && t.track <= args.headingMax!);
      }

      const total = filtered.length;

      // Sort
      const sortOrder = args.sortOrder ?? "desc";
      const multiplier = sortOrder === "asc" ? 1 : -1;
      if (args.sortBy) {
        filtered.sort((a, b) => {
          let va: number | string = 0;
          let vb: number | string = 0;
          switch (args.sortBy) {
            case "altitude":
              va = a.altitude ?? -1;
              vb = b.altitude ?? -1;
              break;
            case "speed":
              va = a.ground_speed ?? -1;
              vb = b.ground_speed ?? -1;
              break;
            case "callsign":
              va = (a.callsign ?? a.hex_ident).toLowerCase();
              vb = (b.callsign ?? b.hex_ident).toLowerCase();
              return multiplier * (va < vb ? -1 : va > vb ? 1 : 0);
            case "messages":
              va = a.message_count;
              vb = b.message_count;
              break;
            case "recent":
              va = a.last_seen;
              vb = b.last_seen;
              break;
          }
          return multiplier * ((va as number) - (vb as number));
        });
      }

      const limit = args.limit ?? 20;
      const sliced = filtered.slice(0, limit);

      const flights = sliced.map((t) => ({
        hex_ident: t.hex_ident,
        callsign: t.callsign,
        altitude: t.altitude,
        ground_speed: t.ground_speed,
        track: t.track,
        latitude: t.latitude,
        longitude: t.longitude,
        vertical_rate: t.vertical_rate,
        squawk: t.squawk,
        is_on_ground: t.is_on_ground,
        message_count: t.message_count,
        first_seen: t.first_seen,
        last_seen: t.last_seen,
        positionCount: Array.isArray(t.positions) ? t.positions.length : t.positions.length,
      }));

      return JSON.stringify({ total, showing: sliced.length, flights });
    },
    render: (props) =>
      createElement(LiveFlightsCard, {
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "setFilters",
    description:
      "Update aircraft display filters. Filters by callsign (substring or regular expression, or a saved filter by name such as the military defaults), altitude range, and speed range. Only provided fields are changed; omitted fields keep their current value.",
    parameters: z.object({
      callsign: z.string().optional().describe("Filter by callsign or hex ident (substring match; comma-separated for several)"),
      callsignRegex: z.boolean().optional().describe(CALLSIGN_REGEX_PARAM),
      savedFilter: z.string().optional().describe(SAVED_FILTER_PARAM),
      altitudeMin: z.number().optional().describe("Minimum altitude in feet"),
      altitudeMax: z.number().optional().describe("Maximum altitude in feet"),
      speedMin: z.number().optional().describe("Minimum ground speed in knots"),
      speedMax: z.number().optional().describe("Maximum ground speed in knots"),
    }),
    handler: async (args: {
      callsign?: string;
      callsignRegex?: boolean;
      savedFilter?: string;
      altitudeMin?: number;
      altitudeMax?: number;
      speedMin?: number;
      speedMax?: number;
    }) => {
      const saved = resolveSavedFilter(args.savedFilter, args.callsign, configRef.current.savedFilters);
      if (typeof saved === "string") return saved;
      if (saved?.combine) {
        const res = combinedMatcher(configRef.current.savedFilters ?? [], saved.id);
        if ("error" in res) return JSON.stringify({ error: res.error });
      }
      const current = configRef.current.activeFilters;
      // A callsign query replaces a selected combined filter, as typing does in the panel.
      const base: Filters = saved
        ? applySavedFilter(current, saved)
        : {
            ...current,
            ...(args.callsign !== undefined && { callsign: args.callsign }),
            ...(args.callsign !== undefined && current.savedFilterId && { savedFilterId: null }),
            ...(args.callsignRegex !== undefined && { callsignRegex: args.callsignRegex }),
          };
      const newFilters: Filters = {
        ...base,
        ...(args.altitudeMin !== undefined && { altitudeMin: args.altitudeMin }),
        ...(args.altitudeMax !== undefined && { altitudeMax: args.altitudeMax }),
        ...(args.speedMin !== undefined && { speedMin: args.speedMin }),
        ...(args.speedMax !== undefined && { speedMax: args.speedMax }),
      };
      // Refuse a broken pattern rather than apply a filter that silently filters nothing
      const { error } = compileCallsignQuery(newFilters.callsign, newFilters.callsignRegex);
      if (error) return invalidCallsignRegex(error);
      configRef.current.setActiveFilters(newFilters);
      return JSON.stringify(newFilters);
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Filters",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "panMapTo",
    description:
      "Pan and zoom the map to explicit coordinates (latitude, longitude) the user gives or you looked up. " +
      "To bring something already on the map back into view, use centerMapOn instead.",
    parameters: z.object({
      latitude: z.number().describe("Target latitude in degrees"),
      longitude: z.number().describe("Target longitude in degrees"),
      zoom: z.number().optional().describe("Zoom level (1-18). Defaults to 12."),
    }),
    handler: async (args: { latitude: number; longitude: number; zoom?: number }) => {
      const zoom = args.zoom ?? 12;
      configRef.current.flyTo(args.latitude, args.longitude, zoom);
      return JSON.stringify({
        latitude: args.latitude,
        longitude: args.longitude,
        zoom,
      });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Map Navigation",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "centerMapOn",
    description:
      "Center on / recenter the map on something it shows, keeping the zoom (it zooms out only if needed to show " +
      "every target): the selected aircraft (several selected = their barycentre), one aircraft by hex or " +
      "callsign, a ship by MMSI, or a receiver antenna. Use when the user asks to center on, recenter on, " +
      "find or bring back into view the selected aircraft, an aircraft, a ship or the antenna.",
    parameters: z.object({
      target: z
        .enum(["selection", "track", "vessel", "receiver"])
        .describe("selection = the selected aircraft and ship; track = one aircraft; vessel = one ship; receiver = an antenna"),
      id: z
        .string()
        .optional()
        .describe("track: hex ident or callsign; vessel: MMSI; receiver: source id (omit for the receiver shown). Omit for selection."),
    }),
    handler: async (args: { target: "selection" | "track" | "vessel" | "receiver"; id?: string }) => {
      const cfg = configRef.current;
      const reply = (r: CenterResult) => JSON.stringify(r);
      if (!cfg.centerOn || !cfg.centerOnSelection) {
        return reply({ centered: false, reason: "The map is not available." });
      }
      switch (args.target) {
        case "selection":
          return reply(cfg.centerOnSelection());
        case "track": {
          const ref = trackRefById(cfg.tracks, args.id ?? "");
          if (!ref) return reply({ centered: false, reason: `No aircraft "${args.id ?? ""}" on the map.` });
          return reply(cfg.centerOn([ref]));
        }
        case "vessel": {
          const mmsi = Number(args.id);
          if (!args.id || !Number.isInteger(mmsi) || mmsi <= 0) {
            return reply({ centered: false, reason: `"${args.id ?? ""}" is not an MMSI.` });
          }
          return reply(cfg.centerOn([{ kind: "vessel", mmsi }]));
        }
        case "receiver":
          return reply(cfg.centerOn([{ kind: "receiver", id: args.id || undefined }]));
      }
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Map Navigation",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "setCameraMode",
    description:
      "Camera modes for one aircraft, which stay on until stopped. follow = chase it with the camera " +
      "(on a tilted map from behind and above it); focus = keep it in view with its trail, nearby traffic " +
      "and the antenna framed, the rest of the traffic dimmed; stop = end either. Use when the user asks to " +
      "follow or chase an aircraft with the camera, keep an aircraft in view, focus on it, or stop following. " +
      "This is not OpenSky following (fetching an aircraft the receiver lost), and not a one-off recentre, " +
      "which is centerMapOn. add / remove = add an aircraft to the focus while it runs (kept in view and at full " +
      "strength with it, up to 4 others), or take it out again.",
    parameters: z.object({
      mode: z
        .enum(["focus", "follow", "stop", "add", "remove"])
        .describe("focus, follow, stop the running mode, or add / remove an aircraft to / from the running focus"),
      id: z.string().optional().describe("The aircraft: hex ident or callsign. Omit for the selected aircraft, and for stop."),
    }),
    handler: async (args: { mode: CameraModeRequest; id?: string }) => {
      const cfg = configRef.current;
      const reply = (r: CameraModeResult) => JSON.stringify(r);
      if (!cfg.setCameraMode) return reply({ changed: false, reason: "The map is not available." });
      if (args.mode === "stop" || !args.id) return reply(cfg.setCameraMode(args.mode, null));
      const ref = trackRefById(cfg.tracks, args.id);
      if (ref?.kind !== "track") return reply({ changed: false, reason: `No aircraft "${args.id}" on the map.` });
      return reply(cfg.setCameraMode(args.mode, ref.key));
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Map Camera",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "startFeed",
    description:
      "Start the ADS-B feed connection. Only call when the user explicitly asks to start the feed.",
    handler: async () => {
      await startFeed();
      return "Feed started successfully.";
    },
    render: (props) =>
      createElement(ActionConfirmCard, {
        action: "start",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "stopFeed",
    description:
      "Stop the ADS-B feed connection. Only call when the user explicitly asks to stop the feed.",
    handler: async () => {
      await stopFeed();
      return "Feed stopped successfully.";
    },
    render: (props) =>
      createElement(ActionConfirmCard, {
        action: "stop",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  // --- Date/time utility ---

  // --- Display control tools ---

  useSafeFrontendTool({
    name: "getConnectionStatus",
    description:
      "Get current connection status and display state without querying the backend. Returns connection status, active mode, map theme, and sidebar state.",
    handler: async () =>
      JSON.stringify({
        connectionStatus: configRef.current.connectionStatus,
        activeMode: configRef.current.activeMode,
        mapTheme: configRef.current.mapTheme,
        sidebarOpen: configRef.current.sidebarOpen,
      }),
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Connection Status",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "toggleSidebar",
    description:
      "Toggle the left sidebar panel open or closed. Omit 'open' to toggle.",
    parameters: z.object({
      open: z
        .boolean()
        .optional()
        .describe("Set to true to open, false to close. Omit to toggle."),
    }),
    handler: async (args: { open?: boolean }) => {
      const newValue = args.open ?? !configRef.current.sidebarOpen;
      configRef.current.setSidebarOpen(newValue);
      return JSON.stringify({ sidebarOpen: newValue });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Sidebar",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "setMapTheme",
    description:
      "Set the map theme to light (day) or dark (night) mode.",
    parameters: z.object({
      theme: z.enum(["light", "dark"]).describe("Map theme: 'light' for day, 'dark' for night"),
    }),
    handler: async (args: { theme: "light" | "dark" }) => {
      configRef.current.setMapTheme(args.theme);
      return JSON.stringify({ mapTheme: args.theme });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Map Theme",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "setActiveMode",
    description:
      "Switch between live tracking mode and analysis mode.",
    parameters: z.object({
      mode: z.enum(["live", "analysis"]).describe("Active mode"),
    }),
    handler: async (args: { mode: ActiveMode }) => {
      configRef.current.setActiveMode(args.mode);
      return JSON.stringify({ activeMode: args.mode });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Active Mode",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "toggleDemoFlights",
    /*
     * Wording matters here, not just in the Python tool list: the model saw
     * "start ... simulated demo flights" and answered "start simulated flights"
     * with this tool, launching the 20 canned routes and generating nothing.
     * Keep it describing a fixed layer, and keep the pointer to the generator.
     */
    description:
      "Show or hide the built-in demo flight layer — a fixed set of pre-defined canned " +
      "routes that loop forever. It creates no aircraft. Use ONLY when the user names " +
      "this demo layer explicitly; for any request to start, run, create or simulate " +
      "their own flights use generateSimulatedTrajectory. Omit 'enabled' to toggle.",
    parameters: z.object({
      enabled: z
        .boolean()
        .optional()
        .describe("Set to true to start, false to stop. Omit to toggle."),
    }),
    handler: async (args: { enabled?: boolean }) => {
      const newValue = args.enabled ?? !configRef.current.showSimulation;
      configRef.current.setShowSimulation(() => newValue);
      return JSON.stringify({ demoFlights: newValue });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Demo Flights",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  /*
   * Simulation-agent pair.
   *
   * `generateSimulatedTrajectory` is NOT declared here. It is a backend tool:
   * defined, advertised and executed by the Python agent (server_tools.py),
   * which proxies it over A2A to adsb-simulation-agent. The same applies to
   * the historical data tools (getStorageStats, getTrajectory, ...). Per AG-UI,
   * RunAgentInput.tools carries client tools only; a test pins this boundary.
   *
   * `applySimulatedTrajectory` is the real client tool. The model never calls
   * it; the agent synthesizes the call after a successful generation so the
   * waypoint payload reaches us without passing through the LLM's context.
   */
  useSafeFrontendTool({
    name: "applySimulatedTrajectory",
    description:
      "Internal: display generated simulated aircraft on the map. Called automatically " +
      "after generateSimulatedTrajectory succeeds; never call this directly.",
    parameters: z.object({
      aircraft: z.array(z.any()).describe("Generated aircraft with timed waypoints"),
      violations: z.array(z.any()).optional(),
      summary: z.string().optional(),
    }),
    handler: async (args: {
      aircraft?: AgentTrajectory[];
      violations?: unknown[];
      summary?: string;
    }) => {
      const aircraft = (args.aircraft ?? []).filter(
        (a) => Array.isArray(a?.waypoints) && a.waypoints.length > 0,
      );
      // Deliberately does NOT touch `showSimulation`: that toggle owns the 20
      // hardcoded demo flights, and enabling it here launched all of them
      // alongside the requested aircraft. Agent trajectories render from their
      // own playback state, and the chat path auto-starts them (see page.tsx).
      configRef.current.setAgentTrajectories(aircraft);
      return JSON.stringify({
        applied: aircraft.length,
        summary: args.summary ?? `${aircraft.length} aircraft`,
      });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Simulated Aircraft",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "setLayerVisibility",
    description:
      "Show or hide map layers. Only provided layers are changed; omitted layers keep their current state. Available layers: positions, labels, rangeLines, history, density, simulation, imported, receiver, events. Weather and wind are not among them: use setWeatherLayer. To change how far back the history layer reaches (e.g. 'last 4 hours'), use setHistoryWindow.",
    parameters: z.object({
      positions: z
        .boolean()
        .optional()
        .describe(
          "Show the trail of past positions behind live aircraft (aircraft icons stay visible)",
        ),
      labels: z
        .boolean()
        .optional()
        .describe("Show hex ident / callsign labels next to live aircraft"),
      rangeLines: z
        .boolean()
        .optional()
        .describe("Show distance/bearing lines from the receiver to the selected aircraft"),
      history: z.boolean().optional().describe("Show tracks of aircraft no longer live"),
      density: z.boolean().optional().describe("Show density heatmap"),
      simulation: z
        .boolean()
        .optional()
        .describe(
          "Show the built-in demo flight layer (same canned routes as toggleDemoFlights); " +
            "does not generate aircraft",
        ),
      imported: z.boolean().optional().describe("Show imported tracks"),
      receiver: z.boolean().optional().describe("Show receiver location marker"),
      events: z.boolean().optional().describe("Show events of interest"),
    }),
    handler: async (args: {
      positions?: boolean;
      labels?: boolean;
      rangeLines?: boolean;
      history?: boolean;
      density?: boolean;
      simulation?: boolean;
      imported?: boolean;
      receiver?: boolean;
      events?: boolean;
    }) => {
      const changes: Record<string, boolean> = {};
      if (args.positions !== undefined) {
        configRef.current.setShowPositions(() => args.positions!);
        changes.positions = args.positions!;
      }
      if (args.labels !== undefined) {
        configRef.current.setShowLabels(() => args.labels!);
        changes.labels = args.labels!;
      }
      if (args.rangeLines !== undefined) {
        configRef.current.setShowRangeLines(() => args.rangeLines!);
        changes.rangeLines = args.rangeLines!;
      }
      if (args.history !== undefined) {
        configRef.current.setShowHistory(() => args.history!);
        changes.history = args.history!;
      }
      if (args.density !== undefined) {
        configRef.current.setShowDensity(() => args.density!);
        changes.density = args.density!;
      }
      if (args.simulation !== undefined) {
        configRef.current.setShowSimulation(() => args.simulation!);
        changes.simulation = args.simulation!;
      }
      if (args.imported !== undefined) {
        configRef.current.setShowImported(() => args.imported!);
        changes.imported = args.imported!;
      }
      if (args.receiver !== undefined) {
        configRef.current.setShowReceiver(() => args.receiver!);
        changes.receiver = args.receiver!;
      }
      if (args.events !== undefined) {
        configRef.current.setShowEvents(() => args.events!);
        changes.events = args.events!;
      }
      return JSON.stringify({ updated: changes });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Layer Visibility",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "setHistoryWindow",
    description:
      "Set the time depth of the history tracks layer: show only aircraft last seen within a window of hours before now " +
      "(e.g. 'history from the last 4 hours' → depthHours=4). Also turns the history layer on. " +
      "The window cannot reach further back than the history retention (retentionHours in context); a deeper request " +
      "is clamped and the result says so. Use setLayerVisibility only to hide the layer.",
    parameters: z.object({
      depthHours: z
        .number()
        .describe("How many hours of history to show, counted back from the window's newer end"),
      endHoursAgo: z
        .number()
        .optional()
        .describe("Newer end of the window in hours before now; omit or 0 for 'until now'"),
    }),
    handler: async (args: { depthHours: number; endHoursAgo?: number }) => {
      if (!(args.depthHours > 0)) {
        return JSON.stringify({ error: "depthHours must be a positive number of hours" });
      }
      const c = configRef.current;
      const w = historyWindowToSlider(c.trackHistoryHours, args.depthHours, args.endHoursAgo ?? 0);
      c.setHistoryTimeRange(w.sliderMin, w.sliderMax);
      c.setShowHistory(() => true);
      return JSON.stringify({
        fromHoursAgo: w.fromHoursAgo,
        toHoursAgo: w.toHoursAgo,
        retentionHours: c.trackHistoryHours,
        clamped: w.clamped,
        historyLayerShown: true,
        ...(w.clamped && {
          note:
            `History only holds the last ${c.trackHistoryHours} h. To go further back, the user must raise ` +
            "Track History in Settings (1–72 h); older data appears after the app restarts.",
        }),
      });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "History Window",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "setColorMode",
    description:
      "Set how aircraft tracks are colored. 'plot' colors each position by altitude; 'track' colors the entire track uniformly.",
    parameters: z.object({
      liveColorMode: z
        .enum(["plot", "track"])
        .optional()
        .describe("Color mode for live tracks"),
      historyColorMode: z
        .enum(["plot", "track"])
        .optional()
        .describe("Color mode for history tracks"),
    }),
    handler: async (args: {
      liveColorMode?: AltitudeColorMode;
      historyColorMode?: AltitudeColorMode;
    }) => {
      if (args.liveColorMode) configRef.current.setLiveColorMode(args.liveColorMode);
      if (args.historyColorMode)
        configRef.current.setHistoryColorMode(args.historyColorMode);
      return JSON.stringify({
        liveColorMode: args.liveColorMode ?? configRef.current.liveColorMode,
        historyColorMode: args.historyColorMode ?? configRef.current.historyColorMode,
      });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Color Mode",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "setDensityConfig",
    description:
      "Configure the density heatmap: metric type, altitude range filter, and tooltip detail level.",
    parameters: z.object({
      metric: z
        .enum(["positions", "aircraft", "altitude", "altitude_min", "altitude_max"])
        .optional()
        .describe("What to visualize in the density layer"),
      altitudeMin: z.number().optional().describe("Min altitude filter in feet (0-50000)"),
      altitudeMax: z.number().optional().describe("Max altitude filter in feet (0-50000)"),
      tooltipMode: z
        .enum(["compact", "extended", "off"])
        .optional()
        .describe("Tooltip detail level on hover; 'off' shows no tooltip"),
    }),
    handler: async (args: {
      metric?: DensityMetric;
      altitudeMin?: number;
      altitudeMax?: number;
      tooltipMode?: DensityTooltipMode;
    }) => {
      if (args.metric) configRef.current.setDensityMetric(args.metric);
      if (args.altitudeMin !== undefined)
        configRef.current.setDensityAltitudeMin(args.altitudeMin);
      if (args.altitudeMax !== undefined)
        configRef.current.setDensityAltitudeMax(args.altitudeMax);
      if (args.tooltipMode) configRef.current.setDensityTooltipMode(args.tooltipMode);
      return JSON.stringify({
        metric: args.metric ?? configRef.current.densityMetric,
        altitudeMin: args.altitudeMin ?? configRef.current.densityAltitudeMin,
        altitudeMax: args.altitudeMax ?? configRef.current.densityAltitudeMax,
        tooltipMode: args.tooltipMode ?? configRef.current.densityTooltipMode,
      });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Density Config",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "setEventFilter",
    description:
      "Configure how events of interest are filtered: show all, upcoming N days, or a specific time range.",
    parameters: z.object({
      mode: z
        .enum(["all", "upcoming", "range"])
        .optional()
        .describe("Filter mode"),
      upcomingDays: z.number().optional().describe("Number of days for upcoming filter"),
      timeRangeStartMs: z
        .number()
        .optional()
        .describe("Start of time range in ms since epoch"),
      timeRangeEndMs: z
        .number()
        .optional()
        .describe("End of time range in ms since epoch"),
    }),
    handler: async (args: {
      mode?: EventFilterMode;
      upcomingDays?: number;
      timeRangeStartMs?: number;
      timeRangeEndMs?: number;
    }) => {
      if (args.mode) configRef.current.setEventFilterMode(args.mode);
      if (args.upcomingDays !== undefined)
        configRef.current.setEventUpcomingDays(args.upcomingDays);
      if (args.timeRangeStartMs !== undefined)
        configRef.current.setEventTimeRangeStart(args.timeRangeStartMs);
      if (args.timeRangeEndMs !== undefined)
        configRef.current.setEventTimeRangeEnd(args.timeRangeEndMs);
      return JSON.stringify({
        mode: args.mode ?? configRef.current.eventFilterMode,
        upcomingDays: args.upcomingDays ?? configRef.current.eventUpcomingDays,
      });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Event Filter",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  // --- Weather tools ---
  //
  // The snapshot lives in the frontend (Tauri state -> useWeatherSnapshot);
  // the agent's tool server has no weather, so these are client tools.

  useSafeFrontendTool({
    name: "setWeatherLayer",
    description:
      "Show or hide the weather layer (winds aloft from a weather model) and choose what it draws: the level, wind barbs, and animated wind particles coloured by speed. Only provided fields change. This is the only tool that controls weather or wind on the map; to read wind values use getWindAloft.",
    parameters: z.object({
      enabled: z.boolean().optional().describe("Show (true) or hide (false) the weather layer"),
      level: z
        .string()
        .optional()
        .describe(
          "'SFC' for the surface, a pressure level such as '250 hPa', or a flight level such as 'FL340' (mapped to the nearest level available)",
        ),
      barbs: z.boolean().optional().describe("Draw wind barbs at the grid points"),
      particles: z.boolean().optional().describe("Animate particles that move with the wind"),
    }),
    handler: async (args: { enabled?: boolean; level?: string; barbs?: boolean; particles?: boolean }) => {
      const weather = configRef.current.weather;
      if (!weather) return JSON.stringify({ error: "Weather is unavailable in this view." });
      // Live-only: recorded weather comes out of DuckDB, not MQTT, so a socket
      // session can still control the layer while browsing history.
      if (weather.availability === "unsupported_source" && weather.isLive !== false) {
        return JSON.stringify({ error: WEATHER_NEEDS_MQTT });
      }

      // Validate everything before applying anything: a bad level must not
      // leave the layer half-changed.
      let level = weather.level;
      if (args.level !== undefined) {
        const levels = weather.snapshot ? availableLevels(weather.snapshot) : [];
        const resolved = resolveWeatherLevel(args.level, levels);
        if ("error" in resolved) return JSON.stringify(resolved);
        level = resolved.level;
      }

      const barbs = args.barbs ?? weather.showBarbs;
      const particles = args.particles ?? weather.showParticles;
      // Asking for barbs or particles with the layer off would visibly do nothing.
      const shown = args.enabled ?? (args.barbs === true || args.particles === true ? true : weather.show);

      if (args.enabled !== undefined || shown !== weather.show) weather.setShowWeather(shown);
      if (args.level !== undefined) weather.setWeatherLevel(level);
      if (args.barbs !== undefined) weather.setShowWeatherBarbs(barbs);
      if (args.particles !== undefined) weather.setShowWeatherParticles(particles);

      return JSON.stringify({
        shown,
        level: levelLabel(level),
        barbs,
        particles,
        validity: weatherValidity(weather.snapshot, Date.now()),
      });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Weather Layer",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "getWindAloft",
    description:
      "Read the wind from the weather model: direction it blows FROM (degrees true) and speed (knots). For an aircraft (hexIdent or callsign) it reads at the aircraft's own altitude and adds headwindKt/crosswindKt along its track (negative headwind = tailwind, negative crosswind = from the left). Otherwise it reads at a latitude/longitude, or over the receiver when no position is given, on the level shown on the map unless level or altitudeFt is given. Read-only: changes nothing on the map.",
    parameters: z.object({
      hexIdent: z.string().optional().describe("ICAO hex ident or callsign of a currently tracked aircraft"),
      latitude: z.number().optional().describe("Latitude in degrees (with longitude)"),
      longitude: z.number().optional().describe("Longitude in degrees (with latitude)"),
      altitudeFt: z.number().optional().describe("Pressure altitude in feet; takes precedence over level"),
      level: z
        .string()
        .optional()
        .describe("'SFC', a pressure level such as '250 hPa', or a flight level such as 'FL340'"),
    }),
    handler: async (args: {
      hexIdent?: string;
      latitude?: number;
      longitude?: number;
      altitudeFt?: number;
      level?: string;
    }) => {
      const current = configRef.current;
      const weather = current.weather;
      if (!weather) return JSON.stringify({ error: "Weather is unavailable in this view." });
      if (weather.availability === "unsupported_source" && weather.isLive !== false) {
        return JSON.stringify({ error: WEATHER_NEEDS_MQTT });
      }
      const snapshot = weather.snapshot;
      if (!snapshot) {
        // "Has not arrived yet" is a live sentence: in history mode it invites
        // the agent to wait for something that is never coming.
        return JSON.stringify({
          error:
            weather.isLive === false
              ? "No weather was recorded for the time being viewed."
              : "No weather snapshot has arrived yet. The weather service publishes one when it connects, then hourly.",
        });
      }

      let level = weather.level;
      if (args.level !== undefined) {
        const resolved = resolveWeatherLevel(args.level, availableLevels(snapshot));
        if ("error" in resolved) return JSON.stringify(resolved);
        level = resolved.level;
      }

      let lat: number;
      let lon: number;
      let altitudeFt = args.altitudeFt;
      let trackDeg: number | null = null;
      let identity: { hexIdent: string; callsign: string | null } | null = null;

      if (args.hexIdent) {
        const needle = args.hexIdent.trim().toUpperCase();
        const found = current.tracks.find(
          (t) => t.hex_ident.toUpperCase() === needle || (t.callsign ?? "").trim().toUpperCase() === needle,
        );
        if (!found) {
          return JSON.stringify({ error: `Aircraft ${args.hexIdent} is not in the current tracks.` });
        }
        if (found.latitude == null || found.longitude == null) {
          return JSON.stringify({ error: `Aircraft ${args.hexIdent} has no position yet.` });
        }
        lat = found.latitude;
        lon = found.longitude;
        // An explicit level means "what if it were up there", so the
        // aircraft's own altitude only applies when neither was asked for.
        altitudeFt ??= args.level === undefined ? (found.altitude ?? undefined) : undefined;
        trackDeg = found.track ?? null;
        identity = { hexIdent: found.hex_ident, callsign: found.callsign ?? null };
      } else if (args.latitude !== undefined && args.longitude !== undefined) {
        lat = args.latitude;
        lon = args.longitude;
      } else if (current.receiverLocation) {
        lat = current.receiverLocation.lat;
        lon = current.receiverLocation.lng;
      } else {
        return JSON.stringify({
          error: "Give an aircraft or a latitude/longitude: no receiver location is configured.",
        });
      }

      const report = windReport(snapshot, { lat, lon, altitudeFt, level, trackDeg }, Date.now());
      if ("error" in report) return JSON.stringify(report);
      /* windReport measures validity and staleness against the wall clock,
         which is the right question for live weather and the wrong one for a
         recorded hour -- it would hand the agent "valid 2 d ago, stale: true"
         for a snapshot that describes the viewed time exactly. windReport
         itself is left alone: its other callers are all live. */
      if (weather.isLive === false && weather.viewTimeMs != null) {
        report.validity = describeRecordedValidity(snapshot.valid_time_ms, weather.viewTimeMs);
        report.stale = isOffHour(snapshot, weather.viewTimeMs);
      }
      return JSON.stringify({ ...identity, position: { lat, lng: lon }, ...report });
    },
    render: (props) =>
      createElement(DisplaySettingCard, {
        setting: "Wind",
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  // --- Simulation scenario tools ---
  //
  // A *scenario* is a saved, named collection of trajectories with start
  // offsets. These descriptions deliberately speak of saved collections and
  // never of generating or starting aircraft: `generateSimulatedTrajectory`
  // owns those verbs, and description collisions have silently misrouted calls
  // in this app before (see the toggleDemoFlights note above).

  useSafeFrontendTool({
    name: "listScenarios",
    description:
      "List the user's saved simulation scenarios. A scenario is a stored, named collection of previously generated trajectories with their start offsets. Read-only: this neither generates aircraft nor starts playback.",
    parameters: z.object({}),
    handler: async () => {
      const scenarios = configRef.current.scenarios;
      if (!scenarios) return JSON.stringify({ error: "Scenarios are unavailable." });
      if (scenarios.storageUnavailable) {
        return JSON.stringify({
          error: "Scenarios need the local database, which is unavailable.",
        });
      }
      return JSON.stringify({
        activeScenarioId: scenarios.activeScenarioId,
        scenarios: scenarios.scenarios.map((s) => ({
          id: s.id,
          name: s.name,
          trackCount: s.track_count,
          updatedAtMs: s.updated_at_ms,
        })),
      });
    },
    render: (props) =>
      createElement(ScenarioCard, {
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "getScenario",
    description:
      "Open a saved scenario by id and make it the active one, returning the tracks it contains with their callsigns and start offsets. Use listScenarios first to find the id.",
    parameters: z.object({
      scenarioId: z.string().describe("Id of the saved scenario to open"),
    }),
    handler: async (args: { scenarioId: string }) => {
      const scenarios = configRef.current.scenarios;
      if (!scenarios) return JSON.stringify({ error: "Scenarios are unavailable." });

      const found = await getScenarioCommand(args.scenarioId);
      scenarios.selectScenario(args.scenarioId);
      return JSON.stringify({
        id: found.scenario.id,
        name: found.scenario.name,
        // So the assistant can answer "what is this scenario about?" and can
        // refine an existing description rather than overwriting it blind.
        description: found.scenario.description,
        tracks: found.tracks.map((t) => ({
          trackId: t.id,
          callsign: t.callsign,
          category: t.category,
          startOffsetS: t.start_offset_s,
        })),
      });
    },
    render: (props) =>
      createElement(ScenarioCard, {
        status: toCardStatus(props.status),
        result: props.result,
      }),
  });

  useSafeFrontendTool({
    name: "createScenario",
    description:
      "Create a new empty saved scenario with the given name and make it active. Only call when the user explicitly asks to create or start a new scenario. This creates no aircraft — use generateSimulatedTrajectory for that.",
    parameters: z.object({
      name: z.string().describe("Name for the new scenario"),
      description: z.string().optional().describe("Optional description"),
    }),
    handler: async (args: { name: string; description?: string }) => {
      const scenarios = configRef.current.scenarios;
      if (!scenarios) return JSON.stringify({ error: "Scenarios are unavailable." });

      const created = await scenarios.createScenario({
        name: args.name,
        description: args.description ?? null,
      });
      return JSON.stringify({ id: created.id, name: created.name, created: true });
    },
    render: (props) =>
      createElement(ActionConfirmCard, {
        action: "start",
        status: toCardStatus(props.status),
        result: props.status === "complete" ? "Scenario created." : props.result,
      }),
  });

  useSafeFrontendTool({
    name: "renameScenario",
    description:
      "Change the title of a saved scenario — its name only, not its description or its tracks. Use setScenarioDescription to write what the scenario is about.",
    parameters: z.object({
      scenarioId: z.string().describe("Id of the scenario to rename"),
      name: z.string().describe("New name"),
    }),
    handler: async (args: { scenarioId: string; name: string }) => {
      const scenarios = configRef.current.scenarios;
      if (!scenarios) return JSON.stringify({ error: "Scenarios are unavailable." });

      await scenarios.renameScenario(args.scenarioId, args.name);
      return JSON.stringify({ id: args.scenarioId, name: args.name, renamed: true });
    },
    render: (props) =>
      createElement(ActionConfirmCard, {
        action: "start",
        status: toCardStatus(props.status),
        result: props.status === "complete" ? "Scenario renamed." : props.result,
      }),
  });

  useSafeFrontendTool({
    name: "setScenarioDescription",
    // Deliberately worded against renameScenario (which writes the *name*) and
    // createEventOfInterest (which also has a `description` field): this one
    // says "scenario" and "not its name" so the model can tell them apart.
    description:
      "Write or replace the description of a saved scenario — the prose summary of what happens in it, not its name. Use it when the user asks you to describe, summarise or re-describe a scenario. Read it back with getScenario.",
    parameters: z.object({
      description: z
        .string()
        .describe("The description text. Pass an empty string to clear it."),
      scenarioId: z
        .string()
        .optional()
        .describe("Id of the scenario. Defaults to the active one."),
    }),
    handler: async (args: { description: string; scenarioId?: string }) => {
      const scenarios = configRef.current.scenarios;
      if (!scenarios) return JSON.stringify({ error: "Scenarios are unavailable." });
      if (scenarios.storageUnavailable) {
        return JSON.stringify({
          error: "Scenarios need the local database, which is unavailable.",
        });
      }

      const id = args.scenarioId ?? scenarios.activeScenarioId;
      if (id === null || id === undefined) {
        return JSON.stringify({
          error: "There is no active scenario to describe. Select or create one first.",
        });
      }

      await scenarios.setDescription(id, args.description);
      return JSON.stringify({ id, description: args.description, saved: true });
    },
    render: (props) =>
      createElement(ActionConfirmCard, {
        action: "start",
        status: toCardStatus(props.status),
        result: props.status === "complete" ? "Description saved." : props.result,
      }),
  });

  useSafeFrontendTool({
    name: "deleteScenario",
    description:
      "Permanently delete a saved scenario and every track stored in it. This cannot be undone. Only call when the user explicitly asks to delete that specific scenario by name or id.",
    parameters: z.object({
      scenarioId: z.string().describe("Id of the scenario to delete"),
    }),
    handler: async (args: { scenarioId: string }) => {
      const scenarios = configRef.current.scenarios;
      if (!scenarios) return JSON.stringify({ error: "Scenarios are unavailable." });

      await scenarios.removeScenario(args.scenarioId);
      return JSON.stringify({ id: args.scenarioId, deleted: true });
    },
    render: (props) =>
      createElement(ActionConfirmCard, {
        action: "stop",
        status: toCardStatus(props.status),
        result: props.status === "complete" ? "Scenario deleted." : props.result,
      }),
  });

  useSafeFrontendTool({
    name: "addTrajectoryToScenario",
    description:
      "Save ONE newly generated trajectory into the active scenario, so it persists and replays with the scenario. Identify it by callsign or ICAO hex. Generate the aircraft first with generateSimulatedTrajectory. Aircraft already saved in the scenario are also on screen — do not re-add those, and do not call this once per aircraft on screen; use getScenario to see what is already saved.",
    parameters: z.object({
      identifier: z
        .string()
        .describe("Callsign or ICAO hex of a trajectory currently on screen"),
      startOffsetS: z
        .number()
        .optional()
        .describe("Seconds into the scenario at which this aircraft appears. Defaults to 0"),
    }),
    handler: async (args: { identifier: string; startOffsetS?: number }) => {
      const scenarios = configRef.current.scenarios;
      if (!scenarios) return JSON.stringify({ error: "Scenarios are unavailable." });
      if (scenarios.activeScenarioId === null) {
        return JSON.stringify({
          error: "No scenario is selected. Create or open one first.",
        });
      }

      const needle = args.identifier.trim().toUpperCase();

      /*
       * Refuse anything the scenario already holds.
       *
       * `agentTrajectories` is DERIVED — the saved scenario tracks concatenated
       * with the staged ones — so aircraft already in the scenario are equally
       * "on screen" and match here just as readily. Without this guard,
       * `addTrajectory` called `uniqueHexIdent`, which renamed the colliding
       * hex and inserted a SECOND row: asking chat to add one aircraft
       * recreated the ones already saved.
       *
       * Matched on callsign as well as hex, and callsign is the load-bearing
       * half: a duplicate created before this fix carries a renamed hex
       * (`AAA111-2`) but the original callsign. Callsign is also how every
       * other scenario tool addresses a track, so uniqueness within a scenario
       * is already an invariant these tools depend on.
       */
      const existing = scenarios.tracks.find(
        (t) =>
          t.hex_ident.toUpperCase() === needle || t.callsign.toUpperCase() === needle,
      );
      if (existing) {
        return JSON.stringify({
          added: false,
          alreadyInScenario: true,
          trackId: existing.id,
          callsign: existing.callsign,
          startOffsetS: existing.start_offset_s,
          message: `${existing.callsign} is already in this scenario.`,
        });
      }

      const match = configRef.current.agentTrajectories.find(
        (t) =>
          t.hex_ident.toUpperCase() === needle || t.callsign.toUpperCase() === needle,
      );
      if (!match) {
        return JSON.stringify({
          error: `No generated trajectory matches "${args.identifier}".`,
        });
      }

      // Second guard, on the resolved aircraft rather than the search term: the
      // needle may have matched by hex while the scenario holds that callsign
      // under a different hex, or vice versa.
      const sameAircraft = scenarios.tracks.find(
        (t) =>
          t.hex_ident.toUpperCase() === match.hex_ident.toUpperCase() ||
          t.callsign.toUpperCase() === match.callsign.toUpperCase(),
      );
      if (sameAircraft) {
        return JSON.stringify({
          added: false,
          alreadyInScenario: true,
          trackId: sameAircraft.id,
          callsign: sameAircraft.callsign,
          startOffsetS: sameAircraft.start_offset_s,
          message: `${sameAircraft.callsign} is already in this scenario.`,
        });
      }

      const saved = await scenarios.addTrajectory(match, args.startOffsetS ?? 0);
      return JSON.stringify({
        trackId: saved.id,
        callsign: saved.callsign,
        startOffsetS: saved.start_offset_s,
        added: true,
      });
    },
    render: (props) =>
      createElement(ActionConfirmCard, {
        action: "start",
        status: toCardStatus(props.status),
        result: props.status === "complete" ? "Added to the scenario." : props.result,
      }),
  });

  useSafeFrontendTool({
    name: "removeTrackFromScenario",
    description:
      "Remove one saved track from the active scenario. Identify it by callsign; use getScenario to see what the scenario contains.",
    parameters: z.object({
      identifier: z.string().describe("Callsign of the saved track to remove"),
    }),
    handler: async (args: { identifier: string }) => {
      const scenarios = configRef.current.scenarios;
      if (!scenarios) return JSON.stringify({ error: "Scenarios are unavailable." });

      const needle = args.identifier.trim().toUpperCase();
      const match = scenarios.tracks.find(
        (t) =>
          t.callsign.toUpperCase() === needle || t.hex_ident.toUpperCase() === needle,
      );
      if (!match) {
        return JSON.stringify({
          error: `The active scenario has no track called "${args.identifier}".`,
        });
      }

      await scenarios.removeTrack(match.id);
      return JSON.stringify({ trackId: match.id, removed: true });
    },
    render: (props) =>
      createElement(ActionConfirmCard, {
        action: "stop",
        status: toCardStatus(props.status),
        result: props.status === "complete" ? "Removed from the scenario." : props.result,
      }),
  });

  useSafeFrontendTool({
    name: "setTrackStartOffset",
    description:
      "Set how many seconds into the scenario a saved track appears — for example making an aircraft show up 90 seconds in. Identify the track by callsign.",
    parameters: z.object({
      identifier: z.string().describe("Callsign of the saved track"),
      startOffsetS: z
        .number()
        .describe("Seconds from the start of the scenario at which it appears"),
    }),
    handler: async (args: { identifier: string; startOffsetS: number }) => {
      const scenarios = configRef.current.scenarios;
      if (!scenarios) return JSON.stringify({ error: "Scenarios are unavailable." });

      const needle = args.identifier.trim().toUpperCase();
      const match = scenarios.tracks.find(
        (t) =>
          t.callsign.toUpperCase() === needle || t.hex_ident.toUpperCase() === needle,
      );
      if (!match) {
        return JSON.stringify({
          error: `The active scenario has no track called "${args.identifier}".`,
        });
      }

      const offset = Math.max(0, args.startOffsetS);
      await scenarios.setTrackOffset(match.id, offset);
      return JSON.stringify({
        trackId: match.id,
        callsign: match.callsign,
        startOffsetS: offset,
      });
    },
    render: (props) =>
      createElement(ActionConfirmCard, {
        action: "start",
        status: toCardStatus(props.status),
        result: props.status === "complete" ? "Start offset updated." : props.result,
      }),
  });
}
