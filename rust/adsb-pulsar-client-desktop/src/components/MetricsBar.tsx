"use client";
import type { MetricsWithRates } from "@/hooks/useMetrics";
import type { ShareStatus, StorageAvailability } from "@/lib/types";
import { formatBytes } from "@/lib/format";
import { creditLevel, type OpenSkyStatus } from "@/lib/opensky";
import { rateWindowMs } from "@/lib/opensky-rate";
import type { OpenSkyMessageRate } from "@/hooks/useOpenSky";
import type { RateSample } from "@/lib/rate-history";
import { RateHistoryPopover } from "./RateHistoryPopover";

interface Props {
  metrics: MetricsWithRates;
  recordPositions?: boolean;
  recordRaw?: boolean;
  onToggleRecordPositions?: () => void;
  onToggleRecordRaw?: () => void;
  storageStatus?: StorageAvailability;
  onReleaseStorage?: () => void;
  onReclaimStorage?: () => void;
  onSwapDatabase?: () => void;
  isSwapping?: boolean;
  onExportDatabase?: () => void;
  isExporting?: boolean;
  onImportDatabase?: () => void;
  isImporting?: boolean;
  shareStatus?: ShareStatus;
  onStartSharing?: () => void;
  onStopSharing?: () => void;
  /** The OpenSky service's status: its 24 h credit count. Absent hides it. */
  openSky?: OpenSkyStatus | null;
  /** Distinct OpenSky reports received. Shown only beside a reporting service. */
  openSkyRate?: OpenSkyMessageRate | null;
  /** Session rate history (`useRateHistory`). Present, hovering the rates opens their chart. */
  rateHistory?: RateSample[];
}

const CREDIT_CLASS = { ok: "text-slate-200", warn: "text-amber-400", high: "text-red-400" };

/** The OpenSky credit counter: last 24 h against the daily allowance. */
function OpenSkyCredits({ status }: { status: OpenSkyStatus }) {
  const c = status.credits;
  const level = creditLevel(c.states_used_24h, c.daily_limit, status.state === "rate_limited");
  const lines = [
    `/states: ${c.states_used_24h} of ${c.daily_limit} in the last 24 h`,
    `/tracks: ${c.tracks_used_24h} (track backfills)`,
  ];
  if (c.states_remaining != null) lines.push(`OpenSky's own count: ${c.states_remaining} left`);
  if (status.interval_seconds) lines.push(`Polling every ${Math.round(status.interval_seconds)} s`);
  if (status.state === "rate_limited" && status.rate_limited_until_ms) {
    lines.push(`Rate limited until ${new Date(status.rate_limited_until_ms).toLocaleTimeString()}`);
  }
  return (
    <span data-testid="opensky-credits" title={lines.join("\n")}>
      <span className="text-slate-500">OpenSky:</span>{" "}
      <span data-testid="opensky-credits-value" className={`font-mono ${CREDIT_CLASS[level]}`}>
        {c.states_used_24h.toLocaleString("en-US")} / {c.daily_limit.toLocaleString("en-US")}
      </span>{" "}
      <span className="text-slate-500">(24h)</span>
      {/* OpenSky's own count, from the X-Rate-Limit-Remaining of its last
          reply: the whole account, so it can be lower than limit − used. */}
      {c.states_remaining != null && (
        <span
          data-testid="opensky-credits-remaining"
          title={`OpenSky's X-Rate-Limit-Remaining from its last /states reply${
            c.tracks_remaining != null ? `\n/tracks: ${c.tracks_remaining.toLocaleString("en-US")} left` : ""
          }`}
        >
          {" "}
          <span className="text-slate-500">·</span>{" "}
          <span className="font-mono text-violet-300">{c.states_remaining.toLocaleString("en-US")}</span>{" "}
          <span className="text-slate-500">left</span>
        </span>
      )}
    </span>
  );
}

export function MetricsBar({
  metrics, recordPositions, recordRaw, onToggleRecordPositions, onToggleRecordRaw,
  storageStatus, onReleaseStorage, onReclaimStorage, onSwapDatabase, isSwapping, onExportDatabase, isExporting,
  onImportDatabase, isImporting,
  shareStatus, onStartSharing, onStopSharing, openSky, openSkyRate, rateHistory,
}: Props) {
  const rates = (
    <>
      <span title="Every line received from the source, including heartbeats and non-MSG lines">
        <span className="text-slate-500">hits/s:</span>{" "}
        <span className="text-slate-200 font-mono">
          {metrics.hits_per_sec.toFixed(1)}
        </span>
      </span>
      <span title="MSG messages used to update aircraft information">
        <span className="text-slate-500">msgs/s:</span>{" "}
        <span className="text-slate-200 font-mono">
          {metrics.throughput_msg_per_sec.toFixed(1)}
        </span>
      </span>
      <span title="Messages carrying a position (latitude/longitude)">
        <span className="text-slate-500">pos/s:</span>{" "}
        <span className="text-slate-200 font-mono">
          {metrics.pos_per_sec.toFixed(1)}
        </span>
      </span>
      {openSky && openSkyRate && (
        <span
          data-testid="opensky-msg-rate"
          title={`OpenSky reports per second, averaged over ${Math.round(rateWindowMs(openSky.interval_seconds) / 1000)} s\n${openSkyRate.total.toLocaleString("en-US")} distinct reports since start (a poll repeating a report counts once)`}
        >
          <span className="text-slate-500">osky/s:</span>{" "}
          <span className="text-violet-300 font-mono">{openSkyRate.perSec.toFixed(2)}</span>
        </span>
      )}
    </>
  );
  return (
    <div className="flex items-center gap-6 px-4 py-2 bg-slate-900 border-t border-slate-700 text-xs text-slate-400">
      {rateHistory ? (
        <RateHistoryPopover samples={rateHistory} dbAvailable={storageStatus === "available"}>
          {rates}
        </RateHistoryPopover>
      ) : (
        rates
      )}
      <span>
        <span className="text-slate-500">sent:</span>{" "}
        <span className="text-slate-200 font-mono">
          {metrics.messages_sent.toLocaleString()}
        </span>
      </span>
      <span>
        <span className="text-slate-500">recv:</span>{" "}
        <span className="text-slate-200 font-mono">
          {formatBytes(metrics.bytes_received)}
        </span>
      </span>
      <span>
        <span className="text-slate-500">errors:</span>{" "}
        <span
          className={`font-mono ${metrics.errors > 0 ? "text-red-400" : "text-slate-200"}`}
        >
          {metrics.errors}
        </span>
      </span>
      <span>
        <span className="text-slate-500">queue:</span>{" "}
        <span
          className={`font-mono ${metrics.retry_queue_size > 0 ? "text-yellow-400" : "text-slate-200"}`}
        >
          {metrics.retry_queue_size}
        </span>
      </span>
      {metrics.reconnection_attempts > 1 && (
        <span>
          <span className="text-slate-500">reconnects:</span>{" "}
          <span className="font-mono text-amber-400">
            {metrics.reconnection_attempts}
          </span>
        </span>
      )}
      <span>
        <span className="text-slate-500">uptime:</span>{" "}
        <span className="text-slate-200 font-mono">
          {formatUptime(metrics.elapsed_secs)}
        </span>
      </span>
      {openSky && <OpenSkyCredits status={openSky} />}
      {recordPositions !== undefined && (
        <button
          onClick={onToggleRecordPositions}
          className="flex items-center gap-1 hover:text-slate-200 transition cursor-pointer"
          title={recordPositions ? "Recording positions — click to pause" : "Positions recording paused — click to resume"}
        >
          <span className={`inline-block w-2 h-2 rounded-full ${recordPositions ? "bg-green-500" : "bg-slate-600"}`} />
          <span className={`font-mono ${recordPositions ? "text-green-400" : "text-slate-600"}`}>
            REC Pos
          </span>
        </button>
      )}
      {recordRaw !== undefined && (
        <button
          onClick={onToggleRecordRaw}
          className="flex items-center gap-1 hover:text-slate-200 transition cursor-pointer"
          title={recordRaw ? "Recording raw messages — click to pause" : "Raw recording paused — click to resume"}
        >
          <span className={`inline-block w-2 h-2 rounded-full ${recordRaw ? "bg-green-500" : "bg-slate-600"}`} />
          <span className={`font-mono ${recordRaw ? "text-green-400" : "text-slate-600"}`}>
            REC Raw
          </span>
        </button>
      )}
      {storageStatus === "available" && (
        <button
          onClick={onReleaseStorage}
          className="flex items-center gap-1 hover:text-slate-200 transition cursor-pointer"
          title="Release DB connection — allows external tools to access the database file"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <path d="M11.5 1a3.5 3.5 0 0 0-3.5 3.5V7h-5a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1H9V4.5a2.5 2.5 0 0 1 5 0v1a.5.5 0 0 0 1 0v-1A3.5 3.5 0 0 0 11.5 1z" />
          </svg>
          <span className="font-mono text-slate-400">DB</span>
        </button>
      )}
      {storageStatus === "released" && (
        <button
          onClick={onReclaimStorage}
          className="flex items-center gap-1 hover:text-amber-200 transition cursor-pointer"
          title="Reclaim DB connection — reopen the database for recording and queries"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" className="text-amber-400">
            <path d="M8 1a2 2 0 0 1 2 2v4H6V3a2 2 0 0 1 2-2zm3 6V3a3 3 0 0 0-6 0v4a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2z" />
          </svg>
          <span className="font-mono text-amber-400">DB Released</span>
        </button>
      )}
      {storageStatus === "available" && shareStatus?.state !== "active" && (
        <button
          onClick={onStartSharing}
          className="flex items-center gap-1 hover:text-slate-200 transition cursor-pointer"
          title={
            shareStatus?.state === "unavailable"
              ? `Sharing unavailable: ${shareStatus.reason}`
              : "Share the DB over Quack so other DuckDB clients can ATTACH to it"
          }
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <path d="M11 3a2 2 0 1 1 .7 1.52L6.9 6.9a2 2 0 0 1 0 2.2l4.8 2.38a2 2 0 1 1-.45.9L6.46 9.99a2 2 0 1 1 0-3.98l4.79-2.39A2 2 0 0 1 11 3z" />
          </svg>
          <span
            className={`font-mono ${shareStatus?.state === "unavailable" ? "text-slate-600" : "text-slate-400"}`}
          >
            {shareStatus?.state === "unavailable" ? "Share N/A" : "Share DB"}
          </span>
        </button>
      )}
      {shareStatus?.state === "active" && (
        <button
          onClick={onStopSharing}
          className="flex items-center gap-1 hover:text-red-200 transition cursor-pointer"
          title={`Shared at ${shareStatus.listen_uri} (${shareStatus.listen_url}) — click to stop. Anyone with the token has full read/write access.`}
        >
          <span className="inline-block w-2 h-2 rounded-full bg-green-500" />
          <span className="font-mono text-green-400">Shared</span>
        </button>
      )}
      {storageStatus === "available" && (
        <button
          onClick={onSwapDatabase}
          disabled={isSwapping}
          className={`flex items-center gap-1 transition cursor-pointer ${isSwapping ? "text-slate-600 cursor-wait" : "hover:text-slate-200"}`}
          title="Swap database — archive current data as snapshot and start fresh"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <path d="M11.534 7h3.932a.25.25 0 0 1 .192.41l-1.966 2.36a.25.25 0 0 1-.384 0l-1.966-2.36a.25.25 0 0 1 .192-.41zm-11 2h3.932a.25.25 0 0 0 .192-.41L2.692 6.23a.25.25 0 0 0-.384 0L.342 8.59A.25.25 0 0 0 .534 9z" />
            <path fillRule="evenodd" d="M8 3c-1.552 0-2.94.707-3.857 1.818a.5.5 0 1 1-.771-.636A6.002 6.002 0 0 1 13.917 7H12.9A5.002 5.002 0 0 0 8 3zM3.1 9a5.002 5.002 0 0 0 8.757 2.182.5.5 0 1 1 .771.636A6.002 6.002 0 0 1 2.083 9H3.1z" />
          </svg>
          <span className="font-mono">{isSwapping ? "Swapping..." : "Swap DB"}</span>
        </button>
      )}
      {storageStatus === "available" && (
        <button
          onClick={onExportDatabase}
          disabled={isExporting}
          className={`flex items-center gap-1 transition cursor-pointer ${isExporting ? "text-slate-600 cursor-wait" : "hover:text-slate-200"}`}
          title="Export database to file — recording continues during export"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5z" />
            <path d="M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708l3 3z" />
          </svg>
          <span className="font-mono">{isExporting ? "Exporting..." : "Export DB"}</span>
        </button>
      )}
      {storageStatus === "available" && onImportDatabase && (
        <button
          onClick={onImportDatabase}
          disabled={isImporting}
          className={`flex items-center gap-1 transition cursor-pointer ${isImporting ? "text-slate-600 cursor-wait" : "hover:text-slate-200"}`}
          title="Import records from an external database file with deduplication"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5z" />
            <path d="M7.646 1.146a.5.5 0 0 1 .708 0l3 3a.5.5 0 0 1-.708.708L8.5 2.707V11.5a.5.5 0 0 1-1 0V2.707L5.354 4.854a.5.5 0 1 1-.708-.708l3-3z" />
          </svg>
          <span className="font-mono">{isImporting ? "Importing..." : "Import DB"}</span>
        </button>
      )}
    </div>
  );
}

function formatUptime(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  if (h > 0) return `${h}h${m.toString().padStart(2, "0")}m`;
  if (m > 0) return `${m}m${s.toString().padStart(2, "0")}s`;
  return `${s}s`;
}
