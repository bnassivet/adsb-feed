"use client";
import { createContext, useContext } from "react";
import type { AircraftTrack, TrackSection } from "@/lib/types";
import { altitudeToColor, readableOn, type MapTheme } from "@/lib/colors";
import type { GridColumn } from "@/components/data-grid/DataGrid";
import { EyeIcon } from "@/components/EyeIcon";
import { TimeAgo } from "@/components/TimeAgo";

export interface TrackColumnOptions {
  selectedHexIdents?: ReadonlySet<string>;
  hiddenSections?: Map<TrackSection, Set<string>>;
  onToggleMapVisibility?: (key: string, section: TrackSection) => void;
  onRemoveTrack?: (key: string) => void;
  openSkyTraces?: {
    ownerOf: (section: TrackSection, rowKey: string) => string | null;
    hidden: Set<string>;
    onToggle: (traceKey: string) => void;
  };
}

/**
 * Every key in a section, for the eye on a multi-selected row. Read from context, not
 * passed into the columns: the keys change on every data refresh, and columns that
 * changed with them would re-render every row. Only the eye cells consume this.
 */
export const SectionKeysContext = createContext<(section: TrackSection) => readonly string[]>(() => []);

/**
 * The map's theme, for the altitude cell. Context for the same reason as
 * `SectionKeysContext`: columns that changed with it would re-render every row.
 */
export const MapThemeContext = createContext<MapTheme>("dark");

/** The table's background; it stays dark in both map themes. */
const PANEL_BG = "#0f172a";

/**
 * The altitude in the map's colour. The light scale is tuned for a cream map, so
 * here it is lifted to text contrast on the dark panel, hue kept (`readableOn`).
 */
function AltitudeCell({ altitude }: { altitude: number | null }) {
  const theme = useContext(MapThemeContext);
  const scale = altitudeToColor(altitude, theme);
  const color = theme === "light" ? readableOn(scale, PANEL_BG, 4.5) : scale;
  return <span style={{ color }}>{altitude?.toLocaleString() ?? "—"}</span>;
}

interface VisibilityEyeProps {
  track: AircraftTrack;
  rowKey: string;
  section: TrackSection;
  isHidden: boolean;
  selectedHexIdents?: ReadonlySet<string>;
  onToggleMapVisibility: (key: string, section: TrackSection) => void;
}

function VisibilityEye({ track, rowKey, section, isHidden, selectedHexIdents, onToggleMapVisibility }: VisibilityEyeProps) {
  const sectionKeys = useContext(SectionKeysContext);
  return (
    <button
      onClick={e => {
        e.stopPropagation();
        const multi = selectedHexIdents && selectedHexIdents.has(rowKey) && selectedHexIdents.size > 1;
        if (multi) {
          sectionKeys(section)
            .filter(h => selectedHexIdents.has(h))
            .forEach(h => onToggleMapVisibility(h, section));
        } else {
          onToggleMapVisibility(rowKey, section);
        }
      }}
      data-testid={`visibility-${section}-${rowKey}`}
      className={`transition text-xs leading-none ${isHidden ? "text-slate-600 hover:text-slate-300" : "text-slate-400 hover:text-slate-200"}`}
      title={isHidden ? `Show ${track.hex_ident} on map` : `Hide ${track.hex_ident} from map`}
    >
      <EyeIcon open={!isHidden} />
    </button>
  );
}

const isHistorySection = (s: string) => s === "history";
const SECTION_TEXT: Partial<Record<string, { callsign: string; hex: string }>> = {
  dbHistory: { callsign: "text-cyan-300", hex: "text-cyan-400/60" },
  imported: { callsign: "text-indigo-300", hex: "text-indigo-400/60" },
  opensky: { callsign: "text-violet-300", hex: "text-slate-400" },
};

/** The track table's columns. Rebuilt only when what the cells close over changes. */
export function buildTrackColumns(opts: TrackColumnOptions): GridColumn<AircraftTrack>[] {
  const { selectedHexIdents, hiddenSections, onToggleMapVisibility, onRemoveTrack, openSkyTraces } = opts;

  const columns: GridColumn<AircraftTrack>[] = [
    {
      id: "callsign",
      header: "Callsign",
      size: 140,
      minSize: 70,
      value: t => t.callsign,
      filter: "text",
      searchable: true,
      cellClassName: "font-semibold",
      cell: (t, { groupId }) => {
        const isOpenSky = groupId === "opensky";
        const plainSection = groupId !== "history" && groupId !== "dbHistory" && groupId !== "imported" && !isOpenSky;
        return (
          <>
            {(isOpenSky || t.source === "opensky") && (
              <span
                className="inline-block mr-1.5 px-1 py-0.5 text-[9px] font-bold rounded bg-violet-600/30 text-violet-300 leading-none"
                title={isOpenSky ? "From the OpenSky Network: shown, not recorded" : "From the OpenSky Network: its recorded states, not the receiver's"}
              >
                OSKY
              </span>
            )}
            {plainSection && t.hex_ident.startsWith("SIM-") && (
              <span className="inline-block mr-1.5 px-1 py-0.5 text-[9px] font-bold rounded bg-emerald-600/30 text-emerald-400 leading-none">
                SIM
              </span>
            )}
            <span className={SECTION_TEXT[groupId]?.callsign ?? ""}>{t.callsign ?? "—"}</span>
          </>
        );
      },
    },
    {
      id: "hex_ident",
      header: "Hex",
      size: 100,
      value: t => t.hex_ident,
      filter: "text",
      searchable: true,
      cell: (t, { groupId }) => <span className={SECTION_TEXT[groupId]?.hex ?? "text-slate-400"}>{t.hex_ident}</span>,
    },
    {
      id: "altitude",
      header: "Alt (ft)",
      size: 90,
      value: t => t.altitude,
      filter: "range",
      cell: t => <AltitudeCell altitude={t.altitude} />,
    },
    {
      id: "ground_speed",
      header: "Spd (kts)",
      size: 80,
      value: t => t.ground_speed,
      filter: "range",
      cell: t => t.ground_speed?.toFixed(0) ?? "—",
    },
    {
      id: "track",
      header: "Hdg",
      size: 60,
      value: t => t.track,
      filter: "range",
      cell: (t, { groupId }) =>
        isHistorySection(groupId)
          ? <span className="text-slate-500 italic"><TimeAgo ms={t.last_seen} /></span>
          : <>{t.track?.toFixed(0) ?? "—"}{t.track !== null ? "°" : ""}</>,
    },
    {
      id: "vertical_rate",
      header: "V/S",
      size: 60,
      value: t => t.vertical_rate,
      filter: "range",
      cell: (t, { groupId }) => (isHistorySection(groupId) ? "—" : (t.vertical_rate?.toFixed(0) ?? "—")),
    },
    {
      id: "squawk",
      header: "Squawk",
      size: 80,
      value: t => t.squawk,
      filter: "text",
      searchable: true,
      cellClassName: "text-slate-400",
      cell: t => t.squawk ?? "—",
    },
    {
      id: "latitude",
      header: "Lat",
      size: 100,
      value: t => t.latitude,
      filter: "range",
      cellClassName: "text-slate-500",
      cell: t => t.latitude?.toFixed(4) ?? "—",
    },
    {
      id: "longitude",
      header: "Lon",
      size: 100,
      value: t => t.longitude,
      filter: "range",
      cellClassName: "text-slate-500",
      cell: t => t.longitude?.toFixed(4) ?? "—",
    },
    {
      id: "last_seen",
      header: "RxTS",
      title: "Time since the last message",
      size: 110,
      value: t => t.last_seen,
      cellClassName: "text-slate-500",
      cell: t => <TimeAgo ms={t.last_seen} />,
    },
    {
      id: "message_count",
      header: "Msg#",
      size: 80,
      value: t => t.message_count,
      filter: "range",
      cellClassName: "text-slate-400",
      cell: t => t.message_count.toLocaleString(),
    },
  ];

  if (onToggleMapVisibility) {
    columns.push({
      id: "visibility",
      header: "",
      title: "Map visibility",
      size: 44,
      fixed: true,
      cellClassName: "text-center px-1",
      cell: (t, { groupId, key }) => {
        const section = groupId as TrackSection;
        const isHidden = hiddenSections?.get(section)?.has(key) ?? false;
        const traceKey = openSkyTraces?.ownerOf(section, key) ?? null;
        const traceHidden = traceKey !== null && (openSkyTraces?.hidden.has(traceKey) ?? false);
        return (
          <>
            <VisibilityEye
              track={t}
              rowKey={key}
              section={section}
              isHidden={isHidden}
              selectedHexIdents={selectedHexIdents}
              onToggleMapVisibility={onToggleMapVisibility}
            />
            {traceKey && (
              <button
                onClick={e => {
                  e.stopPropagation();
                  openSkyTraces!.onToggle(traceKey);
                }}
                data-testid={`opensky-trace-${section}-${key}`}
                className={`ml-1 transition text-xs leading-none ${traceHidden ? "text-violet-900 hover:text-violet-400" : "text-violet-400 hover:text-violet-200"}`}
                title={traceHidden ? "Show OpenSky trajectory" : "Hide OpenSky trajectory"}
              >
                <EyeIcon open={!traceHidden} />
              </button>
            )}
          </>
        );
      },
    });
  }

  if (onRemoveTrack) {
    columns.push({
      id: "remove",
      header: "",
      size: 28,
      fixed: true,
      cellClassName: "text-center px-1",
      cell: (t, { key }) => (
        <button
          onClick={e => {
            e.stopPropagation();
            onRemoveTrack(key);
          }}
          data-testid={`remove-${key}`}
          className="text-slate-600 hover:text-red-400 transition text-xs leading-none"
          title={`Remove ${t.hex_ident}`}
        >
          ×
        </button>
      ),
    });
  }

  return columns;
}
