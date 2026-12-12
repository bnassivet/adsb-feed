"use client";
import { useState } from "react";
import { queryAisTracksHistory, queryAisVesselsHistory } from "@/lib/commands";
import { addAisTracks, filterAisTracks, groupAisTracks, type AisTrack } from "@/lib/ais-analysis";
import { shipCategoryLabel, shipColor } from "@/lib/ais";
import { formatDuration } from "@/lib/format";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import { AisMessagesHistory } from "./AisMessagesHistory";

export const AIS_RANGES = [
  { label: "15 min", ms: 15 * 60_000 },
  { label: "1 h", ms: 3_600_000 },
  { label: "6 h", ms: 6 * 3_600_000 },
  { label: "24 h", ms: 24 * 3_600_000 },
] as const;

interface Props {
  tracks: readonly AisTrack[];
  onTracksChange: (tracks: AisTrack[]) => void;
  selectedMmsi: number | null;
  onSelect: (mmsi: number | null) => void;
  /** Injected for tests; the end of the window to load. */
  now?: () => number;
}

/** Name, call sign or MMSI. An all-digit query of 9 digits loads only that vessel. */
function mmsiOf(query: string): number | null {
  const q = query.trim();
  return /^\d{9}$/.test(q) ? Number(q) : null;
}

/**
 * The Analysis AIS tab: load recorded ship tracks for a time window, keep the
 * ones of interest, draw them on the map. Loading adds to what is shown; a
 * vessel loaded again is replaced.
 */
export function AisAnalysisContent({ tracks, onTracksChange, selectedMmsi, onSelect, now = Date.now }: Props) {
  const [rangeMs, setRangeMs] = useState<number>(AIS_RANGES[1].ms);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastLoad, setLastLoad] = useState<string | null>(null);
  const [view, setView] = useLocalStorage<"tracks" | "messages">("adsb-analysis-ais-view", "tracks");

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      const end = now();
      const start = end - rangeMs;
      const [rows, vessels] = await Promise.all([
        queryAisTracksHistory(start, end, mmsiOf(query)),
        queryAisVesselsHistory(start, end),
      ]);
      const loaded = filterAisTracks(groupAisTracks(rows, vessels), query);
      onTracksChange(addAisTracks(tracks, loaded));
      setLastLoad(`${loaded.length} vessel(s), ${rows.length} report(s)`);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = (mmsi: number) => {
    onTracksChange(tracks.filter((t) => t.mmsi !== mmsi));
    if (mmsi === selectedMmsi) onSelect(null);
  };

  return (
    <div className="flex h-full flex-col gap-2 p-2 text-xs text-slate-300" data-testid="ais-analysis">
      <div role="tablist" aria-label="Analysis AIS views" className="flex gap-1">
        {(["tracks", "messages"] as const).map((v) => (
          <button
            key={v}
            role="tab"
            aria-selected={view === v}
            onClick={() => setView(v)}
            className={`rounded px-2 py-0.5 text-[11px] ${view === v ? "bg-slate-700 text-slate-100" : "text-slate-400 hover:bg-slate-800"}`}
          >
            {v === "tracks" ? "Tracks" : "Messages"}
          </button>
        ))}
      </div>
      {view === "messages" ? (
        <>
          <label className="flex items-center gap-1">
            Last
            <select
              aria-label="AIS messages time window"
              value={rangeMs}
              onChange={(e) => setRangeMs(Number(e.target.value))}
              className="w-24 rounded bg-slate-800 border border-slate-700 px-1 py-0.5"
            >
              {AIS_RANGES.map((r) => (
                <option key={r.ms} value={r.ms}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          <div className="min-h-0 flex-1">
            <AisMessagesHistory rangeMs={rangeMs} now={now} />
          </div>
        </>
      ) : (
      <>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1">
          Last
          <select
            aria-label="AIS time window"
            value={rangeMs}
            onChange={(e) => setRangeMs(Number(e.target.value))}
            className="rounded bg-slate-800 border border-slate-700 px-1 py-0.5"
          >
            {AIS_RANGES.map((r) => (
              <option key={r.ms} value={r.ms}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <input
          aria-label="Vessel name, call sign or MMSI"
          placeholder="Name, call sign or MMSI (optional)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !busy) void load();
          }}
          className="w-56 rounded bg-slate-800 border border-slate-700 px-1.5 py-0.5"
        />
        <button
          onClick={() => void load()}
          disabled={busy}
          className="rounded bg-teal-700 px-2 py-0.5 font-medium text-white hover:bg-teal-600 disabled:opacity-50"
        >
          {busy ? "Loading…" : "Load"}
        </button>
        {lastLoad && <span className="text-slate-500">Loaded {lastLoad}</span>}
      </div>
      {error && <p className="text-amber-400 break-words">{error}</p>}
      {tracks.length === 0 ? (
        <p className="text-slate-500">No ship tracks loaded. Pick a window and press Load.</p>
      ) : (
        <ul className="min-h-0 flex-1 overflow-y-auto divide-y divide-slate-800">
          {tracks.map((t) => (
            <li
              key={t.mmsi}
              data-testid="ais-track-row"
              className={`flex items-center gap-2 px-1 py-1 cursor-pointer ${t.mmsi === selectedMmsi ? "bg-slate-800" : "hover:bg-slate-800/50"}`}
              onClick={() => onSelect(t.mmsi === selectedMmsi ? null : t.mmsi)}
            >
              <span className="h-2 w-2 rounded-full" style={{ background: shipColor(t.shipType) }} />
              <span className="w-40 truncate font-medium">{t.name ?? `MMSI ${t.mmsi}`}</span>
              <span className="w-24 text-slate-500 tabular-nums">{t.mmsi}</span>
              <span className="w-28 text-slate-400">{shipCategoryLabel(t.shipType)} · {t.vesselClass}</span>
              <span className="w-20 tabular-nums text-slate-400">{t.path.length} reports</span>
              <span className="w-24 tabular-nums text-slate-400">{formatDuration(t.lastMs - t.firstMs)}</span>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  remove(t.mmsi);
                }}
                aria-label={`Remove ${t.name ?? t.mmsi}`}
                className="ml-auto px-1 text-slate-500 hover:text-red-400"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      </>
      )}
    </div>
  );
}
