"use client";
import { useCallback, type ReactNode } from "react";
import { FiltersPanel, type SavedFiltersProps } from "@/components/Filters";
import type { Filters, DensityMetric, DensityTooltipMode, AltitudeColorMode, EventFilterMode } from "@/lib/types";
import type { WeatherControlsProps } from "@/components/WeatherControls";
import type { OpenSkyControlsProps } from "@/components/OpenSkyControls";
import type { AirspaceControlsProps } from "./AirspaceControls";
import type { MetarControlsProps } from "./MetarControls";
import type { RadarControlsProps } from "./RadarControls";
import type { CloudControlsProps } from "./CloudControls";
import type { SeaControlsProps } from "./SeaControls";
import type { ReliefControlsProps } from "./ReliefControls";
import type { BuildingsControlsProps } from "./BuildingsControls";

const MIN_PANEL_WIDTH = 180;
const MAX_PANEL_WIDTH = 400;
const COLLAPSED_WIDTH = 32;

interface LeftPanelProps {
  isOpen: boolean;
  width: number;
  onToggle: () => void;
  onWidthChange: (w: number) => void;
  // FiltersPanel props
  filters: Filters;
  onChange: (filters: Filters) => void;
  trackCount: number;
  totalCount?: number;
  showHistory: boolean;
  onToggleHistory: () => void;
  includeOpenSkyHistory?: boolean;
  onToggleIncludeOpenSkyHistory?: () => void;
  historyCount: number;
  historyWindowCount?: number;
  showDensity: boolean;
  onToggleDensity: () => void;
  densityMetric: DensityMetric;
  onDensityMetricChange: (metric: DensityMetric) => void;
  densityAltitudeMin: number;
  densityAltitudeMax: number;
  onDensityAltitudeChange: (min: number, max: number) => void;
  densityTooltipMode: DensityTooltipMode;
  onDensityTooltipModeChange: (mode: DensityTooltipMode) => void;
  trackIntensity?: import("./TrackIntensityControls").TrackIntensityControlsProps;
  densityIntensity?: number;
  onDensityIntensityChange?: (intensity: number) => void;
  liveColorMode: AltitudeColorMode;
  onLiveColorModeChange: (mode: AltitudeColorMode) => void;
  historyColorMode: AltitudeColorMode;
  onHistoryColorModeChange: (mode: AltitudeColorMode) => void;
  importedCount: number;
  showImported: boolean;
  onToggleImported: () => void;
  onClearImported: () => void;
  includeImportedInDensity: boolean;
  onToggleIncludeImportedInDensity: () => void;
  /** Whether OpenSky tracks count in the H3 density (off: receiver data only). */
  includeOpenSkyInDensity: boolean;
  onToggleIncludeOpenSkyInDensity: () => void;
  /** H3 resolution per app zoom level; the editor shows only with a change handler. */
  densityResolutions?: readonly number[];
  /** The map's app zoom, highlighted in the editor. */
  densityResolutionZoom?: number | null;
  onDensityResolutionChange?: (appZoom: number, res: number) => void;
  onDensityResolutionReset?: () => void;
  showReceiver: boolean;
  onToggleReceiver: () => void;
  hasReceiverLocation: boolean;
  showPositions: boolean;
  onTogglePositions: () => void;
  showLabels: boolean;
  onToggleLabels: () => void;
  historySliderMin: number;
  historySliderMax: number;
  historySliderRange: number;
  onHistoryTimeChange: (min: number, max: number) => void;
  showEvents: boolean;
  onToggleEvents: () => void;
  eventsCount: number;
  eventFilterMode: EventFilterMode;
  onEventFilterModeChange: (mode: EventFilterMode) => void;
  eventUpcomingDays: number;
  onEventUpcomingDaysChange: (days: number) => void;
  eventTimeRangeStart: number;
  eventTimeRangeEnd: number;
  onEventTimeRangeChange: (startMs: number, endMs: number) => void;
  /** Weather layer controls. Optional: without them the panel has no weather section. */
  weather?: WeatherControlsProps;
  /** OpenSky gap-filling controls. Optional: no OpenSky section without them. */
  openSky?: OpenSkyControlsProps;
  /** Airspace layer controls. Optional: without them the panel has no airspace section. */
  airspaces?: AirspaceControlsProps;
  /** METAR layer controls. Optional: without them the panel has no METAR section. */
  metar?: MetarControlsProps;
  /** Rain radar controls. Optional: without them the panel has no radar section. */
  radar?: RadarControlsProps;
  /** Satellite cloud controls. Optional: without them the panel has no clouds section. */
  clouds?: CloudControlsProps;
  /** Sea overlay controls. Optional: without them the panel has no sea section. */
  sea?: SeaControlsProps;
  /** Relief controls. Optional: without them the panel has no relief section. */
  relief?: ReliefControlsProps;
  /** Buildings controls. Optional: without them the panel has no buildings section. */
  buildings?: BuildingsControlsProps;
  /** Saved regex filters. Optional: without them there is no picker. */
  savedFilters?: SavedFiltersProps;
  /** Rendered below the filters. A slot rather than typed props so the
   *  simulation state doesn't have to be drilled through this component. */
  simulationPanel?: ReactNode;
}

export function LeftPanel({ isOpen, width, onToggle, onWidthChange, simulationPanel, ...filterProps }: LeftPanelProps) {
  return isOpen ? (
    <ExpandedPanel width={width} onToggle={onToggle} onWidthChange={onWidthChange} filterProps={filterProps} simulationPanel={simulationPanel} />
  ) : (
    <CollapsedStrip onToggle={onToggle} />
  );
}

function CollapsedStrip({ onToggle }: { onToggle: () => void }) {
  return (
    <div
      className="flex flex-col items-center justify-center bg-slate-900 border-r border-slate-700 flex-shrink-0"
      style={{ width: COLLAPSED_WIDTH }}
    >
      <button
        onClick={onToggle}
        title="Show filters panel"
        className="p-1 text-slate-400 hover:text-slate-200 hover:bg-slate-700 rounded transition text-xs font-mono"
      >
        {">>"}
      </button>
    </div>
  );
}

function ExpandedPanel({
  width,
  onToggle,
  onWidthChange,
  filterProps,
  simulationPanel,
}: {
  width: number;
  onToggle: () => void;
  onWidthChange: (w: number) => void;
  filterProps: Omit<LeftPanelProps, "isOpen" | "width" | "onToggle" | "onWidthChange">;
  simulationPanel?: ReactNode;
}) {
  // Each drag is self-contained: the move/up listeners are created on mousedown and capture the
  // starting width/x in the closure, then removed on mouseup. This avoids ref writes during render
  // and the mutual handler self-reference (both flagged by react-hooks/refs). Moving right expands.
  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = width;

      function onMove(ev: MouseEvent) {
        const delta = ev.clientX - startX;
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

  return (
    <div
      className="flex flex-row bg-slate-900 border-r border-slate-700 flex-shrink-0 overflow-hidden"
      style={{ width }}
    >
      {/* Panel content */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden flex flex-col min-w-0">
        {/* Header */}
        <div className="flex items-center justify-end px-3 py-2 border-b border-slate-700 flex-shrink-0">
          <button
            onClick={onToggle}
            title="Hide filters panel"
            className="p-1 text-slate-400 hover:text-slate-200 hover:bg-slate-700 rounded transition text-xs font-mono"
          >
            {"<<"}
          </button>
        </div>
        <FiltersPanel {...filterProps} />
        {simulationPanel ? (
          <div className="border-t border-slate-700">
            <details className="group">
              <summary className="flex items-center gap-1.5 px-4 pt-2 cursor-pointer select-none text-xs font-semibold text-slate-400 list-none [&::-webkit-details-marker]:hidden">
                <span className="text-[10px] transition-transform duration-150 group-open:rotate-90">▶</span>
                Simulation Agent
              </summary>
              {simulationPanel}
            </details>
          </div>
        ) : null}
      </div>

      {/* Right edge: draggable resize strip */}
      <div
        onMouseDown={handleMouseDown}
        className="w-1 cursor-col-resize bg-slate-700 hover:bg-blue-500 transition-colors flex-shrink-0"
      />
    </div>
  );
}
