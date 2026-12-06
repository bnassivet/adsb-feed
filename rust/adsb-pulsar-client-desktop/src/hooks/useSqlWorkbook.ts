"use client";
/**
 * The SQL panel's tabs and their sessions.
 *
 * - Tabs (title, text, Server/Local) are persisted; sessions are not. A
 *   session opens for each tab once the panel has been shown (`enabled`) and
 *   stays open while the app runs, panel closed or not.
 * - Every job state change arrives on `adsb:sql-job`; a succeeded query's
 *   preview is fetched once, as Arrow.
 * - `adsb:sql-sessions-reset` (database released, swapped, mode changed)
 *   drops every session: the tabs reopen with a notice that TEMP tables and
 *   settings are gone. A restored tab that had run something gets the same
 *   notice after a restart.
 *
 * Side effects never run inside a state updater (StrictMode runs those twice),
 * and the event handlers read only refs and `dispatch`: `useTauriEvent` keeps
 * the handler of the first render.
 */
import { useCallback, useEffect, useReducer, useRef } from "react";
import { v7 as uuidv7 } from "uuid";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import {
  SQL_JOB_EVENT,
  SQL_SESSIONS_RESET_EVENT,
  sqlCancel,
  sqlCloseSession,
  sqlListSessions,
  sqlExport,
  sqlJobResultArrow,
  sqlOpenSession,
  sqlSchema,
  sqlSubmit,
} from "@/lib/sql-workbook/commands";
import { decodeResult, type ResultTable } from "@/lib/sql-workbook/result";
import {
  INITIAL_RUNTIME,
  runtimeReducer,
  tabRuntime,
  type TabRuntime,
} from "@/lib/sql-workbook/workbook-state";
import type { SqlExecution, SqlExportFormat, SqlJobInfo } from "@/lib/types";

/** As many as the engine allows (`workbook::MAX_SESSIONS`). */
export const MAX_SQL_TABS = 4;

export interface SqlTab {
  id: string;
  title: string;
  text: string;
  /** Remote sessions only: run on the recorder (pushdown) or here. */
  execution: SqlExecution;
  /** Something ran in it: after a restart its TEMP tables are gone. */
  ranBefore: boolean;
}

const TABS_KEY = "adsb-sql-tabs";
const ACTIVE_KEY = "adsb-sql-active-tab";
const DEFAULT_TABS: SqlTab[] = [
  { id: "query-1", title: "Query 1", text: "", execution: "server", ranBefore: false },
];

export const RESTART_NOTICE =
  "New session: TEMP tables, settings and variables from before the restart are gone.";

export function resetNotice(reason: string): string {
  return `Session reset (${reason}): TEMP tables, settings and variables are gone.`;
}

/** How the backend's SessionLost error begins (WorkbookError::SessionLost). */
const LOST_PREFIX = "the connection to the server was lost";

export function lostNotice(reason: string): string {
  return `The connection to the server was lost (${reason}). A new session was opened: TEMP tables, settings and variables are gone.`;
}

/** Tauri rejects with the command's error string. */
function message(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

function nextTitle(tabs: readonly SqlTab[]): string {
  const used = tabs.map((t) => /^Query (\d+)$/.exec(t.title)?.[1]).filter(Boolean).map(Number);
  return `Query ${Math.max(0, ...used) + 1}`;
}

/**
 * Sessions live in the Rust process, which outlives a reload of the page
 * (Cmd+R, a full dev reload): a new page load finds the previous one's
 * sessions still open, owned by nobody, and after a few reloads hits the
 * four-session cap. So before its first open, a page load closes whatever
 * sessions exist. Once per page load: the promise is kept on the global
 * object, which a reload replaces and Fast Refresh keeps (a module variable
 * would be reset by a hot update, and the sweep would close live sessions).
 */
const SWEEP_KEY = "__adsbSqlSessionSweep";

function sweepOrphanSessions(): Promise<void> {
  const global = globalThis as typeof globalThis & { [SWEEP_KEY]?: Promise<void> };
  global[SWEEP_KEY] ??= sqlListSessions()
    .then((sessions) => Promise.all((sessions ?? []).map((s) => sqlCloseSession(s.session_id).catch(() => {}))))
    .then(
      () => {},
      () => {}, // no storage, say: the open that follows reports it
    );
  return global[SWEEP_KEY];
}

/** For tests: the next page load, as it were. */
export function forgetSessionSweep(): void {
  delete (globalThis as typeof globalThis & { [SWEEP_KEY]?: Promise<void> })[SWEEP_KEY];
}

export function useSqlWorkbook({ enabled }: { enabled: boolean }) {
  const [tabs, setTabs] = useLocalStorage<SqlTab[]>(TABS_KEY, DEFAULT_TABS);
  const [storedActive, setActiveTabId] = useLocalStorage<string>(ACTIVE_KEY, DEFAULT_TABS[0].id);
  const activeTabId = tabs.some((t) => t.id === storedActive) ? storedActive : tabs[0].id;
  const [state, dispatch] = useReducer(runtimeReducer, INITIAL_RUNTIME);

  /** Tabs with an open in progress. */
  const opening = useRef(new Set<string>());
  /** Bumped by a reset: an open from before it is stale. */
  const generation = useRef(0);
  /** Which tab a session belongs to, for events. */
  const sessionTabs = useRef(new Map<string, string>());
  /** Jobs whose preview was asked for. */
  const fetched = useRef(new Set<string>());
  /** Tabs closed while their session was opening. */
  const closed = useRef(new Set<string>());
  /** Restored tabs that ran before: their first session gets a notice. */
  const restored = useRef<Set<string> | null>(null);
  const tabIds = useRef<string[]>([]);

  useEffect(() => {
    tabIds.current = tabs.map((t) => t.id);
  }, [tabs]);

  useEffect(() => {
    if (!enabled) return;
    restored.current ??= new Set(tabs.filter((t) => t.ranBefore).map((t) => t.id));
    for (const tab of tabs) {
      if (tabRuntime(state, tab.id, true).session.status !== "opening") continue;
      if (opening.current.has(tab.id)) continue;
      opening.current.add(tab.id);
      const started = generation.current;
      sweepOrphanSessions()
        .then(() => sqlOpenSession(tab.title))
        .then(
          (info) => {
            if (started !== generation.current) return; // reset meanwhile: the workbook dropped it
            opening.current.delete(tab.id);
            if (closed.current.delete(tab.id)) {
              sqlCloseSession(info.session_id).catch(() => {});
              return;
            }
            sessionTabs.current.set(info.session_id, tab.id);
            dispatch({ type: "opened", tabId: tab.id, session: info });
            if (restored.current?.delete(tab.id)) {
              dispatch({ type: "notice", tabId: tab.id, notice: RESTART_NOTICE });
            }
            sqlSchema(info.session_id).then(
              (schema) => dispatch({ type: "schema", tabId: tab.id, schema }),
              () => {}, // completion only
            );
          },
          (e) => {
            if (started !== generation.current) return;
            opening.current.delete(tab.id);
            closed.current.delete(tab.id);
            dispatch({ type: "openFailed", tabId: tab.id, error: message(e) });
          },
        );
    }
  }, [enabled, tabs, state]);

  /**
   * The tab's remote session is gone (server restarted or unreachable): its
   * backend session is closed and the tab opens a new one. Once per session.
   */
  const loseSession = useCallback((tabId: string, sessionId: string, reason: string) => {
    if (!sessionTabs.current.delete(sessionId)) return;
    sqlCloseSession(sessionId).catch(() => {});
    dispatch({ type: "lost", tabId, notice: lostNotice(reason) });
  }, []);

  useTauriEvent<SqlJobInfo>(SQL_JOB_EVENT, (job) => {
    const tabId = sessionTabs.current.get(job.session_id);
    if (tabId === undefined) return;
    dispatch({ type: "job", tabId, job });
    if (job.session_lost) {
      loseSession(tabId, job.session_id, job.error ?? "no answer");
      return;
    }
    if (job.state !== "succeeded" || job.kind.kind !== "query" || fetched.current.has(job.job_id)) return;
    fetched.current.add(job.job_id);
    sqlJobResultArrow(job.job_id).then(
      (bytes) => dispatch({ type: "result", jobId: job.job_id, result: decodeResult(bytes) }),
      (e) => dispatch({ type: "result", jobId: job.job_id, result: { error: message(e) } }),
    );
  });

  useTauriEvent<{ reason: string }>(SQL_SESSIONS_RESET_EVENT, (payload) => {
    generation.current += 1;
    opening.current.clear();
    sessionTabs.current.clear();
    fetched.current.clear();
    closed.current.clear();
    restored.current?.clear();
    dispatch({ type: "reset", tabIds: tabIds.current, notice: resetNotice(payload?.reason ?? "database closed") });
  });

  const runtime = useCallback((tabId: string): TabRuntime => tabRuntime(state, tabId, enabled), [state, enabled]);

  const result = useCallback(
    (jobId: string): ResultTable | { error: string } | undefined => state.results[jobId],
    [state],
  );

  const updateTab = useCallback(
    (tabId: string, change: Partial<Omit<SqlTab, "id">>) =>
      setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, ...change } : t))),
    [setTabs],
  );

  /** A refused submit: the session is lost, or the statement was refused. */
  const failed = useCallback(
    (tabId: string, sessionId: string, error: string) => {
      // "the connection to the server was lost (<reason>); open a new session"
      if (error.startsWith(LOST_PREFIX)) {
        const reason = error.slice(error.indexOf("(") + 1, error.lastIndexOf(")")) || error;
        loseSession(tabId, sessionId, reason);
      } else {
        dispatch({ type: "submitFailed", tabId, error });
      }
    },
    [loseSession],
  );

  const run = useCallback(
    async (tabId: string, sql: string): Promise<SqlJobInfo | null> => {
      const session = tabRuntime(state, tabId, enabled).session;
      const tab = tabs.find((t) => t.id === tabId);
      if (session.status !== "open" || !tab) return null;
      try {
        const job = await sqlSubmit(session.sessionId, sql, session.remote ? { execution: tab.execution } : {});
        dispatch({ type: "job", tabId, job });
        if (!tab.ranBefore) updateTab(tabId, { ranBefore: true });
        return job;
      } catch (e) {
        failed(tabId, session.sessionId, message(e));
        return null;
      }
    },
    [state, enabled, tabs, updateTab, failed],
  );

  /** Writes every row of `job`'s statement to `path`, as a job of its own. */
  const exportResult = useCallback(
    async (tabId: string, job: SqlJobInfo, format: SqlExportFormat, path: string): Promise<SqlJobInfo | null> => {
      const session = tabRuntime(state, tabId, enabled).session;
      if (session.status !== "open") return null;
      try {
        const exported = await sqlExport(
          session.sessionId,
          job.sql,
          format,
          path,
          session.remote ? { execution: job.execution } : {},
        );
        dispatch({ type: "job", tabId, job: exported });
        return exported;
      } catch (e) {
        failed(tabId, session.sessionId, message(e));
        return null;
      }
    },
    [state, enabled, failed],
  );

  const cancel = useCallback(async (jobId: string) => {
    const job = await sqlCancel(jobId).catch(() => null);
    const tabId = job ? sessionTabs.current.get(job.session_id) : undefined;
    if (job && tabId !== undefined) dispatch({ type: "job", tabId, job });
  }, []);

  const addTab = useCallback((): string | null => {
    if (tabs.length >= MAX_SQL_TABS) return null;
    const tab: SqlTab = { id: uuidv7(), title: nextTitle(tabs), text: "", execution: "server", ranBefore: false };
    setTabs((prev) => (prev.length >= MAX_SQL_TABS ? prev : [...prev, tab]));
    setActiveTabId(tab.id);
    return tab.id;
  }, [tabs, setTabs, setActiveTabId]);

  /** Closes a tab and its session; the last tab stays. */
  const closeTab = useCallback(
    async (tabId: string) => {
      if (tabs.length <= 1) return;
      const session = tabRuntime(state, tabId, enabled).session;
      const at = tabs.findIndex((t) => t.id === tabId);
      setTabs((prev) => prev.filter((t) => t.id !== tabId));
      if (activeTabId === tabId) setActiveTabId(tabs[at === 0 ? 1 : at - 1].id);
      dispatch({ type: "tabClosed", tabId });
      if (opening.current.has(tabId)) closed.current.add(tabId);
      if (session.status === "open") {
        sessionTabs.current.delete(session.sessionId);
        await sqlCloseSession(session.sessionId).catch(() => {});
      }
    },
    [tabs, state, enabled, activeTabId, setTabs, setActiveTabId],
  );

  return {
    tabs,
    activeTabId,
    setActiveTabId,
    canAddTab: tabs.length < MAX_SQL_TABS,
    runtime,
    result,
    addTab,
    closeTab,
    renameTab: useCallback((tabId: string, title: string) => updateTab(tabId, { title }), [updateTab]),
    setText: useCallback((tabId: string, text: string) => updateTab(tabId, { text }), [updateTab]),
    setExecution: useCallback(
      (tabId: string, execution: SqlExecution) => updateTab(tabId, { execution }),
      [updateTab],
    ),
    run,
    exportResult,
    cancel,
    retry: useCallback((tabId: string) => dispatch({ type: "retry", tabId }), []),
    dismissNotice: useCallback((tabId: string) => dispatch({ type: "dismissNotice", tabId }), []),
  };
}

export type SqlWorkbook = ReturnType<typeof useSqlWorkbook>;
