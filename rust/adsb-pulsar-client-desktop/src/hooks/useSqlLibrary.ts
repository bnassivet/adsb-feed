"use client";
/**
 * The SQL panel's history and saved queries, both in the local database
 * (`sql_query_history`, `sql_saved_queries`), in remote mode too.
 *
 * The history is reloaded when a job finishes: the engine writes its row
 * before it emits the event (`WorkbookManager::session_sink`).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import {
  SQL_JOB_EVENT,
  sqlHistory,
  sqlHistoryClear,
  sqlHistoryDelete,
  sqlSavedDelete,
  sqlSavedList,
  sqlSavedUpsert,
} from "@/lib/sql-workbook/commands";
import type { SavedSqlQuery, SqlHistoryEntry, SqlJobInfo, UpsertSavedSqlQuery } from "@/lib/types";

/** Entries the list shows; the database keeps 1,000. */
export const HISTORY_SHOWN = 200;

function message(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
}

export function useSqlLibrary({ enabled }: { enabled: boolean }) {
  const [history, setHistory] = useState<SqlHistoryEntry[]>([]);
  const [saved, setSaved] = useState<SavedSqlQuery[]>([]);
  const [error, setError] = useState<string | null>(null);

  const reloadHistory = useCallback(
    () => sqlHistory(HISTORY_SHOWN).then(setHistory, (e) => setError(message(e))),
    [],
  );
  const reloadSaved = useCallback(() => sqlSavedList().then(setSaved, (e) => setError(message(e))), []);

  useEffect(() => {
    if (!enabled) return;
    void reloadHistory();
    void reloadSaved();
  }, [enabled, reloadHistory, reloadSaved]);

  // Through a ref: useTauriEvent keeps the first render's handler.
  const listening = useRef(enabled);
  useEffect(() => {
    listening.current = enabled;
  }, [enabled]);
  useTauriEvent<SqlJobInfo>(SQL_JOB_EVENT, (job) => {
    if (listening.current && job.state !== "queued" && job.state !== "running") void reloadHistory();
  });

  /** Runs a change, then reloads; a failure is kept in `error`. */
  const change = useCallback(async (action: () => Promise<unknown>, reload: () => Promise<void>) => {
    try {
      await action();
      setError(null);
    } catch (e) {
      setError(message(e));
    }
    await reload();
  }, []);

  return {
    history,
    saved,
    error,
    reload: useCallback(async () => {
      await Promise.all([reloadHistory(), reloadSaved()]);
    }, [reloadHistory, reloadSaved]),
    deleteHistory: useCallback((id: string) => change(() => sqlHistoryDelete(id), reloadHistory), [change, reloadHistory]),
    clearHistory: useCallback(() => change(() => sqlHistoryClear(), reloadHistory), [change, reloadHistory]),
    saveQuery: useCallback(
      (query: UpsertSavedSqlQuery) => change(() => sqlSavedUpsert(query), reloadSaved),
      [change, reloadSaved],
    ),
    deleteSaved: useCallback((id: string) => change(() => sqlSavedDelete(id), reloadSaved), [change, reloadSaved]),
  };
}

export type SqlLibrary = ReturnType<typeof useSqlLibrary>;
