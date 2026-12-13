"use client";
import { Profiler, useState, useCallback, useMemo, useEffect, useReducer, useRef } from "react";
import { Map as AircraftMap, type CameraTarget, type CenterOnFn } from "@/components/Map";
import { AircraftTable } from "@/components/AircraftTable";
import { MetricsBar } from "@/components/MetricsBar";
import { PerfOverlay, PERF_OVERLAY_DEFAULT_ON } from "@/components/PerfOverlay";
import { onPerfRender } from "@/lib/perf/perf-recorder";
import { useAircraftTrackingContext } from "@/contexts/AircraftTrackingContext";
import { ConnectionStatusIndicator } from "@/components/ConnectionStatus";
import { ResizeHandle } from "@/components/ResizeHandle";
import { LeftPanel } from "@/components/LeftPanel";
import { useDensityIntensity } from "@/hooks/useDensityIntensity";
import { useTrackIntensity } from "@/hooks/useTrackIntensity";
import { selectDensityTracks } from "@/lib/density-tracks";
import { DEFAULT_RESOLUTION_TABLE, normalizeResolutionTable, withResolution } from "@/lib/h3-zoom-resolution";
import { AircraftDetailsPanel } from "@/components/AircraftDetailsPanel";
import { useWeatherSnapshot } from "@/hooks/useWeatherSnapshot";
import { useOpenSky } from "@/hooks/useOpenSky";
import { useAisVessels } from "@/hooks/useAisVessels";
import { useAisStations } from "@/hooks/useAisStations";
import { useOpenSkyWatch } from "@/hooks/useOpenSkyWatch";
import { useOpenSkyHistory } from "@/hooks/useOpenSkyHistory";
import { useOpenSkyFollow } from "@/hooks/useOpenSkyFollow";
import { openSkyMenuItems, type MenuItem } from "@/lib/opensky-menu";
import { TrackContextMenu } from "@/components/TrackContextMenu";
import type { OpenSkyDetails } from "@/components/OpenSkyGapSection";
import type { OpenSkyHistoryDetails } from "@/components/OpenSkyHistorySection";
import { historyCost, openSkyHistoryScope, historyMapData, historyUnavailable } from "@/lib/opensky-history";
import {
  drawableExternal,
  EMPTY_OPENSKY_MAP,
  hexKey,
  isIcao24,
  openSkyFollowStatus,
  pinningArea,
  polledAreas,
  shownAreas,
  hiddenAreaIds,
  hiddenOnlyByAreas,
  canActivateArea,
  openSkyMapData,
  openSkyTraceKey,
  openSkyTraceOwners,
  selectionHex,
  visibleExternal,
  withoutHiddenTraces,
  type ExternalTrack,
  type OpenSkyArea,
  type OpenSkyMode,
  type OpenSkyTrack,
} from "@/lib/opensky";
import { useAirspaces } from "@/hooks/useAirspaces";
import { DEFAULT_AIRSPACE_OPACITY, airspacesAt, airspaceTypes, filterByType } from "@/lib/airspace";
import { DEFAULT_METAR_OPACITY, filterByCategory, metarCategories, type CategoryKey } from "@/lib/metar";
import { useMetars } from "@/hooks/useMetars";
import { useRadar } from "@/hooks/useRadar";
import { useCloudLayer } from "@/hooks/useCloudLayer";
import { DEFAULT_CLOUD_PRODUCT, DEFAULT_CLOUDS_OPACITY, type CloudProduct } from "@/lib/clouds";
import { useFrameAnimation, useRadarFrames } from "@/hooks/useRadarFrames";
import { RadarTimeline } from "@/components/RadarTimeline";
import { animationView, DEFAULT_RADAR_OPACITY, latestView } from "@/lib/radar";
import { DEFAULT_WIND_PARTICLE_OPACITY, WIND_FIELD_OPACITY } from "@/lib/map-gl/layers/weather";
import { flagFor, opacityFor, withFlag, withOpacity, type ThemeOpacity, type ThemeSetting } from "@/lib/theme-settings";

const PARTICLES_OPACITY_DEFAULTS: ThemeOpacity = { dark: DEFAULT_WIND_PARTICLE_OPACITY, light: DEFAULT_WIND_PARTICLE_OPACITY };
const FIELD_OPACITY_DEFAULTS: ThemeOpacity = { dark: WIND_FIELD_OPACITY, light: WIND_FIELD_OPACITY };
const WIND_LAYER_OFF: ThemeSetting<boolean> = { dark: false, light: false };
import { DEFAULT_DEPTH_OPACITY, DEFAULT_SEAMARK_OPACITY, type SeaSettings } from "@/lib/sea";
import { useSeamarks } from "@/hooks/useSeamarks";
import { DEFAULT_RELIEF_OPACITY } from "@/lib/relief";
import { DEFAULT_BUILDINGS_OPACITY } from "@/lib/buildings";
import { DEFAULT_TRANSITION_ALTITUDE_FT, nearestQnh } from "@/lib/qnh";

/** Stable default for the hidden airspace types (a literal would be a new array per render). */
const NO_HIDDEN_TYPES: number[] = [];
const NO_AIS_TRACKS: AisTrack[] = [];
const NO_HIDDEN_CATEGORIES: CategoryKey[] = [];
import { useHistoricalWeather } from "@/hooks/useHistoricalWeather";
import { availableLevels, isOffHour, isStale, type WeatherLevel } from "@/lib/weather";
import {
  selectAircraftWind,
  selectMapWeather,
  tracksTimeSpan,
  weatherTimesFor,
  type WeatherHistoryView,
} from "@/lib/weather-history";
import { DBHistoryPanel } from "@/components/DBHistoryPanel";
import { DBHistoryContent } from "@/components/DBHistoryContent";
import { SqlWorkbookPanel, SqlTabControls, type SqlDock } from "@/components/sql-workbook/SqlWorkbookPanel";
import { SqlWorkbookContent } from "@/components/sql-workbook/SqlWorkbookContent";
import { useSqlWorkbook } from "@/hooks/useSqlWorkbook";
import { useSqlLibrary } from "@/hooks/useSqlLibrary";
import { AIChatPanel } from "@/components/AIChatPanel";
import { AIChatContent } from "@/components/AIChatContent";
import { useChatThreadId } from "@/hooks/useChatThreadId";
import { EventsOfInterestPanel } from "@/components/EventsOfInterestPanel";
import { EventsOfInterestContent } from "@/components/EventsOfInterestContent";
import { EventFormDialog } from "@/components/EventFormDialog";
import { MapContextMenu } from "@/components/MapContextMenu";
import { WhatIsHere } from "@/components/WhatIsHere";
import { useGroundElevation } from "@/hooks/useGroundElevation";
import { useFlightInfo } from "@/hooks/useFlightInfo";
import { flightPath, isSimulatedTrack } from "@/lib/flight-info";
import { whatIsHere } from "@/lib/commands";
import type { WhatIsHereResult } from "@/lib/terrain";
import { countMatching, matchesFilters, useAircraftTracks } from "@/hooks/useAircraftTracks";
import { useSimulatedTracks } from "@/hooks/useSimulatedTracks";
import { useAgentSimulatedTracks } from "@/hooks/useAgentSimulatedTracks";
import type { SimulateRequest } from "@/lib/simulate-api";
import { useTrajectoryPlayback } from "@/hooks/useTrajectoryPlayback";
import { useScenarioPlayback } from "@/hooks/useScenarioPlayback";
import { useScenarios } from "@/hooks/useScenarios";
import { visibleRouteTrajectories } from "@/lib/trajectory-playback";
import { toggleScopedVisibility } from "@/lib/track-visibility";
import { mergeScenarioPlayback } from "@/lib/scenario-playback";
import {
  dedupeTrajectoriesByHex,
  stageTrajectories,
  trackToTrajectory,
} from "@/lib/scenario-convert";
import { SimulationPanel } from "@/components/SimulationPanel";
import { ScenarioBar } from "@/components/ScenarioBar";
import type { AgentTrajectory } from "@/lib/simulation-data";
import { useMetrics } from "@/hooks/useMetrics";
import { useRateHistory } from "@/hooks/useRateHistory";
import { useConnectionStatus } from "@/hooks/useConnectionStatus";
import { useRecordingState } from "@/hooks/useRecordingState";
import { useEventsOfInterest } from "@/hooks/useEventsOfInterest";
import { useCopilotTools } from "@/hooks/useCopilotTools";
import { useCopilotContext } from "@/hooks/useCopilotContext";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import {
  allSavedFilters,
  removeSavedFilter,
  resolveFilters,
  sanitizeSavedFilters,
  upsertSavedFilter,
  type SavedFilterDraft,
} from "@/lib/saved-filters";
import { startFeed, stopFeed, getConfig, getStack, getStorageStatus, releaseStorage, reclaimStorage, exportDatabase, previewImportDatabase, importDatabase, swapDatabase, getStorageStats, startSharing, stopSharing, sharingStatus } from "@/lib/commands";
import { exportTracksToFile, importTracksFromFile } from "@/lib/file-io";
import { listen } from "@tauri-apps/api/event";
import { ask, message, save, open } from "@tauri-apps/plugin-dialog";
import { filterHistoryByTimeRange, sliderToHistoryWindow } from "@/lib/history-time-filter";
import { DEFAULT_FILTERS, trackKey } from "@/lib/types";
import {
  geoBarycenter,
  makeLocator,
  resolveTargets,
  trackPoint,
  vesselPoint,
  type CenterResult,
  type EntityRef,
  type GeoPoint,
} from "@/lib/center-on";
import { useCenterOnShortcut } from "@/hooks/useCenterOnShortcut";
import { addFocusState, cameraModeMenuItems, cameraModeReducer, focusMembers, focusPoints, type CameraModeKind, type CameraModeRequest, type CameraModeResult } from "@/lib/camera-mode";
import { useCameraModeShortcuts } from "@/hooks/useCameraModeShortcuts";
import type { AircraftTrack, ActiveMode, Config, Filters, DensityMetric, DensityTooltipMode, AltitudeColorMode, TrackSection, StorageAvailability, ShareStatus, CreateEventOfInterest, UpdateEventOfInterest, EventOfInterest, EventFilterMode, MapPickResult, RejectedPosition } from "@/lib/types";
import type { SelectEvent } from "@/components/AircraftTable";
import type { FocusList } from "@/components/CameraModeControls";
import { ModeTabs, type AisTab } from "@/components/ModeTabs";
import { LiveAisContent } from "@/components/ais/LiveAisContent";
import { VesselInfo } from "@/components/ais/VesselInfo";
import { AisAnalysisContent } from "@/components/ais/AisAnalysisContent";
import { positionedVessels } from "@/lib/ais";
import type { AisTrack } from "@/lib/ais-analysis";
import Link from "next/link";
import { resolveStage } from "@/lib/stage";
import { resolveReceiverLocation } from "@/lib/receivers";
import { useReceivers } from "@/hooks/useReceivers";
import { ReceiverSelector } from "@/components/ReceiverSelector";
import { rangeLineTargets } from "@/lib/range-line";

/** Base window/header title. `tauri.conf.json` sets the same string. */
const APP_TITLE = "ADS-B Aircraft Tracker";

const MIN_TABLE_HEIGHT = 150;
const MAX_TABLE_HEIGHT_VH = 0.5; // 50vh

export default function Dashboard() {
  // Mount gate: the layout below is driven by ~30 useLocalStorage values read synchronously on the
  // client, which don't exist at static-export build time. Rendering a neutral placeholder until
  // after hydration keeps the first client render identical to the prerendered HTML (no hydration
  // mismatch) and avoids a flash of default layout — the UI appears once with the restored state.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const [activeMode, setActiveMode] = useLocalStorage<ActiveMode>("adsb-active-mode", "live");
  const [liveFilters, setLiveFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [analysisFilters, setAnalysisFilters] = useState<Filters>(DEFAULT_FILTERS);
  const activeFilters = activeMode === "live" ? liveFilters : analysisFilters;
  const setActiveFilters = activeMode === "live" ? setLiveFilters : setAnalysisFilters;
  const [error, setError] = useState<string | null>(null);
  const [mapTheme, setMapTheme] = useLocalStorage<"light" | "dark">("adsb-map-theme", "dark");
  const [densityIntensity, setDensityIntensity] = useDensityIntensity(mapTheme);
  // Selection / Focus contrast, one setting per mode (Display Layers).
  const [trackIntensity, setTrackIntensity] = useTrackIntensity(activeMode);
  const [tableHeight, setTableHeight] = useLocalStorage<number>("adsb-table-height", 256);
  const [sidebarOpen, setSidebarOpen] = useLocalStorage<boolean>("adsb-sidebar-open", true);
  const [sidebarWidth, setSidebarWidth] = useLocalStorage<number>("adsb-sidebar-width", 224);
  const [trajectoryStyle] = useLocalStorage<"line" | "dots">("adsb-trajectory-style", "line");
  const [detailsPanelOpen, setDetailsPanelOpen] = useLocalStorage<boolean>("adsb-details-panel-open", true);
  const [detailsPanelWidth, setDetailsPanelWidth] = useLocalStorage<number>("adsb-details-panel-width", 280);
  const [showHistory, setShowHistory] = useLocalStorage<boolean>("adsb-show-history", false);
  // The looked-up route's path on the map; the details panel's eye toggles it.
  const [showFlightPath, setShowFlightPath] = useLocalStorage<boolean>("adsb-show-flight-path", true);
  const [showDensity, setShowDensity] = useLocalStorage<boolean>("adsb-show-density", false);
  // Weather layer: winds aloft from the MQTT weather topic.
  const [showWeather, setShowWeather] = useLocalStorage<boolean>("adsb-show-weather", false);
  const [showAirspaces, setShowAirspaces] = useLocalStorage<boolean>("adsb-show-airspaces", false);
  const [airspaceOpacity, setAirspaceOpacity] = useLocalStorage<number>("adsb-airspace-opacity", DEFAULT_AIRSPACE_OPACITY);
  const [airspaceHoverInfo, setAirspaceHoverInfo] = useLocalStorage<boolean>("adsb-airspace-hover-info", true);
  const [airspaceHiddenTypes, setAirspaceHiddenTypes] = useLocalStorage<number[]>("adsb-airspace-hidden-types", NO_HIDDEN_TYPES);
  const [showMetar, setShowMetar] = useLocalStorage<boolean>("adsb-show-metar", false);
  const [metarOpacity, setMetarOpacity] = useLocalStorage<number>("adsb-metar-opacity", DEFAULT_METAR_OPACITY);
  const [metarHoverInfo, setMetarHoverInfo] = useLocalStorage<boolean>("adsb-metar-hover-info", true);
  const [showRadar, setShowRadar] = useLocalStorage<boolean>("adsb-show-radar", false);
  const [radarOpacity, setRadarOpacity] = useLocalStorage<number>("adsb-radar-opacity", DEFAULT_RADAR_OPACITY);
  const [radarAnimate, setRadarAnimate] = useLocalStorage<boolean>("adsb-radar-animate", false);
  const [showClouds, setShowClouds] = useLocalStorage<boolean>("adsb-show-clouds", false);
  const [cloudProduct, setCloudProduct] = useLocalStorage<CloudProduct>("adsb-clouds-product", DEFAULT_CLOUD_PRODUCT);
  const [cloudsOpacity, setCloudsOpacity] = useLocalStorage<number>("adsb-clouds-opacity", DEFAULT_CLOUDS_OPACITY);
  const [showSeamarks, setShowSeamarks] = useLocalStorage<boolean>("adsb-show-seamarks", false);
  const [seamarkOpacity, setSeamarkOpacity] = useLocalStorage<number>("adsb-seamark-opacity", DEFAULT_SEAMARK_OPACITY);
  const [showDepthColours, setShowDepthColours] = useLocalStorage<boolean>("adsb-show-depth-colours", false);
  const [showDepthContours, setShowDepthContours] = useLocalStorage<boolean>("adsb-show-depth-contours", false);
  const [depthOpacity, setDepthOpacity] = useLocalStorage<number>("adsb-depth-opacity", DEFAULT_DEPTH_OPACITY);
  const [showRelief, setShowRelief] = useLocalStorage<boolean>("adsb-show-relief", false);
  const [reliefOpacity, setReliefOpacity] = useLocalStorage<number>("adsb-relief-opacity", DEFAULT_RELIEF_OPACITY);
  const relief = useMemo(() => ({ show: showRelief, opacity: reliefOpacity }), [showRelief, reliefOpacity]);
  const [showBuildings, setShowBuildings] = useLocalStorage<boolean>("adsb-show-buildings", false);
  const [buildingsOpacity, setBuildingsOpacity] = useLocalStorage<number>("adsb-buildings-opacity", DEFAULT_BUILDINGS_OPACITY);
  const buildings = useMemo(() => ({ show: showBuildings, opacity: buildingsOpacity }), [showBuildings, buildingsOpacity]);
  const [seamarkHoverInfo, setSeamarkHoverInfo] = useLocalStorage<boolean>("adsb-seamark-hover-info", true);
  // The 2° cells under the view, reported by the map only while descriptions are wanted.
  const [seamarkCells, setSeamarkCells] = useState<string | null>(null);
  const seamarkDescriptions = showSeamarks && seamarkHoverInfo;
  const seamarkDetails = useSeamarks(seamarkDescriptions, seamarkCells);
  // One object for the map, stable while nothing changes.
  const sea = useMemo<SeaSettings>(
    () => ({
      seamarks: showSeamarks,
      seamarkOpacity,
      depthColours: showDepthColours,
      depthContours: showDepthContours,
      depthOpacity,
    }),
    [showSeamarks, seamarkOpacity, showDepthColours, showDepthContours, depthOpacity],
  );
  const [transitionAltitudeFt, setTransitionAltitudeFt] = useLocalStorage<number>("adsb-transition-altitude-ft", DEFAULT_TRANSITION_ALTITUDE_FT);
  const [metarHiddenCategories, setMetarHiddenCategories] = useLocalStorage<CategoryKey[]>("adsb-metar-hidden-categories", NO_HIDDEN_CATEGORIES);
  const [weatherLevel, setWeatherLevel] = useLocalStorage<WeatherLevel>("adsb-weather-level", 250);
  // Particles are a continuous animation, so they are opt-in.
  const [showWeatherBarbs, setShowWeatherBarbs] = useLocalStorage<boolean>("adsb-weather-barbs", true);
  // Particles and speed field are switched per map theme. `unknown`: an older build stored one boolean, which `flagFor` reads.
  const [storedWeatherParticles, setStoredWeatherParticles] = useLocalStorage<unknown>("adsb-weather-particles", WIND_LAYER_OFF);
  const [storedWeatherField, setStoredWeatherField] = useLocalStorage<unknown>("adsb-weather-field", WIND_LAYER_OFF);
  const showWeatherParticles = flagFor(storedWeatherParticles, mapTheme, WIND_LAYER_OFF);
  const showWeatherField = flagFor(storedWeatherField, mapTheme, WIND_LAYER_OFF);
  /** Switches particles for the map theme shown now (the chat tool's setter too). */
  const setShowWeatherParticles = useCallback(
    (on: boolean) => setStoredWeatherParticles((prev: unknown) => withFlag(prev, mapTheme, on, WIND_LAYER_OFF)),
    [mapTheme, setStoredWeatherParticles],
  );
  const setShowWeatherField = useCallback(
    (on: boolean) => setStoredWeatherField((prev: unknown) => withFlag(prev, mapTheme, on, WIND_LAYER_OFF)),
    [mapTheme, setStoredWeatherField],
  );
  // One opacity per map theme. `unknown`: an older build stored a bare number, which `opacityFor` reads.
  const [storedParticlesOpacity, setStoredParticlesOpacity] = useLocalStorage<unknown>("adsb-weather-particles-opacity", PARTICLES_OPACITY_DEFAULTS);
  const [storedFieldOpacity, setStoredFieldOpacity] = useLocalStorage<unknown>("adsb-weather-field-opacity", FIELD_OPACITY_DEFAULTS);
  const weatherParticlesOpacity = opacityFor(storedParticlesOpacity, mapTheme, PARTICLES_OPACITY_DEFAULTS);
  const weatherFieldOpacity = opacityFor(storedFieldOpacity, mapTheme, FIELD_OPACITY_DEFAULTS);
  const weather = useWeatherSnapshot();
  // OpenSky gap filling: off by default, as it spends an account's credits.
  const [showOpenSky, setShowOpenSky] = useLocalStorage<boolean>("adsb-show-opensky", false);
  const [openSkyMode, setOpenSkyMode] = useLocalStorage<OpenSkyMode>("adsb-opensky-mode", "gaps");
  // The areas are the client's (the service keeps no list): kept here.
  const [openSkyAreas, setOpenSkyAreas] = useLocalStorage<OpenSkyArea[]>("adsb-opensky-areas", []);
  // Master switches over the areas' own eye and poll switch: never written
  // into the areas, so switching one back on restores each area as it was.
  const [openSkyAreasShown, setOpenSkyAreasShown] = useLocalStorage<boolean>("adsb-opensky-areas-shown", true);
  const [openSkyAreasActive, setOpenSkyAreasActive] = useLocalStorage<boolean>("adsb-opensky-areas-active", true);
  const openSkyPolledAreas = useMemo(
    () => polledAreas(openSkyAreas, openSkyAreasActive),
    [openSkyAreas, openSkyAreasActive],
  );
  const openSky = useOpenSky(showOpenSky);
  // Minute-resolution clock for staleness: the snapshot updates hourly, so
  // re-rendering the page every second for this would be wasted work.
  const [weatherClockMs, setWeatherClockMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setWeatherClockMs(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  // The end of the last window browsed in the DB History panel. Weather in
  // history mode is looked up at the time being VIEWED, not at now.
  const [browseEndMs, setBrowseEndMs] = useState<number | null>(null);
  // Fired on Load (not on the Browse preview). useCallback because
  // DBHistoryContent's doLoad lists onBrowse in its dependency array -- an
  // inline arrow would defeat that memoisation on every render.
  const handleBrowse = useCallback((_startMs: number, endMs: number) => {
    setBrowseEndMs(endMs);
  }, []);
  const [densityMetric, setDensityMetric] = useLocalStorage<DensityMetric>("adsb-density-metric", "positions");
  const [showSimulation, setShowSimulation] = useLocalStorage<boolean>("adsb-show-simulation", false);
  const [liveColorMode, setLiveColorMode] = useLocalStorage<AltitudeColorMode>("adsb-live-color-mode", "track");
  const [historyColorMode, setHistoryColorMode] = useLocalStorage<AltitudeColorMode>("adsb-history-color-mode", "track");
  // Saved regex filters: only the user's are stored; built-ins come from code. Stored as
  // `unknown` and sanitized, so a hand-edited or older entry can't crash the panel.
  const [storedSavedFilters, setStoredSavedFilters] = useLocalStorage<unknown>("adsb-saved-filters", []);
  const userSavedFilters = useMemo(() => sanitizeSavedFilters(storedSavedFilters), [storedSavedFilters]);
  const savedFilters = useMemo(() => allSavedFilters(userSavedFilters), [userSavedFilters]);
  // A selected combined filter is held by id; resolve it against the CURRENT saved
  // filters so an edited source applies at once.
  const matchingFilters = useMemo(() => resolveFilters(activeFilters, savedFilters), [activeFilters, savedFilters]);
  const handleSaveFilter = useCallback(
    (draft: SavedFilterDraft) => setStoredSavedFilters((prev: unknown) => upsertSavedFilter(sanitizeSavedFilters(prev), draft)),
    [setStoredSavedFilters],
  );
  const handleDeleteFilter = useCallback(
    (id: string) => setStoredSavedFilters((prev: unknown) => removeSavedFilter(sanitizeSavedFilters(prev), id)),
    [setStoredSavedFilters],
  );
  const [includeImportedInDensity, setIncludeImportedInDensity] = useLocalStorage<boolean>("adsb-include-imported-density", false);
  const [includeOpenSkyInDensity, setIncludeOpenSkyInDensity] = useLocalStorage<boolean>("adsb-include-opensky-density", false);
  // H3 resolution per zoom level, edited in the density section. Normalised on
  // read, so a stale or hand-edited value falls back to the defaults per zoom.
  const [storedDensityResolutions, setStoredDensityResolutions] = useLocalStorage<readonly number[]>(
    "adsb-density-resolution-by-zoom",
    DEFAULT_RESOLUTION_TABLE,
  );
  const densityResolutions = useMemo(() => normalizeResolutionTable(storedDensityResolutions), [storedDensityResolutions]);
  const [mapZoom, setMapZoom] = useState<number | null>(null);
  const [densityAltitudeMin, setDensityAltitudeMin] = useLocalStorage<number>("adsb-density-alt-min", 0);
  const [densityAltitudeMax, setDensityAltitudeMax] = useLocalStorage<number>("adsb-density-alt-max", 50000);
  const [densityTooltipMode, setDensityTooltipMode] = useLocalStorage<DensityTooltipMode>("adsb-density-tooltip-mode", "compact");
  const [showReceiver, setShowReceiver] = useLocalStorage<boolean>("adsb-show-receiver", true);
  // Trail of past positions behind live aircraft; the aircraft icons are always drawn.
  const [showPositions, setShowPositions] = useLocalStorage<boolean>("adsb-show-positions", true);
  // `HEX/CALLSIGN` labels beside live aircraft, auto-placed (lib/label-layout.ts). Off by default.
  const [showLabels, setShowLabels] = useLocalStorage<boolean>("adsb-show-labels", false);
  // Range-line MODE: while on, every selected aircraft gets a receiver → aircraft line (lib/range-line.ts).
  const [showRangeLines, setShowRangeLines] = useLocalStorage<boolean>("adsb-show-range-lines", false);

  // DB History Panel state
  const [dbHistoryOpen, setDbHistoryOpen] = useLocalStorage<boolean>("adsb-dbhistory-open", false);
  const [dbHistoryDockedExpanded, setDbHistoryDockedExpanded] = useLocalStorage<boolean>("adsb-dbhistory-docked-expanded", true);
  const [dbHistoryWidth, setDbHistoryWidth] = useLocalStorage<number>("adsb-dbhistory-width", 360);
  const [dbHistoryFloating, setDbHistoryFloating] = useLocalStorage<boolean>("adsb-dbhistory-floating", false);
  const [dbHistoryFloatX, setDbHistoryFloatX] = useLocalStorage<number>("adsb-dbhistory-float-x", 100);
  const [dbHistoryFloatY, setDbHistoryFloatY] = useLocalStorage<number>("adsb-dbhistory-float-y", 80);
  const [dbHistoryFloatW, setDbHistoryFloatW] = useLocalStorage<number>("adsb-dbhistory-float-w", 400);
  const [dbHistoryFloatH, setDbHistoryFloatH] = useLocalStorage<number>("adsb-dbhistory-float-h", 600);
  // SQL panel (docs/plans/2026-12-05-sql-workbook.md). Its sessions open the
  // first time it is shown and stay open, panel closed or not.
  const [sqlOpen, setSqlOpen] = useLocalStorage<boolean>("adsb-sql-open", false);
  const [sqlDockedExpanded, setSqlDockedExpanded] = useLocalStorage<boolean>("adsb-sql-docked-expanded", true);
  const [sqlWidth, setSqlWidth] = useLocalStorage<number>("adsb-sql-width", 560);
  const [sqlFloating, setSqlFloating] = useLocalStorage<boolean>("adsb-sql-floating", false);
  // Docked right of the map, or as a tab beside Live and Analysis, shown in the table's place
  // while selected (the map keeps its mode).
  const [sqlDock, setSqlDock] = useLocalStorage<SqlDock>("adsb-sql-dock", "right");
  const [sqlTabSelected, setSqlTabSelected] = useLocalStorage<boolean>("adsb-sql-tab-selected", false);
  const sqlInTab = sqlOpen && !sqlFloating && sqlDock === "bottom";
  const sqlTabShown = sqlInTab && sqlTabSelected;
  // Live AIS / Analysis AIS: ships in the table's place, like the SQL tab. Never
  // part of ActiveMode, which drives the aircraft filters and views.
  const [aisTab, setAisTab] = useLocalStorage<AisTab | null>("adsb-ais-tab", null);
  const aisTabShown: AisTab | null = sqlTabShown ? null : aisTab;
  const [showShips, setShowShips] = useLocalStorage<boolean>("adsb-show-ships", true);
  const [showShipLabels, setShowShipLabels] = useLocalStorage<boolean>("adsb-show-ship-labels", true);
  const [showShipSails, setShowShipSails] = useLocalStorage<boolean>("adsb-show-ship-sails", true);
  const aisVessels = useAisVessels();
  const aisVesselList = useMemo(() => [...aisVessels.values()], [aisVessels]);
  const aisLive = useAisStations();
  const aisStationList = useMemo(() => [...aisLive.stations.values()], [aisLive.stations]);
  const aisStationCounts = useMemo(() => {
    let bases = 0;
    for (const st of aisStationList) if (st.kind === "base") bases += 1;
    return { bases, atons: aisStationList.length - bases };
  }, [aisStationList]);
  const [showAisBases, setShowAisBases] = useLocalStorage<boolean>("adsb-show-ais-bases", true);
  const [showAtons, setShowAtons] = useLocalStorage<boolean>("adsb-show-atons", true);
  // Stations follow the ships' rule: drawn while Live AIS is open, or with their switch.
  const liveAisOpen = aisTabShown === "live";
  const aisStationKinds = useMemo(
    () => ({ bases: liveAisOpen || showAisBases, atons: liveAisOpen || showAtons }),
    [liveAisOpen, showAisBases, showAtons],
  );
  const [aisTracks, setAisTracks] = useState<AisTrack[]>([]);
  const [selectedMmsi, setSelectedMmsi] = useState<number | null>(null);
  // Ship ages ("12s ago") and stale fading; ships report every 2 s to 3 min.
  const [aisClockMs, setAisClockMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setAisClockMs(Date.now()), 5_000);
    return () => clearInterval(id);
  }, []);
  // Live ships draw while their tab is open, or under any view with the switch on.
  const mapShips = useMemo(
    () => (aisTabShown === "live" || showShips ? positionedVessels(aisVesselList) : []),
    [aisTabShown, showShips, aisVesselList],
  );
  const mapShipTracks = aisTabShown === "analysis" ? aisTracks : NO_AIS_TRACKS;
  const selectedVessel = selectedMmsi == null ? null : (aisVessels.get(selectedMmsi) ?? null);
  const [sqlFloatX, setSqlFloatX] = useLocalStorage<number>("adsb-sql-float-x", 120);
  const [sqlFloatY, setSqlFloatY] = useLocalStorage<number>("adsb-sql-float-y", 80);
  const [sqlFloatW, setSqlFloatW] = useLocalStorage<number>("adsb-sql-float-w", 760);
  const [sqlFloatH, setSqlFloatH] = useLocalStorage<number>("adsb-sql-float-h", 620);
  const [sqlShown, setSqlShown] = useState(sqlOpen);
  if (sqlOpen && !sqlShown) setSqlShown(true);
  const sqlWorkbook = useSqlWorkbook({ enabled: sqlShown });
  const sqlLibrary = useSqlLibrary({ enabled: sqlOpen });
  const [showDbHistory] = useLocalStorage<boolean>("adsb-show-dbhistory", true);

  // Events of Interest state
  const [eventsOpen, setEventsOpen] = useLocalStorage<boolean>("adsb-events-open", false);
  const [eventsDockedExpanded, setEventsDockedExpanded] = useLocalStorage<boolean>("adsb-events-docked-expanded", true);
  const [eventsWidth, setEventsWidth] = useLocalStorage<number>("adsb-events-width", 340);
  const [eventsFloating, setEventsFloating] = useLocalStorage<boolean>("adsb-events-floating", true);
  const [eventsPanelX, setEventsPanelX] = useLocalStorage<number>("adsb-events-panel-x", 100);
  const [eventsPanelY, setEventsPanelY] = useLocalStorage<number>("adsb-events-panel-y", 80);
  const [eventsPanelW, setEventsPanelW] = useLocalStorage<number>("adsb-events-panel-w", 360);
  const [eventsPanelH, setEventsPanelH] = useLocalStorage<number>("adsb-events-panel-h", 400);
  const [eventFormOpen, setEventFormOpen] = useState(false);
  const [editingEvent, setEditingEvent] = useState<EventOfInterest | undefined>(undefined);
  const [eventFormInitialLat, setEventFormInitialLat] = useState<number | null>(null);
  const [eventFormInitialLng, setEventFormInitialLng] = useState<number | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; lat: number; lng: number } | null>(null);
  // A track's own context menu (right-click on its aircraft, line or row), by track key.
  const [trackMenu, setTrackMenu] = useState<{ key: string; x: number; y: number } | null>(null);
  const [mapPickingMode, setMapPickingMode] = useState<"point" | "area" | null>(null);
  const [mapPickResult, setMapPickResult] = useState<MapPickResult | null>(null);
  // Who asked for the pick: the event form reads mapPickResult, an OpenSky
  // area must never land there.
  const [mapPickPurpose, setMapPickPurpose] = useState<"event" | "opensky">("event");
  // AI Chat Panel state
  const [aiChatOpen, setAiChatOpen] = useLocalStorage<boolean>("adsb-aichat-open", false);
  const { threadId: chatThreadId, resetThread: resetChatThread } = useChatThreadId(aiChatOpen);
  const [aiChatDockedExpanded, setAiChatDockedExpanded] = useLocalStorage<boolean>("adsb-aichat-docked-expanded", true);
  const [aiChatWidth, setAiChatWidth] = useLocalStorage<number>("adsb-aichat-width", 360);
  const [aiChatFloating, setAiChatFloating] = useLocalStorage<boolean>("adsb-aichat-floating", true);
  const [aiChatFloatX, setAiChatFloatX] = useLocalStorage<number>("adsb-aichat-float-x", 120);
  const [aiChatFloatY, setAiChatFloatY] = useLocalStorage<number>("adsb-aichat-float-y", 60);
  const [aiChatFloatW, setAiChatFloatW] = useLocalStorage<number>("adsb-aichat-float-w", 400);
  const [aiChatFloatH, setAiChatFloatH] = useLocalStorage<number>("adsb-aichat-float-h", 520);

  const [showEvents, setShowEvents] = useLocalStorage<boolean>("adsb-show-events", true);
  const [eventFilterMode, setEventFilterMode] = useLocalStorage<EventFilterMode>("adsb-event-filter-mode", "all");
  const [eventUpcomingDays, setEventUpcomingDays] = useLocalStorage<number>("adsb-event-upcoming-days", 7);
  const [eventTimeRangeStart, setEventTimeRangeStart] = useLocalStorage<number>("adsb-event-time-start", Date.now());
  const [eventTimeRangeEnd, setEventTimeRangeEnd] = useLocalStorage<number>("adsb-event-time-end", Date.now() + 86400000);

  const [showImported, setShowImported] = useLocalStorage<boolean>("adsb-show-imported", true);

  const { events: eventsOfInterest, loading: eventsLoading, createEvent, updateEvent, removeEvent, removeEvents } = useEventsOfInterest();

  const status = useConnectionStatus();
  const isRunning = status.is_running;

  // Derive a descriptive connection status string for CopilotKit from the actual socket state
  const copilotConnectionStatus = !isRunning
    ? "disconnected"
    : status.socket_status.status === "Error"
      ? `error: ${(status.socket_status as { status: "Error"; message: string }).message}`
      : status.socket_status.status.toLowerCase();

  // CopilotKit tools registered below (after allTracks, selectedHexIdents, flyTo are available)

  const [hiddenEventIds, setHiddenEventIds] = useState<Set<string>>(new Set());

  const handleToggleEventVisibility = useCallback((id: string) => {
    setHiddenEventIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const allEventsHidden = eventsOfInterest.length > 0 && hiddenEventIds.size >= eventsOfInterest.length;

  const handleToggleAllVisibility = useCallback(() => {
    if (allEventsHidden) {
      setHiddenEventIds(new Set());
    } else {
      setHiddenEventIds(new Set(eventsOfInterest.map(e => e.id)));
    }
  }, [allEventsHidden, eventsOfInterest]);

  const [appConfig, setAppConfig] = useState<Config | null>(null);
  useEffect(() => {
    getConfig().then(setAppConfig).catch(() => {});
  }, []);
  // Which stack's data this window is showing. Two instances -- a dev stack and
  // a client of the prod fleet -- are otherwise identical on screen, and acting
  // on the wrong one's data is only obvious afterwards.
  //
  // Shown in the top bar only. Setting the OS window title was tried and did
  // not take effect, and it is the wrong place regardless: the top bar is
  // where you are already looking.
  // ADSB_STACK from the backend, which is what `make up-desktop STACK=<name>`
  // sets; source_id is only the fallback, since it lives in the app's own store
  // and a freshly-scoped stack starts that store empty.
  const [stackName, setStackName] = useState<string | null>(null);
  useEffect(() => {
    getStack().then(setStackName).catch(() => {});
  }, []);
  const stage = useMemo(
    () => resolveStage(stackName, appConfig?.source_id),
    [stackName, appConfig?.source_id],
  );

  // The receiver everything is measured from. The database's location
  // history wins (it is what the recorder measured stored fixes from, and the
  // only location a remote desktop shares with the daemon); Settings are the
  // fallback. See lib/receivers.ts.
  const settingsReceiverLocation = useMemo(() => {
    if (appConfig?.receiver_latitude != null && appConfig?.receiver_longitude != null) {
      return { lat: appConfig.receiver_latitude, lng: appConfig.receiver_longitude, alt: appConfig.receiver_altitude ?? null };
    }
    return undefined;
  }, [appConfig]);
  const { receivers, refresh: refreshReceivers } = useReceivers();
  const [selectedReceiverId, setSelectedReceiverId] = useLocalStorage<string | null>("adsb-selected-receiver", null);
  const resolvedReceiver = useMemo(
    () => resolveReceiverLocation(receivers, selectedReceiverId, appConfig?.source_id ?? null, settingsReceiverLocation),
    [receivers, selectedReceiverId, appConfig?.source_id, settingsReceiverLocation],
  );
  const receiverLocation = resolvedReceiver.location;
  // The live weather of the receiver being shown: its own grid when the
  // weather service follows several receivers, else the shared one.
  const liveWeather = weather.snapshotFor(resolvedReceiver.sourceId);
  // Only a receiver the database knows can filter a query: an embedded
  // desktop stamps its rows with its storage id, not its configured one.
  const dbReceiverId = receivers.some((r) => r.source_id === resolvedReceiver.sourceId)
    ? resolvedReceiver.sourceId
    : null;
  const otherReceivers = useMemo(
    () =>
      receivers
        .filter((r) => r.current != null && r.source_id !== resolvedReceiver.sourceId)
        .map((r) => ({ id: r.source_id, lat: r.current!.position.latitude, lng: r.current!.position.longitude })),
    [receivers, resolvedReceiver.sourceId],
  );

  const [selectedHexIdents, setSelectedHexIdents] = useState<Set<string>>(new Set());
  const [lastSelectedHexIdent, setLastSelectedHexIdent] = useState<string | null>(null);
  const [hiddenSections, setHiddenSections] = useState<Map<TrackSection, Set<string>>>(new Map());
  // OpenSky traces (flight histories, backfills) hidden from the map but kept,
  // by openSkyTraceKey. Session state, like hiddenSections.
  const [hiddenOpenSkyTraces, setHiddenOpenSkyTraces] = useState<Set<string>>(() => new Set());
  const toggleOpenSkyTrace = useCallback((traceKey: string) => {
    setHiddenOpenSkyTraces((prev) => {
      const next = new Set(prev);
      if (!next.delete(traceKey)) next.add(traceKey);
      return next;
    });
  }, [setHiddenOpenSkyTraces]);
  // A discarded trace is shown again when it is fetched again.
  const unhideOpenSkyTrace = useCallback((traceKey: string) => {
    setHiddenOpenSkyTraces((prev) => {
      if (!prev.has(traceKey)) return prev;
      const next = new Set(prev);
      next.delete(traceKey);
      return next;
    });
  }, [setHiddenOpenSkyTraces]);
  // Rejected positions drawn on the map, chosen in DB History. Held here so
  // they stay up when that panel or its section is closed.
  const [rejectedOnMap, setRejectedOnMap] = useState<RejectedPosition[]>([]);

  const {
    tracks, history, imported, dbHistory, analysis, allLive, allAnalysis,
    importTracks, clearImported, loadDbHistoryTracks, clearDbHistory,
    addAnalysisTracks, removeAnalysisTrack, clearAnalysis,
    trackHistoryHours, includeOpenSkyHistory, setIncludeOpenSkyHistory,
  } = useAircraftTracks(matchingFilters);
  // The unfiltered Maps, for the perf overlay's gauges (stable identities,
  // mutated in place; read once per 5 s window).
  const { tracks: liveTrackMap, history: historyTrackMap } = useAircraftTrackingContext();
  const handleToggleIncludeOpenSkyHistory = useCallback(
    () => setIncludeOpenSkyHistory((v) => !v),
    [setIncludeOpenSkyHistory],
  );
  // History time range slider — session-only state (resets each session)
  const [historySliderMin, setHistorySliderMin] = useState(0);
  const [historySliderMax, setHistorySliderMax] = useState<number | null>(null);
  const effectiveSliderMax = historySliderMax ?? trackHistoryHours;

  // Reset slider when trackHistoryHours changes (e.g. user changes setting). Uses the React
  // "adjust state during render" pattern instead of an effect — no need for a post-commit pass.
  const [prevTrackHistoryHours, setPrevTrackHistoryHours] = useState(trackHistoryHours);
  if (trackHistoryHours !== prevTrackHistoryHours) {
    setPrevTrackHistoryHours(trackHistoryHours);
    setHistorySliderMin(0);
    setHistorySliderMax(null);
  }
  // Declared here, beside the state it sets: useCopilotTools (further down)
  // receives it, and a const referenced before its declaration is a TDZ throw.
  const handleHistoryTimeChange = useCallback((min: number, max: number) => {
    setHistorySliderMin(min);
    setHistorySliderMax(max);
  }, []);

  const simulatedTracks = useSimulatedTracks(showSimulation, receiverLocation);
  // Airspaces are cut out of whole countries around the receiver; without one, all are kept.
  const airspaceLayer = useAirspaces(showAirspaces, receiverLocation ?? null);
  // Options come from every nearby airspace, so a hidden type stays listed and can be shown again.
  const airspaceTypeList = useMemo(() => airspaceTypes(airspaceLayer.airspaces), [airspaceLayer.airspaces]);
  const metarLayer = useMetars(showMetar, receiverLocation ?? null);
  const radarLayer = useRadar(showRadar, receiverLocation ?? null);
  const cloudLayer = useCloudLayer(showClouds, cloudProduct);
  const cloudFrameTimes = cloudLayer.frame?.times ?? null;
  const cloudsView = useMemo(
    () => (cloudFrameTimes ? { product: cloudProduct, times: cloudFrameTimes, opacity: cloudsOpacity } : null),
    [cloudProduct, cloudFrameTimes, cloudsOpacity],
  );
  // The animation asks for frames again whenever a new latest image arrives.
  const radarAnimating = showRadar && radarAnimate;
  const radarFrames = useRadarFrames(radarAnimating, receiverLocation ?? null, radarLayer.snapshot?.validTimeMs ?? null);
  const radarFrameCount = radarFrames.frames?.frames.length ?? 0;
  const radarAnimation = useFrameAnimation(radarFrameCount, radarAnimating);
  const radarFrameIndex = radarAnimation.index;
  const radarTimelineShown = radarAnimating && radarFrames.frames != null && radarFrameCount >= 2;
  // Until two frames exist the animation has nothing to play: the latest image stands in.
  const radarView = useMemo(
    () =>
      radarAnimating && radarFrames.frames && radarFrameCount >= 2
        ? animationView(radarFrames.frames, radarFrameIndex)
        : latestView(radarLayer.snapshot),
    [radarAnimating, radarFrames.frames, radarFrameCount, radarFrameIndex, radarLayer.snapshot],
  );
  const metarCategoryList = useMemo(() => metarCategories(metarLayer.metars), [metarLayer.metars]);
  const visibleMetars = useMemo(
    () => filterByCategory(metarLayer.metars, metarHiddenCategories),
    [metarLayer.metars, metarHiddenCategories],
  );
  const visibleAirspaces = useMemo(
    () => filterByType(airspaceLayer.airspaces, airspaceHiddenTypes),
    [airspaceLayer.airspaces, airspaceHiddenTypes],
  );
  // Agent-generated trajectories: additive to the hardcoded demo flights above.
  //
  // Two sources, deliberately separate:
  // - the active *scenario*'s tracks, persisted in DuckDB, and
  // - `stagedTrajectories`, the last generation result, not yet saved.
  //
  // Generation stages rather than replaces, which is what makes a scenario
  // accumulate — before this, each generation destroyed the previous one.
  const scenarios = useScenarios();
  const [stagedTrajectories, setStagedTrajectories] = useState<AgentTrajectory[]>([]);
  const scenarioTrajectories = scenarios.tracksAsTrajectories;

  // Deduped because the same hex_ident can legitimately be in both feeds for a
  // render — committing a trajectory refetches the scenario before the staged
  // set is filtered — and React keys the markers by it. Scenario tracks come
  // first, so the saved aircraft wins.
  const agentTrajectories = useMemo(
    () => dedupeTrajectoriesByHex([...scenarioTrajectories, ...stagedTrajectories]),
    [scenarioTrajectories, stagedTrajectories],
  );

  // Timings drive the master clock: a track's offset is when it enters.
  const scenarioTimings = useMemo(
    () =>
      scenarios.tracks.map((t) => ({
        trajectory: trackToTrajectory(t),
        startOffsetS: t.start_offset_s,
      })),
    [scenarios.tracks],
  );
  const scenarioPlayback = useScenarioPlayback(scenarioTimings);

  const trajectoryPlayback = useTrajectoryPlayback(agentTrajectories);
  // While the scenario master clock runs it owns the scenario's tracks; staged
  // trajectories keep their own per-track clocks either way.
  const effectivePlayback = useMemo(
    () =>
      mergeScenarioPlayback(
        trajectoryPlayback.playback,
        scenarioPlayback.clock,
        scenarioTimings,
      ),
    [trajectoryPlayback.playback, scenarioPlayback.clock, scenarioTimings],
  );

  const agentSimulatedTracks = useAgentSimulatedTracks(
    agentTrajectories,
    effectivePlayback,
  );
  /*
   * Simulated aircraft markers are hidden downstream, where `mapTracks` applies
   * `filterBySection("live", …)` — they are ordinary tracks in `allTracks` by
   * then. Their *route overlays* are not, so the hidden set has to be applied
   * here too or a hidden aircraft keeps drawing its dashed route.
   *
   * Routes deliberately do NOT consult playback: a shown trajectory draws its
   * planned route even with the scenario stopped, so the geometry can be
   * inspected before anything is played.
   */
  const hiddenLive = hiddenSections.get("live");
  const visibleRoutes = useMemo(
    () => visibleRouteTrajectories(agentTrajectories, hiddenLive),
    [agentTrajectories, hiddenLive],
  );

  // Agent trajectories are deliberately NOT gated on `showSimulation`: that
  // toggle owns the 20 hardcoded demo flights, and reusing it here meant
  // pressing Start in the Simulation Agent panel also launched all 20. Agent
  // aircraft are controlled solely by their own transport state — Stop or
  // Clear removes them.
  //
  // Chat-generated trajectories start on arrival: asking the agent to
  // "simulate a helicopter" should show it flying. Panel-generated ones stay
  // stopped until the user presses Start.
  //
  // Chat results land in the *staged* set, exactly like panel results: they are
  // not silently written into the user's saved scenario. "+ Add to scenario"
  // (or the addTrajectoryToScenario chat tool) is the deliberate commit step.
  const applyChatTrajectories = useCallback(
    (aircraft: AgentTrajectory[]) => {
      // Reassign any hex the scenario already owns, so a generated aircraft is
      // never hidden behind a saved one holding the same React key.
      const staged = stageTrajectories(
        aircraft,
        scenarioTrajectories.map((t) => t.hex_ident),
      );
      trajectoryPlayback.requestAutoStart(staged.map((a) => a.hex_ident));
      setStagedTrajectories(staged);
    },
    [trajectoryPlayback, scenarioTrajectories],
  );

  // The panel's own generate/clear path. Same collision handling, but these
  // arrive stopped rather than auto-starting.
  const applyPanelTrajectories = useCallback(
    (aircraft: AgentTrajectory[]) => {
      setStagedTrajectories(
        stageTrajectories(
          aircraft,
          scenarioTrajectories.map((t) => t.hex_ident),
        ),
      );
    },
    [scenarioTrajectories],
  );
  // Committing a staged trajectory into the active scenario. The trajectory
  // leaves the staged set on success, so it stops being listed twice once the
  // scenario reloads with it.
  const handleAddToScenario = useCallback(
    async (trajectory: AgentTrajectory, request: SimulateRequest | null = null) => {
      try {
        // `request` carries the route hint, which is the only record of what
        // the aircraft was asked to do — the waypoints never recover it, and
        // the description generator prefers it over derived kinematics.
        await scenarios.addTrajectory(trajectory, 0, request);
        setStagedTrajectories((prev) =>
          prev.filter((t) => t.hex_ident !== trajectory.hex_ident),
        );
      } catch (e) {
        console.error("Could not add the trajectory to the scenario", e);
      }
    },
    [scenarios],
  );

  const scenarioIntegration = useMemo(() => {
    const savedTrackIds: Record<string, string> = {};
    const offsetsByHex: Record<string, number> = {};
    for (const t of scenarios.tracks) {
      savedTrackIds[t.hex_ident] = t.id;
      offsetsByHex[t.hex_ident] = t.start_offset_s;
    }

    return {
      bar: (
        <ScenarioBar
          scenarios={scenarios.scenarios}
          activeScenarioId={scenarios.activeScenarioId}
          storageUnavailable={scenarios.storageUnavailable}
          tracks={scenarios.tracks}
          onSelect={scenarios.selectScenario}
          onCreate={(name: string) => void scenarios.createScenario({ name })}
          onRename={(id: string, name: string) => void scenarios.renameScenario(id, name)}
          onSaveDescription={scenarios.setDescription}
          onDelete={(id: string) => void scenarios.removeScenario(id)}
          clock={scenarioPlayback.clock}
          durationS={scenarioPlayback.durationS}
          onStart={scenarioPlayback.start}
          onPause={scenarioPlayback.pause}
          onStop={scenarioPlayback.stop}
          onSeek={scenarioPlayback.seek}
        />
      ),
      savedTrackIds,
      offsetsByHex,
      activeScenarioId: scenarios.activeScenarioId,
      onAddToScenario: (t: AgentTrajectory, request: SimulateRequest | null) =>
        void handleAddToScenario(t, request),
      onRemoveFromScenario: (trackId: string) => void scenarios.removeTrack(trackId),
      onOffsetChange: (trackId: string, offsetS: number) =>
        void scenarios.setTrackOffset(trackId, offsetS),
    };
  }, [scenarios, scenarioPlayback, handleAddToScenario]);

  // The chat tools' view of the scenario layer. Adding a trajectory from chat
  // goes through the same staged-then-committed path as the panel button.
  const scenarioToolsConfig = useMemo(
    () => ({
      scenarios: scenarios.scenarios,
      activeScenarioId: scenarios.activeScenarioId,
      tracks: scenarios.tracks,
      storageUnavailable: scenarios.storageUnavailable,
      selectScenario: scenarios.selectScenario,
      createScenario: scenarios.createScenario,
      renameScenario: scenarios.renameScenario,
      setDescription: scenarios.setDescription,
      removeScenario: scenarios.removeScenario,
      addTrajectory: async (
        trajectory: AgentTrajectory,
        startOffsetS?: number,
        request?: unknown | null,
      ) => {
        const saved = await scenarios.addTrajectory(trajectory, startOffsetS, request);
        setStagedTrajectories((prev) =>
          prev.filter((t) => t.hex_ident !== trajectory.hex_ident),
        );
        return saved;
      },
      removeTrack: scenarios.removeTrack,
      setTrackOffset: scenarios.setTrackOffset,
    }),
    [scenarios],
  );

  const allTracks = useMemo(
    () => [...tracks, ...simulatedTracks, ...agentSimulatedTracks],
    [tracks, simulatedTracks, agentSimulatedTracks],
  );
  // Shown/total per mode, each counted with ITS OWN filters (the hook filters
  // with the active mode's only). Simulated flights are never filtered, so they
  // count on both sides.
  const simulatedCount = simulatedTracks.length + agentSimulatedTracks.length;
  const liveMatchingFilters = useMemo(() => resolveFilters(liveFilters, savedFilters), [liveFilters, savedFilters]);
  const analysisMatchingFilters = useMemo(
    () => resolveFilters(analysisFilters, savedFilters),
    [analysisFilters, savedFilters],
  );
  const liveShownCount = useMemo(
    () => countMatching(allLive, liveMatchingFilters) + simulatedCount,
    [allLive, liveMatchingFilters, simulatedCount],
  );
  const liveTotalCount = allLive.length + simulatedCount;
  const analysisShownCount = useMemo(
    () => countMatching(allAnalysis, analysisMatchingFilters),
    [allAnalysis, analysisMatchingFilters],
  );
  const analysisTotalCount = allAnalysis.length;
  const simReceiverLocation = useMemo(
    () => (receiverLocation ? { lat: receiverLocation.lat, lng: receiverLocation.lng } : null),
    [receiverLocation],
  );

  // Map flyTo callback — set by the map (MapGlInner) via prop, called by copilot panMapTo tool
  const flyToRef = useRef<((lat: number, lng: number, zoom: number) => void) | null>(null);
  const flyTo = useCallback((lat: number, lng: number, zoom: number) => {
    flyToRef.current?.(lat, lng, zoom);
  }, []);

  // A ship chosen in an AIS table: select it and bring it into view (its live
  // position, else the end of its loaded track). Map clicks select without moving.
  const handleSelectVessel = useCallback(
    (mmsi: number | null) => {
      setSelectedMmsi(mmsi);
      if (mmsi == null) return;
      const at = vesselPoint(aisVessels.get(mmsi), aisTracks.find((t) => t.mmsi === mmsi)?.path);
      if (at) flyTo(at.lat, at.lng, Math.max(mapZoom ?? 0, 11));
    },
    [aisVessels, aisTracks, flyTo, mapZoom, setSelectedMmsi],
  );

  // CopilotKit registration lives below, after the weather derivation: the
  // agent is told which weather the VIEW is about, and that is not known until
  // the selection and the browsed span have been resolved.

  const metrics = useMetrics();
  // Kept here, not in the popover, so it fills while the popover is closed.
  const rateHistory = useRateHistory(openSky.service.status ? (openSky.messageRate?.perSec ?? null) : null);
  const { recordPositions, recordRaw, toggleRecordPositions, toggleRecordRaw } = useRecordingState();
  const [storageStatus, setStorageStatus] = useState<StorageAvailability>("unavailable");
  const [isExporting, setIsExporting] = useState(false);
  const [isSwapping, setIsSwapping] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [shareStatus, setShareStatus] = useState<ShareStatus>({ state: "off" });

  // Fetch initial storage status and listen for changes
  useEffect(() => {
    getStorageStatus().then(setStorageStatus).catch(() => {});
    const unlisten = listen<StorageAvailability>("adsb:storage-status", (event) => {
      setStorageStatus(event.payload);
    });
    return () => { unlisten.then(fn => fn()); };
  }, []);

  // Receivers live in the database: re-read them whenever it (re)opens --
  // a storage-mode switch, a reclaim, a daemon that came up after the app.
  useEffect(() => {
    if (storageStatus === "available") void refreshReceivers();
  }, [storageStatus, refreshReceivers]);

  // Sharing can also be started by config at startup (auto_start), so the
  // initial state has to be fetched rather than assumed to be "off".
  useEffect(() => {
    sharingStatus().then(setShareStatus).catch(() => {});
    const unlisten = listen<ShareStatus>("adsb:share-status", (event) => {
      setShareStatus(event.payload);
    });
    return () => { unlisten.then(fn => fn()); };
  }, []);

  const handleToggleRecordPositions = useCallback(async () => {
    const action = recordPositions ? "Pause" : "Resume";
    const confirmed = await ask(`${action} recording positions to DuckDB?`, { title: "Recording", kind: "info" });
    if (!confirmed) return;
    toggleRecordPositions();
  }, [recordPositions, toggleRecordPositions]);

  const handleToggleRecordRaw = useCallback(async () => {
    const action = recordRaw ? "Pause" : "Resume";
    const confirmed = await ask(`${action} recording raw messages to DuckDB?`, { title: "Recording", kind: "info" });
    if (!confirmed) return;
    toggleRecordRaw();
  }, [recordRaw, toggleRecordRaw]);

  const handleReleaseStorage = useCallback(async () => {
    const confirmed = await ask("Release the DB connection? Recording will pause and queries will be unavailable until reclaimed.", { title: "Release Storage", kind: "warning" });
    if (!confirmed) return;
    try {
      setError(null);
      await releaseStorage();
    } catch (e) {
      setError(String(e));
    }
  }, []);

  const handleReclaimStorage = useCallback(async () => {
    const confirmed = await ask("Reclaim the DB connection and resume recording?", { title: "Reclaim Storage", kind: "info" });
    if (!confirmed) return;
    try {
      setError(null);
      await reclaimStorage();
    } catch (e) {
      setError(String(e));
    }
  }, []);

  const handleStartSharing = useCallback(async () => {
    const confirmed = await ask(
      "Share the database over Quack?\n\nOther DuckDB clients will be able to ATTACH to it. Anyone with the access token gets full read AND write access to every table, so only share on a trusted network.",
      { title: "Share Database", kind: "warning" },
    );
    if (!confirmed) return;
    try {
      setError(null);
      const info = await startSharing();
      setShareStatus({ state: "active", ...info });

      // The token is generated fresh and is the only way in, so it has to be
      // put somewhere the user can actually use. Copying is best-effort —
      // navigator.clipboard throws in a non-secure context — so the statement
      // is shown in the dialog either way rather than only in the clipboard.
      const attach = `ATTACH '${info.listen_uri}' AS adsb (TOKEN '${info.token}');`;
      let copied = false;
      try {
        await navigator.clipboard.writeText(attach);
        copied = true;
      } catch {
        // fall through — the dialog below still shows the statement
      }
      await message(
        `${attach}\n\nServing at ${info.listen_url}\n\n${copied ? "The ATTACH statement is on your clipboard." : "Copy the ATTACH statement to connect a client."}`,
        { title: "Database Shared", kind: "info" },
      );
    } catch (e) {
      setError(String(e));
      setShareStatus({ state: "unavailable", reason: String(e) });
    }
  }, []);

  const handleStopSharing = useCallback(async () => {
    try {
      setError(null);
      await stopSharing();
      setShareStatus({ state: "off" });
    } catch (e) {
      setError(String(e));
    }
  }, []);

  const handleExportDatabase = useCallback(async () => {
    try {
      setError(null);
      let defaultPath = "adsb_export.db";
      try {
        const stats = await getStorageStats();
        const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
        if (stats.oldest_timestamp_ms != null && stats.newest_timestamp_ms != null) {
          defaultPath = `adsb_export-${fmtDate(stats.oldest_timestamp_ms)}-${fmtDate(stats.newest_timestamp_ms)}.db`;
        }
      } catch { /* fall back to generic name */ }
      const path = await save({
        defaultPath,
        filters: [{ name: "DuckDB Database", extensions: ["db"] }],
      });
      if (!path) return; // User cancelled
      setIsExporting(true);
      await exportDatabase(path);
    } catch (e) {
      setError(String(e));
    } finally {
      setIsExporting(false);
    }
  }, []);

  const handleSwapDatabase = useCallback(async () => {
    const confirmed = await ask("Archive the current database as a snapshot and start fresh?", { title: "Swap Database", kind: "warning" });
    if (!confirmed) return;
    try {
      setError(null);
      setIsSwapping(true);
      await swapDatabase();
    } catch (e) {
      setError(String(e));
    } finally {
      setIsSwapping(false);
    }
  }, []);

  const handleImportDatabase = useCallback(async () => {
    try {
      setError(null);
      const path = await open({
        filters: [{ name: "DuckDB Database", extensions: ["db"] }],
        multiple: false,
        directory: false,
      });
      if (!path) return; // User cancelled

      // Preview the external DB
      const preview = await previewImportDatabase(path as string);
      const currentStats = await getStorageStats();

      const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      const fmtRange = (oldest: number | null, newest: number | null) =>
        oldest != null && newest != null
          ? `${fmtDate(oldest)} to ${fmtDate(newest)}`
          : "N/A";

      const msg = [
        `External DB:`,
        `  Positions: ${preview.positions.row_count.toLocaleString()} rows (${fmtRange(preview.positions.oldest_timestamp_ms, preview.positions.newest_timestamp_ms)})`,
        `  Raw messages: ${preview.raw_messages.row_count.toLocaleString()} rows (${fmtRange(preview.raw_messages.oldest_timestamp_ms, preview.raw_messages.newest_timestamp_ms)})`,
        ``,
        `Current DB:`,
        `  Positions: ${currentStats.row_count.toLocaleString()} rows (${fmtRange(currentStats.oldest_timestamp_ms, currentStats.newest_timestamp_ms)})`,
        `  Raw messages: ${currentStats.raw_message_count.toLocaleString()} rows`,
        ``,
        `Duplicate records will be skipped. Merge into current database?`,
      ].join("\n");

      const confirmed = await ask(msg, { title: "Import Database", kind: "info" });
      if (!confirmed) return;

      setIsImporting(true);
      const result = await importDatabase(path as string);
      await message(
        `Imported ${result.positions_imported.toLocaleString()} positions and ${result.raw_messages_imported.toLocaleString()} raw messages.`,
        { title: "Import Complete", kind: "info" }
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setIsImporting(false);
    }
  }, []);

  // The window is computed whether or not history is drawn: the Display Layers count
  // ("n/total past") reflects the slider even with the layer off.
  const historyInWindow = useMemo(
    () => filterHistoryByTimeRange(history, trackHistoryHours, historySliderMin, effectiveSliderMax, Date.now()),
    [history, trackHistoryHours, historySliderMin, effectiveSliderMax],
  );
  const visibleHistory = useMemo(
    () => (showHistory ? historyInWindow : []),
    [showHistory, historyInWindow],
  );
  const EMPTY_TRACKS: AircraftTrack[] = useMemo(() => [], []);
  const visibleImported = useMemo(
    () => (showImported ? imported : EMPTY_TRACKS),
    [showImported, imported, EMPTY_TRACKS],
  );
  const visibleDbHistory = useMemo(
    () => (showDbHistory ? dbHistory : EMPTY_TRACKS),
    [showDbHistory, dbHistory, EMPTY_TRACKS],
  );

  // Mode-conditional arrays for Map and Table
  const isLive = activeMode === "live";
  const filterBySection = useCallback(
    (section: TrackSection, tracks: typeof allTracks) => {
      const sectionSet = hiddenSections.get(section);
      if (!sectionSet || sectionSet.size === 0) return tracks;
      return tracks.filter(t => !sectionSet.has(trackKey(t)));
    },
    [hiddenSections],
  );
  const mapTracks = useMemo(
    () => isLive ? filterBySection("live", allTracks) : EMPTY_TRACKS,
    [isLive, filterBySection, allTracks, EMPTY_TRACKS],
  );
  const mapHistory = useMemo(
    () => isLive ? filterBySection("history", visibleHistory) : EMPTY_TRACKS,
    [isLive, filterBySection, visibleHistory, EMPTY_TRACKS],
  );
  const mapImported = useMemo(
    () => isLive ? filterBySection("imported", visibleImported) : EMPTY_TRACKS,
    [isLive, filterBySection, visibleImported, EMPTY_TRACKS],
  );
  const mapDbHistory = useMemo(
    () => isLive ? filterBySection("dbHistory", visibleDbHistory) : filterBySection("analysis", analysis),
    [isLive, filterBySection, visibleDbHistory, analysis],
  );
  const tableTracks = useMemo(
    () => isLive ? allTracks : analysis,
    [isLive, allTracks, analysis],
  );
  const tableHistory = useMemo(
    () => isLive ? visibleHistory : EMPTY_TRACKS,
    [isLive, visibleHistory, EMPTY_TRACKS],
  );
  const tableImported = useMemo(
    () => isLive ? visibleImported : EMPTY_TRACKS,
    [isLive, visibleImported, EMPTY_TRACKS],
  );
  const tableDbHistory = useMemo(
    () => isLive ? visibleDbHistory : EMPTY_TRACKS,
    [isLive, visibleDbHistory, EMPTY_TRACKS],
  );

  // ── OpenSky gap filling ──
  // Live mode only. The receiver's own view of each aircraft -- history first,
  // so the live track wins -- measures the gap; the OpenSky tracks are kept
  // apart from the live store and keyed `osky:<HEX>`.
  const openSkyActive = showOpenSky && isLive;
  const localTracks = useMemo(() => [...history, ...allLive], [history, allLive]);
  const localByHex = useMemo(
    () => new Map(localTracks.map((t) => [hexKey(t.hex_ident), t])),
    [localTracks],
  );
  const openSkyReceiver = useMemo(
    () => (receiverLocation ? { lat: receiverLocation.lat, lng: receiverLocation.lng } : null),
    [receiverLocation],
  );
  // What OpenSky is asked for: only aircraft followed on request, never the selection.
  const openSkyKnownHexes = useMemo(
    () => [...localByHex.keys(), ...openSky.external.keys()],
    [localByHex, openSky.external],
  );
  const openSkyFollow = useOpenSkyFollow(openSkyKnownHexes);
  const openSkyWatch = useOpenSkyWatch({
    active: openSkyActive,
    followed: openSkyFollow.followed,
    pinned: openSkyFollow.pinned,
    live: localTracks,
    external: openSky.external,
    receiver: openSkyReceiver,
    mode: openSkyMode,
    areas: openSkyPolledAreas,
    online: openSky.service.availability !== "offline",
    lastPoll: openSky.lastPoll,
  });
  // Filtered like every other track (source filter, and the rest unless
  // "Apply filters to OpenSky" is off). Display only: what is watched and
  // polled is computed from openSky.external, never from this list.
  const openSkyTracks = useMemo(
    () =>
      openSkyActive
        ? filterBySection(
            "opensky",
            visibleExternal(openSky.external, localByHex, openSkyMode, openSkyWatch.now).filter((t) =>
              matchesFilters(t, matchingFilters),
            ),
          )
        : EMPTY_TRACKS,
    [openSkyActive, filterBySection, openSky.external, localByHex, openSkyMode, openSkyWatch.now, EMPTY_TRACKS, matchingFilters],
  );
  // OpenSky's version of recorded flights -- Analysis, or History / DB History
  // in Live mode -- fetched from the details panel. Held while the track is in
  // its list (unfiltered, so a filter does not discard it), drawn while it is
  // on the map, i.e. not filtered or hidden.
  const openSkyHistoryScopes = useMemo(
    () => openSkyHistoryScope(isLive, allAnalysis, history, dbHistory),
    [isLive, allAnalysis, history, dbHistory],
  );
  const openSkyHistory = useOpenSkyHistory(openSkyHistoryScopes.held);
  const openSkyHistoryMap = useMemo(() => {
    if (openSkyHistory.entries.size === 0) return [];
    const onMap = new Set([...mapHistory, ...mapDbHistory].map(trackKey));
    return historyMapData(openSkyHistory.entries).filter((h) => onMap.has(h.key));
  }, [openSkyHistory.entries, mapHistory, mapDbHistory]);
  const drawnOpenSkyMap = useMemo(() => {
    if (!openSkyActive) {
      return openSkyHistoryMap.length > 0 ? { ...EMPTY_OPENSKY_MAP, history: openSkyHistoryMap } : null;
    }
    const backfills = new Map<string, OpenSkyTrack>();
    for (const [hex, b] of openSky.backfill) if (b.kind === "done") backfills.set(hex, b.track);
    const selected = new Set([...selectedHexIdents].map(selectionHex));
    // An aircraft found only in hidden areas leaves the map with them; the
    // table keeps it, and it is still polled.
    const hiddenAreas = hiddenAreaIds(openSkyAreas, openSkyAreasShown);
    return {
      // Listed is not drawn: an aircraft OpenSky names without a fresh
      // position has a table row and nothing on the map.
      ...openSkyMapData(
        drawableExternal(openSkyTracks as ExternalTrack[], openSkyWatch.now).filter(
          (t) => !hiddenOnlyByAreas(t, hiddenAreas),
        ),
        localByHex,
        selected,
        shownAreas(openSkyAreas, openSkyAreasShown),
        backfills,
      ),
      history: openSkyHistoryMap,
    };
  }, [openSkyActive, openSkyHistoryMap, openSky.backfill, selectedHexIdents, openSkyTracks, openSkyWatch.now, localByHex, openSkyAreas, openSkyAreasShown]);
  const openSkyMap = useMemo(
    () => (drawnOpenSkyMap ? withoutHiddenTraces(drawnOpenSkyMap, hiddenOpenSkyTraces) : null),
    [drawnOpenSkyMap, hiddenOpenSkyTraces],
  );
  // The table's violet eyes: one per row whose OpenSky trace is drawn.
  const openSkyTraceTable = useMemo(
    () => ({
      ownerOf: openSkyTraceOwners({
        history: drawnOpenSkyMap?.history.map((h) => h.key) ?? [],
        backfill: drawnOpenSkyMap?.backfills.map((b) => b.hex) ?? [],
      }),
      hidden: hiddenOpenSkyTraces,
      onToggle: toggleOpenSkyTrace,
    }),
    [drawnOpenSkyMap, hiddenOpenSkyTraces, toggleOpenSkyTrace],
  );

  // O(1) lookup map for all visible tracks — replaces chained .find() and Set rebuilding
  const allMapTracksMap = useMemo(() => {
    const m = new Map<string, AircraftTrack>();
    for (const arr of [mapTracks, mapHistory, mapDbHistory, mapImported, openSkyTracks]) {
      for (const t of arr) m.set(trackKey(t), t);
    }
    return m;
  }, [mapTracks, mapHistory, mapDbHistory, mapImported, openSkyTracks]);

  const selectedTrack = useMemo(
    () => (lastSelectedHexIdent ? allMapTracksMap.get(lastSelectedHexIdent) ?? null : null),
    [lastSelectedHexIdent, allMapTracksMap],
  );

  // Selected aircraft on the map with a position — the range-line endpoints.
  const selectedRangeLineTargets = useMemo(
    () => (showRangeLines ? rangeLineTargets(selectedHexIdents, allMapTracksMap) : EMPTY_TRACKS),
    [showRangeLines, selectedHexIdents, allMapTracksMap, EMPTY_TRACKS],
  );

  // "Center on" (lib/center-on.ts): any entity, by reference. The map hands
  // over its centerOn; the page knows where each kind of entity is.
  const centerOnRef = useRef<CenterOnFn | null>(null);
  const locate = useMemo(
    () =>
      makeLocator({
        // A hidden track is still found (its table row has a menu), as menuTrack does.
        track: (key) => {
          const t =
            allMapTracksMap.get(key) ??
            [...allLive, ...history, ...dbHistory, ...allAnalysis].find((x) => trackKey(x) === key);
          return t ? trackPoint(t) : null;
        },
        vessel: (mmsi) => vesselPoint(aisVessels.get(mmsi), aisTracks.find((t) => t.mmsi === mmsi)?.path),
        receiver: (id) => {
          if (id === undefined || id === resolvedReceiver.sourceId) {
            return receiverLocation ? { lat: receiverLocation.lat, lng: receiverLocation.lng, altM: 0 } : null;
          }
          const r = otherReceivers.find((o) => o.id === id);
          return r ? { lat: r.lat, lng: r.lng, altM: 0 } : null;
        },
      }),
    [allMapTracksMap, allLive, history, dbHistory, allAnalysis, aisVessels, aisTracks, resolvedReceiver.sourceId, receiverLocation, otherReceivers],
  );
  // Focus on track / Follow with camera (lib/camera-mode.ts), bound to one aircraft.
  const [cameraMode, dispatchCamera] = useReducer(cameraModeReducer, null);
  const cameraTrack = cameraMode ? allMapTracksMap.get(cameraMode.key) : undefined;
  // The aircraft left the map: the mode ends, or an added one drops out
  // (render-phase adjust, no effect).
  const goneKey = cameraMode ? [cameraMode.key, ...(cameraMode.added ?? [])].find((k) => !allMapTracksMap.has(k)) : undefined;
  if (goneKey !== undefined) dispatchCamera({ type: "trackGone", key: goneKey });
  const cameraTarget = useMemo<CameraTarget | null>(() => {
    if (!cameraMode || !cameraTrack) return null;
    const point = trackPoint(cameraTrack);
    if (!point) return null;
    // Neighbours are the live traffic: a history track's last fix may be hours old.
    const frame = cameraMode.kind === "focus" ? focusPoints(cameraTrack, mapTracks, receiverLocation ?? null)?.points : undefined;
    const others: { key: string; point: GeoPoint }[] = [];
    for (const key of cameraMode.added ?? []) {
      const t = allMapTracksMap.get(key);
      const p = t ? trackPoint(t) : null;
      if (p) others.push({ key, point: p });
    }
    return {
      kind: cameraMode.kind,
      key: cameraMode.key,
      name: cameraTrack.callsign?.trim() || cameraTrack.hex_ident,
      point,
      heading: cameraTrack.track,
      frame,
      others,
    };
  }, [cameraMode, cameraTrack, mapTracks, receiverLocation, allMapTracksMap]);
  const selectedHasPosition = selectedTrack != null && trackPoint(selectedTrack) != null;
  // A map button or key: starts the mode on the selected aircraft; pressed
  // while that mode runs (on any aircraft), stops it.
  const toggleCameraMode = useCallback(
    (kind: CameraModeKind) => {
      if (cameraMode?.kind === kind) dispatchCamera({ type: "stop" });
      else if (selectedTrack && trackPoint(selectedTrack)) dispatchCamera({ type: "start", kind, key: trackKey(selectedTrack) });
    },
    [cameraMode, selectedTrack, dispatchCamera],
  );
  const stopCameraMode = useCallback(() => dispatchCamera({ type: "stop" }), [dispatchCamera]);
  // "Add to focus" on one aircraft: in if out, out if in (nothing when full or not applicable).
  const toggleFocusMember = useCallback(
    (key: string) => {
      const state = addFocusState(cameraMode, key);
      if (state === "add") dispatchCamera({ type: "addFocus", key });
      else if (state === "remove") dispatchCamera({ type: "removeFocus", key });
    },
    [cameraMode, dispatchCamera],
  );
  const onCameraUserDrag = useCallback(() => dispatchCamera({ type: "userDrag" }), [dispatchCamera]);
  useCameraModeShortcuts(!mapPickingMode && !trackMenu, {
    onFocus: () => toggleCameraMode("focus"),
    onFollow: () => toggleCameraMode("follow"),
    onStop: stopCameraMode,
    onAddFocus: () => {
      if (selectedTrack) toggleFocusMember(trackKey(selectedTrack));
    },
    active: cameraMode != null,
  });
  // The agent's setCameraMode: a track key, or the selected aircraft with null.
  const setCameraModeForAgent = useCallback(
    (mode: CameraModeRequest, key: string | null): CameraModeResult => {
      if (mode === "stop") {
        dispatchCamera({ type: "stop" });
        return { changed: true, mode };
      }
      const t = key ? allMapTracksMap.get(key) : selectedTrack;
      if (!t || !trackPoint(t)) {
        return { changed: false, reason: key ? "That aircraft has no position on the map." : "No selected aircraft on the map." };
      }
      if (mode === "add" || mode === "remove") {
        const state = addFocusState(cameraMode, trackKey(t));
        if (state === null) return { changed: false, reason: "Focus is not running on another aircraft: start Focus first." };
        if (mode === "add" && state === "full") return { changed: false, reason: "The focus already holds the most aircraft it can; remove one first." };
        if ((mode === "add") !== (state === "add")) return { changed: false, reason: mode === "add" ? "Already in the focus." : "Not in the focus." };
        dispatchCamera({ type: mode === "add" ? "addFocus" : "removeFocus", key: trackKey(t) });
        return { changed: true, mode, aircraft: t.callsign?.trim() || t.hex_ident };
      }
      dispatchCamera({ type: "start", kind: mode, key: trackKey(t) });
      return { changed: true, mode, aircraft: t.callsign?.trim() || t.hex_ident };
    },
    [allMapTracksMap, selectedTrack, cameraMode, dispatchCamera],
  );

  const centerOn = useCallback(
    (refs: EntityRef[]): CenterResult => {
      // A deliberate move elsewhere: a running camera mode would undo it.
      dispatchCamera({ type: "stop" });
      const points = resolveTargets(refs, locate);
      const c = geoBarycenter(points);
      if (!c) return { centered: false, reason: "Nothing to center on has a position." };
      const moved = centerOnRef.current?.(points);
      if (!moved) return { centered: false, reason: "The map is not ready." };
      return { centered: true, count: points.length, latitude: c.lat, longitude: c.lng, zoom: moved.zoom };
    },
    [locate, dispatchCamera],
  );
  // The selection: selected tracks drawn on the map (as for range lines,
  // hidden ones drop out) and the selected ship.
  const selectionRefs = useMemo<EntityRef[]>(() => {
    const refs: EntityRef[] = [...selectedHexIdents].filter((k) => allMapTracksMap.has(k)).map((key) => ({ kind: "track", key }));
    if (selectedMmsi != null) refs.push({ kind: "vessel", mmsi: selectedMmsi });
    return refs;
  }, [selectedHexIdents, allMapTracksMap, selectedMmsi]);
  const selectionTargetCount = useMemo(() => resolveTargets(selectionRefs, locate).length, [selectionRefs, locate]);
  const centerOnSelection = useCallback(() => centerOn(selectionRefs), [centerOn, selectionRefs]);
  useCenterOnShortcut(!mapPickingMode, centerOnSelection);


  // Multi-select handler: plain click = single, ctrl/cmd = toggle, shift = range
  const handleSelectTrack = useCallback((hexIdent: string | null, event?: SelectEvent) => {
    // Dismiss context menu on any map click
    setContextMenu(null);
    if (hexIdent === null) {
      // Map click on empty space — deselect all
      setSelectedHexIdents(new Set());
      setLastSelectedHexIdent(null);
      return;
    }
    if (event && (event.ctrlKey || event.metaKey)) {
      // Toggle individual item
      setSelectedHexIdents(prev => {
        const next = new Set(prev);
        if (next.has(hexIdent)) {
          next.delete(hexIdent);
        } else {
          next.add(hexIdent);
        }
        return next;
      });
      setLastSelectedHexIdent(hexIdent);
    } else if (event?.shiftKey && lastSelectedHexIdent) {
      // Range selection over the rows the table shows, in its order (sorted, and after
      // its own search and filters), which it sends with the click.
      const order = event.order ?? [];
      const anchorIdx = order.indexOf(lastSelectedHexIdent);
      const targetIdx = order.indexOf(hexIdent);
      if (anchorIdx !== -1 && targetIdx !== -1) {
        const start = Math.min(anchorIdx, targetIdx);
        const end = Math.max(anchorIdx, targetIdx);
        setSelectedHexIdents(new Set(order.slice(start, end + 1)));
      } else {
        setSelectedHexIdents(new Set([hexIdent]));
        setLastSelectedHexIdent(hexIdent);
      }
      // Keep lastSelectedHexIdent unchanged (anchor stays) for shift
    } else {
      // Plain click — single selection
      setSelectedHexIdents(new Set([hexIdent]));
      setLastSelectedHexIdent(hexIdent);
    }
  }, [lastSelectedHexIdent]);
  // The Focus band's list: going to an aircraft selects it (Focus keeps every
  // one of them in frame, so the camera does not move), a tick adds it.
  const focusList = useMemo<FocusList | undefined>(() => {
    const members = focusMembers(cameraMode, allMapTracksMap, selectedHexIdents);
    if (members.length === 0) return undefined;
    return {
      members,
      onSelect: (key, additive) => handleSelectTrack(key, additive ? { ctrlKey: true, metaKey: false, shiftKey: false } : undefined),
      onSelectAll: () => {
        setSelectedHexIdents(new Set(members.map((m) => m.key)));
        setLastSelectedHexIdent(members[0].key);
      },
      onRemove: (key) => dispatchCamera({ type: "removeFocus", key }),
    };
  }, [cameraMode, allMapTracksMap, selectedHexIdents, handleSelectTrack, dispatchCamera]);

  // Auto-deselect when selected tracks disappear from current mode. Uses the React "adjust state
  // during render" pattern (guarded so it only fires when something actually disappeared) instead
  // of an effect.
  if (selectedHexIdents.size > 0) {
    const remaining = new Set([...selectedHexIdents].filter(h => allMapTracksMap.has(h)));
    if (remaining.size < selectedHexIdents.size) {
      setSelectedHexIdents(remaining);
    }
    if (lastSelectedHexIdent && !allMapTracksMap.has(lastSelectedHexIdent)) {
      setLastSelectedHexIdent(null);
    }
  }

  // O(1) lookups using Sets built from existing arrays
  const importedKeysSet = useMemo(() => new Set(mapImported.map(t => trackKey(t))), [mapImported]);
  const dbHistoryKeysSet = useMemo(() => new Set(mapDbHistory.map(t => trackKey(t))), [mapDbHistory]);
  const isImportedSelection = lastSelectedHexIdent ? importedKeysSet.has(lastSelectedHexIdent) : false;
  const isDbHistorySelection = lastSelectedHexIdent ? dbHistoryKeysSet.has(lastSelectedHexIdent) : false;

  /* Which weather this view is asking about.
   *
   * Analysis accumulates its set across several browses, so its span outranks
   * the last window requested; the map follows that, and each selected
   * aircraft follows its own last_seen. Memoised because it is O(n) over
   * thousands of tracks. */
  const analysisSpan = useMemo(() => tracksTimeSpan(analysis), [analysis]);
  const weatherTimes = weatherTimesFor({
    isLive,
    analysisSpan,
    browseEndMs,
    selectedTrack,
    isDbHistorySelection,
    isImportedSelection,
  });
  const recordedWeather = useHistoricalWeather(weatherTimes.mapTimeMs, weatherTimes.aircraftTimeMs, dbReceiverId);
  /* Selects on MODE, never on "whichever snapshot happens to be non-null":
   * the MQTT subscription keeps delivering while history is on screen, and a
   * retained republish must not repaint week-old tracks with today's winds. */
  const mapWeather = selectMapWeather({
    isLive,
    show: showWeather,
    availability: weather.availability,
    live: liveWeather,
    liveNowMs: weatherClockMs,
    recorded: recordedWeather.map.entry,
    viewTimeMs: weatherTimes.mapTimeMs,
  });
  /* A DB-history or imported track is historical even on the live map, so it
   * is routed to its own recorded hour while the live aircraft around it keep
   * the live snapshot. This is the "live selections only" guard being lifted:
   * it existed because historical weather did not, not because the question
   * was wrong. */
  // QNH for the MSL row: live selections only. A recorded or imported track
  // flew under another day's pressure, and today's METAR would mislead.
  // All fetched stations count, whatever the category filter hides.
  const isLiveSelection = isLive && !isDbHistorySelection && !isImportedSelection;
  const selectedQnh =
    selectedTrack && isLiveSelection && selectedTrack.latitude != null && selectedTrack.longitude != null
      ? nearestQnh(metarLayer.metars, selectedTrack.latitude, selectedTrack.longitude, weatherClockMs)
      : null;
  // Airspaces above the selected aircraft: the drawn ones, so a hidden type stays hidden here too.
  const selLat = selectedTrack?.latitude ?? null;
  const selLng = selectedTrack?.longitude ?? null;
  // Ground under the selected aircraft, for its height above ground: asked per ~200 m cell.
  const selectedPoint = useMemo(
    () => (selLat != null && selLng != null ? { lat: selLat, lng: selLng } : null),
    [selLat, selLng],
  );
  const selectedGround = useGroundElevation(selectedPoint);
  // Web flight info, asked only from the panel's "Show Flight Infos" button.
  // Simulated aircraft (demo flights, agent trajectories) are never looked up.
  const selectedIsSimulated = isSimulatedTrack(selectedTrack?.hex_ident, simulatedTracks, agentSimulatedTracks);

  // The OpenSky actions of one track, for the details panel (the selected
  // track) and the track's context menu (the right-clicked one) alike.
  const openSkyReachable = openSky.service.status !== null && openSky.service.availability !== "offline";
  // Gap filling, for a real aircraft while the layer is on.
  const openSkyGapFor = (track: AircraftTrack | null): OpenSkyDetails | undefined => {
    const hex = track ? selectionHex(trackKey(track)) : null;
    if (!track || !openSkyActive || !hex || !isIcao24(hex)) return undefined;
    const simulated = isSimulatedTrack(track.hex_ident, simulatedTracks, agentSimulatedTracks);
    const traceKey = openSkyTraceKey("backfill", hex);
    const external = openSky.external.get(hex);
    const watched = openSkyWatch.watched.includes(hex.toLowerCase());
    const followed = openSkyFollow.isFollowed(hex);
    const noData = openSkyWatch.noData.get(hex);
    const followPinnedBy = followed ? null : pinningArea(external, openSkyAreas);
    return {
      lastOpenSkyMs: external?.position_ms ?? null,
      lastContactMs: external?.last_seen ?? null,
      lastPollMs: openSky.lastPoll?.fetchedMs ?? null,
      retryAtMs: noData && !noData.stopped ? noData.nextProbeMs : null,
      status: openSkyFollowStatus({ followed, watched, external, noData, now: openSkyWatch.now }),
      watched,
      followed,
      onToggleFollow: () => openSkyFollow.toggle(hex, { pin: followPinnedBy !== null }),
      followPinnedBy,
      pinned: openSkyFollow.isPinned(hex),
      onTogglePin: () => openSkyFollow.togglePin(hex),
      followUnavailable: simulated
        ? "Simulated aircraft: nothing is sent to OpenSky"
        : !openSkyReachable
          ? "OpenSky service not reachable"
          : null,
      backfill: openSky.backfill.get(hex) ?? null,
      disabledReason: simulated
        ? "Simulated aircraft: nothing is sent to OpenSky"
        : !openSky.service.status
          ? "OpenSky service not reachable"
          : !openSky.service.status.authenticated
            ? "Track backfill needs OpenSky credentials"
            : null,
      onBackfill: () => openSky.requestBackfill(hex),
      onClearBackfill: () => {
        openSky.clearBackfill(hex);
        unhideOpenSkyTrace(traceKey);
      },
      hidden: hiddenOpenSkyTraces.has(traceKey),
      onToggleHidden: () => toggleOpenSkyTrace(traceKey),
      nowMs: openSkyWatch.now,
    };
  };
  // OpenSky's version of a recorded flight.
  const openSkyHistoryFor = (track: AircraftTrack | null): OpenSkyHistoryDetails | undefined => {
    const key = track ? trackKey(track) : null;
    if (!track || !key || !openSkyHistoryScopes.selectable.has(key)) return undefined;
    const traceKey = openSkyTraceKey("history", key);
    return {
      entry: openSkyHistory.entries.get(key) ?? null,
      unavailable: isSimulatedTrack(track.hex_ident, simulatedTracks, agentSimulatedTracks)
        ? "Simulated aircraft: nothing is sent to OpenSky"
        : historyUnavailable(track, weatherClockMs, {
            reachable: openSkyReachable,
            authenticated: openSky.service.status?.authenticated ?? false,
          }),
      cost: historyCost(track, weatherClockMs),
      onFetch: () => openSkyHistory.fetch(track),
      hidden: hiddenOpenSkyTraces.has(traceKey),
      onToggleHidden: () => toggleOpenSkyTrace(traceKey),
      onDiscard: () => {
        openSkyHistory.discard(key);
        unhideOpenSkyTrace(traceKey);
      },
    };
  };
  const selectedOpenSky = openSkyGapFor(selectedTrack);
  const selectedOpenSkyHistory = openSkyHistoryFor(selectedTrack);

  // A track's context menu (right-click on its aircraft, line or table row).
  // A hidden track's row has no map entry: look in the full lists too.
  const menuTrack = trackMenu
    ? allMapTracksMap.get(trackMenu.key) ??
      [...allLive, ...history, ...dbHistory, ...allAnalysis].find((t) => trackKey(t) === trackMenu.key) ??
      null
    : null;
  // Center on: the whole selection when the right-clicked track is part of a
  // multiple selection, else that track alone. Offered only with a position.
  // Then the camera modes, on that track alone.
  const menuActions = useMemo<MenuItem[]>(() => {
    if (!menuTrack || !trackPoint(menuTrack)) return [];
    const key = trackKey(menuTrack);
    const center: MenuItem =
      selectedHexIdents.has(key) && selectionTargetCount > 1
        ? { label: `Center on selection (${selectionTargetCount})`, onSelect: () => centerOnSelection() }
        : { label: "Center on", onSelect: () => centerOn([{ kind: "track", key }]) };
    return [
      center,
      ...cameraModeMenuItems(cameraMode, key, (kind) => dispatchCamera({ type: "toggle", kind, key }), {
        add: () => dispatchCamera({ type: "addFocus", key }),
        remove: () => dispatchCamera({ type: "removeFocus", key }),
      }),
    ];
  }, [menuTrack, selectedHexIdents, selectionTargetCount, centerOnSelection, centerOn, cameraMode, dispatchCamera]);
  const menuItems = menuTrack
    ? openSkyMenuItems({
        gap: openSkyGapFor(menuTrack) ?? null,
        history: openSkyHistoryFor(menuTrack) ?? null,
        onTurnOn: isLive && !showOpenSky ? () => setShowOpenSky(true) : undefined,
      })
    : [];

  const selectedFlightInfo = useFlightInfo(
    selectedTrack ? { hex_ident: selectedTrack.hex_ident, callsign: selectedTrack.callsign?.trim() || null } : null,
    selectedIsSimulated,
  );
  // Its route on the map once looked up; gone with the selection (the hook resets).
  const selectedRoute = selectedFlightInfo.status === "loaded" ? (selectedFlightInfo.info?.route ?? null) : null;
  const selectedFlightPath = useMemo(() => flightPath(selectedRoute), [selectedRoute]);
  const selectedAirspaces = useMemo(
    () => (selLat != null && selLng != null && visibleAirspaces.length > 0 ? airspacesAt(visibleAirspaces, selLat, selLng) : []),
    [visibleAirspaces, selLat, selLng],
  );
  const selectedWind = selectedTrack
    ? selectAircraftWind({
        track: selectedTrack,
        isHistoricalSelection: !isLive || isDbHistorySelection || isImportedSelection,
        live: liveWeather,
        liveNowMs: weatherClockMs,
        recorded: recordedWeather.aircraft.entry,
      })
    : null;
  /* Its presence is what puts the controls in history mode, so it stays
   * undefined while live and the live rendering is untouched. */
  const weatherHistoryView: WeatherHistoryView | undefined = isLive
    ? undefined
    : {
        status: recordedWeather.map.status,
        validTimeMs: recordedWeather.map.entry?.validTimeMs ?? null,
        atMs: weatherTimes.mapTimeMs,
        offHour: recordedWeather.map.entry
          ? isOffHour(recordedWeather.map.entry.snapshot, recordedWeather.map.entry.requestedMs)
          : false,
        error: recordedWeather.map.error,
      };
  /* What the view is ABOUT, independent of whether the layer is drawn.
     mapWeather.snapshot goes null when the layer is switched off, and the chat
     tools must keep answering wind questions with the layer hidden -- they do
     today, and tying them to the drawn snapshot would quietly break that. */
  const viewWeatherSnapshot = isLive
    ? liveWeather
    : (recordedWeather.map.entry?.snapshot ?? null);

  /* CopilotKit — register frontend tools and publish ambient state.
   *
   * Both calls sit here, below the weather derivation, because the invariant
   * they serve is that the agent sees what the map shows: they need the
   * view-selected snapshot and the instant it describes, neither of which is
   * known until the selection and the browsed span are resolved. They stay
   * unconditional, so hook order is stable across renders. */
  useCopilotTools({
    savedFilters,
    connectionStatus: copilotConnectionStatus,
    mapTheme,
    sidebarOpen,
    activeMode,
    showHistory,
    showDensity,
    showSimulation,
    showImported,
    receiverLocation: simReceiverLocation,
    agentTrajectories,
    setAgentTrajectories: applyChatTrajectories,
    scenarios: scenarioToolsConfig,
    showReceiver,
    showPositions,
    showLabels,
    showRangeLines,
    showEvents,
    liveColorMode,
    historyColorMode,
    densityMetric,
    densityTooltipMode,
    densityAltitudeMin,
    densityAltitudeMax,
    eventFilterMode,
    eventUpcomingDays,
    eventTimeRangeStart,
    eventTimeRangeEnd,
    trackHistoryHours,
    historySliderMin,
    historySliderMax: effectiveSliderMax,
    setHistoryTimeRange: handleHistoryTimeChange,
    setMapTheme,
    setSidebarOpen,
    setActiveMode,
    setShowHistory,
    setShowDensity,
    setShowSimulation,
    setShowImported,
    setShowReceiver,
    setShowPositions,
    setShowLabels,
    setShowRangeLines,
    setShowEvents,
    setLiveColorMode,
    setHistoryColorMode,
    setDensityMetric,
    setDensityTooltipMode,
    setDensityAltitudeMin,
    setDensityAltitudeMax,
    setEventFilterMode,
    setEventUpcomingDays,
    setEventTimeRangeStart,
    setEventTimeRangeEnd,
    tracks: allTracks,
    setSelectedHexIdents,
    setLastSelectedHexIdent,
    activeFilters,
    setActiveFilters,
    flyTo,
    centerOn,
    centerOnSelection,
    setCameraMode: setCameraModeForAgent,
    weather: {
      // The weather the view is ABOUT, not the one drawn: the chat tools keep
      // answering wind questions with the layer switched off.
      snapshot: viewWeatherSnapshot,
      availability: weather.availability,
      isLive,
      viewTimeMs: weatherTimes.mapTimeMs,
      show: showWeather,
      level: weatherLevel,
      showBarbs: showWeatherBarbs,
      showParticles: showWeatherParticles,
      setShowWeather,
      setWeatherLevel,
      setShowWeatherBarbs,
      setShowWeatherParticles,
    },
  });

  useCopilotContext({
    savedFilters,
    connectionStatus: copilotConnectionStatus,
    mapTheme,
    sidebarOpen,
    activeMode,
    showHistory,
    showDensity,
    showSimulation,
    showImported,
    showReceiver,
    showPositions,
    showLabels,
    showRangeLines,
    showEvents,
    selectedHexIdents,
    lastSelectedHexIdent,
    activeFilters,
    tracks: allTracks,
    receiverLocation: simReceiverLocation,
    agentSimulatedCount: agentSimulatedTracks.length,
    historyWindow: {
      retentionHours: trackHistoryHours,
      ...sliderToHistoryWindow(trackHistoryHours, historySliderMin, effectiveSliderMax),
    },
    storageStatus,
    weather: {
      snapshot: viewWeatherSnapshot,
      availability: weather.availability,
      isLive,
      viewTimeMs: weatherTimes.mapTimeMs,
      show: showWeather,
      level: weatherLevel,
      showBarbs: showWeatherBarbs,
      showParticles: showWeatherParticles,
      nowMs: weatherClockMs,
    },
  });

  const densityTracks = useMemo(
    () =>
      selectDensityTracks({
        show: showDensity,
        isLive,
        live: allTracks,
        history,
        imported,
        analysis,
        openSkyLive: openSkyTracks,
        includeImported: includeImportedInDensity,
        includeOpenSky: includeOpenSkyInDensity,
      }),
    [showDensity, isLive, allTracks, history, imported, analysis, openSkyTracks, includeImportedInDensity, includeOpenSkyInDensity],
  );

  function handleToggleTheme() {
    setMapTheme(mapTheme === "dark" ? "light" : "dark");
  }

  function handleToggleHistory() {
    setShowHistory((prev: boolean) => !prev);
  }

  function handleToggleDensity() {
    setShowDensity((prev: boolean) => !prev);
  }

  function handleToggleSimulation() {
    setShowSimulation((prev: boolean) => !prev);
  }

  function handleToggleImported() {
    setShowImported((prev: boolean) => !prev);
  }

  function handleToggleIncludeImportedInDensity() {
    setIncludeImportedInDensity((prev: boolean) => !prev);
  }

  function handleToggleIncludeOpenSkyInDensity() {
    setIncludeOpenSkyInDensity((prev: boolean) => !prev);
  }

  const handleDensityResolutionChange = useCallback(
    (appZoom: number, res: number) => setStoredDensityResolutions((prev) => withResolution(prev, appZoom, res)),
    [setStoredDensityResolutions],
  );
  const handleDensityResolutionReset = useCallback(
    () => setStoredDensityResolutions(DEFAULT_RESOLUTION_TABLE),
    [setStoredDensityResolutions],
  );

  const handleDensityAltitudeChange = useCallback((min: number, max: number) => {
    setDensityAltitudeMin(min);
    setDensityAltitudeMax(max);
  }, [setDensityAltitudeMin, setDensityAltitudeMax]);

  function handleToggleReceiver() {
    setShowReceiver((prev: boolean) => !prev);
  }

  function handleTogglePositions() {
    setShowPositions((prev: boolean) => !prev);
  }

  function handleToggleLabels() {
    setShowLabels((prev: boolean) => !prev);
  }

  function handleToggleRangeLines() {
    setShowRangeLines((prev: boolean) => !prev);
  }

  function handleToggleFlightPath() {
    setShowFlightPath((prev: boolean) => !prev);
  }

  function handleToggleEvents() {
    setShowEvents((prev: boolean) => !prev);
  }

  const handleEventTimeRangeChange = useCallback((startMs: number, endMs: number) => {
    setEventTimeRangeStart(startMs);
    setEventTimeRangeEnd(endMs);
  }, [setEventTimeRangeStart, setEventTimeRangeEnd]);

  const filteredEvents = useMemo(() => {
    if (!showEvents) return [];
    let result = eventsOfInterest;
    if (eventFilterMode === "upcoming") {
      const now = Date.now();
      const horizon = now + eventUpcomingDays * 86400000;
      result = result.filter(e =>
        (e.timestamp_ms >= now && e.timestamp_ms <= horizon) ||
        (e.end_timestamp_ms != null && e.end_timestamp_ms >= now && e.timestamp_ms <= horizon)
      );
    } else if (eventFilterMode === "range") {
      result = result.filter(e => {
        const eventEnd = e.end_timestamp_ms ?? e.timestamp_ms;
        return e.timestamp_ms <= eventTimeRangeEnd && eventEnd >= eventTimeRangeStart;
      });
    }
    if (hiddenEventIds.size > 0) {
      result = result.filter(e => !hiddenEventIds.has(e.id));
    }
    return result;
  }, [showEvents, eventFilterMode, eventUpcomingDays, eventTimeRangeStart, eventTimeRangeEnd, eventsOfInterest, hiddenEventIds]);

  // Events of Interest handlers
  const handleNewEvent = useCallback(() => {
    setEditingEvent(undefined);
    setEventFormInitialLat(null);
    setEventFormInitialLng(null);
    setEventFormOpen(true);
  }, []);

  const handleEditEvent = useCallback((event: EventOfInterest) => {
    setEditingEvent(event);
    setEventFormInitialLat(null);
    setEventFormInitialLng(null);
    setEventFormOpen(true);
  }, []);

  const handleEventFormSave = useCallback(async (data: CreateEventOfInterest | UpdateEventOfInterest) => {
    if ("id" in data) {
      await updateEvent(data as UpdateEventOfInterest);
    } else {
      await createEvent(data as CreateEventOfInterest);
    }
    setEventFormOpen(false);
    setEditingEvent(undefined);
  }, [createEvent, updateEvent]);

  const handleEventFormCancel = useCallback(() => {
    setEventFormOpen(false);
    setEditingEvent(undefined);
  }, []);

  const handleMapContextMenu = useCallback((lat: number, lng: number, x: number, y: number) => {
    if (mapPickingMode) return;
    setTrackMenu(null);
    setContextMenu({ x, y, lat, lng });
  }, [mapPickingMode]);

  const handleTrackContextMenu = useCallback((key: string, x: number, y: number) => {
    if (mapPickingMode) return;
    setContextMenu(null);
    setTrackMenu({ key, x, y });
  }, [mapPickingMode]);
  const handleCloseTrackMenu = useCallback(() => setTrackMenu(null), []);

  const handleCreateEventFromMap = useCallback((lat: number, lng: number) => {
    setEditingEvent(undefined);
    setEventFormInitialLat(lat);
    setEventFormInitialLng(lng);
    setEventFormOpen(true);
    setContextMenu(null);
  }, []);

  const handleCloseContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  // "What's here?": the box opens where the menu was, loading; a newer request replaces an older one.
  const [here, setHere] = useState<
    { x: number; y: number; lat: number; lng: number; result: WhatIsHereResult | null; error: string | null } | null
  >(null);
  const hereRequest = useRef(0);
  const handleWhatIsHere = useCallback(
    (lat: number, lng: number) => {
      if (!contextMenu) return;
      const id = ++hereRequest.current;
      setHere({ x: contextMenu.x, y: contextMenu.y, lat, lng, result: null, error: null });
      whatIsHere(lat, lng)
        .then((result) => {
          if (hereRequest.current === id) setHere((h) => (h ? { ...h, result } : h));
        })
        .catch((e: unknown) => {
          if (hereRequest.current === id) setHere((h) => (h ? { ...h, error: e instanceof Error ? e.message : String(e) } : h));
        });
    },
    [contextMenu],
  );
  const handleCloseHere = useCallback(() => {
    hereRequest.current++;
    setHere(null);
  }, []);

  const handleStartMapPick = useCallback((mode: "point" | "area") => {
    setMapPickPurpose("event");
    setMapPickResult(null);
    setMapPickingMode(mode);
  }, []);

  const handleDrawOpenSkyArea = useCallback(() => {
    setMapPickPurpose("opensky");
    setMapPickingMode("area");
  }, []);

  const handleMapPickComplete = useCallback((result: MapPickResult) => {
    setMapPickingMode(null);
    if (mapPickPurpose === "opensky") {
      setMapPickPurpose("event");
      if (result.type !== "area") return;
      setOpenSkyAreas((prev: OpenSkyArea[]) => {
        let n = prev.length + 1;
        while (prev.some((a) => a.id === `A${n}`)) n++;
        const { north, south, east, west } = result;
        // Past the service's cap the new area is stored, not polled.
        const inactive = canActivateArea(prev) ? {} : { inactive: true };
        return [...prev, { id: `A${n}`, north, south, east, west, ...inactive }];
      });
      return;
    }
    setMapPickResult(result);
  }, [mapPickPurpose, setOpenSkyAreas]);

  const handleMapPickCancel = useCallback(() => {
    setMapPickingMode(null);
    setMapPickPurpose("event");
  }, []);

  const handleToggleOpenSkyAreaPin = useCallback((id: string) => {
    setOpenSkyAreas((prev: OpenSkyArea[]) => prev.map((a) => (a.id === id ? { ...a, pin: !a.pin } : a)));
  }, [setOpenSkyAreas]);

  const handleToggleOpenSkyAreaShown = useCallback((id: string) => {
    setOpenSkyAreas((prev: OpenSkyArea[]) => prev.map((a) => (a.id === id ? { ...a, hidden: !a.hidden } : a)));
  }, [setOpenSkyAreas]);

  const handleToggleOpenSkyAreaActive = useCallback((id: string) => {
    setOpenSkyAreas((prev: OpenSkyArea[]) => {
      const area = prev.find((a) => a.id === id);
      // Activating past the cap is refused here too, not only by the disabled box.
      if (!area || (area.inactive && !canActivateArea(prev))) return prev;
      return prev.map((a) => (a.id === id ? { ...a, inactive: !a.inactive } : a));
    });
  }, [setOpenSkyAreas]);

  const handleSetOpenSkyAreaDescription = useCallback((id: string, description: string) => {
    setOpenSkyAreas((prev: OpenSkyArea[]) =>
      // Undefined, not "", so a cleared area is stored as one never described.
      prev.map((a) => (a.id === id ? { ...a, description: description || undefined } : a)),
    );
  }, [setOpenSkyAreas]);

  const handleRemoveOpenSkyArea = useCallback((id: string) => {
    setOpenSkyAreas((prev: OpenSkyArea[]) => prev.filter((a) => a.id !== id));
  }, [setOpenSkyAreas]);

  const handleToggleMapVisibility = useCallback((hexIdent: string, section: TrackSection) => {
    setHiddenSections(prev => {
      const next = new Map(prev);
      const s = new Set(next.get(section) ?? []);
      if (s.has(hexIdent)) s.delete(hexIdent);
      else s.add(hexIdent);
      if (s.size === 0) next.delete(section);
      else next.set(section, s);
      return next;
    });
    // A useState setter, so its identity is stable and naming it costs nothing.
    // The React Compiler infers it as a dependency and refuses to preserve the
    // memoization when the source array omits it.
  }, [setHiddenSections]);

  /*
   * Simulated aircraft live in the "live" section like any other track, so the
   * panel's eye and the aircraft table's eye are the same switch — one aircraft,
   * one visibility, whichever list you click it in.
   */
  const handleToggleSimulatedVisibility = useCallback((hexIdent: string) => {
    handleToggleMapVisibility(hexIdent, "live");
  }, [handleToggleMapVisibility]);

  /*
   * Scoped variant for the Simulation panel: its trajectories are a *subset* of
   * the live section, so it must union/subtract only its own hexes. Reusing
   * `handleToggleGroupVisibility` would `set(section, new Set(hexIdents))` and
   * silently reveal every other hidden live aircraft.
   */
  const handleToggleTrajectoriesVisibility = useCallback((hexIdents: string[]) => {
    setHiddenSections(prev => {
      const next = new Map(prev);
      const scoped = toggleScopedVisibility(next.get("live"), hexIdents);
      if (scoped) next.set("live", scoped);
      else next.delete("live");
      return next;
    });
  }, [setHiddenSections]);

  const handleToggleGroupVisibility = useCallback((section: TrackSection, hexIdents: string[]) => {
    setHiddenSections(prev => {
      const next = new Map(prev);
      const sectionSet = next.get(section);
      const allHidden = sectionSet != null && hexIdents.every(h => sectionSet.has(h));
      if (allHidden) {
        next.delete(section);
      } else {
        next.set(section, new Set(hexIdents));
      }
      return next;
    });
  }, [setHiddenSections]);

  async function handleExport() {
    try {
      setError(null);
      await exportTracksToFile(tracks, history);
    } catch (e) {
      setError(String(e));
    }
  }

  async function handleImport() {
    try {
      setError(null);
      const importedTracks = await importTracksFromFile();
      if (importedTracks) importTracks(importedTracks);
    } catch (e) {
      setError(String(e));
    }
  }

  const handleResize = useCallback(
    (deltaY: number) => {
      setTableHeight((prev: number) => {
        const maxH = typeof window !== "undefined" ? window.innerHeight * MAX_TABLE_HEIGHT_VH : 500;
        return Math.max(MIN_TABLE_HEIGHT, Math.min(maxH, prev - deltaY));
      });
    },
    [setTableHeight],
  );

  const handleResizeEnd = useCallback(() => {
    // Value already persisted via useLocalStorage setter
  }, []);

  async function handleStart() {
    try {
      setError(null);
      await startFeed();
    } catch (e) {
      setError(String(e));
    }
  }

  async function handleStop() {
    try {
      setError(null);
      await stopFeed();
    } catch (e) {
      setError(String(e));
    }
  }

  // Matches the prerendered HTML on first client render; real UI renders after hydration.
  if (!mounted) {
    return <div className="h-screen flex flex-col bg-slate-950" />;
  }

  return (
    <div className="h-screen flex flex-col">
      {/* Header bar */}
      <header className="flex items-center justify-between px-4 py-2 bg-slate-900 border-b border-slate-700">
        <div className="flex items-center gap-4">
          <h1 className="text-sm font-semibold text-slate-200">
            {APP_TITLE}
          </h1>
          {stage && (
            <span
              // Prod is loud on purpose: the badge exists to stop you acting on
              // the wrong window, and that only matters in one direction.
              className={`rounded px-2 py-0.5 text-xs font-bold uppercase tracking-wider ${
                stage === "prod"
                  ? "bg-amber-500 text-slate-950"
                  : "bg-sky-600 text-white"
              }`}
              title={`Stage: ${stage} — source_id ${appConfig?.source_id}`}
            >
              {stage}
            </span>
          )}
          <ReceiverSelector
            receivers={receivers}
            selectedId={resolvedReceiver.sourceId}
            onSelect={setSelectedReceiverId}
          />
          <ConnectionStatusIndicator
            label="Socket"
            status={status.socket_status}
          />
          <ConnectionStatusIndicator
            label="Pulsar"
            status={status.pulsar_status}
          />
          <button
            onClick={() => setSidebarOpen((prev: boolean) => !prev)}
            className="p-1 rounded hover:bg-slate-700 transition text-slate-400 hover:text-slate-200"
            title={sidebarOpen ? "Hide filters panel" : "Show filters panel"}
          >
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" xmlns="http://www.w3.org/2000/svg">
              <rect x="1" y="2" width="16" height="14" rx="2" stroke="currentColor" strokeWidth="1.5" fill="none" />
              <line x1="6" y1="2" x2="6" y2="16" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </button>
          <button
            onClick={() => setDbHistoryOpen((prev: boolean) => !prev)}
            className={`px-2 py-1 text-xs rounded transition ${dbHistoryOpen ? "bg-cyan-800/40 text-cyan-200 border border-cyan-700/30" : "text-slate-400 hover:text-slate-200 hover:bg-slate-700"}`}
            title={dbHistoryOpen ? "Hide DB History panel" : "Show DB History panel"}
          >
            DB History
          </button>
          <button
            onClick={() => {
              if (!sqlOpen && sqlDock === "bottom") setSqlTabSelected(true);
              setSqlOpen((prev: boolean) => !prev);
            }}
            className={`px-2 py-1 text-xs rounded transition ${sqlOpen ? "bg-cyan-800/40 text-cyan-200 border border-cyan-700/30" : "text-slate-400 hover:text-slate-200 hover:bg-slate-700"}`}
            title={sqlOpen ? "Hide SQL panel" : "Show SQL panel: free-form queries on the database"}
          >
            SQL
          </button>
          <button
            onClick={() => setEventsOpen((prev: boolean) => !prev)}
            className={`px-2 py-1 text-xs rounded transition ${eventsOpen ? "bg-amber-800/40 text-amber-200 border border-amber-700/30" : "text-slate-400 hover:text-slate-200 hover:bg-slate-700"}`}
            title={eventsOpen ? "Hide Events panel" : "Show Events panel"}
          >
            Events{filteredEvents.length > 0 ? ` (${filteredEvents.length})` : ""}
          </button>
          <button
            onClick={() => setAiChatOpen((prev: boolean) => !prev)}
            className={`px-2 py-1 text-xs rounded transition ${aiChatOpen ? "bg-violet-800/40 text-violet-200 border border-violet-700/30" : "text-slate-400 hover:text-slate-200 hover:bg-slate-700"}`}
            title={aiChatOpen ? "Hide AI Chat" : "Show AI Chat"}
          >
            AI Chat
          </button>
        </div>
        <div className="flex items-center gap-3">
          {error && (
            <span className="text-xs text-red-400 max-w-xs truncate">
              {error}
            </span>
          )}
          <button
            onClick={handleExport}
            className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 text-slate-200 text-sm rounded transition"
            title="Export tracks to GeoJSON"
          >
            Export
          </button>
          <button
            onClick={handleImport}
            className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 text-slate-200 text-sm rounded transition"
            title="Import tracks from GeoJSON"
          >
            Import
          </button>
          {imported.length > 0 && (
            <button
              onClick={clearImported}
              className="px-3 py-1.5 bg-slate-700 hover:bg-red-600 text-slate-400 hover:text-white text-sm rounded transition"
              title="Clear imported tracks"
            >
              Clear import
            </button>
          )}
          {isRunning ? (
            <button
              onClick={handleStop}
              className="px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white text-sm rounded transition"
            >
              Stop
            </button>
          ) : (
            <button
              onClick={handleStart}
              className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-sm rounded transition"
            >
              Start
            </button>
          )}
          <Link
            href="/settings"
            className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 text-slate-200 text-sm rounded transition"
          >
            Settings
          </Link>
        </div>
      </header>

      {/* Main content */}
      <div className="flex flex-1 overflow-hidden">
        {/* Sidebar */}
        <LeftPanel
          isOpen={sidebarOpen}
          width={sidebarWidth}
          onToggle={() => setSidebarOpen((prev: boolean) => !prev)}
          onWidthChange={setSidebarWidth}
          filters={activeFilters}
          onChange={setActiveFilters}
          trackCount={isLive ? liveShownCount : analysisShownCount}
          totalCount={isLive ? liveTotalCount : analysisTotalCount}
          showHistory={showHistory}
          onToggleHistory={handleToggleHistory}
          includeOpenSkyHistory={includeOpenSkyHistory}
          onToggleIncludeOpenSkyHistory={handleToggleIncludeOpenSkyHistory}
          historyCount={history.length}
          historyWindowCount={historyInWindow.length}
          showDensity={showDensity}
          onToggleDensity={handleToggleDensity}
          densityMetric={densityMetric}
          onDensityMetricChange={setDensityMetric}
          densityAltitudeMin={densityAltitudeMin}
          densityAltitudeMax={densityAltitudeMax}
          onDensityAltitudeChange={handleDensityAltitudeChange}
          densityTooltipMode={densityTooltipMode}
          onDensityTooltipModeChange={setDensityTooltipMode}
          densityIntensity={densityIntensity}
          onDensityIntensityChange={setDensityIntensity}
          trackIntensity={{ value: trackIntensity, onChange: setTrackIntensity }}
          liveColorMode={liveColorMode}
          onLiveColorModeChange={setLiveColorMode}
          historyColorMode={historyColorMode}
          onHistoryColorModeChange={setHistoryColorMode}
          importedCount={imported.length}
          showImported={showImported}
          onToggleImported={handleToggleImported}
          onClearImported={clearImported}
          includeImportedInDensity={includeImportedInDensity}
          onToggleIncludeImportedInDensity={handleToggleIncludeImportedInDensity}
          includeOpenSkyInDensity={includeOpenSkyInDensity}
          onToggleIncludeOpenSkyInDensity={handleToggleIncludeOpenSkyInDensity}
          densityResolutions={densityResolutions}
          densityResolutionZoom={mapZoom}
          onDensityResolutionChange={handleDensityResolutionChange}
          onDensityResolutionReset={handleDensityResolutionReset}
          showReceiver={showReceiver}
          onToggleReceiver={handleToggleReceiver}
          hasReceiverLocation={receiverLocation != null}
          showPositions={showPositions}
          onTogglePositions={handleTogglePositions}
          showLabels={showLabels}
          onToggleLabels={handleToggleLabels}
          simulationPanel={
            <SimulationPanel
              receiverLocation={simReceiverLocation}
              trajectories={agentTrajectories}
              /* Generation replaces only the *staged* set, so aircraft already
                 saved into the scenario survive the next Generate or Clear. */
              onTrajectories={applyPanelTrajectories}
              playback={effectivePlayback}
              onStart={trajectoryPlayback.start}
              onPause={trajectoryPlayback.pause}
              onResume={trajectoryPlayback.resume}
              onStop={trajectoryPlayback.stop}
              onSeek={trajectoryPlayback.seek}
              showSimulation={showSimulation}
              onToggleSimulation={handleToggleSimulation}
              simulationCount={simulatedTracks.length}
              hiddenHexes={hiddenLive}
              onToggleVisibility={handleToggleSimulatedVisibility}
              onToggleAllVisibility={handleToggleTrajectoriesVisibility}
              scenario={scenarioIntegration}
            />
          }
          historySliderMin={historySliderMin}
          historySliderMax={effectiveSliderMax}
          historySliderRange={trackHistoryHours}
          onHistoryTimeChange={handleHistoryTimeChange}
          showEvents={showEvents}
          onToggleEvents={handleToggleEvents}
          eventsCount={eventsOfInterest.length}
          eventFilterMode={eventFilterMode}
          onEventFilterModeChange={setEventFilterMode}
          eventUpcomingDays={eventUpcomingDays}
          onEventUpcomingDaysChange={setEventUpcomingDays}
          eventTimeRangeStart={eventTimeRangeStart}
          eventTimeRangeEnd={eventTimeRangeEnd}
          onEventTimeRangeChange={handleEventTimeRangeChange}
          openSky={{
            show: showOpenSky,
            onToggle: () => setShowOpenSky((prev: boolean) => !prev),
            mode: openSkyMode,
            onModeChange: setOpenSkyMode,
            areas: openSkyAreas,
            onDrawArea: handleDrawOpenSkyArea,
            onRemoveArea: handleRemoveOpenSkyArea,
            onToggleAreaPin: handleToggleOpenSkyAreaPin,
            areasShown: openSkyAreasShown,
            onToggleAreasShown: () => setOpenSkyAreasShown((prev: boolean) => !prev),
            areasActive: openSkyAreasActive,
            onToggleAreasActive: () => setOpenSkyAreasActive((prev: boolean) => !prev),
            onToggleAreaShown: handleToggleOpenSkyAreaShown,
            onToggleAreaActive: handleToggleOpenSkyAreaActive,
            onSetAreaDescription: handleSetOpenSkyAreaDescription,
            watched: openSkyWatch.watched,
            shownCount: openSkyTracks.length,
            service: openSky.service,
            pendingEnabled: openSky.pendingEnabled,
            serviceError: openSky.serviceError,
            watchError: openSkyWatch.error,
            onServiceToggle: openSky.setServiceEnabled,
            nowMs: openSkyWatch.now,
          }}
          weather={{
            show: showWeather,
            onToggle: () => setShowWeather((prev: boolean) => !prev),
            level: weatherLevel,
            onLevelChange: setWeatherLevel,
            showBarbs: showWeatherBarbs,
            onToggleBarbs: () => setShowWeatherBarbs((prev: boolean) => !prev),
            showParticles: showWeatherParticles,
            onToggleParticles: () => setShowWeatherParticles(!showWeatherParticles),
            showField: showWeatherField,
            onToggleField: () => setShowWeatherField(!showWeatherField),
            theme: mapTheme,
            particlesOpacity: weatherParticlesOpacity,
            onParticlesOpacityChange: (v: number) =>
              setStoredParticlesOpacity((prev: unknown) => withOpacity(prev, mapTheme, v, PARTICLES_OPACITY_DEFAULTS)),
            fieldOpacity: weatherFieldOpacity,
            onFieldOpacityChange: (v: number) =>
              setStoredFieldOpacity((prev: unknown) => withOpacity(prev, mapTheme, v, FIELD_OPACITY_DEFAULTS)),
            /* Levels and the credit line describe the snapshot actually drawn,
               which in history mode is a recorded hour rather than the live one. */
            levels: mapWeather.snapshot ? availableLevels(mapWeather.snapshot) : [],
            availability: weather.availability,
            validTimeMs: liveWeather?.valid_time_ms ?? null,
            stale: liveWeather ? isStale(liveWeather, weatherClockMs) : false,
            nowMs: weatherClockMs,
            attribution: mapWeather.snapshot?.attribution ?? null,
            history: weatherHistoryView,
            service: weather.service,
            pendingEnabled: weather.pendingEnabled,
            serviceError: weather.serviceError,
            onServiceToggle: weather.setServiceEnabled,
          }}
          airspaces={{
            show: showAirspaces,
            onToggle: () => setShowAirspaces((prev: boolean) => !prev),
            count: visibleAirspaces.length,
            status: airspaceLayer.status,
            loading: airspaceLayer.loading,
            error: airspaceLayer.error,
            onReload: airspaceLayer.reload,
            opacity: airspaceOpacity,
            onOpacityChange: setAirspaceOpacity,
            showHoverInfo: airspaceHoverInfo,
            onToggleHoverInfo: () => setAirspaceHoverInfo((prev: boolean) => !prev),
            types: airspaceTypeList,
            hiddenTypes: airspaceHiddenTypes,
            onHiddenTypesChange: setAirspaceHiddenTypes,
          }}
          savedFilters={{ list: savedFilters, onSave: handleSaveFilter, onDelete: handleDeleteFilter }}
          relief={{
            show: showRelief,
            onToggle: () => setShowRelief((prev: boolean) => !prev),
            opacity: reliefOpacity,
            onOpacityChange: setReliefOpacity,
          }}
          buildings={{
            show: showBuildings,
            onToggle: () => setShowBuildings((prev: boolean) => !prev),
            opacity: buildingsOpacity,
            onOpacityChange: setBuildingsOpacity,
          }}
          sea={{
            ships: {
              show: showShips,
              onToggle: () => setShowShips((prev: boolean) => !prev),
              count: aisVessels.size,
              labels: { show: showShipLabels, onToggle: () => setShowShipLabels((prev: boolean) => !prev) },
              sails: { show: showShipSails, onToggle: () => setShowShipSails((prev: boolean) => !prev) },
              bases: { show: showAisBases, onToggle: () => setShowAisBases((prev: boolean) => !prev), count: aisStationCounts.bases },
              atons: { show: showAtons, onToggle: () => setShowAtons((prev: boolean) => !prev), count: aisStationCounts.atons },
            },
            seamarks: showSeamarks,
            onToggleSeamarks: () => setShowSeamarks((prev: boolean) => !prev),
            seamarkOpacity,
            onSeamarkOpacityChange: setSeamarkOpacity,
            depthColours: showDepthColours,
            onToggleDepthColours: () => setShowDepthColours((prev: boolean) => !prev),
            depthContours: showDepthContours,
            onToggleDepthContours: () => setShowDepthContours((prev: boolean) => !prev),
            depthOpacity,
            onDepthOpacityChange: setDepthOpacity,
            seamarkHoverInfo,
            onToggleSeamarkHoverInfo: () => setSeamarkHoverInfo((prev: boolean) => !prev),
            seamarkDetails: {
              loading: seamarkDetails.loading,
              count: seamarkDetails.items.length,
              error: seamarkDetails.error,
              zoomedOut: seamarkCells == null,
            },
          }}
          radar={{
            show: showRadar,
            onToggle: () => setShowRadar((prev: boolean) => !prev),
            validTimeMs: radarLayer.snapshot?.validTimeMs ?? null,
            nowMs: weatherClockMs,
            stale: radarLayer.stale,
            loading: radarLayer.loading,
            error: radarLayer.error ?? radarFrames.error,
            onReload: radarLayer.reload,
            opacity: radarOpacity,
            onOpacityChange: setRadarOpacity,
            scale: radarLayer.snapshot?.scale ?? [],
            animate: radarAnimate,
            onToggleAnimate: () => setRadarAnimate((prev: boolean) => !prev),
            frame:
              radarAnimating && radarFrameCount >= 2 && radarView
                ? { validTimeMs: radarView.shownMs, position: radarFrameIndex + 1 }
                : null,
            frameCount: radarFrameCount,
          }}
          clouds={{
            show: showClouds,
            onToggle: () => setShowClouds((prev: boolean) => !prev),
            product: cloudProduct,
            onProductChange: setCloudProduct,
            validTimeMs: cloudLayer.frame?.validTimeMs ?? null,
            nowMs: weatherClockMs,
            loading: cloudLayer.loading,
            error: cloudLayer.error,
            onReload: cloudLayer.reload,
            opacity: cloudsOpacity,
            onOpacityChange: setCloudsOpacity,
            theme: mapTheme,
          }}
          metar={{
            show: showMetar,
            onToggle: () => setShowMetar((prev: boolean) => !prev),
            count: visibleMetars.length,
            fetchedAtMs: metarLayer.fetchedAtMs,
            nowMs: weatherClockMs,
            stale: metarLayer.stale,
            loading: metarLayer.loading,
            error: metarLayer.error,
            onReload: metarLayer.reload,
            opacity: metarOpacity,
            onOpacityChange: setMetarOpacity,
            showHoverInfo: metarHoverInfo,
            onToggleHoverInfo: () => setMetarHoverInfo((prev: boolean) => !prev),
            categories: metarCategoryList,
            hiddenCategories: metarHiddenCategories,
            onHiddenCategoriesChange: setMetarHiddenCategories,
            transitionAltitudeFt,
            onTransitionAltitudeChange: setTransitionAltitudeFt,
          }}
        />

        {/* Map + Table */}
        <main className="flex-1 flex flex-col overflow-hidden">
          {/* Map row — flex row so details panel sits right of map */}
          <div className="flex flex-1 min-h-0 overflow-hidden">
            <div className="relative flex-1 min-w-0">
              {radarTimelineShown && radarFrames.frames && (
                // Beside the map container, not inside it: no wheel or drag reaches the map.
                // bottom-12 clears the attribution, which wraps to two lines when
                // radar, airspace and METAR credits are all shown.
                <div className="pointer-events-none absolute inset-x-0 bottom-12 z-[1000] flex justify-center">
                  <RadarTimeline
                    frames={radarFrames.frames.frames}
                    index={radarAnimation.index}
                    playing={radarAnimation.playing}
                    onSeek={radarAnimation.seek}
                    onTogglePlay={radarAnimation.togglePlay}
                  />
                </div>
              )}
              <Profiler id="map" onRender={onPerfRender}><AircraftMap airspaces={visibleAirspaces} airspaceOpacity={airspaceOpacity} airspaceHoverInfo={airspaceHoverInfo} metars={visibleMetars} metarOpacity={metarOpacity} metarHoverInfo={metarHoverInfo} metarNowMs={weatherClockMs} radar={radarView} radarOpacity={radarOpacity} clouds={cloudsView} sea={sea} relief={relief} buildings={buildings} seamarkItems={seamarkDetails.items} onSeamarkCells={seamarkDescriptions ? setSeamarkCells : undefined} tracks={mapTracks} historyTracks={mapHistory} importedTracks={mapImported} dbHistoryTracks={mapDbHistory} mapTheme={mapTheme} onToggleTheme={handleToggleTheme} trajectoryStyle={trajectoryStyle} showPositions={showPositions} showLabels={showLabels} rangeLineOrigin={receiverLocation} tileCacheOrigin={receiverLocation} rangeLineTargets={selectedRangeLineTargets} showRangeLines={showRangeLines} onToggleRangeLines={handleToggleRangeLines} densityTracks={densityTracks} densityMetric={densityMetric} densityAltitudeMin={densityAltitudeMin} densityAltitudeMax={densityAltitudeMax} densityTooltipMode={densityTooltipMode} densityIntensity={densityIntensity} densityResolutions={densityResolutions} onZoomEnd={setMapZoom} showDensity={showDensity} liveColorMode={liveColorMode} historyColorMode={historyColorMode} selectedHexIdents={selectedHexIdents} onSelectTrack={handleSelectTrack} receiverLocation={showReceiver ? receiverLocation : undefined} otherReceivers={showReceiver ? otherReceivers : undefined} simulatedRoutes={visibleRoutes} flightPath={showFlightPath ? selectedFlightPath : null} flightPathShown={showFlightPath} onToggleFlightPath={handleToggleFlightPath} eventsOfInterest={filteredEvents} rejectedPositions={rejectedOnMap} onContextMenu={handleMapContextMenu} mapPickingMode={mapPickingMode} onMapPickComplete={handleMapPickComplete} onMapPickCancel={handleMapPickCancel} onFlyToReady={(fn) => { flyToRef.current = fn; }} onCenterOnReady={(fn) => { centerOnRef.current = fn; }} onCenterOnSelection={centerOnSelection} centerOnSelectionCount={selectionTargetCount} cameraTarget={cameraTarget} trackIntensity={trackIntensity} onCameraUserDrag={onCameraUserDrag} onStopCameraMode={stopCameraMode} focusList={focusList} cameraModeButtons={{ active: cameraMode?.kind ?? null, disabled: !selectedHasPosition, onToggle: toggleCameraMode }} weather={mapWeather.snapshot} weatherLevel={weatherLevel} weatherBarbs={showWeatherBarbs} weatherParticles={showWeatherParticles} weatherField={showWeatherField} weatherParticlesOpacity={weatherParticlesOpacity} weatherFieldOpacity={weatherFieldOpacity} openSky={openSkyMap} openSkyNowMs={openSkyWatch.now} openSkyMode={openSkyMode} onTrackContextMenu={handleTrackContextMenu} ships={mapShips} shipTracks={mapShipTracks} selectedMmsi={selectedMmsi} shipsNowMs={aisClockMs} shipLabels={showShipLabels} shipSails={showShipSails} aisStations={aisStationList} aisStationKinds={aisStationKinds} onSelectVessel={setSelectedMmsi} /></Profiler>
              {selectedVessel && (
                // Right of MapLibre's navigation buttons, above the map.
                <div className="absolute left-12 top-2 z-[1000]">
                  <VesselInfo vessel={selectedVessel} nowMs={aisClockMs} onClose={() => setSelectedMmsi(null)} />
                </div>
              )}
            </div>
            {selectedTrack && (
              <AircraftDetailsPanel
                track={selectedTrack}
                onCenterOn={selectedTrack ? () => centerOn([{ kind: "track", key: trackKey(selectedTrack) }]) : undefined}
                cameraMode={cameraMode?.key === trackKey(selectedTrack) ? cameraMode.kind : null}
                onCameraMode={(kind) => dispatchCamera({ type: "toggle", kind, key: trackKey(selectedTrack) })}
                addFocus={addFocusState(cameraMode, trackKey(selectedTrack))}
                onToggleFocusMember={() => toggleFocusMember(trackKey(selectedTrack))}
                isOpen={detailsPanelOpen}
                width={detailsPanelWidth}
                onToggle={() => setDetailsPanelOpen((p: boolean) => !p)}
                onWidthChange={setDetailsPanelWidth}
                isImported={isImportedSelection}
                isDbHistory={isDbHistorySelection}
                isLive={isLiveSelection}
                /* Routed, not suppressed: an imported or DB-history track now
                   gets the wind of the hour recorded nearest its own last_seen. */
                wind={selectedWind}
                receiverLocation={receiverLocation}
                qnh={selectedQnh}
                groundElevationM={selectedGround.groundM}
                transitionAltitudeFt={transitionAltitudeFt}
                airspaces={selectedAirspaces}
                flightInfo={selectedFlightInfo}
                isSimulated={selectedIsSimulated}
                flightPathShown={showFlightPath}
                onToggleFlightPath={handleToggleFlightPath}
                rangeLineOn={showRangeLines}
                onToggleRangeLine={handleToggleRangeLines}
                openSky={selectedOpenSky}
                openSkyHistory={selectedOpenSkyHistory}
              />
            )}
            {/* DB History panel — docked mode (in flex row) */}
            {dbHistoryOpen && !dbHistoryFloating && (
              <DBHistoryPanel
                isOpen={dbHistoryOpen}
                onToggle={() => setDbHistoryOpen(false)}
                width={dbHistoryWidth}
                onWidthChange={setDbHistoryWidth}
                dockedExpanded={dbHistoryDockedExpanded}
                onDockedExpandedChange={setDbHistoryDockedExpanded}
                floating={false}
                onFloatingChange={setDbHistoryFloating}
                floatX={dbHistoryFloatX}
                floatY={dbHistoryFloatY}
                floatW={dbHistoryFloatW}
                floatH={dbHistoryFloatH}
                onFloatPosChange={(x, y) => { setDbHistoryFloatX(x); setDbHistoryFloatY(y); }}
                onFloatSizeChange={(w, h) => { setDbHistoryFloatW(w); setDbHistoryFloatH(h); }}
              >
                <DBHistoryContent
                  onLoadTracks={loadDbHistoryTracks}
                  onClearTracks={clearDbHistory}
                  dbHistoryCount={dbHistory.length}
                  receiverSourceId={dbReceiverId}
            receiverLat={receiverLocation?.lat}
                  receiverLon={receiverLocation?.lng}
                  onAddToAnalysis={addAnalysisTracks}
                  onSwitchToAnalysis={() => setActiveMode("analysis")}
                  onBrowse={handleBrowse}
                  rejectedShown={rejectedOnMap}
                  onRejectedShownChange={setRejectedOnMap}
                />
              </DBHistoryPanel>
            )}
            {/* SQL panel — docked mode (in flex row) */}
            {sqlOpen && !sqlFloating && sqlDock === "right" && (
              <SqlWorkbookPanel
                isOpen={sqlOpen}
                onToggle={() => setSqlOpen(false)}
                width={sqlWidth}
                onWidthChange={setSqlWidth}
                dockedExpanded={sqlDockedExpanded}
                onDockedExpandedChange={setSqlDockedExpanded}
                floating={false}
                onFloatingChange={setSqlFloating}
                dock={sqlDock}
                onDockChange={(dock) => { setSqlDock(dock); if (dock === "bottom") setSqlTabSelected(true); }}
                floatX={sqlFloatX}
                floatY={sqlFloatY}
                floatW={sqlFloatW}
                floatH={sqlFloatH}
                onFloatPosChange={(x, y) => { setSqlFloatX(x); setSqlFloatY(y); }}
                onFloatSizeChange={(w, h) => { setSqlFloatW(w); setSqlFloatH(h); }}
              >
                <SqlWorkbookContent workbook={sqlWorkbook} library={sqlLibrary} />
              </SqlWorkbookPanel>
            )}
            {/* AI Chat panel — docked mode (in flex row) */}
            {aiChatOpen && !aiChatFloating && (
              <AIChatPanel
                isOpen={aiChatOpen}
                onToggle={() => setAiChatOpen(false)}
                width={aiChatWidth}
                onWidthChange={setAiChatWidth}
                dockedExpanded={aiChatDockedExpanded}
                onDockedExpandedChange={setAiChatDockedExpanded}
                floating={false}
                onFloatingChange={setAiChatFloating}
                floatX={aiChatFloatX}
                floatY={aiChatFloatY}
                floatW={aiChatFloatW}
                floatH={aiChatFloatH}
                onFloatPosChange={(x, y) => { setAiChatFloatX(x); setAiChatFloatY(y); }}
                onFloatSizeChange={(w, h) => { setAiChatFloatW(w); setAiChatFloatH(h); }}
                onNewConversation={resetChatThread}
              >
                <AIChatContent threadId={chatThreadId} />
              </AIChatPanel>
            )}
            {/* Events panel — docked mode (in flex row) */}
            {eventsOpen && !eventsFloating && (
              <EventsOfInterestPanel
                isOpen={eventsOpen}
                onToggle={() => setEventsOpen(false)}
                onNewEvent={handleNewEvent}
                allHidden={allEventsHidden}
                onToggleAllVisibility={handleToggleAllVisibility}
                width={eventsWidth}
                onWidthChange={setEventsWidth}
                dockedExpanded={eventsDockedExpanded}
                onDockedExpandedChange={setEventsDockedExpanded}
                floating={false}
                onFloatingChange={setEventsFloating}
                floatX={eventsPanelX}
                floatY={eventsPanelY}
                floatW={eventsPanelW}
                floatH={eventsPanelH}
                onFloatPosChange={(x: number, y: number) => { setEventsPanelX(x); setEventsPanelY(y); }}
                onFloatSizeChange={(w: number, h: number) => { setEventsPanelW(w); setEventsPanelH(h); }}
              >
                <EventsOfInterestContent
                  events={eventsOfInterest}
                  loading={eventsLoading}
                  onEditEvent={handleEditEvent}
                  onDeleteEvent={removeEvent}
                  onDeleteEvents={removeEvents}
                  hiddenEventIds={hiddenEventIds}
                  onToggleEventVisibility={handleToggleEventVisibility}
                />
              </EventsOfInterestPanel>
            )}
          </div>

          {/* Resize handle */}
          <ResizeHandle onResize={handleResize} onResizeEnd={handleResizeEnd} />

          {/* Mode tabs */}
          <ModeTabs
            activeMode={activeMode}
            onModeChange={(mode) => { setActiveMode(mode); setSqlTabSelected(false); setAisTab(null); }}
            liveCount={liveShownCount}
            liveTotal={liveTotalCount}
            analysisCount={analysisShownCount}
            analysisTotal={analysisTotalCount}
            onClearAnalysis={() => {
              clearAnalysis();
              setHiddenSections(prev => { const n = new Map(prev); n.delete("analysis"); return n; });
            }}
            sqlTab={sqlInTab ? {
              active: sqlTabSelected,
              onSelect: () => { setSqlTabSelected(true); setAisTab(null); },
              controls: (
                <SqlTabControls
                  onDockRight={() => setSqlDock("right")}
                  onFloat={() => setSqlFloating(true)}
                  onClose={() => setSqlOpen(false)}
                />
              ),
            } : undefined}
            aisTabs={{
              active: aisTabShown,
              onSelect: (tab) => { setAisTab(tab); setSqlTabSelected(false); },
              liveCount: aisVessels.size,
              analysisCount: aisTracks.length,
              analysisControls: aisTracks.length > 0 ? (
                <button
                  onClick={() => { setAisTracks([]); setSelectedMmsi(null); }}
                  data-testid="ais-clear-analysis"
                  className="px-2 py-0.5 text-[10px] text-slate-500 hover:text-red-400 hover:bg-red-900/20 rounded transition"
                  title="Clear all loaded ship tracks"
                >
                  Clear all
                </button>
              ) : undefined,
            }}
          />

          {/* Table — explicit height, resizable; the SQL tab's panel in its place while selected */}
          <div
            className="bg-slate-900 overflow-hidden flex-shrink-0"
            style={{ height: tableHeight }}
          >
            {sqlTabShown ? (
              <SqlWorkbookContent workbook={sqlWorkbook} library={sqlLibrary} layout="side" />
            ) : aisTabShown === "live" ? (
              <LiveAisContent
                vessels={aisVesselList}
                stations={aisStationList}
                messages={aisLive.messages}
                selectedMmsi={selectedMmsi}
                onSelect={handleSelectVessel}
                nowMs={aisClockMs}
              />
            ) : aisTabShown === "analysis" ? (
              <AisAnalysisContent tracks={aisTracks} onTracksChange={setAisTracks} selectedMmsi={selectedMmsi} onSelect={handleSelectVessel} />
            ) : (
            <Profiler id="table" onRender={onPerfRender}>
            <AircraftTable
              tracks={tableTracks}
              mapTheme={mapTheme}
              historyTracks={tableHistory}
              importedTracks={tableImported}
              dbHistoryTracks={tableDbHistory}
              openSkyTracks={openSkyTracks}
              selectedHexIdents={selectedHexIdents}
              lastSelectedHexIdent={lastSelectedHexIdent}
              onSelectTrack={handleSelectTrack}
              onRemoveTrack={!isLive ? removeAnalysisTrack : undefined}
              onToggleMapVisibility={handleToggleMapVisibility}
              hiddenSections={hiddenSections}
              onToggleGroupVisibility={handleToggleGroupVisibility}
              liveSectionKey={isLive ? "live" : "analysis"}
              openSkyTraces={openSkyTraceTable}
              onTrackContextMenu={handleTrackContextMenu}
            />
            </Profiler>
            )}
          </div>
        </main>
      </div>

      {/* Footer metrics */}
      <MetricsBar
        metrics={metrics}
        recordPositions={recordPositions}
        recordRaw={recordRaw}
        onToggleRecordPositions={handleToggleRecordPositions}
        onToggleRecordRaw={handleToggleRecordRaw}
        storageStatus={storageStatus}
        shareStatus={shareStatus}
        onStartSharing={handleStartSharing}
        onStopSharing={handleStopSharing}
        onReleaseStorage={handleReleaseStorage}
        onReclaimStorage={handleReclaimStorage}
        onSwapDatabase={handleSwapDatabase}
        isSwapping={isSwapping}
        onExportDatabase={handleExportDatabase}
        isExporting={isExporting}
        onImportDatabase={handleImportDatabase}
        isImporting={isImporting}
        openSky={openSky.service.status}
        openSkyRate={openSky.messageRate}
        rateHistory={rateHistory}
      />
      {/* Load-test readout (docs/LOAD_TEST.md); Ctrl+Alt+P. */}
      <PerfOverlay
        liveTracks={liveTrackMap}
        historyTracks={historyTrackMap}
        metrics={metrics}
        defaultOn={PERF_OVERLAY_DEFAULT_ON}
      />

      {/* DB History panel — floating mode (portal-like, fixed position) */}
      {dbHistoryOpen && dbHistoryFloating && (
        <DBHistoryPanel
          isOpen={dbHistoryOpen}
          onToggle={() => setDbHistoryOpen(false)}
          width={dbHistoryWidth}
          onWidthChange={setDbHistoryWidth}
          dockedExpanded={dbHistoryDockedExpanded}
          onDockedExpandedChange={setDbHistoryDockedExpanded}
          floating={true}
          onFloatingChange={setDbHistoryFloating}
          floatX={dbHistoryFloatX}
          floatY={dbHistoryFloatY}
          floatW={dbHistoryFloatW}
          floatH={dbHistoryFloatH}
          onFloatPosChange={(x, y) => { setDbHistoryFloatX(x); setDbHistoryFloatY(y); }}
          onFloatSizeChange={(w, h) => { setDbHistoryFloatW(w); setDbHistoryFloatH(h); }}
        >
          <DBHistoryContent
            onLoadTracks={loadDbHistoryTracks}
            onClearTracks={clearDbHistory}
            dbHistoryCount={dbHistory.length}
            receiverSourceId={dbReceiverId}
            receiverLat={receiverLocation?.lat}
            receiverLon={receiverLocation?.lng}
            onBrowse={handleBrowse}
            rejectedShown={rejectedOnMap}
            onRejectedShownChange={setRejectedOnMap}
          />
        </DBHistoryPanel>
      )}

      {/* SQL panel — floating mode (portal-like, fixed position) */}
      {sqlOpen && sqlFloating && (
        <SqlWorkbookPanel
          isOpen={sqlOpen}
          onToggle={() => setSqlOpen(false)}
          width={sqlWidth}
          onWidthChange={setSqlWidth}
          dockedExpanded={sqlDockedExpanded}
          onDockedExpandedChange={setSqlDockedExpanded}
          floating={true}
          onFloatingChange={(floating) => {
            setSqlFloating(floating);
            if (!floating && sqlDock === "bottom") setSqlTabSelected(true);
          }}
          dock={sqlDock}
          onDockChange={(dock) => { setSqlDock(dock); if (dock === "bottom") setSqlTabSelected(true); }}
          floatX={sqlFloatX}
          floatY={sqlFloatY}
          floatW={sqlFloatW}
          floatH={sqlFloatH}
          onFloatPosChange={(x, y) => { setSqlFloatX(x); setSqlFloatY(y); }}
          onFloatSizeChange={(w, h) => { setSqlFloatW(w); setSqlFloatH(h); }}
        >
          <SqlWorkbookContent workbook={sqlWorkbook} library={sqlLibrary} />
        </SqlWorkbookPanel>
      )}

      {/* Events panel — floating mode (portal-like, fixed position) */}
      {eventsOpen && eventsFloating && (
        <EventsOfInterestPanel
          isOpen={eventsOpen}
          onToggle={() => setEventsOpen(false)}
          onNewEvent={handleNewEvent}
          allHidden={allEventsHidden}
          onToggleAllVisibility={handleToggleAllVisibility}
          width={eventsWidth}
          onWidthChange={setEventsWidth}
          dockedExpanded={eventsDockedExpanded}
          onDockedExpandedChange={setEventsDockedExpanded}
          floating={true}
          onFloatingChange={setEventsFloating}
          floatX={eventsPanelX}
          floatY={eventsPanelY}
          floatW={eventsPanelW}
          floatH={eventsPanelH}
          onFloatPosChange={(x: number, y: number) => { setEventsPanelX(x); setEventsPanelY(y); }}
          onFloatSizeChange={(w: number, h: number) => { setEventsPanelW(w); setEventsPanelH(h); }}
        >
          <EventsOfInterestContent
            events={eventsOfInterest}
            loading={eventsLoading}
            onEditEvent={handleEditEvent}
            onDeleteEvent={removeEvent}
            onDeleteEvents={removeEvents}
            hiddenEventIds={hiddenEventIds}
            onToggleEventVisibility={handleToggleEventVisibility}
          />
        </EventsOfInterestPanel>
      )}

      {/* AI Chat panel — floating mode */}
      {aiChatOpen && aiChatFloating && (
        <AIChatPanel
          isOpen={aiChatOpen}
          onToggle={() => setAiChatOpen(false)}
          width={aiChatWidth}
          onWidthChange={setAiChatWidth}
          dockedExpanded={aiChatDockedExpanded}
          onDockedExpandedChange={setAiChatDockedExpanded}
          floating={true}
          onFloatingChange={setAiChatFloating}
          floatX={aiChatFloatX}
          floatY={aiChatFloatY}
          floatW={aiChatFloatW}
          floatH={aiChatFloatH}
          onFloatPosChange={(x, y) => { setAiChatFloatX(x); setAiChatFloatY(y); }}
          onFloatSizeChange={(w, h) => { setAiChatFloatW(w); setAiChatFloatH(h); }}
          onNewConversation={resetChatThread}
        >
          <AIChatContent threadId={chatThreadId} />
        </AIChatPanel>
      )}

      {/* Event form dialog (create/edit) */}
      {eventFormOpen && (
        <EventFormDialog
          editEvent={editingEvent}
          initialLat={eventFormInitialLat}
          initialLng={eventFormInitialLng}
          onSave={handleEventFormSave}
          onCancel={handleEventFormCancel}
          isPickingFromMap={mapPickingMode !== null}
          onStartMapPick={handleStartMapPick}
          mapPickResult={mapPickResult}
        />
      )}

      {/* Track context menu: every OpenSky action for the right-clicked track */}
      {trackMenu && menuTrack && (
        <TrackContextMenu
          x={trackMenu.x}
          y={trackMenu.y}
          title={`${menuTrack.callsign?.trim() || menuTrack.hex_ident} · ${menuTrack.hex_ident}`}
          actions={menuActions}
          items={menuItems}
          onClose={handleCloseTrackMenu}
        />
      )}

      {/* Map context menu */}
      {contextMenu && (
        <MapContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          lat={contextMenu.lat}
          lng={contextMenu.lng}
          onCreateEvent={handleCreateEventFromMap}
          onWhatIsHere={handleWhatIsHere}
          onClose={handleCloseContextMenu}
        />
      )}
      {here && (
        <WhatIsHere
          x={here.x}
          y={here.y}
          lat={here.lat}
          lng={here.lng}
          result={here.result}
          error={here.error}
          onClose={handleCloseHere}
        />
      )}
    </div>
  );
}
