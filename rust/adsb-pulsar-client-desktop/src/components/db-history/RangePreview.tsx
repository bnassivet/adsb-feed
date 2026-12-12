"use client";
import type { BrowsePhase } from "@/lib/browse-reducer";
import type { RangePreview as Preview } from "@/lib/types";

interface Props {
  /** The Browse step's counts; null while previewing or when it failed. */
  preview: Preview | null;
  error: string | null;
  phase: BrowsePhase;
  formatTime: (ms: number) => string;
  /** Fetch the flight list and analytics for the range. */
  onLoad: () => void;
}

const TILE = "flex-1 min-w-[72px] bg-slate-800/50 rounded px-2 py-1.5";
const LABEL = "text-[10px] text-slate-500 uppercase";
const VALUE = "font-mono font-semibold";

/** One count; "…" while it is not known yet. */
function Tile({ label, value, testId, color = "text-slate-200", title }: {
  label: string;
  value: number | null;
  testId: string;
  color?: string;
  title?: string;
}) {
  return (
    <div className={TILE} data-testid={testId} title={title}>
      <div className={LABEL}>{label}</div>
      <div className={`${VALUE} ${color}`}>{value == null ? "…" : value.toLocaleString()}</div>
    </div>
  );
}

/**
 * The DB History Browse step: what the range holds, counted without computing
 * anything, and the Load button that fetches the flights and analytics.
 * Pure: props in, `onLoad` out.
 */
export function RangePreview({ preview, error, phase, formatTime, onLoad }: Props) {
  const p = preview;
  const hasOpenSky = p != null && (p.opensky_state_count > 0 || p.opensky_track_count > 0);
  const busy = phase === "previewing" || phase === "loading";

  return (
    <div className="px-3 pb-1 flex flex-col gap-1" data-testid="dbhist-preview">
      {error != null ? (
        <p className="text-[10px] text-amber-400" data-testid="dbhist-preview-error">
          Preview unavailable: {error}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap gap-1.5 text-xs">
            <Tile label="Aircraft" value={p?.aircraft_count ?? null} testId="dbhist-preview-aircraft" />
            <Tile label="Flights" value={p?.flight_count ?? null} testId="dbhist-preview-flights" title="Receiver flights overlapping the range: the list Load returns" />
            <Tile label="Positions" value={p?.position_count ?? null} testId="dbhist-preview-positions" />
            <Tile label="Raw msgs" value={p?.raw_message_count ?? null} testId="dbhist-preview-raw" />
            {hasOpenSky && (
              <div className={TILE} data-testid="dbhist-preview-opensky" title="OpenSky state vectors, and flights fetched from /tracks, over the range">
                <div className={LABEL}>OpenSky</div>
                <div className={`${VALUE} text-violet-300`}>
                  {p.opensky_state_count.toLocaleString()}
                  <span className="text-[10px] font-normal text-violet-400"> · {p.opensky_track_count.toLocaleString()} tracks</span>
                </div>
              </div>
            )}
          </div>
          {p != null && (
            <div className="text-[10px] text-slate-500" data-testid="dbhist-preview-span">
              {p.first_ms != null && p.last_ms != null
                ? <>Positions from <span className="text-slate-400">{formatTime(p.first_ms)}</span> to <span className="text-slate-400">{formatTime(p.last_ms)}</span></>
                : "No positions in this range"}
            </div>
          )}
        </>
      )}
      <button
        onClick={onLoad}
        disabled={busy}
        data-testid="dbhist-range-load"
        title="Fetch the flight list and analytics for this range"
        className="px-2 py-0.5 text-xs bg-cyan-700 hover:bg-cyan-600 text-white rounded transition disabled:opacity-50"
      >
        {phase === "loading" ? "Loading…" : phase === "loaded" ? "Reload" : "Load"}
      </button>
    </div>
  );
}
