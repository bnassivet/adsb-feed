"use client";
import { useMemo } from "react";
import { DataGrid, type GridColumn, type GridGroup } from "../data-grid/DataGrid";
import { timeAgo } from "@/lib/format";
import {
  navStatusLabel,
  shipCategoryLabel,
  shipColor,
  vesselHeading,
  type Vessel,
} from "@/lib/ais";

interface Props {
  vessels: readonly Vessel[];
  selectedMmsi: number | null;
  onSelect: (mmsi: number | null) => void;
  /** The clock "last seen" is measured against (the page's tick). */
  nowMs: number;
}

const ROW_HEIGHT = 26;
const vesselKey = (v: Vessel) => String(v.mmsi);
// Rows are replaced, never mutated: the last message's time is the version.
const vesselVersion = (v: Vessel) => `${v.last_seen_ms}:${v.message_count}`;
const num = (n: number | null, digits = 1) => (n == null ? "—" : n.toFixed(digits));

export function buildVesselColumns(nowMs: number): GridColumn<Vessel>[] {
  return [
    { id: "mmsi", header: "MMSI", value: (v) => v.mmsi, cell: (v) => v.mmsi, size: 90, searchable: true },
    {
      id: "name",
      header: "Name",
      value: (v) => v.name ?? "",
      cell: (v) => (
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-2 w-2 rounded-full" style={{ background: shipColor(v.ship_type) }} />
          {v.name ?? <span className="text-slate-500">—</span>}
        </span>
      ),
      size: 150,
      searchable: true,
    },
    {
      id: "class",
      header: "Class",
      value: (v) => v.class ?? "",
      cell: (v) => v.class ?? "—",
      size: 50,
      filter: "select",
      filterOptions: [
        { value: "A", label: "A" },
        { value: "B", label: "B" },
        { value: "SAR", label: "SAR aircraft" },
      ],
    },
    { id: "type", header: "Type", value: (v) => shipCategoryLabel(v.ship_type), cell: (v) => shipCategoryLabel(v.ship_type), size: 100 },
    { id: "status", header: "Status", value: (v) => navStatusLabel(v.nav_status), cell: (v) => navStatusLabel(v.nav_status), size: 140 },
    { id: "sog", header: "SOG kn", title: "Speed over ground", value: (v) => v.sog_kn ?? -1, cell: (v) => num(v.sog_kn), size: 60 },
    {
      id: "heading",
      header: "Hdg/COG",
      title: "True heading, else course over ground",
      value: (v) => vesselHeading(v) ?? -1,
      cell: (v) => {
        const h = vesselHeading(v);
        return h == null ? "—" : `${Math.round(h)}°`;
      },
      size: 70,
    },
    {
      id: "altitude",
      header: "Alt m",
      title: "SAR aircraft only: altitude above sea level",
      value: (v) => v.altitude_m ?? -1,
      cell: (v) => (v.altitude_m == null ? "—" : v.altitude_m),
      size: 55,
    },
    { id: "destination", header: "Destination", value: (v) => v.destination ?? "", cell: (v) => v.destination ?? "—", size: 110, searchable: true },
    { id: "callsign", header: "Call sign", value: (v) => v.callsign ?? "", cell: (v) => v.callsign ?? "—", size: 80, searchable: true, defaultHidden: true },
    { id: "receiver", header: "Receiver", value: (v) => v.receiver ?? "", cell: (v) => v.receiver ?? "—", size: 90, defaultHidden: true },
    { id: "messages", header: "Msgs", value: (v) => v.message_count, cell: (v) => v.message_count, size: 55 },
    { id: "seen", header: "Last seen", value: (v) => v.last_seen_ms, cell: (v) => timeAgo(v.last_seen_ms, nowMs), size: 80 },
  ];
}

/** The Live AIS tab: every ship heard, one row each. A click selects (again: deselects). */
export function VesselTable({ vessels, selectedMmsi, onSelect, nowMs }: Props) {
  const columns = useMemo(() => buildVesselColumns(nowMs), [nowMs]);
  const groups = useMemo<GridGroup<Vessel>[]>(() => [{ id: "ships", label: "Ships", rows: vessels }], [vessels]);
  const selected = useMemo(() => new Set(selectedMmsi == null ? [] : [String(selectedMmsi)]), [selectedMmsi]);
  return (
    <div className="h-full" data-testid="vessel-table">
      <DataGrid<Vessel>
        columns={columns}
        groups={groups}
        getRowKey={vesselKey}
        getRowVersion={vesselVersion}
        selectedKeys={selected}
        scrollToKey={selectedMmsi == null ? null : String(selectedMmsi)}
        onRowClick={(key) => onSelect(String(selectedMmsi) === key ? null : Number(key))}
        showGroupHeaders={false}
        rowHeight={ROW_HEIGHT}
        rowTestId={() => "vessel-row"}
        storageKey="adsb-ais-vessels"
        defaultSort={{ id: "name", desc: false }}
        emptyMessage="No ships heard. AIS arrives over MQTT from ais-connector (make up-ais)."
      />
    </div>
  );
}
