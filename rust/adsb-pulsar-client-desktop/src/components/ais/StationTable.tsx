"use client";
import { useMemo } from "react";
import { DataGrid, type GridColumn, type GridGroup } from "../data-grid/DataGrid";
import { timeAgo } from "@/lib/format";
import { aidTypeLabel, epfdLabel, type Station } from "@/lib/ais";

interface Props {
  stations: readonly Station[];
  /** The clock "last seen" is measured against (the page's tick). */
  nowMs: number;
}

const stationKey = (s: Station) => String(s.mmsi);
const stationVersion = (s: Station) => `${s.last_seen_ms}:${s.message_count}`;

function what(s: Station): string {
  return s.kind === "base" ? "Base station" : aidTypeLabel(s.aid_type);
}

function flags(s: Station): string {
  const out: string[] = [];
  if (s.virtual_aid) out.push("virtual");
  if (s.off_position) out.push("off position");
  return out.join(", ");
}

export function buildStationColumns(nowMs: number): GridColumn<Station>[] {
  return [
    { id: "mmsi", header: "MMSI", value: (s) => s.mmsi, cell: (s) => s.mmsi, size: 90, searchable: true },
    {
      id: "name",
      header: "Name",
      value: (s) => s.name ?? "",
      cell: (s) => s.name ?? <span className="text-slate-500">—</span>,
      size: 160,
      searchable: true,
    },
    {
      id: "kind",
      header: "Kind",
      value: (s) => s.kind,
      cell: (s) => (s.kind === "base" ? "Base" : "AtoN"),
      size: 55,
      filter: "select",
      filterOptions: [
        { value: "base", label: "Base station" },
        { value: "aton", label: "Aid to navigation" },
      ],
    },
    { id: "what", header: "What", value: what, cell: what, size: 170, searchable: true },
    {
      id: "flags",
      header: "Flags",
      title: "Virtual: no physical AIS on the mark. Off position: a floating aid away from its charted place.",
      value: flags,
      cell: (s) => <span className={s.off_position ? "text-red-400" : "text-slate-400"}>{flags(s) || "—"}</span>,
      size: 120,
    },
    { id: "fix", header: "Fix", value: (s) => epfdLabel(s.epfd), cell: (s) => epfdLabel(s.epfd), size: 80, defaultHidden: true },
    { id: "receiver", header: "Receiver", value: (s) => s.receiver ?? "", cell: (s) => s.receiver ?? "—", size: 90, defaultHidden: true },
    { id: "messages", header: "Msgs", value: (s) => s.message_count, cell: (s) => s.message_count, size: 55 },
    { id: "seen", header: "Last seen", value: (s) => s.last_seen_ms, cell: (s) => timeAgo(s.last_seen_ms, nowMs), size: 80 },
  ];
}

/** Base stations (type 4) and aids to navigation (type 21) heard, one row each. */
export function StationTable({ stations, nowMs }: Props) {
  const columns = useMemo(() => buildStationColumns(nowMs), [nowMs]);
  const groups = useMemo<GridGroup<Station>[]>(() => [{ id: "stations", label: "Stations", rows: stations }], [stations]);
  return (
    <div className="h-full" data-testid="station-table">
      <DataGrid<Station>
        columns={columns}
        groups={groups}
        getRowKey={stationKey}
        getRowVersion={stationVersion}
        showGroupHeaders={false}
        rowHeight={26}
        rowTestId={() => "station-row"}
        storageKey="adsb-ais-stations"
        defaultSort={{ id: "mmsi", desc: false }}
        emptyMessage="No base station or aid to navigation heard yet."
      />
    </div>
  );
}
