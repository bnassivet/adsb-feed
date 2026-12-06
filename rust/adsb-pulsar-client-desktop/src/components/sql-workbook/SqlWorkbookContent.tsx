"use client";
/**
 * The SQL panel's body: tabs (one session each), notices, the editor, the
 * job bar, and below it the result, the tab's recent jobs, the history and
 * the saved queries. State lives in `useSqlWorkbook` / `useSqlLibrary`,
 * held by the page so sessions outlive a closed panel.
 *
 * `stacked` puts the editor over the result (a tall panel); `side` puts it
 * beside the result (a wide, short panel, as when docked by the table).
 */
import { useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import type { SqlWorkbook } from "@/hooks/useSqlWorkbook";
import type { SqlLibrary } from "@/hooks/useSqlLibrary";
import { completionSchema } from "@/lib/sql-workbook/completion";
import type { SqlExportFormat, SqlJobInfo } from "@/lib/types";
import { SqlEditor, type SqlEditorHandle } from "./SqlEditor";
import { SqlJobBar, formatElapsed } from "./SqlJobBar";
import { SqlResultGrid } from "./SqlResultGrid";
import { SqlLibraryList } from "./SqlLibraryList";

interface Props {
  workbook: SqlWorkbook;
  library: SqlLibrary;
  layout?: "stacked" | "side";
}

type Pane = "result" | "jobs" | "history" | "saved";

const EXTENSION: Record<SqlExportFormat, string> = { csv: "csv", parquet: "parquet", arrow: "arrow", avro: "avro" };
const FILTER_NAME: Record<SqlExportFormat, string> = {
  csv: "CSV",
  parquet: "Parquet",
  arrow: "Arrow IPC file",
  avro: "Avro",
};

export function SqlWorkbookContent({ workbook, library, layout = "stacked" }: Props) {
  const side = layout === "side";
  const tab = workbook.tabs.find((t) => t.id === workbook.activeTabId) ?? workbook.tabs[0];
  const runtime = workbook.runtime(tab.id);
  const editor = useRef<SqlEditorHandle>(null);
  const [pane, setPane] = useState<Pane>("result");
  /** The job whose result is shown, per tab; the latest query when unset. */
  const [shownJob, setShownJob] = useState<Record<string, string | null>>({});
  const [renaming, setRenaming] = useState<string | null>(null);

  const session = runtime.session;
  const ready = session.status === "open";
  const remote = session.status === "open" && session.remote;
  const latest = runtime.jobs.at(-1) ?? null;
  const latestQuery = [...runtime.jobs].reverse().find((j) => j.kind.kind === "query") ?? null;
  const shown = runtime.jobs.find((j) => j.job_id === shownJob[tab.id]) ?? latestQuery;
  const shownResult = shown ? workbook.result(shown.job_id) : undefined;
  const schema = useMemo(() => completionSchema(runtime.schema), [runtime.schema]);

  const run = async (sql: string | undefined) => {
    if (!sql) return;
    setShownJob((prev) => ({ ...prev, [tab.id]: null }));
    setPane("result");
    await workbook.run(tab.id, sql);
  };

  const exportShown = async (format: SqlExportFormat) => {
    if (!shown) return;
    const path = await save({
      defaultPath: `${tab.title.replace(/[^\w-]+/g, "_")}.${EXTENSION[format]}`,
      filters: [{ name: FILTER_NAME[format], extensions: [EXTENSION[format]] }],
    });
    if (path) await workbook.exportResult(tab.id, shown, format, path);
  };

  return (
    <div className="flex flex-col h-full min-h-0 text-slate-200" data-testid="sql-workbook" data-layout={layout}>
      {/* Tabs */}
      <div className="flex items-center gap-0.5 px-1 pt-1 border-b border-slate-700 bg-slate-900 flex-shrink-0 overflow-x-auto">
        {workbook.tabs.map((t) => {
          const active = t.id === tab.id;
          return (
            <div
              key={t.id}
              className={`group flex items-center gap-1 px-2 py-1 rounded-t text-xs cursor-pointer ${active ? "bg-slate-800 text-cyan-200" : "text-slate-400 hover:bg-slate-800/60"}`}
              onClick={() => workbook.setActiveTabId(t.id)}
              onDoubleClick={() => setRenaming(t.id)}
              data-testid={`sql-tab-${t.id}`}
            >
              {renaming === t.id ? (
                <input
                  autoFocus
                  defaultValue={t.title}
                  aria-label="Tab name"
                  className="w-24 bg-slate-900 border border-slate-600 rounded px-1"
                  onBlur={(e) => {
                    if (e.target.value.trim()) workbook.renameTab(t.id, e.target.value.trim());
                    setRenaming(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                    if (e.key === "Escape") setRenaming(null);
                  }}
                />
              ) : (
                <span title="Double-click to rename">{t.title}</span>
              )}
              {workbook.tabs.length > 1 && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    void workbook.closeTab(t.id);
                  }}
                  aria-label={`Close ${t.title}`}
                  className="text-slate-500 hover:text-red-300 opacity-60 group-hover:opacity-100"
                >
                  ×
                </button>
              )}
            </div>
          );
        })}
        <button
          onClick={() => workbook.addTab()}
          disabled={!workbook.canAddTab}
          aria-label="New tab"
          title={workbook.canAddTab ? "New tab (its own session)" : "Four tabs at most"}
          className="px-2 py-1 text-slate-400 hover:text-cyan-200 disabled:opacity-30"
        >
          +
        </button>
        <span className="ml-auto pr-1 text-[10px] text-slate-500 whitespace-nowrap">
          {session.status === "open" ? (remote ? "on the recorder" : "this computer") : ""}
        </span>
      </div>

      {/* Notices and session state */}
      {runtime.notice && (
        <div
          data-testid="sql-notice"
          className="flex items-start gap-2 px-2 py-1 text-xs bg-amber-900/30 text-amber-200 border-b border-amber-800/40"
        >
          <span className="flex-1">{runtime.notice}</span>
          <button onClick={() => workbook.dismissNotice(tab.id)} aria-label="Dismiss" className="hover:text-white">
            ×
          </button>
        </div>
      )}
      {session.status === "opening" && <div className="px-2 py-1 text-xs text-slate-400">Opening a session…</div>}
      {session.status === "error" && (
        <div className="flex items-center gap-2 px-2 py-1 text-xs bg-red-900/30 text-red-200">
          <span className="flex-1">No session: {session.error}</span>
          <button onClick={() => workbook.retry(tab.id)} className="px-2 py-0.5 rounded bg-red-800/60 hover:bg-red-700">
            Retry
          </button>
        </div>
      )}

      <div className={`flex-1 min-h-0 flex ${side ? "flex-row" : "flex-col"}`}>
        {/* Editor and job bar */}
        <div
          data-testid="sql-editor-pane"
          className={side ? "flex flex-col min-h-0 border-r border-slate-700 w-2/5 min-w-[280px] flex-shrink-0" : "flex flex-col flex-shrink-0"}
        >
          <div className={`${side ? "flex-1 min-h-0" : "h-40 min-h-[6rem] flex-shrink-0"} border-b border-slate-800`}>
            <SqlEditor
              key={tab.id}
              ref={editor}
              initialValue={tab.text}
              onChange={(text) => workbook.setText(tab.id, text)}
              onRun={(statement) => void run(statement?.sql)}
              schema={schema}
            />
          </div>

          <SqlJobBar
            job={latest}
            sessionReady={ready}
            remote={remote}
            execution={tab.execution}
            onExecutionChange={(execution) => workbook.setExecution(tab.id, execution)}
            onRun={() => void run(editor.current?.currentStatement()?.sql)}
            onStop={(jobId) => void workbook.cancel(jobId)}
            canExport={ready && shown?.state === "succeeded"}
            onExport={(format) => void exportShown(format)}
            submitError={runtime.submitError}
          />
        </div>

        {/* Result, jobs, history, saved */}
        <div data-testid="sql-results-pane" className="flex-1 min-w-0 min-h-0 flex flex-col">
          <div className="flex items-center gap-1 px-1 border-b border-slate-800 text-xs flex-shrink-0" role="tablist">
            {(
              [
                ["result", "Result"],
                ["jobs", `Jobs (${runtime.jobs.length})`],
                ["history", "History"],
                ["saved", "Saved"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                role="tab"
                aria-selected={pane === id}
                onClick={() => setPane(id)}
                className={`px-2 py-1 ${pane === id ? "text-cyan-200 border-b-2 border-cyan-500" : "text-slate-400 hover:text-slate-200"}`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex-1 min-h-0 flex flex-col">
            {pane === "result" && <ResultPane job={shown} result={shownResult} />}
            {pane === "jobs" && (
              <ul className="overflow-y-auto min-h-0 text-xs" data-testid="sql-jobs">
                {[...runtime.jobs].reverse().map((job) => (
                  <li
                    key={job.job_id}
                    onClick={() => {
                      setShownJob((prev) => ({ ...prev, [tab.id]: job.job_id }));
                      setPane("result");
                    }}
                    className={`px-2 py-1.5 border-b border-slate-800 cursor-pointer hover:bg-slate-800/60 ${job.job_id === shown?.job_id ? "bg-cyan-900/20" : ""}`}
                  >
                    <div className="flex gap-2 text-slate-400">
                      <span>{job.state.replace("_", " ")}</span>
                      {job.kind.kind === "export" && <span>export {job.kind.format}</span>}
                      {job.exec_ms !== null && <span>{formatElapsed(job.exec_ms)}</span>}
                      {job.row_count !== null && <span>{job.row_count.toLocaleString("en-US")} rows</span>}
                    </div>
                    <code className="block font-mono text-slate-300 truncate">{job.sql}</code>
                  </li>
                ))}
                {runtime.jobs.length === 0 && <li className="px-2 py-3 text-slate-500">No job in this tab yet.</li>}
              </ul>
            )}
            {(pane === "history" || pane === "saved") && (
              <SqlLibraryList
                library={library}
                view={pane}
                currentSql={tab.text}
                onOpen={(sql) => editor.current?.replaceText(sql)}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function ResultPane({
  job,
  result,
}: {
  job: SqlJobInfo | null;
  result: ReturnType<SqlWorkbook["result"]>;
}) {
  if (!job) {
    return (
      <div className="p-3 text-xs text-slate-500">
        Write a query and press <kbd className="px-1 border border-slate-600 rounded">⌘/Ctrl</kbd>+
        <kbd className="px-1 border border-slate-600 rounded">Enter</kbd>.
      </div>
    );
  }
  if (job.state === "queued" || job.state === "running") {
    return <div className="p-3 text-xs text-slate-400">Waiting for the result…</div>;
  }
  if (job.state !== "succeeded") return <div className="p-3 text-xs text-slate-500">No result.</div>;
  if (!result) return <div className="p-3 text-xs text-slate-400">Loading the result…</div>;
  if ("error" in result) return <div className="p-3 text-xs text-red-300">Could not read the result: {result.error}</div>;
  return (
    <div className="flex-1 min-h-0 flex flex-col" data-testid="sql-result">
      <SqlResultGrid result={result} />
    </div>
  );
}
