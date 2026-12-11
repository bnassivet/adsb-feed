"use client";
/**
 * The track table (Live and Analysis): the aircraft sections on a DataGrid. The grid
 * owns sorting, search, column filters, column visibility and widths; this file maps
 * tracks and sections onto it and keeps the table's selection and visibility controls.
 * Search and filters narrow this list only, never the map (the Filters panel does that).
 */
import { useMemo, type KeyboardEvent, type MouseEvent } from "react";
import { trackKey, type AircraftTrack, type TrackSection } from "@/lib/types";
import { DataGrid, type GridGroup, type RowContext } from "./data-grid/DataGrid";
import { buildTrackColumns, MapThemeContext, SectionKeysContext } from "./aircraft-table/columns";
import type { MapTheme } from "@/lib/colors";
import { EyeIcon } from "./EyeIcon";

export interface SelectEvent {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  /**
   * Keys of every row the table shows, in display order: the range a shift-click spans.
   * Set by the table; absent for selections made elsewhere (the map).
   */
  order?: readonly string[];
}

interface Props {
  tracks: AircraftTrack[];
  /** The map's theme: the altitude column uses the same colour scale as the map. */
  mapTheme?: MapTheme;
  historyTracks?: AircraftTrack[];
  dbHistoryTracks?: AircraftTrack[];
  importedTracks?: AircraftTrack[];
  /** OpenSky gap-filling aircraft, keyed `osky:<HEX>`. Shown, never recorded. */
  openSkyTracks?: AircraftTrack[];
  selectedHexIdents?: Set<string>;
  lastSelectedHexIdent?: string | null;
  onSelectTrack?: (hex: string, event: SelectEvent) => void;
  onRemoveTrack?: (hexIdent: string) => void;
  onToggleMapVisibility?: (hexIdent: string, section: TrackSection) => void;
  hiddenSections?: Map<TrackSection, Set<string>>;
  onToggleGroupVisibility?: (section: TrackSection, hexIdents: string[]) => void;
  liveSectionKey?: TrackSection;
  /** Opens a track's context menu (right-click on its row), at client coordinates. */
  onTrackContextMenu?: (key: string, x: number, y: number) => void;
  /** OpenSky traces drawn for rows: a violet eye on each row that owns one. */
  openSkyTraces?: {
    /** The trace a row owns (opensky.ts openSkyTraceOwners), or null. */
    ownerOf: (section: TrackSection, rowKey: string) => string | null;
    hidden: Set<string>;
    onToggle: (traceKey: string) => void;
  };
}

const EMPTY: AircraftTrack[] = [];

/** Per-section look: header colours, selected row background, dimming when not selected. */
const SECTION_STYLE: Record<string, { label: string; header: string; selected: string; dim: string }> = {
  live: { label: "text-green-500", header: "bg-slate-800/80", selected: "bg-blue-900/40 hover:bg-blue-900/50", dim: "" },
  history: { label: "text-slate-500", header: "bg-slate-800/80", selected: "bg-blue-900/40 hover:bg-blue-900/50", dim: " opacity-40" },
  dbHistory: { label: "text-cyan-500", header: "bg-cyan-900/20", selected: "bg-cyan-900/40 hover:bg-cyan-900/50", dim: " opacity-60" },
  imported: { label: "text-indigo-400", header: "bg-indigo-900/30", selected: "bg-indigo-900/40 hover:bg-indigo-900/50", dim: " opacity-60" },
  opensky: { label: "text-violet-400", header: "bg-violet-900/20", selected: "bg-violet-900/40 hover:bg-violet-900/50", dim: " opacity-60" },
};

const ROW_TEST_PREFIX: Partial<Record<string, string>> = {
  history: "hist-",
  dbHistory: "dbhist-",
  imported: "imported-",
  opensky: "opensky-",
};

/** A row changes when its track does: tracks are mutated in place, so compare these. */
const trackVersion = (t: AircraftTrack) => `${t.last_seen}|${t.message_count}|${t.callsign ?? ""}`;

export function AircraftTable({
  tracks,
  historyTracks = EMPTY,
  dbHistoryTracks = EMPTY,
  importedTracks = EMPTY,
  openSkyTracks = EMPTY,
  selectedHexIdents,
  lastSelectedHexIdent,
  onSelectTrack,
  onRemoveTrack,
  onToggleMapVisibility,
  hiddenSections,
  onToggleGroupVisibility,
  liveSectionKey,
  openSkyTraces,
  onTrackContextMenu,
  mapTheme = "dark",
}: Props) {
  const sectionKey = liveSectionKey ?? "live";

  const groups = useMemo<GridGroup<AircraftTrack>[]>(() => {
    const group = (id: TrackSection, label: string, style: string, rows: AircraftTrack[], testId: string) => ({
      id,
      label,
      rows,
      testId,
      labelClassName: SECTION_STYLE[style].label,
      headerClassName: SECTION_STYLE[style].header,
    });
    return [
      group(sectionKey, "Live", "live", tracks, "live-section-header"),
      group("history", "History", "history", historyTracks, "history-section-header"),
      group("dbHistory", "DB History", "dbHistory", dbHistoryTracks, "dbhistory-section-header"),
      group("imported", "Imported", "imported", importedTracks, "imported-section-header"),
      group("opensky", "OpenSky", "opensky", openSkyTracks, "opensky-section-header"),
    ];
  }, [sectionKey, tracks, historyTracks, dbHistoryTracks, importedTracks, openSkyTracks]);

  // The eye on a multi-selected row toggles the selected rows of its section. Its keys go
  // through context so the columns, and with them every row, survive a data refresh.
  const sectionKeys = useMemo(
    () => (section: TrackSection) => groups.find(g => g.id === section)?.rows.map(trackKey) ?? [],
    [groups],
  );

  const columns = useMemo(
    () => buildTrackColumns({ selectedHexIdents, hiddenSections, onToggleMapVisibility, onRemoveTrack, openSkyTraces }),
    [selectedHexIdents, hiddenSections, onToggleMapVisibility, onRemoveTrack, openSkyTraces],
  );

  const rowClassName = (_t: AircraftTrack, { groupId, key, selected }: RowContext) => {
    const style = groupId === sectionKey ? SECTION_STYLE.live : SECTION_STYLE[groupId];
    const hidden = hiddenSections?.get(groupId as TrackSection)?.has(key) ?? false;
    const base = selected ? style.selected : `hover:bg-slate-800/50${hidden ? " opacity-40" : style.dim}`;
    return `${base}${onSelectTrack ? " cursor-pointer" : ""}`;
  };

  const handleRowClick = (key: string, e: MouseEvent | KeyboardEvent, order: readonly string[]) =>
    onSelectTrack?.(key, { shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, order });

  const handleContextMenu = onTrackContextMenu
    ? (key: string, e: MouseEvent) => onTrackContextMenu(key, e.clientX, e.clientY)
    : undefined;

  const renderGroupExtra = onToggleGroupVisibility
    ? (g: GridGroup<AircraftTrack>, keys: readonly string[]) => {
        const section = g.id as TrackSection;
        const hiddenSet = hiddenSections?.get(section);
        const allHidden = keys.length > 0 && hiddenSet != null && keys.every(h => hiddenSet.has(h));
        return (
          <button
            onClick={e => {
              e.stopPropagation();
              onToggleGroupVisibility(section, [...keys]);
            }}
            data-testid={`group-visibility-${section}`}
            className={`mr-1.5 transition text-xs leading-none ${allHidden ? "text-slate-600 hover:text-slate-300" : "text-slate-400 hover:text-slate-200"}`}
            title={allHidden ? `Show ${section} group on map` : `Hide ${section} group from map`}
          >
            <EyeIcon open={!allHidden} />
          </button>
        );
      }
    : undefined;

  return (
    <MapThemeContext.Provider value={mapTheme}>
    <SectionKeysContext.Provider value={sectionKeys}>
      <DataGrid<AircraftTrack>
        columns={columns}
        groups={groups}
        getRowKey={trackKey}
        getRowVersion={trackVersion}
        rowTestId={({ groupId, key }) => `row-${groupId === sectionKey ? "" : (ROW_TEST_PREFIX[groupId] ?? "")}${key}`}
        rowClassName={rowClassName}
        selectedKeys={selectedHexIdents}
        scrollToKey={lastSelectedHexIdent}
        onRowClick={handleRowClick}
        onRowContextMenu={handleContextMenu}
        renderGroupExtra={renderGroupExtra}
        storageKey="adsb-track-table"
        defaultSort={{ id: "callsign", desc: false }}
        emptyMessage="No aircraft tracked"
      />
    </SectionKeysContext.Provider>
    </MapThemeContext.Provider>
  );
}
