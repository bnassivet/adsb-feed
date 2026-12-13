"use client";
/**
 * The map on MapLibre GL + deck.gl, interleaved (MAP_ENGINES.md, phase 2).
 *
 * Thin glue. The ground is one declarative MapLibre style (`buildStyle`),
 * applied with `setStyle(…, { diff: true })`; app data is one declarative list
 * of deck.gl layers drawn inside MapLibre's render pass, so both share a depth
 * buffer. Everything the map decides lives in pure, tested modules under
 * `lib/map-gl/`. It replaced the Leaflet map in phase 2
 * (docs/plans/2026-12-07-map-engine-phase2.md); "as on Leaflet" below marks
 * behaviour kept from it on purpose.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addProtocol, Map as MlMap, NavigationControl, AttributionControl } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { MapboxOverlay } from "@deck.gl/mapbox";
import type { Layer } from "@deck.gl/core";
import { DotLayerBuilder, dotSets, legSets } from "@/lib/deck-dot-layers";
import { LegLayerBuilder, legSetsOf, openSkyLegSets } from "@/lib/map-gl/layers/legs";
import { aircraftTooltipHtml, dotTooltipHtml, trackTooltipHtml } from "@/lib/dot-tooltip";
import { trackPathLayer, trackPaths, type TrackPath } from "@/lib/map-gl/layers/tracks";
import { aircraftData, aircraftLayers, drawAircraftAtlas, type AircraftDatum } from "@/lib/map-gl/layers/aircraft";
import { isClick, isSecondaryPress, tooltipOfPick, trackKeyOfPick } from "@/lib/map-gl/pointer";
import { drawReceiverAtlas, receiverData, receiverLayer } from "@/lib/map-gl/layers/receivers";
import { drawShipAtlas, shipData, shipLayers, shipMmsiOfPick } from "@/lib/map-gl/layers/ships";
import { drawStationAtlas, stationData, stationLayers } from "@/lib/map-gl/layers/ais-stations";
import { shipTrackLayers } from "@/lib/map-gl/layers/ship-tracks";
import { metresPerPixelAtEquator } from "@/lib/map-gl/layers/ship-models";
import type { Station, Vessel } from "@/lib/ais";
import type { AisTrack } from "@/lib/ais-analysis";
import { rangeLineData, rangeLineLayers } from "@/lib/map-gl/layers/range-lines";
import { flightPathLayers } from "@/lib/map-gl/layers/flight-path";
import { simRouteLayer, simRoutePaths } from "@/lib/map-gl/layers/sim-routes";
import { densityAltitudeRange, densityCells, densityLayer, densityResolution } from "@/lib/map-gl/layers/density";
import { DEFAULT_DENSITY_INTENSITY } from "@/lib/density-intensity";
import { computeH3Density } from "@/lib/h3-density";
import { airspaceData, airspaceLayer } from "@/lib/map-gl/layers/airspaces";
import { metarData, metarLayer } from "@/lib/map-gl/layers/metars";
import { eventLayers } from "@/lib/map-gl/layers/events";
import { drawBadgeAtlas, openSkyLayers } from "@/lib/map-gl/layers/opensky";
import { EMPTY_OPENSKY_MAP, type OpenSkyMode } from "@/lib/opensky";
import { receiverTimesByHex, recordedOpenSkyItems, splitOpenSkyTracks } from "@/lib/opensky-history-tracks";
import { MapPicker, pickerLayer, type Ring } from "@/lib/map-gl/picker";
import { DEFAULT_WIND_PARTICLE_OPACITY, levelAltitudeM, screenSpawner, WIND_FIELD_OPACITY, windBarbData, windBarbLayer, windFieldLayer, windParticleLayer, WindTrails } from "@/lib/map-gl/layers/weather";
import { rasterizeWindField } from "@/lib/wind-field-raster";
import { groundCenterFor, projector, unprojector } from "@/lib/map-gl/viewport";
import { asFocusOverlay, dimTrafficLayers, focusDotSets, isSelectionLayer, pickedLayerId, FOCUS_DOTS_PREFIX, FOCUS_PICK_DIMMED } from "@/lib/map-gl/focus-dim";
import { DEFAULT_TRACK_INTENSITY, emphasisPlan } from "@/lib/track-intensity";
import { bearingOffset, chaseBearing, chaseStart, nearEdge } from "@/lib/camera-mode";
import { CameraModeButton, CameraModePill } from "../CameraModeControls";
import {
  createParticles,
  createWindField,
  degreesPerPixel,
  fieldBounds,
  intersectBounds,
  particleCount,
  stepParticles,
  type GeoBounds,
  type Particles,
  type Spawn,
} from "@/lib/wind-particles";
import { rejectedLayers } from "@/lib/map-gl/layers/rejected";
import type { AircraftTrack, EventOfInterest, RejectedPosition } from "@/lib/types";
import { AIRSPACE_ATTRIBUTION, airspacesAt, DEFAULT_AIRSPACE_OPACITY, type Airspace } from "@/lib/airspace";
import { DEFAULT_METAR_OPACITY, METAR_ATTRIBUTION, nearestMetar, type Metar } from "@/lib/metar";
import { MetarInfo } from "../MetarInfo";
import { AirspaceInfo } from "../AirspaceInfo";
import { drawLabelAtlas, LabelLayouter, labelLayers } from "@/lib/map-gl/layers/labels";
import type { Camera } from "@/lib/map-gl/viewport";
import { altitudeFactor, altitudeMatrix } from "@/lib/map-gl/altitude";
import { useAltitudeExaggeration } from "@/hooks/useAltitudeExaggeration";
import { useTrackLegs } from "@/hooks/useTrackLegs";
import type { CenterOnFn, MapProps } from "../Map";
import { CARTO_API_KEY, tileConfig } from "@/lib/basemap";
import { DEFAULT_CENTER, DEFAULT_ZOOM } from "@/lib/map-defaults";
import { exposeTransform } from "@/lib/map-gl/maplibre-compat";
import { buildStyle } from "@/lib/map-gl/style";
import { fromAppZoom, toAppZoom } from "@/lib/map-gl/zoom";
import { nearestSeamark, seamarkCellsKey, seamarkTooltipHtml, type Seamark } from "@/lib/seamark";
import { DEFAULT_RADAR_OPACITY } from "@/lib/radar";
import type { SeaSettings } from "@/lib/sea";
import { softwareRendererWarning, webglRenderer } from "@/lib/map-gl/gpu";
import { configureMaplibreWorker } from "@/lib/map-gl/worker";
import { createCachedTileHandler, registerCachedProtocol } from "@/lib/tile-cache/protocol";
import type { CloudTimes } from "@/lib/clouds";
import { createCloudTileHandler, decodePngInCanvas, encodePngInCanvas, registerCloudProtocol } from "@/lib/cloud-protocol";
import { isRetina } from "@/lib/tile-cache/retina";
import { useTileCacheContext } from "@/hooks/useTileCacheContext";
import { MapTileToggle } from "../MapTileToggle";
import { CenterOnAntennaButton } from "../CenterOnAntennaButton";
import { CenterOnSelectionButton } from "../CenterOnSelectionButton";
import { centerPlan, geoBarycenter, symmetricBounds } from "@/lib/center-on";
import { RangeLineButton } from "../RangeLineButton";
import { FlightPathButton } from "../FlightPathButton";
import { AltitudeLegend } from "../AltitudeLegend";
import { WindSpeedLegend } from "../WindSpeedLegend";
import { MapTooltip } from "./MapTooltip";

/** Low "approach" views; MapLibre's default 60 silently clamps camera placement (phase 1). */
const MAX_PITCH = 85;

/** Pick tolerance around the pointer, as on the Leaflet map. */
const PICK_RADIUS_PX = 3;
/** Focus frames between these app zooms: never a continent, never a runway. */
const FOCUS_MIN_ZOOM = 7;
const FOCUS_MAX_ZOOM = 13;
/** Follow keeps the aircraft this far down the screen, to show more ahead of it. */
const FOLLOW_TARGET_Y = 0.62;
/** One chase step: about the feed's flush interval, so the camera moves without stopping. */
const FOLLOW_STEP_MS = 500;

/** How close the cursor must be to a seamark to describe it (as on Leaflet). */
const SEAMARK_PICK_PX = 12;
const NO_SEAMARKS: Seamark[] = [];
const NO_OTHER_RECEIVERS: { id: string; lat: number; lng: number }[] = [];
const NO_AIRSPACES: Airspace[] = [];
const NO_METARS: Metar[] = [];
const NO_EVENTS: EventOfInterest[] = [];
const NO_TRACKS: AircraftTrack[] = [];
/** Screen speed of a particle, px/s per knot, as on Leaflet. */
const PARTICLE_PX_PER_KT_S = 0.6;
const NO_REJECTED: RejectedPosition[] = [];
const NO_SHIPS: readonly Vessel[] = [];
const NO_STATIONS: readonly Station[] = [];
const ALL_STATION_KINDS = { bases: true, atons: true };
const NO_SHIP_TRACKS: readonly AisTrack[] = [];
/** How close the cursor must be to a station dot to describe it (as on Leaflet). */
const METAR_PICK_PX = 10;
const sameStack = (a: Airspace[], b: Airspace[]) => a.length === b.length && a.every((x, i) => x.id === b[i].id);
const NO_RELIEF = { show: false, opacity: 0 };
const NO_BUILDINGS = { show: false, opacity: 0 };
const NO_SEA: SeaSettings = { seamarks: false, seamarkOpacity: 0, depthColours: false, depthContours: false, depthOpacity: 0 };

/** Every base map the cache can be asked for, so a tile request needs no React state. */
const BASEMAPS = [tileConfig("light"), tileConfig("dark", CARTO_API_KEY)];

export function MapGlInner(props: MapProps) {
  const {
    mapTheme,
    onToggleTheme,
    airspaces = NO_AIRSPACES,
    airspaceOpacity = DEFAULT_AIRSPACE_OPACITY,
    airspaceHoverInfo = true,
    metars = NO_METARS,
    metarOpacity = DEFAULT_METAR_OPACITY,
    metarHoverInfo = true,
    metarNowMs = 0,
    relief = NO_RELIEF,
    buildings = NO_BUILDINGS,
    sea = NO_SEA,
    seamarkItems = NO_SEAMARKS,
    onSeamarkCells,
    radar = null,
    radarOpacity = DEFAULT_RADAR_OPACITY,
    clouds = null,
    tracks,
    historyTracks: allHistoryTracks,
    dbHistoryTracks: allDbHistoryTracks = NO_TRACKS,
    importedTracks = [],
    trajectoryStyle,
    showPositions = true,
    showLabels = false,
    historyColorMode,
    liveColorMode,
    selectedHexIdents,
    tileCacheOrigin,
    receiverLocation,
    otherReceivers = NO_OTHER_RECEIVERS,
    simulatedRoutes,
    showDensity,
    densityMetric,
    densityTracks,
    densityAltitudeMin,
    densityAltitudeMax,
    densityTooltipMode,
    densityIntensity = DEFAULT_DENSITY_INTENSITY,
    densityResolutions,
    onZoomEnd,
    eventsOfInterest = NO_EVENTS,
    rejectedPositions = NO_REJECTED,
    openSky: openSkyData = null,
    openSkyNowMs = 0,
    openSkyMode = "gaps" as OpenSkyMode,
    ships = NO_SHIPS,
    shipTracks = NO_SHIP_TRACKS,
    selectedMmsi = null,
    shipsNowMs = 0,
    shipLabels = false,
    shipSails = true,
    aisStations = NO_STATIONS,
    aisStationKinds = ALL_STATION_KINDS,
    onSelectVessel,
    mapPickingMode = null,
    onMapPickComplete,
    onMapPickCancel,
    onSelectTrack,
    onContextMenu,
    onTrackContextMenu,
    onFlyToReady,
    onCenterOnReady,
    onCenterOnSelection,
    centerOnSelectionCount = 0,
    cameraTarget = null,
    trackIntensity = DEFAULT_TRACK_INTENSITY,
    onCameraUserDrag,
    onStopCameraMode,
    focusList,
    cameraModeButtons,
    rangeLineOrigin,
    rangeLineTargets = [],
    showRangeLines = false,
    onToggleRangeLines,
    flightPath = null,
    flightPathShown = true,
    onToggleFlightPath,
    weather = null,
    weatherLevel = 250,
    weatherBarbs = true,
    weatherParticles = false,
    weatherField = false,
    weatherParticlesOpacity = DEFAULT_WIND_PARTICLE_OPACITY,
    weatherFieldOpacity = WIND_FIELD_OPACITY,
  } = props;

  // OpenSky's recorded flights (history, DB History) leave the history layers
  // for the OpenSky layer, which draws them as it draws a live gap fill:
  // violet-ringed points, polled stretches dashed, backfills dotted violet.
  const { historyTracks, dbHistoryTracks, recordedOpenSky } = useMemo(() => {
    const h = splitOpenSkyTracks(allHistoryTracks);
    const db = splitOpenSkyTracks(allDbHistoryTracks);
    const opensky = [...h.opensky, ...db.opensky];
    // In "gaps" mode, as live: only what the receiver tracks on the map lack.
    const recorded =
      opensky.length === 0
        ? []
        : recordedOpenSkyItems(opensky, { mode: openSkyMode, receiverTimes: receiverTimesByHex([...h.own, ...db.own]) });
    return { historyTracks: h.own, dbHistoryTracks: db.own, recordedOpenSky: recorded };
  }, [allHistoryTracks, allDbHistoryTracks, openSkyMode]);
  const openSky = useMemo(
    () => (recordedOpenSky.length > 0 ? { ...(openSkyData ?? EMPTY_OPENSKY_MAP), recorded: recordedOpenSky } : openSkyData),
    [openSkyData, recordedOpenSky],
  );

  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MlMap | null>(null);
  const overlayRef = useRef<MapboxOverlay | null>(null);
  const [ready, setReady] = useState(false);
  const [gpuWarning, setGpuWarning] = useState<string | null>(null);
  const cacheContext = useTileCacheContext(tileCacheOrigin);

  // Keyed on values, not on the settings objects, which the page may rebuild
  // every render: an unchanged ground is then not even diffed.
  const { show: reliefShow, opacity: reliefOpacity } = relief;
  const { show: buildingsShow, opacity: buildingsOpacity } = buildings;
  const { seamarks, seamarkOpacity, depthColours, depthContours, depthOpacity } = sea;
  const cloudsProduct = clouds?.product;
  // Keyed on the times' value: the page rebuilds the object on every new frame check.
  const cloudsTimes = clouds ? JSON.stringify(clouds.times) : undefined;
  const cloudsOpacity = clouds?.opacity;
  const hasAirspaces = airspaces.length > 0;
  const hasMetars = metars.length > 0;
  const weatherCredit = weather && (weatherBarbs || weatherParticles || weatherField) ? weather.attribution : null;
  const style = useMemo(
    () =>
      buildStyle({
        attributions: [
          ...(hasAirspaces ? [AIRSPACE_ATTRIBUTION] : []),
          ...(hasMetars ? [METAR_ATTRIBUTION] : []),
          ...(weatherCredit ? [weatherCredit] : []),
        ],
        basemap: tileConfig(mapTheme, CARTO_API_KEY),
        theme: mapTheme,
        relief: { show: reliefShow, opacity: reliefOpacity },
        buildings: { show: buildingsShow, opacity: buildingsOpacity },
        sea: { seamarks, seamarkOpacity, depthColours, depthContours, depthOpacity },
        radar,
        radarOpacity,
        clouds:
          cloudsProduct && cloudsTimes && cloudsOpacity != null
            ? { product: cloudsProduct, times: JSON.parse(cloudsTimes) as CloudTimes, opacity: cloudsOpacity }
            : null,
      }),
    [mapTheme, reliefShow, reliefOpacity, buildingsShow, buildingsOpacity, seamarks, seamarkOpacity, depthColours, depthContours, depthOpacity, radar, radarOpacity, cloudsProduct, cloudsTimes, cloudsOpacity, hasAirspaces, hasMetars, weatherCredit],
  );
  // Altitude grows with the pitch: none on a flat map, exaggerated height when
  // tilted (Map Layers → 3D view), one factor for every layer.
  const [pitch, setPitch] = useState(0);
  const [bearing, setBearing] = useState(0);
  const [exaggeration] = useAltitudeExaggeration();
  const modelMatrix = altitudeMatrix(altitudeFactor(pitch, exaggeration));
  const tilted = pitch > 0;

  // App data, drawn by deck.gl, bottom to top. Ported layer by layer.
  // One builder for the map's life: it holds the chunk caches. Its build is
  // idempotent, so a double render (StrictMode) only finds its own cache.
  // Billboarded: on a tilted map a dot stays a disc, not an ellipse on the ground.
  const [dots] = useState(() => new DotLayerBuilder({ withAltitude: true, billboard: true }));
  const dotSetList = useMemo(
    () => dotSets({ trajectoryStyle, historyTracks, dbHistoryTracks, importedTracks, tracks, showPositions, historyColorMode, liveColorMode }),
    [trajectoryStyle, historyTracks, dbHistoryTracks, importedTracks, tracks, showPositions, historyColorMode, liveColorMode],
  );
  // Legs to the ground on a tilted map, in either trajectory style (Map Layers → 3D view).
  const [legSettings] = useTrackLegs();
  const [legs] = useState(() => new LegLayerBuilder());
  const receiverLegSets = useMemo(
    () => legSetsOf(legSets({ historyTracks, dbHistoryTracks, importedTracks, tracks, showPositions, historyColorMode, liveColorMode }), selectedHexIdents),
    [historyTracks, dbHistoryTracks, importedTracks, tracks, showPositions, historyColorMode, liveColorMode, selectedHexIdents],
  );
  const openSkyLegs = useMemo(
    () => (legSettings.includeOpenSky ? openSkyLegSets(openSky, selectedHexIdents) : []),
    [legSettings.includeOpenSky, openSky, selectedHexIdents],
  );
  const showLegs = tilted && legSettings.enabled;
  const legLayers = useMemo(
    () => (showLegs ? legs.build([...receiverLegSets, ...openSkyLegs], mapTheme, { style: legSettings.style, opacity: legSettings.opacity, groundTrack: legSettings.groundTrack, color: legSettings.color, modelMatrix }) : []),
    [showLegs, legs, receiverLegSets, openSkyLegs, mapTheme, legSettings.style, legSettings.opacity, legSettings.groundTrack, legSettings.color, modelMatrix],
  );
  // Lines: packed per kind, each only when its inputs change (the live one
  // every flush, the 24 h history rarely).
  const lines = trajectoryStyle === "line";
  const historyPaths = useMemo(() => (lines ? trackPaths("history", historyTracks, selectedHexIdents, mapTheme) : []), [lines, historyTracks, selectedHexIdents, mapTheme]);
  const dbHistoryPaths = useMemo(() => (lines ? trackPaths("dbHistory", dbHistoryTracks, selectedHexIdents, mapTheme) : []), [lines, dbHistoryTracks, selectedHexIdents, mapTheme]);
  const importedPaths = useMemo(() => (lines ? trackPaths("imported", importedTracks, selectedHexIdents, mapTheme) : []), [lines, importedTracks, selectedHexIdents, mapTheme]);
  const livePaths = useMemo(() => (lines && showPositions ? trackPaths("live", tracks, selectedHexIdents, mapTheme) : []), [lines, showPositions, tracks, selectedHexIdents, mapTheme]);
  const aircraft = useMemo(() => aircraftData(tracks, selectedHexIdents, mapTheme), [tracks, selectedHexIdents, mapTheme]);
  // The aircraft icons' atlas, drawn once (this component never renders on the server).
  const [atlas] = useState(drawAircraftAtlas);

  // Labels: laid out in pixels against a camera snapshot taken when a move
  // ends; during a move they hang from their aircraft by pixel offsets.
  const [camera, setCamera] = useState<Camera | null>(null);
  const [layouter] = useState(() => new LabelLayouter());
  const [labelAtlas] = useState(drawLabelAtlas);
  const labels = useMemo(
    () => (showLabels && camera ? layouter.layout(tracks, selectedHexIdents, camera, altitudeFactor(camera.pitch, exaggeration), mapTheme) : []),
    [showLabels, camera, layouter, tracks, selectedHexIdents, exaggeration, mapTheme],
  );

  // Overlays: few objects each, rebuilt only when their own inputs change.
  const [receiverAtlas] = useState(drawReceiverAtlas);
  const [badgeAtlas] = useState(drawBadgeAtlas);
  const receivers = useMemo(() => receiverData(receiverLocation, otherReceivers), [receiverLocation, otherReceivers]);
  const [shipAtlas] = useState(drawShipAtlas);
  const [stationAtlas] = useState(drawStationAtlas);
  const stationDots = useMemo(
    () => stationData(aisStations, aisStationKinds),
    [aisStations, aisStationKinds],
  );
  // Measured against the page's clock: a Date.now() here would be invisible to the compiler.
  // Sizes ships (icons and 3D models), following the zoom as it happens: sized
  // only at a move's end, they grew with the map mid-gesture and then snapped
  // back. Quarter steps, set only when the step changes, so panning rebuilds
  // nothing and a zoom level costs four layer rebuilds.
  const [shipZoom, setShipZoom] = useState<number | null>(null);
  const shipMpp = shipZoom != null ? metresPerPixelAtEquator(shipZoom) : null;
  const shipDots = useMemo(
    () => shipData(ships, selectedMmsi, shipsNowMs, mapTheme),
    [ships, selectedMmsi, shipsNowMs, mapTheme],
  );
  const simRoutes = useMemo(() => (simulatedRoutes ? simRoutePaths(simulatedRoutes) : []), [simulatedRoutes]);
  const rangeLines = useMemo(
    () => (showRangeLines && rangeLineOrigin ? rangeLineData(rangeLineOrigin, rangeLineTargets) : []),
    [showRangeLines, rangeLineOrigin, rangeLineTargets],
  );
  const flightPathOverlay = useMemo(() => (flightPath && flightPathShown ? flightPathLayers(flightPath) : []), [flightPath, flightPathShown]);

  // Density: its resolution follows the zoom when a move ends, as on Leaflet.
  const densityRes = densityResolution(camera?.zoom ?? fromAppZoom(DEFAULT_ZOOM), densityResolutions);
  const density = useMemo(() => {
    if (!showDensity) return [];
    const fc = computeH3Density(densityTracks, densityMetric, densityRes, densityAltitudeRange(densityAltitudeMin, densityAltitudeMax));
    return densityCells(fc, densityMetric, mapTheme, densityTooltipMode, receiverLocation, densityIntensity);
  }, [showDensity, densityTracks, densityMetric, densityRes, densityAltitudeMin, densityAltitudeMax, mapTheme, densityTooltipMode, receiverLocation, densityIntensity]);

  const events = useMemo(() => eventLayers(eventsOfInterest), [eventsOfInterest]);
  const rejected = useMemo(
    () => (rejectedPositions.length > 0 ? rejectedLayers(rejectedPositions, densityRes, { modelMatrix }) : []),
    [rejectedPositions, densityRes, modelMatrix],
  );
  const airspaceShapes = useMemo(() => airspaceData(airspaces, airspaceOpacity, mapTheme), [airspaces, airspaceOpacity, mapTheme]);
  const metarDots = useMemo(() => metarData(metars, metarOpacity, mapTheme, metarNowMs), [metars, metarOpacity, mapTheme, metarNowMs]);

  // The map picker (agent and OpenSky "pick on the map"). One per picking
  // session; the listeners read it through a ref.
  // The band is tagged with its session, so a new session never shows an old one.
  const picker = useMemo(() => (mapPickingMode ? new MapPicker(mapPickingMode) : null), [mapPickingMode]);
  const pickerRef = useRef<MapPicker | null>(null);
  const [bandOf, setBandOf] = useState<{ picker: MapPicker; ring: Ring | null } | null>(null);
  const band = bandOf && bandOf.picker === picker ? bandOf.ring : null;
  useEffect(() => {
    pickerRef.current = picker;
    const canvas = mapRef.current?.getCanvas();
    if (canvas) canvas.style.cursor = mapPickingMode ? "crosshair" : "";
    if (!mapPickingMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onMapPickCancel?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picker, mapPickingMode, onMapPickCancel]);

  const barbs = useMemo(
    () => (weather && weatherBarbs ? windBarbData(weather, weatherLevel, mapTheme) : []),
    [weather, weatherBarbs, weatherLevel, mapTheme],
  );

  // The speed field: rasterised once per snapshot and level, never per frame.
  const fieldRaster = useMemo(() => {
    if (!weather || !weatherField) return null;
    const field = createWindField(weather, weatherLevel);
    return field ? rasterizeWindField(field) : null;
  }, [weather, weatherField, weatherLevel]);

  // Bottom to top, as Leaflet's panes stacked them: lines, dots, aircraft.
  // `particleSlot`: where the animated wind particles go, above the ground layers.
  // Every aircraft held by Focus: the focused one and those added to it.
  const focusKeysSig = cameraTarget?.kind === "focus" ? [cameraTarget.key, ...(cameraTarget.others ?? []).map((o) => o.key)].join("\n") : "";
  // Their position dots, from a builder of their own, drawn over the faded ones.
  const [focusDots] = useState(() => new DotLayerBuilder({ withAltitude: true, billboard: true }));
  const focusDotSetList = useMemo(() => focusDotSets(dotSetList, new Set(focusKeysSig ? focusKeysSig.split("\n") : [])), [dotSetList, focusKeysSig]);
  const { layers: deckLayers, particleSlot } = useMemo(() => {
    const opts = { modelMatrix };
    const paths: [Parameters<typeof trackPathLayer>[0], TrackPath[]][] = [
      ["history", historyPaths],
      ["dbHistory", dbHistoryPaths],
      ["imported", importedPaths],
      ["live", livePaths],
    ];
    // Track intensity (lib/track-intensity.ts): while Focus runs, or with a
    // selection and its sliders moved, the traffic fades and the tracks of
    // interest are drawn again on top at their own opacity. Their paths, icons
    // and labels leave the faded copy, so their slider alone sets their look.
    const plan = emphasisPlan(trackIntensity, { focusing: focusKeysSig !== "", selectedCount: selectedHexIdents.size });
    const keys: ReadonlySet<string> = plan?.kind === "focus" ? new Set(focusKeysSig.split("\n")) : selectedHexIdents;
    const rest = (k: string) => !plan || !keys.has(k);
    const ground: Layer[] = [
      ...(airspaceShapes.length > 0 ? [airspaceLayer(airspaceShapes)] : []),
      ...(metarDots.length > 0 ? [metarLayer(metarDots)] : []),
      ...(density.length > 0 ? [densityLayer(density)] : []),
      // Last of the ground: the particles are slotted in right above it.
      ...(fieldRaster ? [windFieldLayer(fieldRaster, { level: weatherLevel, opacity: weatherFieldOpacity, modelMatrix })] : []),
    ];
    const layers: Layer[] = [
      ...ground,
      // Legs under the tracks they hang from.
      ...legLayers,
      ...paths.flatMap(([kind, p]) => {
        const shown = plan ? p.filter((x) => rest(x.key)) : p;
        return shown.length > 0 ? [trackPathLayer(kind, shown, opts)] : [];
      }),
      ...(simRoutes.length > 0 ? [simRouteLayer(simRoutes, opts)] : []),
      ...flightPathOverlay,
      ...(receivers.length > 0 ? [receiverLayer(receivers, receiverAtlas)] : []),
      // Stations and aids mark the sea under the ships.
      ...stationLayers(stationDots, stationAtlas, { labels: shipLabels }),
      // Ships sit on the sea, under every aircraft.
      ...shipTrackLayers(shipTracks, selectedMmsi, mapTheme),
      ...shipLayers(
        shipDots,
        shipAtlas,
        { bearing, pitch },
        shipZoom != null && shipMpp != null ? { mppEquator: shipMpp, zoom: shipZoom } : null,
        { labels: shipLabels, theme: mapTheme, sails: shipSails },
      ),
      ...dots.build(dotSetList, selectedHexIdents, mapTheme, { modelMatrix }),
      ...events,
      ...rejected,
      // OpenSky: above the receiver's own dots, under its aircraft.
      ...(openSky ? openSkyLayers(openSky, selectedHexIdents, mapTheme, openSkyNowMs, { atlas, badgeAtlas, camera: { bearing, pitch }, modelMatrix }) : []),
      ...(barbs.length > 0 ? [windBarbLayer(barbs, { ...opts, camera: { bearing, pitch } })] : []),
      ...(rangeLines.length > 0 ? rangeLineLayers(rangeLines, labelAtlas, mapTheme, opts) : []),
      ...aircraftLayers(plan ? aircraft.filter((d) => rest(d.key)) : aircraft, atlas, { ...opts, camera: { bearing, pitch } }),
      ...(labels.some((d) => rest(d.key)) ? labelLayers(plan ? labels.filter((d) => rest(d.key)) : labels, labelAtlas, opts) : []),
    ];
    if (band) layers.push(pickerLayer(band));
    if (!plan) return { layers, particleSlot: ground.length };
    // Layers holding only tracks of interest leave the faded copy for the
    // overlay: under Focus the selected dots (as before), under a selection
    // every selection-only layer (dots, legs, ground track).
    const moves = (id: string) => (plan.kind === "focus" ? /^(history|live|imported|dbHistory)-selected$/.test(id) : isSelectionLayer(id));
    const faded = layers.filter((l) => !moves(l.id));
    const ofInterest = [
      ...layers.filter((l) => moves(l.id)),
      ...paths.flatMap(([kind, p]) => {
        const mine = p.filter((x) => keys.has(x.key));
        return mine.length > 0 ? [trackPathLayer(kind, mine, opts)] : [];
      }),
      ...aircraftLayers(aircraft.filter((d) => keys.has(d.key)), atlas, { ...opts, camera: { bearing, pitch } }),
      ...(labels.some((d) => keys.has(d.key)) ? labelLayers(labels.filter((d) => keys.has(d.key)), labelAtlas, opts) : []),
    ];
    // Which copy answers the pointer: under Focus, FOCUS_PICK_DIMMED's call;
    // under a selection the faded traffic stays clickable (that is how another
    // aircraft gets selected) unless faded to nothing, and the overlay too.
    const fadedPickable = plan.kind === "focus" ? FOCUS_PICK_DIMMED : plan.pickable;
    const overlayPickable = plan.kind === "focus" ? !FOCUS_PICK_DIMMED : true;
    const overlay = [
      // The focused aircraft's dots first, under their lines and icons.
      ...(plan.kind === "focus"
        ? asFocusOverlay(focusDots.build(focusDotSetList, selectedHexIdents, mapTheme, { modelMatrix }), {
            prefix: FOCUS_DOTS_PREFIX,
            opacity: plan.inOpacity,
            pickable: overlayPickable,
          })
        : []),
      ...asFocusOverlay(ofInterest, { opacity: plan.inOpacity, pickable: overlayPickable }),
    ];
    return {
      layers: [...dimTrafficLayers(faded, { live: plan.live, history: plan.history, pickable: fadedPickable }), ...overlay],
      particleSlot: ground.length,
    };
  }, [trackIntensity, focusKeysSig, focusDots, focusDotSetList, band, openSky, openSkyNowMs, badgeAtlas, barbs, dots, dotSetList, legLayers, selectedHexIdents, mapTheme, modelMatrix, historyPaths, dbHistoryPaths, importedPaths, livePaths, aircraft, atlas, bearing, pitch, labels, labelAtlas, simRoutes, flightPathOverlay, receivers, receiverAtlas, shipTracks, selectedMmsi, shipDots, shipAtlas, stationDots, stationAtlas, shipMpp, shipZoom, shipLabels, shipSails, rangeLines, density, airspaceShapes, metarDots, events, rejected, fieldRaster, weatherLevel, weatherFieldOpacity]);

  // Hover: one deck.gl pick per animation frame, shown in one DOM tooltip.
  const [hover, setHover] = useState<{ html: string; point: { x: number; y: number }; width: number } | null>(null);

  // Callbacks the map's listeners call, kept current without re-binding them.
  const handlers = useRef({ onSelectTrack, onContextMenu, onTrackContextMenu, onMapPickComplete, onSelectVessel });
  useEffect(() => {
    handlers.current = { onSelectTrack, onContextMenu, onTrackContextMenu, onMapPickComplete, onSelectVessel };
  }, [onSelectTrack, onContextMenu, onTrackContextMenu, onMapPickComplete, onSelectVessel]);
  // The hover panels: every airspace above the cursor, and the nearest station.
  const [airspaceStack, setAirspaceStack] = useState<Airspace[]>(NO_AIRSPACES);
  const [metarPick, setMetarPick] = useState<Metar | null>(null);
  const hoverAero = useRef({ airspaces: NO_AIRSPACES, metars: NO_METARS });
  useEffect(() => {
    hoverAero.current = { airspaces: airspaceHoverInfo ? airspaces : NO_AIRSPACES, metars: metarHoverInfo ? metars : NO_METARS };
  }, [airspaceHoverInfo, airspaces, metarHoverInfo, metars]);
  // Seamarks described on hover: only while their layer is shown.
  const hoverSeamarks = useRef<Seamark[]>(NO_SEAMARKS);
  useEffect(() => {
    hoverSeamarks.current = seamarks ? seamarkItems : NO_SEAMARKS;
  }, [seamarks, seamarkItems]);

  // The map is created once; everything else is applied to it.
  const initialStyle = useRef(style);
  const initialCenter = useRef(receiverLocation ? [receiverLocation.lng, receiverLocation.lat] : [DEFAULT_CENTER[1], DEFAULT_CENTER[0]]);
  useEffect(() => {
    if (!container.current) return;
    configureMaplibreWorker();
    registerCachedProtocol(
      { addProtocol },
      createCachedTileHandler({
        tile: (provider) => BASEMAPS.find((t) => t.provider === provider),
        context: cacheContext,
        retina: isRetina,
      }),
    );
    registerCloudProtocol(
      { addProtocol },
      createCloudTileHandler({ fetch: (url, init) => fetch(url, init), decode: decodePngInCanvas, encode: encodePngInCanvas }),
    );
    const map = new MlMap({
      container: container.current,
      style: initialStyle.current,
      center: initialCenter.current as [number, number],
      zoom: fromAppZoom(DEFAULT_ZOOM),
      maxPitch: MAX_PITCH,
      attributionControl: false,
    });
    exposeTransform(map);
    map.addControl(new NavigationControl({ visualizePitch: true }), "top-left");
    map.addControl(new AttributionControl({ compact: true }), "bottom-right");
    const overlay = new MapboxOverlay({ interleaved: true, layers: [] });

    map.on("load", () => {
      map.addControl(overlay);
      overlayRef.current = overlay;
      const gl = map.getCanvas().getContext("webgl2");
      setGpuWarning(gl ? softwareRendererWarning(webglRenderer(gl)) : "Map needs WebGL2, which this system does not provide.");
      setReady(true);
    });
    const snapshot = () => {
      const c = map.getCenter();
      const el = map.getContainer();
      setCamera({
        width: el.clientWidth,
        height: el.clientHeight,
        longitude: c.lng,
        latitude: c.lat,
        zoom: map.getZoom(),
        pitch: map.getPitch(),
        bearing: map.getBearing(),
      });
    };
    map.on("load", snapshot);
    map.on("moveend", snapshot);
    map.on("resize", snapshot);
    map.on("pitch", () => setPitch(map.getPitch()));
    const quarterZoom = () => setShipZoom(Math.round(map.getZoom() * 4) / 4);
    map.on("load", quarterZoom);
    map.on("zoom", quarterZoom);
    map.on("rotate", () => setBearing(map.getBearing()));

    // The topmost thing under a point: deck.gl picks in draw order.
    const pickAt = (p: { x: number; y: number }) => overlayRef.current?.pickObject({ x: p.x, y: p.y, radius: PICK_RADIUS_PX }) ?? null;

    let frame = 0;
    let last: { x: number; y: number } | null = null;
    const hoverPick = () => {
      frame = 0;
      if (!last || map.isMoving()) return;
      // On the ground, so the cursor's ground position is the right question even when tilted.
      const at = map.unproject([last.x, last.y]);
      const picking = pickerRef.current;
      if (picking) setBandOf({ picker: picking, ring: picking.band(at) });
      const aero = hoverAero.current;
      const stack = aero.airspaces.length > 0 ? airspacesAt(aero.airspaces, at.lat, at.lng) : NO_AIRSPACES;
      setAirspaceStack((prev) => (sameStack(prev, stack) ? prev : stack));
      setMetarPick(aero.metars.length > 0 ? nearestMetar(aero.metars, last, (m) => map.project([m.lng, m.lat]), METAR_PICK_PX) : null);
      const info = pickAt(last);
      const rawId = info?.layer?.id;
      const layerId = pickedLayerId(rawId);
      // The focused aircraft's own dots belong to their own builder.
      const dotOwner = rawId?.startsWith(FOCUS_DOTS_PREFIX) ? focusDots : dots;
      let html: string | null = null;
      let hit = false;
      const dot = layerId && info ? dotOwner.pick(layerId, info.index) : null;
      if (dot) {
        hit = true;
        html = dotTooltipHtml(dot.type, dot.dot.track, dot.dot.alt, dot.dot.isLast, dot.dot.time);
      } else if ((html = tooltipOfPick(info?.object))) {
        // A datum that carries its own tooltip (OpenSky dots and aircraft, receivers, ...).
        hit = true;
      } else if (trackKeyOfPick(layerId, info?.object)) {
        hit = true;
        // The receiver's tracks and aircraft; an OpenSky line selects but describes nothing.
        const o = info!.object as Partial<TrackPath> & Partial<AircraftDatum>;
        if (o.track) html = o.kind ? trackTooltipHtml(o.kind, o.track) : aircraftTooltipHtml(o.track);
      } else if (hoverSeamarks.current.length > 0) {
        // The ground is not picked by deck.gl: seamarks are found by distance.
        const s = nearestSeamark(hoverSeamarks.current, last, (m) => map.project([m.lon, m.lat]), SEAMARK_PICK_PX);
        if (s) html = seamarkTooltipHtml(s);
      }
      map.getCanvas().style.cursor = picking ? "crosshair" : hit ? "pointer" : "";
      // At the pointer, where the pick hit: map.project would ignore the
      // altitude and put the box on the ground under a tilted view.
      setHover(html ? { html, point: { x: last.x, y: last.y }, width: map.getContainer().clientWidth } : null);
    };
    map.on("mousemove", (e) => {
      last = e.point;
      if (!frame) frame = requestAnimationFrame(hoverPick);
    });
    map.on("mouseout", () => {
      last = null;
      setHover(null);
      setAirspaceStack(NO_AIRSPACES);
      setMetarPick(null);
    });
    map.on("movestart", () => setHover(null));

    // A click selects the track or aircraft under it, or deselects on empty map.
    // On a Mac, Ctrl + click is the right click: the menu handlers below take it.
    const mac = /Mac/.test(navigator.platform);
    map.on("click", (e) => {
      if (mac && e.originalEvent.ctrlKey) return;
      // Picking a point or an area: the click is the picker's, never a selection.
      const picker = pickerRef.current;
      if (picker) {
        const result = picker.click(e.lngLat);
        setBandOf({ picker, ring: null });
        if (result) handlers.current.onMapPickComplete?.(result);
        return;
      }
      const info = pickAt(e.point);
      // A ship takes the click; anywhere else deselects the ship too.
      const mmsi = shipMmsiOfPick(pickedLayerId(info?.layer?.id), info?.object);
      handlers.current.onSelectVessel?.(mmsi);
      if (mmsi != null) return;
      handlers.current.onSelectTrack(trackKeyOfPick(pickedLayerId(info?.layer?.id), info?.object));
    });

    // Right button (or Ctrl + click on a Mac): a drag rotates and tilts; only
    // a press released where it started opens a menu (the track's, or the
    // map's). The native contextmenu fires on press on macOS, before anyone
    // knows which it is.
    let rightDown: { x: number; y: number; button: number } | null = null;
    const canvasContainer = map.getCanvasContainer();
    const noNativeMenu = (e: Event) => e.preventDefault();
    canvasContainer.addEventListener("contextmenu", noNativeMenu);
    map.on("mousedown", (e) => {
      const ev = e.originalEvent;
      rightDown = isSecondaryPress(ev, mac) ? { x: e.point.x, y: e.point.y, button: ev.button } : null;
    });
    map.on("mouseup", (e) => {
      // The button pressed, released: Ctrl may be let go first.
      if (!rightDown || e.originalEvent.button !== rightDown.button) return;
      const down = rightDown;
      rightDown = null;
      if (!isClick(down, e.point)) return;
      const info = pickAt(e.point);
      const key = trackKeyOfPick(pickedLayerId(info?.layer?.id), info?.object);
      const h = handlers.current;
      if (key && h.onTrackContextMenu) h.onTrackContextMenu(key, e.originalEvent.clientX, e.originalEvent.clientY);
      // No map menu while picking, as on Leaflet.
      else if (!pickerRef.current) h.onContextMenu?.(e.lngLat.lat, e.lngLat.lng, e.point.x, e.point.y);
    });

    const observer = new ResizeObserver(() => map.resize());
    observer.observe(container.current);
    mapRef.current = map;
    return () => {
      if (frame) cancelAnimationFrame(frame);
      canvasContainer.removeEventListener("contextmenu", noNativeMenu);
      observer.disconnect();
      overlayRef.current = null;
      mapRef.current = null;
      map.remove();
    };
  }, [cacheContext, dots, focusDots]);

  // The ground: diffed, so a theme change swaps the base map's tiles only.
  useEffect(() => {
    if (ready) mapRef.current?.setStyle(style, { diff: true });
  }, [ready, style]);

  // App data. The particles are a layer of their own, rebuilt every frame by
  // the loop below and slotted in here, so neither waits for the other.
  const layersRef = useRef({ layers: deckLayers, slot: particleSlot });
  const particleLayerRef = useRef<Layer | null>(null);
  const pushLayers = useCallback(() => {
    const { layers, slot } = layersRef.current;
    const p = particleLayerRef.current;
    overlayRef.current?.setProps({ layers: p ? [...layers.slice(0, slot), p, ...layers.slice(slot)] : layers });
  }, []);
  useEffect(() => {
    layersRef.current = { layers: deckLayers, slot: particleSlot };
    if (ready) pushLayers();
  }, [ready, deckLayers, particleSlot, pushLayers]);

  // Wind particles: a frame loop has no business in React state. Seeded over
  // the view after each move; trails are in map coordinates, so they move with
  // the map instead of smearing, and the loop runs on through a pan.
  const modelMatrixRef = useRef(modelMatrix);
  const exaggerationRef = useRef(exaggeration);
  // Read each frame, never a dependency of the loop: a slider step must not reseed the particles.
  const particlesOpacityRef = useRef(weatherParticlesOpacity);
  useEffect(() => {
    modelMatrixRef.current = modelMatrix;
    exaggerationRef.current = exaggeration;
    particlesOpacityRef.current = weatherParticlesOpacity;
  }, [modelMatrix, exaggeration, weatherParticlesOpacity]);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !weather || !weatherParticles) return;
    const field = createWindField(weather, weatherLevel);
    if (!field) return;
    const gridBounds = fieldBounds(field.grid);
    const z = levelAltitudeM(weatherLevel);
    const trails = new WindTrails();
    // Over the field, the field carries the speed: particles show only the flow.
    const palette = weatherField ? "neutral" : "speed";
    let particles: Particles | null = null;
    let bounds: GeoBounds | null = null;
    let spawn: Spawn | undefined;
    let frame = 0;
    let lastMs = 0;

    // Seeded at random screen pixels on the level's plane, at its drawn
    // height: evenly dense on screen, near the eye as at the horizon. They
    // live on the whole grid, so drifting off screen ends only with age.
    const seedView = () => {
      const v = map.getBounds();
      if (!intersectBounds(gridBounds, { south: v.getSouth(), west: v.getWest(), north: v.getNorth(), east: v.getEast() })) {
        particles = null;
        return;
      }
      bounds = gridBounds;
      const { clientWidth: width, clientHeight: height } = map.getContainer();
      const c = map.getCenter();
      const camera = { width, height, longitude: c.lng, latitude: c.lat, zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing() };
      const drawnZ = z * altitudeFactor(camera.pitch, exaggerationRef.current);
      const unproject = unprojector(camera);
      spawn = screenSpawner(
        (x, y) => {
          const ll = unproject(x, y, drawnZ);
          return Number.isFinite(ll[0]) && Number.isFinite(ll[1]) ? ll : null;
        },
        width,
        height,
        gridBounds,
      );
      // Sized to the screen, as on Leaflet.
      particles = createParticles(particleCount(width, height), gridBounds, Math.random, spawn);
      lastMs = 0;
    };
    const tick = (nowMs: number) => {
      frame = requestAnimationFrame(tick);
      const p = particles;
      if (!p || !bounds) {
        if (particleLayerRef.current) {
          particleLayerRef.current = null;
          pushLayers();
        }
        return;
      }
      const dtS = lastMs ? (nowMs - lastMs) / 1000 : 0;
      lastMs = nowMs;
      const degPerPx = degreesPerPixel(toAppZoom(map.getZoom()));
      stepParticles(p, field, bounds, { dtS, pxPerKtS: PARTICLE_PX_PER_KT_S, degPerPx, spawn });
      particleLayerRef.current = windParticleLayer(trails.record(p, z, mapTheme, { palette, degPerPx }), {
        modelMatrix: modelMatrixRef.current,
        opacity: particlesOpacityRef.current,
      });
      pushLayers();
    };

    seedView();
    map.on("moveend", seedView);
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      map.off("moveend", seedView);
      particleLayerRef.current = null;
      pushLayers();
    };
  }, [ready, weather, weatherLevel, weatherParticles, weatherField, mapTheme, pushLayers]);

  // The app zoom after each move, for the per-zoom H3 resolution editor.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !onZoomEnd) return;
    const report = () => onZoomEnd(Math.round(toAppZoom(map.getZoom())));
    report();
    map.on("moveend", report);
    return () => {
      map.off("moveend", report);
    };
  }, [ready, onZoomEnd]);

  // The 2° seamark cells under the view, in the app's zoom, after each move.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !onSeamarkCells) return;
    const report = () => {
      const b = map.getBounds();
      onSeamarkCells(seamarkCellsKey({ south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() }, toAppZoom(map.getZoom())));
    };
    report();
    map.on("moveend", report);
    return () => {
      map.off("moveend", report);
      onSeamarkCells(null);
    };
  }, [ready, onSeamarkCells]);

  // Navigation, for the agent's panMapTo and "Center on antenna". Zoom arrives
  // in the app's (Leaflet) unit.
  const flyTo = useCallback((lat: number, lng: number, zoom: number) => {
    mapRef.current?.flyTo({ center: [lng, lat], zoom: fromAppZoom(zoom) });
  }, []);
  useEffect(() => {
    onFlyToReady?.(flyTo);
  }, [onFlyToReady, flyTo]);
  // "Center on" (lib/center-on.ts): the barycentre of the points, at the
  // current zoom unless they need it lower; the point as DRAWN (at its
  // exaggerated altitude) lands mid-screen on a tilted map.
  const centerOn = useCallback<CenterOnFn>((points, opts) => {
    const map = mapRef.current;
    const c = geoBarycenter(points);
    if (!map || !c) return null;
    const pitch = map.getPitch();
    const bearing = map.getBearing();
    let zoom: number;
    if (opts?.zoom != null) {
      zoom = fromAppZoom(opts.zoom);
    } else {
      const fit = points.length > 1 ? map.cameraForBounds(symmetricBounds(c, points), { padding: 60, bearing, pitch })?.zoom : undefined;
      zoom = centerPlan(c, map.getZoom(), fit ?? null).zoom;
    }
    const { clientWidth: width, clientHeight: height } = map.getContainer();
    const drawnZ = (c.altM ?? 0) * altitudeFactor(pitch, exaggerationRef.current);
    const center = groundCenterFor({ width, height, longitude: c.lng, latitude: c.lat, zoom, pitch, bearing }, c.lng, c.lat, drawnZ);
    if (opts?.zoom != null) map.flyTo({ center, zoom });
    else map.easeTo({ center, zoom, duration: 600 });
    return { zoom: toAppZoom(zoom) };
  }, []);
  useEffect(() => {
    onCenterOnReady?.(centerOn);
  }, [onCenterOnReady, centerOn]);
  const handleCenterOnAntenna = useCallback(() => {
    if (!receiverLocation) return;
    // A deliberate move elsewhere: a running camera mode would undo it.
    onStopCameraMode?.();
    centerOn([{ lat: receiverLocation.lat, lng: receiverLocation.lng, altM: 0 }], { zoom: DEFAULT_ZOOM });
  }, [receiverLocation, centerOn, onStopCameraMode]);

  // Camera modes (lib/camera-mode.ts). The target arrives on every flush;
  // the effects read it through a ref and run on what changed.
  const cameraTargetRef = useRef(cameraTarget);
  const onCameraUserDragRef = useRef(onCameraUserDrag);
  useEffect(() => {
    cameraTargetRef.current = cameraTarget;
    onCameraUserDragRef.current = onCameraUserDrag;
  }, [cameraTarget, onCameraUserDrag]);
  // The user's turn of the chase camera off the heading, kept while following.
  const followOffset = useRef(0);
  // A zoom, rotate or pitch by hand is in progress: the camera does not fight it.
  const userGesture = useRef(false);
  // Until then the starting move runs; updates wait for it.
  const settlingUntil = useRef(0);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    type Ev = { originalEvent?: Event };
    // dragstart is a drag-pan by hand only, never an easeTo. It ends Follow;
    // Focus carries on and only waits for the hand to let go.
    const onDrag = () => {
      userGesture.current = true;
      if (cameraTargetRef.current) onCameraUserDragRef.current?.();
    };
    const onDragEnd = () => {
      userGesture.current = false;
    };
    const start = (e: Ev) => {
      if (e.originalEvent) userGesture.current = true;
    };
    const end = (e: Ev) => {
      if (e.originalEvent) userGesture.current = false;
    };
    const rotated = (e: Ev) => {
      const t = cameraTargetRef.current;
      if (e.originalEvent && t?.kind === "follow" && t.heading != null) followOffset.current = bearingOffset(map.getBearing(), t.heading);
    };
    map.on("dragstart", onDrag);
    map.on("dragend", onDragEnd);
    for (const ev of ["zoomstart", "rotatestart", "pitchstart"] as const) map.on(ev, start);
    for (const ev of ["zoomend", "rotateend", "pitchend"] as const) map.on(ev, end);
    map.on("rotateend", rotated);
    return () => {
      map.off("dragstart", onDrag);
      map.off("dragend", onDragEnd);
      for (const ev of ["zoomstart", "rotatestart", "pitchstart"] as const) map.off(ev, start);
      for (const ev of ["zoomend", "rotateend", "pitchend"] as const) map.off(ev, end);
      map.off("rotateend", rotated);
    };
  }, [ready]);

  // Starting a mode places the camera once.
  const cameraModeId = cameraTarget ? `${cameraTarget.kind}:${cameraTarget.key}` : null;
  useEffect(() => {
    const map = mapRef.current;
    const t = cameraTargetRef.current;
    if (!ready || !map || !t) return;
    followOffset.current = 0;
    userGesture.current = false;
    const { clientWidth: width, clientHeight: height } = map.getContainer();
    const duration = 800;
    settlingUntil.current = performance.now() + duration;
    if (t.kind === "focus") {
      const pitch = map.getPitch();
      // Tilted: look along the track, its trail in the foreground.
      const bearing = pitch > 0 ? chaseBearing(t.heading, 0, map.getBearing()) : map.getBearing();
      const frame = t.frame ?? [t.point];
      let center: [number, number] = [t.point.lng, t.point.lat];
      let zoom = map.getZoom();
      if (frame.length > 1) {
        const lngs = frame.map((p) => p.lng);
        const lats = frame.map((p) => p.lat);
        const cam = map.cameraForBounds(
          [
            [Math.min(...lngs), Math.min(...lats)],
            [Math.max(...lngs), Math.max(...lats)],
          ],
          { padding: 80, bearing, pitch },
        );
        if (cam?.zoom != null) zoom = Math.min(fromAppZoom(FOCUS_MAX_ZOOM), Math.max(fromAppZoom(FOCUS_MIN_ZOOM), cam.zoom));
        if (cam?.center) {
          const c = cam.center as { lng: number; lat: number };
          center = [c.lng, c.lat];
        }
      }
      map.easeTo({ center, zoom, bearing, duration });
    } else {
      const s = chaseStart({ pitch: map.getPitch(), zoom: toAppZoom(map.getZoom()) });
      const zoom = fromAppZoom(s.zoom);
      const bearing = chaseBearing(t.heading, 0, map.getBearing());
      const drawnZ = (t.point.altM ?? 0) * altitudeFactor(s.pitch, exaggerationRef.current);
      const center = groundCenterFor(
        { width, height, longitude: t.point.lng, latitude: t.point.lat, zoom, pitch: s.pitch, bearing },
        t.point.lng,
        t.point.lat,
        drawnZ,
        6,
        [width / 2, height * FOLLOW_TARGET_Y],
      );
      map.easeTo({ center, zoom, pitch: s.pitch, bearing, duration });
    }
  }, [ready, cameraModeId]);

  // Each new position: Follow moves with it; Focus only when it nears the edge.
  const targetLat = cameraTarget?.point.lat;
  const targetLng = cameraTarget?.point.lng;
  const targetHeading = cameraTarget?.heading;
  const othersSig = cameraTarget?.others?.map((o) => `${o.key}@${o.point.lat},${o.point.lng}`).join(";") ?? "";
  useEffect(() => {
    const map = mapRef.current;
    const t = cameraTargetRef.current;
    if (!ready || !map || !t) return;
    if (userGesture.current || performance.now() < settlingUntil.current) return;
    const { clientWidth: width, clientHeight: height } = map.getContainer();
    const pitch = map.getPitch();
    const zoom = map.getZoom();
    const drawnZ = (t.point.altM ?? 0) * altitudeFactor(pitch, exaggerationRef.current);
    if (t.kind === "follow") {
      const bearing = pitch > 0 ? chaseBearing(t.heading, followOffset.current, map.getBearing()) : map.getBearing();
      const center = groundCenterFor(
        { width, height, longitude: t.point.lng, latitude: t.point.lat, zoom, pitch, bearing },
        t.point.lng,
        t.point.lat,
        drawnZ,
        6,
        [width / 2, height * FOLLOW_TARGET_Y],
      );
      map.easeTo({ center, bearing, duration: FOLLOW_STEP_MS, easing: (x) => x });
      return;
    }
    // Focus: the focused aircraft and those added to it. Any of them at the
    // edge re-frames on all of them, at the current zoom unless they do not
    // fit (Center on's rule), the drawn aircraft mid-screen.
    const c = map.getCenter();
    const bearing = map.getBearing();
    const project = projector({ width, height, longitude: c.lng, latitude: c.lat, zoom, pitch, bearing });
    const points = [t.point, ...(t.others ?? []).map((o) => o.point)];
    const k = altitudeFactor(pitch, exaggerationRef.current);
    const atEdge = points.some((p) => {
      const [x, y] = project(p.lng, p.lat, (p.altM ?? 0) * k);
      return nearEdge(x, y, width, height);
    });
    if (!atEdge) return;
    settlingUntil.current = performance.now() + 800;
    centerOn(points);
  }, [ready, targetLat, targetLng, targetHeading, othersSig, centerOn]);

  return (
    <div className="h-full w-full relative">
      <div ref={container} className="h-full w-full" />

      {hover && <MapTooltip html={hover.html} point={hover.point} width={hover.width} />}
      {gpuWarning && (
        <div className="absolute bottom-6 left-1/2 -translate-x-1/2 z-[1000] rounded bg-amber-900/90 px-3 py-1 text-xs text-amber-100">
          {gpuWarning}
        </div>
      )}
      <MapTileToggle theme={mapTheme} onToggle={onToggleTheme} />
      <CenterOnAntennaButton onClick={handleCenterOnAntenna} disabled={!receiverLocation} />
      {onCenterOnSelection && <CenterOnSelectionButton onClick={onCenterOnSelection} count={centerOnSelectionCount} />}
      {cameraModeButtons &&
        (["focus", "follow"] as const).map((kind) => (
          <CameraModeButton
            key={kind}
            kind={kind}
            active={cameraModeButtons.active === kind}
            disabled={cameraModeButtons.disabled}
            onClick={() => cameraModeButtons.onToggle(kind)}
          />
        ))}
      {cameraTarget && onStopCameraMode && <CameraModePill kind={cameraTarget.kind} name={cameraTarget.name} added={cameraTarget.others?.length ?? 0} onStop={onStopCameraMode} list={focusList} />}
      {onToggleRangeLines && (
        <RangeLineButton
          active={showRangeLines}
          onToggle={onToggleRangeLines}
          disabled={!rangeLineOrigin}
          hasTargets={rangeLineTargets.length > 0}
        />
      )}
      {onToggleFlightPath && (
        <FlightPathButton active={flightPathShown} onToggle={onToggleFlightPath} hasRoute={flightPath != null} />
      )}
      <AltitudeLegend theme={mapTheme} />
      {/* Hover readouts, stacked bottom-left: the station first, then the airspaces above the point */}
      <div className="absolute bottom-6 left-2.5 z-[1000] flex flex-col gap-1 pointer-events-none">
        <MetarInfo metar={metarPick} nowMs={metarNowMs} />
        <AirspaceInfo stack={airspaceStack} />
      </div>
      {weather && (weatherParticles || weatherField) && <WindSpeedLegend theme={mapTheme} field={weatherField} />}
    </div>
  );
}
