"use client";
/**
 * Past and saved queries. "Open" puts a query in the current tab's editor;
 * nothing runs until Run.
 */
import { useState } from "react";
import type { SqlLibrary } from "@/hooks/useSqlLibrary";
import type { SqlHistoryEntry } from "@/lib/types";
import { formatElapsed } from "./SqlJobBar";

interface Props {
  library: SqlLibrary;
  view: "history" | "saved";
  /** The current tab's text, for "Save as". */
  currentSql: string;
  onOpen: (sql: string) => void;
}

const STATE_CLASS: Record<string, string> = {
  succeeded: "text-emerald-400",
  failed: "text-red-400",
  cancelled: "text-amber-400",
  timed_out: "text-amber-400",
};

function when(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "short", timeStyle: "medium" });
}

function summary(entry: SqlHistoryEntry): string {
  const parts = [entry.state.replace("_", " ")];
  if (entry.row_count !== null) parts.push(`${entry.row_count.toLocaleString("en-US")} rows`);
  if (entry.exec_ms !== null) parts.push(formatElapsed(entry.exec_ms));
  if (entry.kind === "export") parts.push("export");
  if (entry.execution === "local") parts.push("local");
  return parts.join(" · ");
}

export function SqlLibraryList({ library, view, currentSql, onOpen }: Props) {
  const [name, setName] = useState("");

  if (view === "history") {
    return (
      <div className="flex flex-col min-h-0 text-xs" data-testid="sql-history">
        <div className="flex items-center justify-between px-2 py-1 border-b border-slate-800">
          <span className="text-slate-500">{library.history.length} recent</span>
          <button
            onClick={() => void library.clearHistory()}
            disabled={library.history.length === 0}
            className="text-slate-400 hover:text-red-300 disabled:opacity-40"
          >
            Clear
          </button>
        </div>
        {library.error && <div className="px-2 py-1 text-red-300">{library.error}</div>}
        <ul className="overflow-y-auto min-h-0">
          {library.history.map((entry) => (
            <li key={entry.id} className="group px-2 py-1.5 border-b border-slate-800 hover:bg-slate-800/60">
              <div className="flex items-center gap-2">
                <span className={STATE_CLASS[entry.state] ?? "text-slate-400"}>{summary(entry)}</span>
                <span className="text-slate-600 ml-auto">
                  {entry.session_title} · {when(entry.submitted_at_ms)}
                </span>
              </div>
              <div className="flex items-start gap-2 mt-0.5">
                <code className="flex-1 font-mono text-slate-300 whitespace-pre-wrap break-words line-clamp-3">
                  {entry.sql}
                </code>
                <button
                  onClick={() => onOpen(entry.sql)}
                  title="Put it in the editor"
                  className="text-cyan-400 hover:text-cyan-200"
                >
                  Open
                </button>
                <button
                  onClick={() => void library.deleteHistory(entry.id)}
                  aria-label={`Delete history entry ${entry.id}`}
                  className="text-slate-500 hover:text-red-300 opacity-0 group-hover:opacity-100"
                >
                  ×
                </button>
              </div>
              {entry.error && <div className="text-red-400/80 truncate mt-0.5">{entry.error}</div>}
            </li>
          ))}
          {library.history.length === 0 && <li className="px-2 py-3 text-slate-500">Nothing run yet.</li>}
        </ul>
      </div>
    );
  }

  const save = async () => {
    await library.saveQuery({ name: name.trim(), sql: currentSql });
    setName("");
  };

  return (
    <div className="flex flex-col min-h-0 text-xs" data-testid="sql-saved">
      <form
        className="flex items-center gap-1 px-2 py-1.5 border-b border-slate-800"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Name for the current tab's query"
          aria-label="Saved query name"
          className="flex-1 bg-slate-800 border border-slate-600 rounded px-1.5 py-0.5 text-slate-200"
        />
        <button
          type="submit"
          disabled={!name.trim() || !currentSql.trim()}
          className="px-2 py-0.5 rounded bg-cyan-800 text-cyan-100 hover:bg-cyan-700 disabled:opacity-40"
        >
          Save
        </button>
      </form>
      {library.error && <div className="px-2 py-1 text-red-300">{library.error}</div>}
      <ul className="overflow-y-auto min-h-0">
        {library.saved.map((query) => (
          <li key={query.id} className="group px-2 py-1.5 border-b border-slate-800 hover:bg-slate-800/60">
            <div className="flex items-center gap-2">
              <span className="text-cyan-200 font-semibold">{query.name}</span>
              <span className="text-slate-600 ml-auto">{when(query.updated_at_ms)}</span>
              <button onClick={() => onOpen(query.sql)} className="text-cyan-400 hover:text-cyan-200">
                Open
              </button>
              <button
                onClick={() => void library.deleteSaved(query.id)}
                aria-label={`Delete saved query ${query.name}`}
                className="text-slate-500 hover:text-red-300 opacity-0 group-hover:opacity-100"
              >
                ×
              </button>
            </div>
            <code className="block font-mono text-slate-400 whitespace-pre-wrap break-words line-clamp-2 mt-0.5">
              {query.sql}
            </code>
          </li>
        ))}
        {library.saved.length === 0 && <li className="px-2 py-3 text-slate-500">No saved queries.</li>}
      </ul>
    </div>
  );
}
