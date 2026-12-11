/**
 * Columns of the DB History flight list (a DataGrid over FlightSummary rows).
 * Design: docs/DESIGN.md → Track Table (DataGrid).
 */
import type { FilterOption, GridColumn } from "@/components/data-grid/DataGrid";
import type { DbFlightRow, FlightSource } from "@/lib/db-flight-sources";
import { formatDuration } from "@/lib/format";

interface Options {
  /** Formats epoch ms in the display time zone. */
  formatTime: (ms: number) => string;
  onToggleSelected: (flightId: string) => void;
}

export const SOURCE_LABEL: Record<FlightSource, string> = { receiver: "Receiver", opensky: "OpenSky", mixed: "Mixed" };

const SOURCE_OPTIONS: FilterOption[] = [
  { value: "receiver", label: SOURCE_LABEL.receiver, title: "Recorded by this station's receiver only" },
  { value: "opensky", label: SOURCE_LABEL.opensky, title: "Known only from stored OpenSky states" },
  { value: "mixed", label: SOURCE_LABEL.mixed, title: "Recorded by the receiver, and OpenSky states overlap it" },
];

export const SOURCE_CLASS: Record<FlightSource, string> = {
  receiver: "text-slate-300",
  opensky: "text-amber-300",
  mixed: "text-sky-300",
};

const fmtAlt = (v: number | null) => (v === null ? "—" : v.toLocaleString());

export function buildFlightColumns({ formatTime, onToggleSelected }: Options): GridColumn<DbFlightRow>[] {
  return [
    {
      id: "select",
      header: "",
      title: "Select for → Live / → Analysis",
      size: 28,
      fixed: true,
      cellClassName: "flex items-center",
      cell: (f, ctx) => (
        <input
          type="checkbox"
          checked={ctx.selected}
          // The row's own click loads the trajectory; the checkbox only selects.
          onClick={e => e.stopPropagation()}
          onChange={() => onToggleSelected(f.flight_id)}
          aria-label={`Select ${f.callsign ?? f.hex_ident}`}
          data-testid={`dbhist-check-${f.flight_id}`}
          className="accent-cyan-500"
        />
      ),
    },
    {
      id: "callsign",
      header: "Callsign",
      title: "Callsign, or the hex when none was received",
      value: f => f.callsign ?? f.hex_ident,
      cell: f => <span className="text-cyan-200 font-semibold">{f.callsign ?? f.hex_ident}</span>,
      size: 90,
      filter: "text",
      searchable: true,
    },
    {
      id: "hex",
      header: "Hex",
      value: f => f.hex_ident,
      cell: f => f.hex_ident,
      size: 70,
      filter: "text",
      searchable: true,
      cellClassName: "text-slate-400",
    },
    {
      id: "source",
      header: "Source",
      title: "Receiver, OpenSky, or Mixed: a receiver flight OpenSky also reported",
      value: f => f.source,
      cell: f => (
        <span data-testid="dbhist-source" className={SOURCE_CLASS[f.source]}>
          {SOURCE_LABEL[f.source]}
        </span>
      ),
      size: 64,
      filter: "select",
      filterOptions: SOURCE_OPTIONS,
    },
    {
      id: "first",
      header: "First seen",
      value: f => f.first_seen_ms,
      cell: f => formatTime(f.first_seen_ms),
      size: 110,
      cellClassName: "text-slate-400",
    },
    {
      id: "last",
      header: "Last seen",
      value: f => f.last_seen_ms,
      cell: f => formatTime(f.last_seen_ms),
      size: 110,
      cellClassName: "text-slate-400",
    },
    {
      id: "duration",
      header: "Dur",
      title: "Duration: last seen minus first seen",
      value: f => f.last_seen_ms - f.first_seen_ms,
      cell: f => formatDuration(f.last_seen_ms - f.first_seen_ms),
      size: 60,
      cellClassName: "text-right",
    },
    {
      id: "points",
      header: "Pts",
      title: "Positions recorded by the receiver; OpenSky states for an OpenSky flight",
      value: f => f.position_count,
      cell: f => f.position_count.toLocaleString(),
      size: 50,
      filter: "range",
      cellClassName: "text-right",
    },
    {
      id: "minAlt",
      header: "Min alt",
      title: "Lowest altitude, ft",
      value: f => f.min_altitude,
      cell: f => fmtAlt(f.min_altitude),
      size: 64,
      filter: "range",
      cellClassName: "text-right",
    },
    {
      id: "maxAlt",
      header: "Max alt",
      title: "Highest altitude, ft",
      value: f => f.max_altitude,
      cell: f => fmtAlt(f.max_altitude),
      size: 64,
      filter: "range",
      cellClassName: "text-right",
    },
  ];
}
