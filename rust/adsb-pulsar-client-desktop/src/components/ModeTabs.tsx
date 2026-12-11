"use client";
import type { ReactNode } from "react";
import type { ActiveMode } from "@/lib/types";

interface Props {
  activeMode: ActiveMode;
  onModeChange: (mode: ActiveMode) => void;
  /** Aircraft shown, i.e. passing that mode's filters. */
  liveCount: number;
  analysisCount: number;
  /** All aircraft of the mode. When given, the tab reads `shown/total`. */
  liveTotal?: number;
  analysisTotal?: number;
  onClearAnalysis: () => void;
  /**
   * A third tab showing the SQL panel in place of the table, when the panel is
   * docked here. It changes what the bottom area shows, not the map's mode.
   */
  sqlTab?: { active: boolean; onSelect: () => void; controls?: ReactNode };
  /**
   * Live AIS and Analysis AIS: ships in place of the aircraft table. Like the
   * SQL tab, they change what the bottom area shows, never the aircraft mode.
   */
  aisTabs?: AisTabs;
}

export type AisTab = "live" | "analysis";

export interface AisTabs {
  /** The AIS tab shown, or null when the bottom area shows something else. */
  active: AisTab | null;
  onSelect: (tab: AisTab) => void;
  liveCount: number;
  analysisCount: number;
  /** Shown at the right while Analysis AIS is the tab (e.g. its Clear all). */
  analysisControls?: ReactNode;
}

function countLabel(shown: number, total: number | undefined): string {
  return total === undefined ? `${shown}` : `${shown}/${total}`;
}

function countTitle(shown: number, total: number | undefined): string | undefined {
  return total === undefined ? undefined : `${shown} aircraft shown out of ${total} (filters)`;
}

export function ModeTabs({
  activeMode,
  onModeChange,
  liveCount,
  analysisCount,
  liveTotal,
  analysisTotal,
  onClearAnalysis,
  sqlTab,
  aisTabs,
}: Props) {
  const sqlShown = sqlTab?.active ?? false;
  // SQL wins if both claim the bottom area; the page keeps them exclusive anyway.
  const aisShown = sqlShown ? null : (aisTabs?.active ?? null);
  const shownMode = sqlShown || aisShown ? null : activeMode;
  const aisClass = (tab: AisTab) =>
    `px-3 py-1.5 text-xs font-medium transition-colors border-b-2 ${
      aisShown === tab ? "text-teal-300 border-teal-400" : "text-slate-500 border-transparent hover:text-slate-300"
    }`;
  return (
    <div className="flex items-center gap-0.5 px-2 bg-slate-900 border-b border-slate-800" data-testid="mode-tabs">
      <button
        onClick={() => onModeChange("live")}
        data-testid="mode-tab-live"
        title={countTitle(liveCount, liveTotal)}
        className={`px-3 py-1.5 text-xs font-medium transition-colors border-b-2 ${
          shownMode === "live"
            ? "text-blue-300 border-blue-400"
            : "text-slate-500 border-transparent hover:text-slate-300"
        }`}
      >
        Live ({countLabel(liveCount, liveTotal)})
      </button>
      <button
        onClick={() => onModeChange("analysis")}
        data-testid="mode-tab-analysis"
        title={countTitle(analysisCount, analysisTotal)}
        className={`px-3 py-1.5 text-xs font-medium transition-colors border-b-2 ${
          shownMode === "analysis"
            ? "text-cyan-300 border-cyan-400"
            : "text-slate-500 border-transparent hover:text-slate-300"
        }`}
      >
        Analysis ({countLabel(analysisCount, analysisTotal)})
      </button>
      {aisTabs && (
        <>
          <button
            onClick={() => aisTabs.onSelect("live")}
            data-testid="mode-tab-ais-live"
            title="Ships heard over AIS now"
            className={aisClass("live")}
          >
            Live AIS ({aisTabs.liveCount})
          </button>
          <button
            onClick={() => aisTabs.onSelect("analysis")}
            data-testid="mode-tab-ais-analysis"
            title="Recorded ship tracks loaded from the database"
            className={aisClass("analysis")}
          >
            Analysis AIS ({aisTabs.analysisCount})
          </button>
        </>
      )}
      {sqlTab && (
        <button
          onClick={sqlTab.onSelect}
          data-testid="mode-tab-sql"
          title="Free-form SQL on the database"
          className={`px-3 py-1.5 text-xs font-medium transition-colors border-b-2 ${
            sqlShown ? "text-emerald-300 border-emerald-400" : "text-slate-500 border-transparent hover:text-slate-300"
          }`}
        >
          SQL
        </button>
      )}
      {aisShown === "analysis" && aisTabs?.analysisControls && (
        <div className="ml-auto flex items-center gap-1">{aisTabs.analysisControls}</div>
      )}
      {sqlShown && sqlTab?.controls && <div className="ml-auto flex items-center gap-1">{sqlTab.controls}</div>}
      {shownMode === "analysis" && analysisCount > 0 && (
        <button
          onClick={onClearAnalysis}
          data-testid="mode-tabs-clear-analysis"
          className="ml-auto px-2 py-0.5 text-[10px] text-slate-500 hover:text-red-400 hover:bg-red-900/20 rounded transition"
          title="Clear all analysis tracks"
        >
          Clear all
        </button>
      )}
    </div>
  );
}
