"use client";
import dynamic from "next/dynamic";
import type { OpenSkyMapData, OpenSkyMode } from "@/lib/opensky";
import type { AircraftTrack, DensityMetric, DensityTooltipMode, AltitudeColorMode, EventOfInterest, MapPickResult, RejectedPosition } from "@/lib/types";
import type { AgentTrajectory } from "@/lib/simulation-data";
import type { WeatherLevel, WeatherSnapshot } from "@/lib/weather";
import type { ReceiverPoint } from "@/lib/aircraft-details";
import type { Airspace } from "@/lib/airspace";
import type { Metar } from "@/lib/metar";
import type { RadarView } from "@/lib/radar";
import type { CloudsView } from "@/lib/map-gl/style";
import type { SeaSettings } from "@/lib/sea";
import type { Seamark } from "@/lib/seamark";
import type { FlightPath } from "@/lib/flight-info";
import type { Station, Vessel } from "@/lib/ais";
import type { AisTrack } from "@/lib/ais-analysis";

const loading = () => (
  <div className="h-full w-full flex items-center justify-center bg-slate-900 text-slate-500">
    Loading map...
  </div>
);

// The map needs window/document and WebGL, so it stays out of SSR.
const Inner = dynamic(() => import("./map-gl/MapGlInner").then((mod) => mod.MapGlInner), { ssr: false, loading });

/** A receiver other than this one, drawn as a marker. */
export interface OtherReceiver {
  id: string;
  lat: number;
  lng: number;
}

/** Opens the track menu for `key` at a viewport point. */
export type TrackMenuOpener = (key: string, x: number, y: number) => void;

export interface MapProps {
  /** OpenAIP airspaces to draw; empty or absent while the layer is off. */
  airspaces?: Airspace[];
  /** Airspace slider, 0–1. */
  airspaceOpacity?: number;
  /** List the airspaces under the cursor. */
  airspaceHoverInfo?: boolean;
  metars?: Metar[];
  metarOpacity?: number;
  metarHoverInfo?: boolean;
  metarNowMs?: number;
  radar?: RadarView | null;
  radarOpacity?: number;
  /** EUMETSAT satellite clouds: the frame shown; null while the layer is off. */
  clouds?: CloudsView | null;
  sea?: SeaSettings;
  seamarkItems?: Seamark[];
  relief?: { show: boolean; opacity: number };
  buildings?: { show: boolean; opacity: number };
  onSeamarkCells?: (key: string | null) => void;
  tracks: AircraftTrack[];
  historyTracks: AircraftTrack[];
  mapTheme: "light" | "dark";
  onToggleTheme: () => void;
  trajectoryStyle: "line" | "dots";
  /** Draw the trail of past positions behind live aircraft. Defaults to true. */
  showPositions?: boolean;
  /** Draw `HEX/CALLSIGN` labels beside live aircraft. Defaults to false. */
  showLabels?: boolean;
  /** Receiver for range lines — not gated by "Show receiver". */
  rangeLineOrigin?: ReceiverPoint;
  /** Centre of the tile cache footprint — not gated by "Show receiver". */
  tileCacheOrigin?: ReceiverPoint;
  rangeLineTargets?: AircraftTrack[];
  showRangeLines?: boolean;
  onToggleRangeLines?: () => void;
  showDensity: boolean;
  densityMetric: DensityMetric;
  densityTracks: AircraftTrack[];
  densityAltitudeMin: number;
  densityAltitudeMax: number;
  densityTooltipMode: DensityTooltipMode;
  /** Opacity factor of the H3 cells, 1 = default (`lib/density-intensity.ts`). */
  densityIntensity?: number;
  /** H3 resolution per app zoom level (`lib/h3-zoom-resolution.ts`); the built-in rule when absent. */
  densityResolutions?: readonly number[];
  /** Called with the map's app (Leaflet-unit) zoom, rounded, when ready and after each move. */
  onZoomEnd?: (appZoom: number) => void;
  liveColorMode: AltitudeColorMode;
  historyColorMode: AltitudeColorMode;
  importedTracks?: AircraftTrack[];
  dbHistoryTracks?: AircraftTrack[];
  selectedHexIdents: Set<string>;
  onSelectTrack: (hex: string | null) => void;
  receiverLocation?: { lat: number; lng: number; alt: number | null };
  /** The database's other receivers, drawn dimmer than the selected one. */
  otherReceivers?: OtherReceiver[];
  simulatedRoutes?: AgentTrajectory[];
  openSky?: OpenSkyMapData | null;
  openSkyNowMs?: number;
  /** OpenSky's gaps/always mode: in "gaps", recorded OpenSky flights in
   *  history draw only where the receiver's tracks lack the aircraft. */
  openSkyMode?: OpenSkyMode;
  /** Live AIS ships to draw (positioned ones only are drawn). */
  ships?: readonly Vessel[];
  /** Analysis AIS: recorded ship tracks to draw. */
  shipTracks?: readonly AisTrack[];
  selectedMmsi?: number | null;
  /** The clock ship staleness and tooltip ages are measured against. */
  shipsNowMs?: number;
  /** Name labels under the ships. */
  shipLabels?: boolean;
  /** Mast and sails on sailing ships, in the 3D view. */
  shipSails?: boolean;
  /** AIS base stations and aids to navigation (positioned ones only are drawn). */
  aisStations?: readonly Station[];
  /** Which kinds of `aisStations` to draw. */
  aisStationKinds?: { bases: boolean; atons: boolean };
  /** A ship clicked (its MMSI), or null when a click hit no ship. */
  onSelectVessel?: (mmsi: number | null) => void;
  /** Opens a track's context menu (right-click on its aircraft or line). */
  onTrackContextMenu?: TrackMenuOpener;
  /** The selected flight's route from the web (Show Flight Infos), or null. */
  flightPath?: FlightPath | null;
  flightPathShown?: boolean;
  onToggleFlightPath?: () => void;
  eventsOfInterest?: EventOfInterest[];
  onContextMenu?: (lat: number, lng: number, x: number, y: number) => void;
  mapPickingMode?: "point" | "area" | null;
  onMapPickComplete?: (result: MapPickResult) => void;
  onMapPickCancel?: () => void;
  onFlyToReady?: (fn: (lat: number, lng: number, zoom: number) => void) => void;
  /** Weather snapshot to draw, or null to draw none. */
  weather?: WeatherSnapshot | null;
  weatherLevel?: WeatherLevel;
  /** Draw wind barbs at the grid points. */
  weatherBarbs?: boolean;
  /** Draw animated wind particles. */
  weatherParticles?: boolean;
  /** Draw the wind speed as a colour field under the particles. */
  weatherField?: boolean;
  /** Opacity of the wind particles, 0 to 1. */
  weatherParticlesOpacity?: number;
  /** Opacity of the wind speed field, 0 to 1. */
  weatherFieldOpacity?: number;
  /** Rejected positions to draw: point, label and H3 cell. */
  rejectedPositions?: RejectedPosition[];
}

export function Map(props: MapProps) {
  return <Inner {...props} />;
}
