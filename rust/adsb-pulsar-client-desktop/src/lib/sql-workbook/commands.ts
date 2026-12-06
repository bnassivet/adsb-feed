/**
 * Typed wrappers for the SQL workbook commands (src-tauri/src/commands.rs,
 * "SQL workbook"). Tauri maps these camelCase argument names onto the Rust
 * snake_case parameters.
 */
import { invoke } from "@tauri-apps/api/core";
import type {
  SavedSqlQuery,
  SchemaColumn,
  SqlExecution,
  SqlExportFormat,
  SqlHistoryEntry,
  SqlJobInfo,
  SqlSessionInfo,
  UpsertSavedSqlQuery,
} from "@/lib/types";

/** Event: every job state change, as a `SqlJobInfo`. */
export const SQL_JOB_EVENT = "adsb:sql-job";
/** Event: every session is gone (database released, swapped, mode changed). */
export const SQL_SESSIONS_RESET_EVENT = "adsb:sql-sessions-reset";

export interface SqlRunOptions {
  /** Remote sessions only. Default: server. */
  execution?: SqlExecution;
  /** Preview size. Default: 10,000 rows. */
  maxRows?: number;
  /** Default: 5 minutes; 0 runs without a timeout. */
  timeoutMs?: number;
}

/** The options that were given, so unset ones keep the engine's default. */
function given(options: SqlRunOptions): Record<string, unknown> {
  return Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined));
}

export function sqlOpenSession(title: string): Promise<SqlSessionInfo> {
  return invoke("sql_open_session", { title });
}

export function sqlCloseSession(sessionId: string): Promise<void> {
  return invoke("sql_close_session", { sessionId });
}

export function sqlListSessions(): Promise<SqlSessionInfo[]> {
  return invoke("sql_list_sessions");
}

/** Queues one statement; rejects with the guard's message if it is refused. */
export function sqlSubmit(sessionId: string, sql: string, options: SqlRunOptions = {}): Promise<SqlJobInfo> {
  return invoke("sql_submit", { sessionId, sql, ...given(options) });
}

export function sqlCancel(jobId: string): Promise<SqlJobInfo | null> {
  return invoke("sql_cancel", { jobId });
}

export function sqlJobs(sessionId: string): Promise<SqlJobInfo[]> {
  return invoke("sql_jobs", { sessionId });
}

/** A finished query's preview, as Arrow IPC stream bytes. */
export function sqlJobResultArrow(jobId: string): Promise<ArrayBuffer> {
  return invoke("sql_job_result_arrow", { jobId });
}

export function sqlExport(
  sessionId: string,
  sql: string,
  format: SqlExportFormat,
  path: string,
  options: Omit<SqlRunOptions, "maxRows"> = {},
): Promise<SqlJobInfo> {
  return invoke("sql_export", { sessionId, sql, format, path, ...given(options) });
}

export function sqlSchema(sessionId: string): Promise<SchemaColumn[]> {
  return invoke("sql_schema", { sessionId });
}

export function sqlHistory(limit?: number): Promise<SqlHistoryEntry[]> {
  return invoke("sql_history", limit === undefined ? {} : { limit });
}

export function sqlHistoryDelete(id: string): Promise<boolean> {
  return invoke("sql_history_delete", { id });
}

export function sqlHistoryClear(): Promise<number> {
  return invoke("sql_history_clear");
}

export function sqlSavedList(): Promise<SavedSqlQuery[]> {
  return invoke("sql_saved_list");
}

export function sqlSavedUpsert(query: UpsertSavedSqlQuery): Promise<SavedSqlQuery> {
  return invoke("sql_saved_upsert", { query });
}

export function sqlSavedDelete(id: string): Promise<void> {
  return invoke("sql_saved_delete", { id });
}
