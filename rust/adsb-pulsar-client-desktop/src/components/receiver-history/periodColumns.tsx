/**
 * Columns of a receiver's location history (a DataGrid over LocationPeriod rows).
 * The period being corrected shows inputs in its position cells.
 * Design: docs/DESIGN.md → Track Table (DataGrid).
 */
import type { GridColumn } from "@/components/data-grid/DataGrid";
import type { LocationPeriod } from "@/lib/types";

/** The correction in progress: which period (by its start), and the typed values. */
export interface PeriodEdit {
  validFromMs: number;
  lat: string;
  lon: string;
  alt: string;
  setLat: (v: string) => void;
  setLon: (v: string) => void;
  setAlt: (v: string) => void;
}

interface Options {
  edit: PeriodEdit | null;
  busy: boolean;
  onCorrect: (p: LocationPeriod) => void;
  onRemove: (p: LocationPeriod) => void;
  onSave: () => void;
  onCancel: () => void;
}

const formatWhen = (ms: number) => new Date(ms).toLocaleString();

const input = "w-full rounded bg-slate-800 border border-slate-700 px-1 py-0.5 text-xs text-slate-200";

export function buildPeriodColumns({ edit, busy, onCorrect, onRemove, onSave, onCancel }: Options): GridColumn<LocationPeriod>[] {
  const editing = (p: LocationPeriod) => edit !== null && edit.validFromMs === p.valid_from_ms;
  return [
    {
      id: "from",
      header: "From",
      value: p => p.valid_from_ms,
      cell: p => formatWhen(p.valid_from_ms),
      size: 150,
    },
    {
      id: "until",
      header: "Until",
      // The open period is the latest, not a missing value.
      value: p => p.valid_to_ms ?? Number.MAX_SAFE_INTEGER,
      cell: p => (p.valid_to_ms == null ? "current" : formatWhen(p.valid_to_ms)),
      size: 150,
    },
    {
      id: "lat",
      header: "Latitude",
      value: p => p.position.latitude,
      cell: p =>
        editing(p) ? (
          <input aria-label="Corrected latitude" className={input} value={edit!.lat} onChange={e => edit!.setLat(e.target.value)} />
        ) : (
          p.position.latitude.toFixed(6)
        ),
      size: 90,
      filter: "range",
      cellClassName: "text-right tabular-nums",
    },
    {
      id: "lon",
      header: "Longitude",
      value: p => p.position.longitude,
      cell: p =>
        editing(p) ? (
          <input aria-label="Corrected longitude" className={input} value={edit!.lon} onChange={e => edit!.setLon(e.target.value)} />
        ) : (
          p.position.longitude.toFixed(6)
        ),
      size: 90,
      filter: "range",
      cellClassName: "text-right tabular-nums",
    },
    {
      id: "alt",
      header: "Alt",
      title: "Antenna altitude, ft",
      value: p => p.position.altitude_ft,
      cell: p =>
        editing(p) ? (
          <input aria-label="Corrected altitude" className={input} value={edit!.alt} onChange={e => edit!.setAlt(e.target.value)} />
        ) : p.position.altitude_ft != null ? (
          `${p.position.altitude_ft} ft`
        ) : (
          "–"
        ),
      size: 60,
      filter: "range",
      cellClassName: "text-right tabular-nums",
    },
    {
      id: "source",
      header: "Source",
      title: "Where the period came from, and its note",
      value: p => (p.note ? `${p.origin} · ${p.note}` : p.origin),
      cell: p => (
        <span className="text-slate-400 font-sans" title={p.note ?? undefined}>
          {p.origin}
          {p.note ? ` · ${p.note}` : ""}
        </span>
      ),
      size: 120,
      filter: "text",
      searchable: true,
    },
    {
      id: "actions",
      header: "",
      size: 150,
      fixed: true,
      cellClassName: "text-right whitespace-nowrap font-sans",
      cell: p =>
        editing(p) ? (
          <>
            <button type="button" className="text-sky-400 mr-2" disabled={busy} onClick={onSave}>
              Save correction
            </button>
            <button type="button" className="text-slate-400" onClick={onCancel}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" className="text-sky-400 mr-2" disabled={busy} onClick={() => onCorrect(p)}>
              Correct
            </button>
            <button type="button" className="text-rose-400" disabled={busy} onClick={() => onRemove(p)}>
              Remove
            </button>
          </>
        ),
    },
  ];
}
