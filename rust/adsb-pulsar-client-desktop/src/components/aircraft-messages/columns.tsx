/**
 * Columns of the details panel's Messages table (a DataGrid over SbsMessageRow).
 * They depend on the display zone only, never on the rows (DataGrid memoizes rows
 * against them). Design: docs/DESIGN.md → Aircraft Details → Messages.
 */
import type { FilterOption, GridColumn } from "@/components/data-grid/DataGrid";
import { formatMessageTime, type MessageSource, type SbsMessageRow } from "@/lib/aircraft-messages";
import { MESSAGE_TYPES, messageTypeKey } from "@/lib/db-history-analytics";

const TYPE_INFO = new Map(MESSAGE_TYPES.map((t) => [t.key, t]));

/** The Type value of an OpenSky row, which has no SBS-1 type. */
const OPENSKY_TYPE = "OpenSky";

/**
 * A row's Type value: "MSG3", or {@link OPENSKY_TYPE}. Strings for every row, because
 * the grid compares two values as numbers unless both are strings, and a number beside
 * "OpenSky" would sort as NaN. "MSG1".."MSG8" sort in order, and "OpenSky" after them.
 */
function typeValue(r: SbsMessageRow): string | null {
  if (r.source === "opensky") return OPENSKY_TYPE;
  return r.transmissionType === null ? null : `MSG${r.transmissionType}`;
}

/** The Type filter's choices: MSG1 to MSG8, named as in the DB History charts, then OpenSky. */
const TYPE_OPTIONS: FilterOption[] = [
  ...MESSAGE_TYPES.filter((t) => t.key !== "other").map((t) => ({
    value: `MSG${t.key.slice(1)}`,
    label: t.label,
    title: t.description,
  })),
  { value: OPENSKY_TYPE, label: OPENSKY_TYPE, title: "OpenSky state vectors, which have no SBS-1 type" },
];

const SOURCE_LABEL: Record<MessageSource, string> = { receiver: "Receiver", opensky: "OpenSky" };
const SOURCE_OPTIONS: FilterOption[] = [
  { value: "receiver", label: SOURCE_LABEL.receiver, title: "SBS-1 lines from this station's receiver" },
  { value: "opensky", label: SOURCE_LABEL.opensky, title: "State vectors polled from OpenSky" },
];

const dash = <span className="text-slate-600">—</span>;

function numberCell(v: number | null, digits?: number) {
  if (v === null) return dash;
  return digits === undefined ? v.toLocaleString("en-US") : v.toFixed(digits);
}

function flagCell(v: boolean | null) {
  if (v === null) return dash;
  return v ? "yes" : "no";
}

export function buildMessageColumns(tzName: string | undefined): GridColumn<SbsMessageRow>[] {
  return [
    {
      id: "time",
      header: "Time",
      value: (r) => r.timeMs,
      cell: (r) => <span className="font-mono">{formatMessageTime(r.timeMs, tzName)}</span>,
      size: 92,
    },
    {
      id: "source",
      header: "Source",
      value: (r) => r.source,
      cell: (r) => (
        <span className={r.source === "opensky" ? "text-amber-300" : "text-slate-300"}>{SOURCE_LABEL[r.source]}</span>
      ),
      size: 64,
      filter: "select",
      filterOptions: SOURCE_OPTIONS,
    },
    {
      id: "type",
      header: "Type",
      title: "SBS-1 transmission type; OpenSky for OpenSky state vectors",
      value: typeValue,
      cell: (r) => {
        if (r.source === "opensky") {
          return (
            <span title="OpenSky state vector: no SBS-1 type" className="text-amber-300/80">
              {OPENSKY_TYPE}
            </span>
          );
        }
        const info = TYPE_INFO.get(messageTypeKey(r.transmissionType))!;
        return (
          <span title={info.description} className="flex items-center gap-1">
            <span aria-hidden className="inline-block w-1.5 h-1.5 rounded-full" style={{ background: info.color }} />
            {r.transmissionType === null ? "?" : `MSG${r.transmissionType}`}
          </span>
        );
      },
      size: 56,
      filter: "select",
      filterOptions: TYPE_OPTIONS,
    },
    { id: "alt", header: "Alt", title: "Altitude, ft (pressure)", value: (r) => r.altitude, cell: (r) => numberCell(r.altitude), size: 56, filter: "range" },
    { id: "gs", header: "GS", title: "Ground speed, kt", value: (r) => r.groundSpeed, cell: (r) => numberCell(r.groundSpeed), size: 40, filter: "range" },
    { id: "trk", header: "Trk", title: "Track, degrees", value: (r) => r.track, cell: (r) => numberCell(r.track), size: 40 },
    { id: "lat", header: "Lat", value: (r) => r.lat, cell: (r) => numberCell(r.lat, 5), size: 64 },
    { id: "lon", header: "Lon", value: (r) => r.lon, cell: (r) => numberCell(r.lon, 5), size: 64 },
    { id: "vr", header: "VR", title: "Vertical rate, ft/min", value: (r) => r.verticalRate, cell: (r) => numberCell(r.verticalRate), size: 48, filter: "range" },
    { id: "sqk", header: "Sqk", title: "Squawk", value: (r) => r.squawk, cell: (r) => (r.squawk ? <span className="font-mono">{r.squawk}</span> : dash), size: 40, searchable: true },
    { id: "callsign", header: "Callsign", value: (r) => r.callsign, cell: (r) => r.callsign ?? dash, size: 64, filter: "text", searchable: true },
    { id: "gnd", header: "Gnd", title: "On the ground", value: (r) => (r.onGround === null ? null : r.onGround ? 1 : 0), cell: (r) => flagCell(r.onGround), size: 36 },
    {
      id: "raw",
      header: "Raw",
      title: "The SBS-1 line as received; for OpenSky, the state vector as JSON",
      value: (r) => r.raw,
      cell: (r) => <span className="font-mono">{r.raw}</span>,
      size: 420,
      searchable: true,
      defaultHidden: true,
    },
  ];
}
