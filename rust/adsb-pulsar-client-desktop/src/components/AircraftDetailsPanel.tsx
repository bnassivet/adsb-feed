"use client";
import { OpenSkyGapSection, type OpenSkyDetails } from "./OpenSkyGapSection";
import { OpenSkyHistorySection, type OpenSkyHistoryDetails } from "./OpenSkyHistorySection";
import { useCallback } from "react";
import { ADD_FOCUS_TEXT, CAMERA_MODE_TEXT, type CameraModeKind } from "@/lib/camera-mode";
import { FocusIcon, FollowIcon } from "./CameraModeControls";
import type { AircraftTrack } from "@/lib/types";
import {
  verticalTendency,
  formatVerticalRate,
  altitudeHistory,
  altitudeSparklinePoints,
  altitudeRange,
  formatTrackTime,
  receiverDistanceNm,
  formatDistance,
  receiverAzimuthDeg,
  receiverElevationDeg,
  formatAngle,
  type ReceiverPoint,
} from "@/lib/aircraft-details";
import { timeAgo } from "@/lib/format";
import { useDisplayTz } from "@/hooks/useDisplayTz";
import type { AircraftWind } from "@/lib/aircraft-wind";
import { RangeLineIcon, rangeLineTitle, RANGE_LINE_COLOR } from "@/components/RangeLineButton";
import { formatAlongTrack, formatCrosswind, formatWind } from "@/lib/wind-format";
import { DEFAULT_TRANSITION_ALTITUDE_FT, mslAltitude, qnhAltitudeFt, type QnhSource } from "@/lib/qnh";
import { heightAboveGroundFt } from "@/lib/terrain";
import { verticalStatus, type Airspace, type VerticalStatusKind } from "@/lib/airspace";
import type { UseFlightInfo } from "@/hooks/useFlightInfo";
import { FlightInfoSection } from "@/components/FlightInfoSection";
import { DetailsSection } from "@/components/DetailsSection";
import { AircraftMessagesTable } from "@/components/AircraftMessagesTable";
import { useDetailsSections } from "@/hooks/useDetailsSections";
import { useAircraftMessages } from "@/hooks/useAircraftMessages";
import { MESSAGE_CAP, countBySource } from "@/lib/aircraft-messages";

const STATUS_STYLE: Record<VerticalStatusKind, string> = {
  inside: "bg-indigo-700/70 text-indigo-100",
  below: "bg-slate-700 text-slate-300",
  above: "bg-slate-700 text-slate-300",
  unknown: "bg-slate-800 text-slate-500",
};

const MIN_PANEL_WIDTH = 200;
// Wide enough for the Messages table without scrolling sideways.
const MAX_PANEL_WIDTH = 720;
const COLLAPSED_WIDTH = 32;

/** Labels for special squawk codes. */
const SQUAWK_LABELS: Record<string, string> = {
  "7700": "EMERGENCY",
  "7600": "RADIO FAILURE",
  "7500": "HIJACK",
};

interface Props {
  track: AircraftTrack | null;
  isOpen: boolean;
  width: number;
  onToggle: () => void;
  onWidthChange: (w: number) => void;
  isImported?: boolean;
  isDbHistory?: boolean;
  /** A live selection: its Messages table streams as lines arrive. Otherwise it lists what was recorded. */
  isLive?: boolean;
  /** Wind at the aircraft, when a current weather snapshot covers it. */
  wind?: AircraftWind | null;
  /** Receiver position (alt in ft); the Distance/Azimuth/Elevation rows are omitted without it. */
  receiverLocation?: ReceiverPoint | null;
  /** Range-line mode (map lines receiver → selected aircraft). */
  rangeLineOn?: boolean;
  /** Toggles the mode; the Distance-row toggle is omitted without it. */
  onToggleRangeLine?: () => void;
  /** QNH of the nearest current METAR, for live selections only; the MSL row is omitted without it. */
  qnh?: QnhSource | null;
  /** Ground height under the aircraft, metres (0 at sea); no height-above-ground row without it. */
  groundElevationM?: number | null;
  /** Below it the MSL row applies; at or above it, flight levels do. */
  transitionAltitudeFt?: number;
  /** Airspaces above the aircraft's position (horizontally); the section is omitted without any. */
  airspaces?: Airspace[];
  /** Web flight info for the selection; the "Show Flight Infos" section is omitted without it. */
  flightInfo?: UseFlightInfo;
  /** A simulated aircraft: the lookup button is disabled, nothing is sent to the web. */
  isSimulated?: boolean;
  /** Whether the looked-up route is drawn on the map. */
  flightPathShown?: boolean;
  /** Show/hide the looked-up route on the map; no toggle without it. */
  onToggleFlightPath?: () => void;
  /** OpenSky gap filling for this aircraft; the section is omitted without it. */
  openSky?: OpenSkyDetails;
  /** OpenSky's version of this recorded flight; the section is omitted without it. */
  openSkyHistory?: OpenSkyHistoryDetails;
  /** Centers the map on this aircraft (lib/center-on.ts); no button without it. */
  onCenterOn?: () => void;
  /** The camera mode running on THIS aircraft (lib/camera-mode.ts), if any. */
  cameraMode?: CameraModeKind | null;
  /** Starts or stops a camera mode on this aircraft; no buttons without it. */
  onCameraMode?: (kind: CameraModeKind) => void;
  /** "Add to focus" for this aircraft while Focus runs on another (`addFocusState`); no button when null. */
  addFocus?: "add" | "remove" | "full" | null;
  onToggleFocusMember?: () => void;
}

export function AircraftDetailsPanel({
  track,
  isOpen,
  width,
  onToggle,
  onWidthChange,
  isImported = false,
  isDbHistory = false,
  isLive = false,
  wind = null,
  receiverLocation = null,
  rangeLineOn = false,
  onToggleRangeLine,
  qnh = null,
  groundElevationM = null,
  transitionAltitudeFt = DEFAULT_TRANSITION_ALTITUDE_FT,
  airspaces,
  flightInfo,
  isSimulated = false,
  flightPathShown = true,
  onToggleFlightPath,
  openSky,
  openSkyHistory,
  onCenterOn,
  cameraMode = null,
  onCameraMode,
  addFocus = null,
  onToggleFocusMember,
}: Props) {
  if (track === null) return null;

  return isOpen ? (
    <ExpandedPanel
      track={track}
      width={width}
      onToggle={onToggle}
      onWidthChange={onWidthChange}
      isImported={isImported}
      isDbHistory={isDbHistory}
      isLive={isLive}
      wind={wind}
      receiverLocation={receiverLocation}
      rangeLineOn={rangeLineOn}
      onToggleRangeLine={onToggleRangeLine}
      qnh={qnh}
      groundElevationM={groundElevationM}
      transitionAltitudeFt={transitionAltitudeFt}
      airspaces={airspaces}
      flightInfo={flightInfo}
      isSimulated={isSimulated}
      flightPathShown={flightPathShown}
      onCenterOn={onCenterOn}
      cameraMode={cameraMode}
      onCameraMode={onCameraMode}
      addFocus={addFocus}
      onToggleFocusMember={onToggleFocusMember}
      onToggleFlightPath={onToggleFlightPath}
      openSky={openSky}
      openSkyHistory={openSkyHistory}
    />
  ) : (
    <CollapsedStrip onToggle={onToggle} />
  );
}

function CollapsedStrip({ onToggle }: { onToggle: () => void }) {
  return (
    <div
      className="flex flex-col items-center justify-center bg-slate-900 border-l border-slate-700 flex-shrink-0"
      style={{ width: COLLAPSED_WIDTH }}
    >
      <button
        onClick={onToggle}
        title="Unfold panel"
        className="p-1 text-slate-400 hover:text-slate-200 hover:bg-slate-700 rounded transition text-xs font-mono"
      >
        {"<<"}
      </button>
    </div>
  );
}

function ExpandedPanel({
  track,
  width,
  onToggle,
  onWidthChange,
  isImported = false,
  isDbHistory = false,
  isLive = false,
  wind = null,
  receiverLocation = null,
  rangeLineOn = false,
  onToggleRangeLine,
  qnh = null,
  groundElevationM = null,
  transitionAltitudeFt = DEFAULT_TRANSITION_ALTITUDE_FT,
  airspaces,
  flightInfo,
  isSimulated = false,
  flightPathShown = true,
  onToggleFlightPath,
  openSky,
  openSkyHistory,
  onCenterOn,
  cameraMode = null,
  onCameraMode,
  addFocus = null,
  onToggleFocusMember,
}: {
  track: AircraftTrack;
  width: number;
  onToggle: () => void;
  onWidthChange: (w: number) => void;
  isImported?: boolean;
  isDbHistory?: boolean;
  isLive?: boolean;
  wind?: AircraftWind | null;
  receiverLocation?: ReceiverPoint | null;
  rangeLineOn?: boolean;
  onToggleRangeLine?: () => void;
  qnh?: QnhSource | null;
  groundElevationM?: number | null;
  transitionAltitudeFt?: number;
  airspaces?: Airspace[];
  flightInfo?: UseFlightInfo;
  isSimulated?: boolean;
  flightPathShown?: boolean;
  onToggleFlightPath?: () => void;
  openSky?: OpenSkyDetails;
  openSkyHistory?: OpenSkyHistoryDetails;
  onCenterOn?: () => void;
  cameraMode?: CameraModeKind | null;
  onCameraMode?: (kind: CameraModeKind) => void;
  addFocus?: "add" | "remove" | "full" | null;
  onToggleFocusMember?: () => void;
}) {
  const { resolvedTzName } = useDisplayTz();
  const sections = useDetailsSections();
  // Self-contained drag: listeners created on mousedown capture the start width/x and are removed
  // on mouseup. Avoids handler self-reference. Left-docked panel, so moving left expands.
  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = width;

      function onMove(ev: MouseEvent) {
        const delta = startX - ev.clientX;
        onWidthChange(Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, startWidth + delta)));
      }
      function onUp() {
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
      }

      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    },
    [width, onWidthChange],
  );

  const tendency = verticalTendency(track.vertical_rate);
  const altHistory = altitudeHistory(track.positions);
  const recentAlt = altHistory.slice(-100);
  const sparklinePoints = altitudeSparklinePoints(recentAlt, 120, 40);
  const altBounds = altitudeRange(recentAlt);
  const squawkLabel = track.squawk ? SQUAWK_LABELS[track.squawk] : undefined;
  const distanceNm = receiverDistanceNm(track, receiverLocation);
  const altitudeMsl = mslAltitude(track.altitude, qnh, transitionAltitudeFt);
  // For airspace limits in ft MSL the QNH altitude applies at any height, not
  // only below the transition altitude: the limit itself is referenced to MSL.
  const heights = {
    pressureFt: track.altitude,
    mslFt: track.altitude != null && qnh ? Math.round(qnhAltitudeFt(track.altitude, qnh.qnhHpa)) : null,
  };
  // Height above ground: the QNH altitude at any height (true height follows the
  // real pressure, flight level or not); pressure altitude, marked std, without QNH.
  const agl =
    groundElevationM != null && track.altitude != null && !track.is_on_ground
      ? { ft: heightAboveGroundFt(heights.mslFt ?? track.altitude, groundElevationM), std: heights.mslFt == null }
      : null;
  const azimuthDeg = receiverAzimuthDeg(track, receiverLocation);
  const elevationDeg = receiverElevationDeg(track, receiverLocation);

  return (
    <div
      className="flex flex-row bg-slate-900 border-l border-slate-700 flex-shrink-0 overflow-hidden"
      style={{ width }}
    >
      {/* Left edge: draggable resize strip */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize details panel"
        onMouseDown={handleMouseDown}
        className="w-1 cursor-col-resize bg-slate-700 hover:bg-blue-500 transition-colors flex-shrink-0"
      />

      {/* Panel content */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden flex flex-col min-w-0">
        {/* Header */}
        <div className="flex items-center justify-between px-3 py-2 border-b border-slate-700 flex-shrink-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">
              Aircraft Details
            </span>
            {isImported && (
              <span className="px-1 py-0.5 text-[9px] font-bold rounded bg-indigo-800/60 text-indigo-300 leading-none uppercase tracking-wide">
                IMPORTED
              </span>
            )}
            {isDbHistory && (
              <span className="px-1 py-0.5 text-[9px] font-bold rounded bg-cyan-800/60 text-cyan-300 leading-none uppercase tracking-wide">
                DB HISTORY
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {onCenterOn && (
              <button
                onClick={onCenterOn}
                disabled={track.latitude == null || track.longitude == null}
                title={track.latitude == null || track.longitude == null ? "No position to center on" : "Center map on this aircraft"}
                aria-label="Center map on this aircraft"
                className="p-1 text-slate-400 hover:text-slate-200 hover:bg-slate-700 rounded transition disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="6" />
                  <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
                  <line x1="12" y1="2" x2="12" y2="5" />
                  <line x1="12" y1="19" x2="12" y2="22" />
                  <line x1="2" y1="12" x2="5" y2="12" />
                  <line x1="19" y1="12" x2="22" y2="12" />
                </svg>
              </button>
            )}
            {addFocus && onToggleFocusMember && (
              <button
                onClick={onToggleFocusMember}
                disabled={addFocus === "full"}
                aria-pressed={addFocus === "remove"}
                aria-label={ADD_FOCUS_TEXT[addFocus].label}
                title={ADD_FOCUS_TEXT[addFocus].title}
                className={`p-1 rounded transition disabled:opacity-40 disabled:hover:bg-transparent flex items-center ${
                  addFocus === "remove" ? "text-blue-400 bg-slate-700" : "text-slate-400 hover:text-slate-200 hover:bg-slate-700"
                }`}
              >
                <FocusIcon color="currentColor" size={14} />
                <span className="text-[10px] font-bold leading-none" aria-hidden>
                  {addFocus === "remove" ? "−" : "+"}
                </span>
              </button>
            )}
            {onCameraMode &&
              (["focus", "follow"] as const).map((kind) => {
                const text = CAMERA_MODE_TEXT[kind];
                const on = cameraMode === kind;
                const noPos = track.latitude == null || track.longitude == null;
                const Icon = kind === "focus" ? FocusIcon : FollowIcon;
                return (
                  <button
                    key={kind}
                    onClick={() => onCameraMode(kind)}
                    disabled={noPos && !on}
                    aria-pressed={on}
                    aria-label={text.start}
                    title={on ? `${text.stop} (${text.key} or Esc)` : noPos ? "No position to follow" : `${text.start} (${text.key})`}
                    className={`p-1 rounded transition disabled:opacity-40 disabled:hover:bg-transparent ${
                      on ? "text-blue-400 bg-slate-700" : "text-slate-400 hover:text-slate-200 hover:bg-slate-700"
                    }`}
                  >
                    <Icon color="currentColor" size={14} />
                  </button>
                );
              })}
            <button
              onClick={onToggle}
              title="Fold panel"
              className="p-1 text-slate-400 hover:text-slate-200 hover:bg-slate-700 rounded transition text-xs font-mono"
            >
              {">>"}
            </button>
          </div>
        </div>

        {/* Identity */}
        <div className="px-3 py-2 border-b border-slate-800">
          <div className="font-mono text-base font-bold text-slate-100 tracking-widest">
            {track.hex_ident}
          </div>
          <div className="text-sm text-slate-300 mt-0.5">
            {track.callsign ?? "—"}
          </div>
        </div>

        {flightInfo && (
          <DetailsSection title="Flight infos" open={sections.isOpen("flightInfo")} onToggle={() => sections.toggle("flightInfo")}>
            <FlightInfoSection
              flightInfo={flightInfo}
              isSimulated={isSimulated}
              flightPathShown={flightPathShown}
              onToggleFlightPath={onToggleFlightPath}
            />
          </DetailsSection>
        )}

        {(openSky || openSkyHistory) && (
          <DetailsSection title="OpenSky" open={sections.isOpen("openSky")} onToggle={() => sections.toggle("openSky")}>
            {openSky && (
              <div className="px-3 pb-2">
                <OpenSkyGapSection {...openSky} />
              </div>
            )}
            {openSkyHistory && (
              <div className="px-3 pb-2">
                <OpenSkyHistorySection {...openSkyHistory} />
              </div>
            )}
          </DetailsSection>
        )}

        <DetailsSection
          title="Location & movement"
          open={sections.isOpen("movement")}
          onToggle={() => sections.toggle("movement")}
        >
          {/* Altitude, Speed, Heading */}
          <div className="px-3 py-2 border-b border-slate-800 space-y-1">
            <Row label="Altitude">
              {track.altitude !== null ? (
                <span>
                  {track.altitude.toLocaleString("en-US")} ft
                  {/* Named only when a corrected value sits beside it, to tell the two apart */}
                  {altitudeMsl !== null && (
                    <span className="ml-1 text-[10px] text-slate-500" title="Pressure altitude: referenced to 1013.25 hPa">
                      STD
                    </span>
                  )}
                </span>
              ) : (
                <span className="text-slate-500">—</span>
              )}
              {track.is_on_ground && (
                <span className="ml-2 px-1 py-0.5 text-xs bg-amber-800/60 text-amber-300 rounded">
                  GND
                </span>
              )}
            </Row>
            {altitudeMsl !== null && qnh && (
              <Row label="Alt MSL">
                <span data-testid="altitude-msl" title="Altimeter set to the nearest station's QNH (temperature not corrected)">
                  ≈ {altitudeMsl.toLocaleString("en-US")} ft
                  <span className="ml-1 text-[10px] text-slate-500">
                    QNH {Math.round(qnh.qnhHpa)} {qnh.stationId}
                  </span>
                </span>
              </Row>
            )}
            {agl && groundElevationM != null && (
              <Row label="Height AGL">
                <span
                  data-testid="height-agl"
                  title="Altitude minus the ground under the aircraft (Terrarium elevation; the sea surface at sea)"
                >
                  ≈ {agl.ft.toLocaleString("en-US")} ft
                  <span className="ml-1 text-[10px] text-slate-500">
                    ground {Math.round(Math.max(groundElevationM, 0)).toLocaleString("en-US")} m{agl.std ? " · std" : ""}
                  </span>
                </span>
              </Row>
            )}
            <Row label="Speed">
              {track.ground_speed !== null ? (
                <span>{track.ground_speed} kts</span>
              ) : (
                <span className="text-slate-500">—</span>
              )}
            </Row>
            <Row label="Heading">
              {track.track !== null ? (
                <span>{track.track}°</span>
              ) : (
                <span className="text-slate-500">—</span>
              )}
            </Row>
            {airspaces && airspaces.length > 0 && (
              <div className="pt-1">
                <div className="text-xs text-slate-500 mb-0.5">Airspaces</div>
                <ul aria-label="Airspaces at the aircraft's position" className="space-y-0.5">
                  {airspaces.map((a) => {
                    const v = verticalStatus(a, heights);
                    return (
                      <li key={a.id} className="flex items-baseline justify-between gap-2 text-xs">
                        <span className="min-w-0">
                          <span className="text-slate-200">{a.name}</span>
                          <span className="ml-1 text-slate-500">
                            {a.typeLabel}
                            {a.classLabel ? ` ${a.classLabel}` : ""} · {a.lower} – {a.upper}
                          </span>
                        </span>
                        <span className={`shrink-0 rounded px-1 text-[10px] ${STATUS_STYLE[v.status]}`}>
                          {v.status === "unknown" ? "?" : v.status}
                          {v.approximate && (
                            <span title="Limit in ft MSL compared without QNH (turn on METAR): pressure altitude used">≈</span>
                          )}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {receiverLocation && (
              <>
                <Row label="Distance">
                  <span data-testid="receiver-distance" className={distanceNm === null ? "text-slate-500" : undefined}>
                    {distanceNm !== null ? formatDistance(distanceNm) : "—"}
                  </span>
                  {onToggleRangeLine && (
                    <button
                      onClick={onToggleRangeLine}
                      aria-pressed={rangeLineOn}
                      aria-label="Range lines to receiver"
                      title={rangeLineTitle({ active: rangeLineOn, hasTargets: true })}
                      className={`ml-1.5 p-0.5 rounded transition ${
                        rangeLineOn ? "bg-pink-500/20 ring-1 ring-pink-400/60" : "hover:bg-slate-700"
                      }`}
                    >
                      <RangeLineIcon size={14} color={rangeLineOn ? RANGE_LINE_COLOR : "#94a3b8"} />
                    </button>
                  )}
                </Row>
                <Row label="Azimuth">
                  <span data-testid="receiver-azimuth" className={azimuthDeg === null ? "text-slate-500" : undefined}>
                    {azimuthDeg !== null ? formatAngle(azimuthDeg, { wrap360: true }) : "—"}
                  </span>
                </Row>
                <Row label="Elevation">
                  <span data-testid="receiver-elevation" className={elevationDeg === null ? "text-slate-500" : undefined}>
                    {elevationDeg !== null ? formatAngle(elevationDeg) : "—"}
                  </span>
                </Row>
              </>
            )}
          </div>

          {/* Wind at the aircraft, from the weather snapshot */}
          {wind && (
            <div className="px-3 py-2 border-b border-slate-800 space-y-1">
              <Row label="Wind">
                <span>{formatWind(wind)}</span>
              </Row>
              <Row label="Along track">
                <span>{formatAlongTrack(wind)}</span>
              </Row>
              <Row label="Crosswind">
                <span>{formatCrosswind(wind)}</span>
              </Row>
            </div>
          )}

          {/* Vertical tendency */}
          <div className="px-3 py-2">
            <div className="flex items-center gap-2">
              <TendencyArrow tendency={tendency} />
              <span
                className={`text-sm ${
                  tendency === "climbing"
                    ? "text-green-400"
                    : tendency === "descending"
                      ? "text-red-400"
                      : "text-slate-400"
                }`}
              >
                {formatVerticalRate(track.vertical_rate)}
              </span>
            </div>
            {sparklinePoints && (
              <div className="mt-2">
                {/* Chart area: y-axis labels + SVG */}
                <div className="flex gap-1">
                  {/* Y-axis labels: max at top, min at bottom */}
                  <div className="flex flex-col justify-between text-right" style={{ width: 36 }}>
                    <span
                      data-testid="sparkline-alt-max"
                      className="text-slate-500 leading-none"
                      style={{ fontSize: 9 }}
                    >
                      {altBounds!.max.toLocaleString("en-US")}
                    </span>
                    <span
                      data-testid="sparkline-alt-min"
                      className="text-slate-500 leading-none"
                      style={{ fontSize: 9 }}
                    >
                      {altBounds!.min.toLocaleString("en-US")}
                    </span>
                  </div>
                  {/* Sparkline SVG */}
                  <svg
                    width="120"
                    height="40"
                    viewBox="0 0 120 40"
                    className="overflow-visible flex-shrink-0"
                  >
                    <polyline
                      points={sparklinePoints}
                      fill="none"
                      stroke={
                        tendency === "climbing"
                          ? "#4ade80"
                          : tendency === "descending"
                            ? "#f87171"
                            : "#94a3b8"
                      }
                      strokeWidth="1.5"
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />
                  </svg>
                </div>
                {/* X-axis labels: start time left, last update right */}
                <div className="flex justify-between mt-0.5" style={{ paddingLeft: 40 }}>
                  <span
                    data-testid="sparkline-time-start"
                    className="text-slate-500 leading-none"
                    style={{ fontSize: 9 }}
                  >
                    {formatTrackTime(track.first_seen, resolvedTzName)}
                  </span>
                  <span
                    data-testid="sparkline-time-end"
                    className="text-slate-500 leading-none"
                    style={{ fontSize: 9 }}
                  >
                    {formatTrackTime(track.last_seen, resolvedTzName)}
                  </span>
                </div>
              </div>
            )}
          </div>

        </DetailsSection>

        <DetailsSection
          title="Squawk"
          open={sections.isOpen("squawk")}
          onToggle={() => sections.toggle("squawk")}
          summary={
            squawkLabel ? (
              <span className="px-1 py-0.5 bg-red-800/60 text-red-300 rounded font-semibold">{squawkLabel}</span>
            ) : (
              <span className="font-mono">{track.squawk ?? "—"}</span>
            )
          }
        >
          <div className="px-3 py-1">
            <Row label="Squawk">
              <span className="font-mono">{track.squawk ?? "—"}</span>
              {squawkLabel && (
                <span className="ml-2 px-1 py-0.5 text-xs bg-red-800/60 text-red-300 rounded font-semibold">
                  {squawkLabel}
                </span>
              )}
            </Row>
          </div>
        </DetailsSection>

        <DetailsSection
          title="Messages"
          open={sections.isOpen("messages")}
          onToggle={() => sections.toggle("messages")}
          summary={
            <>
              <span className="font-mono text-slate-300">{track.message_count.toLocaleString("en-US")}</span>
              <span>{isLive ? "msgs" : "pos"}</span>
            </>
          }
        >
          <div className="px-3 py-1 space-y-1">
            {/* Not the table's count: a live track counts the MSG1-7 lines merged into it since
                this session first saw it; a recorded one, its stored positions (at most one
                per 500 ms flush, each merged from several lines). */}
            {isLive ? (
              <Row label="Merged messages">
                <span title="MSG1–7 lines merged into this aircraft since it was first seen in this session">
                  {track.message_count.toLocaleString("en-US")}
                </span>
              </Row>
            ) : (
              <Row label="Recorded positions">
                <span title="Positions stored for this flight: at most one per 500 ms, each merged from several messages">
                  {track.message_count.toLocaleString("en-US")}
                </span>
              </Row>
            )}
            <Row label="Last seen">
              <span className="text-slate-400">{timeAgo(track.last_seen)}</span>
            </Row>
            {isSimulated ? (
              <div className="text-xs text-slate-500">A simulated aircraft sends no SBS-1 messages.</div>
            ) : (
              <MessagesList track={track} live={isLive} tzName={resolvedTzName} />
            )}
          </div>
        </DetailsSection>
      </div>
    </div>
  );
}

/**
 * The aircraft's messages. Mounted only while the Messages section is open, so
 * the backend streams this aircraft's lines only while someone is looking.
 */
function MessagesList({ track, live, tzName }: { track: AircraftTrack; live: boolean; tzName: string | undefined }) {
  const { rows, status, error } = useAircraftMessages({
    hex: track.hex_ident,
    enabled: true,
    live,
    startMs: track.first_seen,
    endMs: track.last_seen,
  });
  const empty = status === "loading" ? "Loading…" : live ? "Waiting for messages…" : "No recorded messages";
  const counts = countBySource(rows);
  const plural = (n: number, one: string) => `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;
  // The window the table covers: this flight for a recorded track, this sighting for a live one.
  const coverage = live
    ? `Since ${formatTrackTime(track.first_seen, tzName)}`
    : `Flight ${formatTrackTime(track.first_seen, tzName)} – ${formatTrackTime(track.last_seen, tzName)}`;
  return (
    <div className="space-y-1 pt-1">
      <div className="flex justify-between gap-2 text-[10px] text-slate-500">
        <span>{coverage}</span>
        <span className={live ? "text-emerald-400" : undefined}>{live ? "● Live" : "Recorded"}</span>
      </div>
      <div className="text-[10px] text-slate-500">
        <span>{`${plural(counts.receiver, "receiver line")} · ${plural(counts.opensky, "OpenSky state")}`}</span>
        {rows.length >= MESSAGE_CAP && <span> (newest {MESSAGE_CAP.toLocaleString("en-US")})</span>}
      </div>
      {error && (
        <div className="text-[10px] text-amber-400" title={error}>
          Recorded messages unavailable{live ? "; listing new ones as they arrive" : ""}.
        </div>
      )}
      <AircraftMessagesTable rows={rows} tzName={tzName} emptyMessage={empty} />
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between text-sm">
      <span className="text-slate-500 text-xs">{label}</span>
      <span className="text-slate-200 flex items-center">{children}</span>
    </div>
  );
}

function TendencyArrow({ tendency }: { tendency: "climbing" | "descending" | "level" }) {
  if (tendency === "climbing") {
    return (
      <span
        data-testid="tendency-climbing"
        className="text-green-400 text-base leading-none"
      >
        ▲
      </span>
    );
  }
  if (tendency === "descending") {
    return (
      <span
        data-testid="tendency-descending"
        className="text-red-400 text-base leading-none"
      >
        ▼
      </span>
    );
  }
  return (
    <span
      data-testid="tendency-level"
      className="text-slate-400 text-base leading-none"
    >
      →
    </span>
  );
}
