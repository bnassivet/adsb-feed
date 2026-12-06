"use client";
/**
 * The bar under the editor: Run / Stop, the latest job's state and timing
 * (counted live while it waits or runs), its rows, a "preview cut" badge,
 * Export, and in a remote session the Server / Local switch.
 */
import { useEffect, useState } from "react";
import { formatBytes } from "@/lib/format";
import type { SqlExecution, SqlExportFormat, SqlJobInfo, SqlJobState } from "@/lib/types";

interface Props {
  /** The tab's latest job. */
  job: SqlJobInfo | null;
  sessionReady: boolean;
  remote: boolean;
  execution: SqlExecution;
  onExecutionChange: (execution: SqlExecution) => void;
  onRun: () => void;
  onStop: (jobId: string) => void;
  /** A finished query to export is shown. */
  canExport: boolean;
  onExport: (format: SqlExportFormat) => void;
  /** The guard refused the last statement. */
  submitError?: string | null;
}

const STATE_LABEL: Record<SqlJobState, string> = {
  queued: "Queued",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
  timed_out: "Timed out",
};

const STATE_CLASS: Record<SqlJobState, string> = {
  queued: "text-slate-300 border-slate-600",
  running: "text-cyan-200 border-cyan-600 animate-pulse",
  succeeded: "text-emerald-300 border-emerald-700",
  failed: "text-red-300 border-red-700",
  cancelled: "text-amber-300 border-amber-700",
  timed_out: "text-amber-300 border-amber-700",
};

const EXPORT_FORMATS: Array<{ value: SqlExportFormat; label: string }> = [
  { value: "csv", label: "CSV" },
  { value: "parquet", label: "Parquet" },
  { value: "arrow", label: "Arrow" },
  { value: "avro", label: "Avro" },
];

export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${(total % 60).toString().padStart(2, "0")}`;
}

function pending(job: SqlJobInfo | null): boolean {
  return job !== null && (job.state === "queued" || job.state === "running");
}

/** The time a reader cares about: waited so far, running so far, or the run. */
function timing(job: SqlJobInfo, now: number): string | null {
  if (job.state === "queued") return `waiting ${formatElapsed(Math.max(0, now - job.submitted_at_ms))}`;
  if (job.state === "running" && job.started_at_ms !== null) {
    return formatElapsed(Math.max(0, now - job.started_at_ms));
  }
  if (job.exec_ms === null) return null;
  const waited = job.queue_ms ? ` (queued ${formatElapsed(job.queue_ms)})` : "";
  return `${formatElapsed(job.exec_ms)}${waited}`;
}

export function SqlJobBar({
  job,
  sessionReady,
  remote,
  execution,
  onExecutionChange,
  onRun,
  onStop,
  canExport,
  onExport,
  submitError,
}: Props) {
  const live = pending(job);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [live]);

  const error = submitError ?? (job?.state === "failed" || job?.state === "timed_out" ? job.error : null);
  const exportKind = job?.kind.kind === "export" ? job.kind : null;

  return (
    <div className="flex flex-col gap-1 px-2 py-1.5 border-y border-slate-700 bg-slate-900/80 text-xs">
      <div className="flex items-center gap-2 flex-wrap">
        <button
          onClick={onRun}
          disabled={!sessionReady}
          title="Run the selection, or the statement under the cursor (Cmd/Ctrl+Enter)"
          className="px-2.5 py-1 rounded bg-cyan-700 text-white hover:bg-cyan-600 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          ▶ Run
        </button>
        {live && job && (
          <button
            onClick={() => onStop(job.job_id)}
            className="px-2.5 py-1 rounded bg-red-800/70 text-red-100 hover:bg-red-700"
          >
            ■ Stop
          </button>
        )}

        {remote && (
          <div className="flex rounded border border-slate-600 overflow-hidden" role="group" aria-label="Where it runs">
            {(["server", "local"] as const).map((value) => (
              <button
                key={value}
                onClick={() => onExecutionChange(value)}
                aria-pressed={execution === value}
                title={
                  value === "server"
                    ? "Run on the recorder: only the result travels"
                    : "Pull the rows here and compute on this computer (one remote table per query)"
                }
                className={`px-2 py-0.5 ${execution === value ? "bg-slate-600 text-white" : "text-slate-400 hover:bg-slate-700"}`}
              >
                {value === "server" ? "Server" : "Local"}
              </button>
            ))}
          </div>
        )}

        {job && (
          <>
            <span data-testid="sql-job-state" className={`px-1.5 py-0.5 rounded border ${STATE_CLASS[job.state]}`}>
              {STATE_LABEL[job.state]}
            </span>
            {timing(job, now) && (
              <span data-testid="sql-job-time" className="text-slate-300 tabular-nums">
                {timing(job, now)}
              </span>
            )}
            {job.row_count !== null && (
              <span data-testid="sql-job-rows" className="text-slate-300 tabular-nums">
                {job.row_count.toLocaleString("en-US")} rows
              </span>
            )}
            {job.truncated && (
              <span
                data-testid="sql-job-truncated"
                title="The preview keeps the first rows only; Export writes them all"
                className="px-1.5 py-0.5 rounded bg-amber-900/40 text-amber-200 border border-amber-700/50"
              >
                first {(job.row_count ?? 0).toLocaleString("en-US")} only
              </span>
            )}
          </>
        )}

        <label className="ml-auto flex items-center gap-1 text-slate-400">
          <span className="sr-only">Export result</span>
          <select
            aria-label="Export result"
            disabled={!canExport}
            value=""
            onChange={(e) => {
              if (e.target.value) onExport(e.target.value as SqlExportFormat);
            }}
            className="bg-slate-800 border border-slate-600 rounded px-1 py-0.5 text-slate-200 disabled:opacity-40"
          >
            <option value="">Export…</option>
            {EXPORT_FORMATS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {exportKind && job?.state === "succeeded" && (
        <div data-testid="sql-job-export" className="text-emerald-300 truncate" title={exportKind.path}>
          Wrote {job.output_bytes !== null ? formatBytes(job.output_bytes) : "the file"} to {exportKind.path}
        </div>
      )}
      {error && (
        <div data-testid="sql-job-error" className="text-red-300 whitespace-pre-wrap break-words max-h-24 overflow-y-auto">
          {error}
        </div>
      )}
    </div>
  );
}
