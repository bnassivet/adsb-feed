/**
 * What the SQL panel knows at run time, per tab: its session, its recent jobs
 * and their previews, and the notices it shows. Pure, so `useSqlWorkbook`
 * keeps side effects (commands, fetches) out of its updaters, which StrictMode
 * runs twice.
 *
 * Tabs themselves (title, text, execution) are persisted separately. A tab
 * whose session is "opening" (which a tab with no entry here is, once the
 * workbook is enabled) is one the hook must open.
 */
import type { SchemaColumn, SqlJobInfo, SqlSessionInfo } from "@/lib/types";
import type { ResultTable } from "./result";

/** Finished jobs a tab keeps, as the engine does (`KEPT_FINISHED_JOBS`). */
export const KEPT_FINISHED_JOBS = 5;

export type SessionStatus =
  | { status: "closed" }
  | { status: "opening" }
  | { status: "open"; sessionId: string; remote: boolean }
  | { status: "error"; error: string };

export interface TabRuntime {
  session: SessionStatus;
  /** Oldest first. */
  jobs: SqlJobInfo[];
  /** The last statement the guard refused, until the next job. */
  submitError: string | null;
  schema: SchemaColumn[];
  /** "Session reset", "new session after a restart": shown until dismissed. */
  notice: string | null;
}

export interface RuntimeState {
  tabs: Record<string, TabRuntime>;
  /** Previews, or why one could not be read, by job id. */
  results: Record<string, ResultTable | { error: string }>;
}

export const INITIAL_RUNTIME: RuntimeState = { tabs: {}, results: {} };

export type RuntimeAction =
  | { type: "opened"; tabId: string; session: SqlSessionInfo }
  | { type: "openFailed"; tabId: string; error: string }
  | { type: "retry"; tabId: string }
  | { type: "schema"; tabId: string; schema: SchemaColumn[] }
  | { type: "job"; tabId: string; job: SqlJobInfo }
  | { type: "submitFailed"; tabId: string; error: string }
  | { type: "result"; jobId: string; result: ResultTable | { error: string } }
  | { type: "reset"; tabIds: readonly string[]; notice: string }
  /** One tab's remote session is gone: it reopens; its jobs stay to read. */
  | { type: "lost"; tabId: string; notice: string }
  | { type: "notice"; tabId: string; notice: string }
  | { type: "dismissNotice"; tabId: string }
  | { type: "tabClosed"; tabId: string };

const EMPTY: Omit<TabRuntime, "session"> = { jobs: [], submitError: null, schema: [], notice: null };

/** A tab's runtime; with none yet it is opening (enabled) or closed. */
export function tabRuntime(state: RuntimeState, tabId: string, enabled: boolean): TabRuntime {
  return state.tabs[tabId] ?? { ...EMPTY, session: enabled ? { status: "opening" } : { status: "closed" } };
}

export function runtimeReducer(state: RuntimeState, action: RuntimeAction): RuntimeState {
  switch (action.type) {
    case "opened":
      return withTab(state, action.tabId, (tab) => ({
        ...tab,
        session: { status: "open", sessionId: action.session.session_id, remote: action.session.remote },
      }));
    case "openFailed":
      return withTab(state, action.tabId, (tab) => ({ ...tab, session: { status: "error", error: action.error } }));
    case "retry":
      return withTab(state, action.tabId, (tab) => ({ ...tab, session: { status: "opening" } }));
    case "schema":
      return withTab(state, action.tabId, (tab) => ({ ...tab, schema: action.schema }));
    case "job": {
      const next = withTab(state, action.tabId, (tab) => ({
        ...tab,
        submitError: null,
        jobs: pruneJobs(upsertJob(tab.jobs, action.job)),
      }));
      return dropOrphanResults(next);
    }
    case "submitFailed":
      return withTab(state, action.tabId, (tab) => ({ ...tab, submitError: action.error }));
    case "result": {
      const kept = Object.values(state.tabs).some((tab) => tab.jobs.some((j) => j.job_id === action.jobId));
      if (!kept) return state;
      return { ...state, results: { ...state.results, [action.jobId]: action.result } };
    }
    case "reset": {
      // Every session is gone: the tabs reopen, keeping only the notice.
      const tabs: Record<string, TabRuntime> = {};
      for (const id of action.tabIds) {
        tabs[id] = { ...EMPTY, session: { status: "opening" }, notice: action.notice };
      }
      return { tabs, results: {} };
    }
    case "lost":
      return withTab(state, action.tabId, (tab) => ({
        ...tab,
        session: { status: "opening" },
        submitError: null,
        notice: action.notice,
      }));
    case "notice":
      return withTab(state, action.tabId, (tab) => ({ ...tab, notice: action.notice }));
    case "dismissNotice":
      return withTab(state, action.tabId, (tab) => ({ ...tab, notice: null }));
    case "tabClosed": {
      const tabs = { ...state.tabs };
      delete tabs[action.tabId];
      return dropOrphanResults({ ...state, tabs });
    }
  }
}

function withTab(state: RuntimeState, tabId: string, change: (tab: TabRuntime) => TabRuntime): RuntimeState {
  const current = state.tabs[tabId] ?? { ...EMPTY, session: { status: "opening" } as SessionStatus };
  return { ...state, tabs: { ...state.tabs, [tabId]: change(current) } };
}

/** queued < running < finished: a job only moves forward. */
function progress(job: SqlJobInfo): number {
  return job.state === "queued" ? 0 : job.state === "running" ? 1 : 2;
}

function upsertJob(jobs: SqlJobInfo[], job: SqlJobInfo): SqlJobInfo[] {
  const at = jobs.findIndex((j) => j.job_id === job.job_id);
  if (at < 0) return [...jobs, job];
  // `sql_submit` replies with the queued job, possibly after its events.
  if (progress(job) < progress(jobs[at])) return jobs;
  const next = jobs.slice();
  next[at] = job;
  return next;
}

/** Every pending job, and the latest finished ones. */
function pruneJobs(jobs: SqlJobInfo[]): SqlJobInfo[] {
  const finished = jobs.filter((j) => isTerminal(j));
  if (finished.length <= KEPT_FINISHED_JOBS) return jobs;
  const dropped = new Set(finished.slice(0, finished.length - KEPT_FINISHED_JOBS).map((j) => j.job_id));
  return jobs.filter((j) => !dropped.has(j.job_id));
}

function dropOrphanResults(state: RuntimeState): RuntimeState {
  const kept = new Set(Object.values(state.tabs).flatMap((tab) => tab.jobs.map((j) => j.job_id)));
  const ids = Object.keys(state.results);
  if (ids.every((id) => kept.has(id))) return state;
  const results: RuntimeState["results"] = {};
  for (const id of ids) if (kept.has(id)) results[id] = state.results[id];
  return { ...state, results };
}

export function isTerminal(job: SqlJobInfo): boolean {
  return job.state !== "queued" && job.state !== "running";
}
