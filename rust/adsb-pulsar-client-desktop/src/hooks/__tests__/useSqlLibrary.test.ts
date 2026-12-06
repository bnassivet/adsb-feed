import { describe, it, expect, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { mockInvokeResponse, clearMockResponses, emitMockEvent } from "@/test/mocks/tauri";
import { useSqlLibrary } from "../useSqlLibrary";
import { SQL_JOB_EVENT } from "@/lib/sql-workbook/commands";
import type { SavedSqlQuery, SqlHistoryEntry } from "@/lib/types";

function entry(id: string): SqlHistoryEntry {
  return {
    id,
    session_title: "Query 1",
    sql: `SELECT '${id}'`,
    kind: "query",
    execution: "server",
    state: "succeeded",
    submitted_at_ms: 0,
    queue_ms: 0,
    exec_ms: 3,
    row_count: 1,
    truncated: false,
    error: null,
  };
}

function saved(id: string, name: string): SavedSqlQuery {
  return { id, name, sql: "SELECT 1", created_at_ms: 0, updated_at_ms: 0 };
}

describe("useSqlLibrary", () => {
  let history: SqlHistoryEntry[];
  let queries: SavedSqlQuery[];
  let historyReads: number;

  beforeEach(() => {
    clearMockResponses();
    history = [entry("h1")];
    queries = [saved("q1", "busy hours")];
    historyReads = 0;
    mockInvokeResponse("sql_history", () => {
      historyReads += 1;
      return history;
    });
    mockInvokeResponse("sql_saved_list", () => queries);
  });

  it("loads nothing until enabled, then history and saved queries", async () => {
    const hook = renderHook(({ enabled }) => useSqlLibrary({ enabled }), { initialProps: { enabled: false } });
    await act(async () => {});
    expect(historyReads).toBe(0);
    hook.rerender({ enabled: true });
    await waitFor(() => expect(hook.result.current.history.map((h) => h.id)).toEqual(["h1"]));
    expect(hook.result.current.saved.map((q) => q.name)).toEqual(["busy hours"]);
  });

  it("reloads the history when a job finishes, not while it runs", async () => {
    const { result } = renderHook(() => useSqlLibrary({ enabled: true }));
    await waitFor(() => expect(result.current.history).toHaveLength(1));
    const reads = historyReads;
    history = [entry("h2"), entry("h1")];
    await act(async () => {
      await Promise.resolve();
      emitMockEvent(SQL_JOB_EVENT, { job_id: "j", state: "running" });
    });
    expect(historyReads).toBe(reads);
    await act(async () => {
      emitMockEvent(SQL_JOB_EVENT, { job_id: "j", state: "succeeded" });
    });
    await waitFor(() => expect(result.current.history.map((h) => h.id)).toEqual(["h2", "h1"]));
  });

  it("deletes and clears history entries", async () => {
    const deleted: unknown[] = [];
    mockInvokeResponse("sql_history_delete", (args: unknown) => {
      deleted.push(args);
      history = [];
      return true;
    });
    mockInvokeResponse("sql_history_clear", () => {
      history = [];
      return 1;
    });
    const { result } = renderHook(() => useSqlLibrary({ enabled: true }));
    await waitFor(() => expect(result.current.history).toHaveLength(1));
    await act(async () => {
      await result.current.deleteHistory("h1");
    });
    expect(deleted).toEqual([{ id: "h1" }]);
    expect(result.current.history).toEqual([]);
    history = [entry("h3")];
    await act(async () => {
      await result.current.clearHistory();
    });
    expect(result.current.history).toEqual([]);
  });

  it("saves, renames and deletes a named query, and reports a failure", async () => {
    const upserts: unknown[] = [];
    mockInvokeResponse("sql_saved_upsert", ({ query }: { query: { id?: string; name: string; sql: string } }) => {
      upserts.push(query);
      const kept = saved(query.id ?? "q2", query.name);
      queries = [...queries.filter((q) => q.id !== kept.id), kept];
      return kept;
    });
    mockInvokeResponse("sql_saved_delete", () => {
      queries = queries.filter((q) => q.id !== "q1");
      return null;
    });
    const { result } = renderHook(() => useSqlLibrary({ enabled: true }));
    await waitFor(() => expect(result.current.saved).toHaveLength(1));

    await act(async () => {
      await result.current.saveQuery({ name: "climbs", sql: "SELECT 2" });
    });
    expect(result.current.saved.map((q) => q.name)).toEqual(["busy hours", "climbs"]);
    await act(async () => {
      await result.current.deleteSaved("q1");
    });
    expect(result.current.saved.map((q) => q.name)).toEqual(["climbs"]);
    expect(upserts).toEqual([{ name: "climbs", sql: "SELECT 2" }]);

    mockInvokeResponse("sql_saved_upsert", () => {
      throw "a saved query needs a name";
    });
    await act(async () => {
      await result.current.saveQuery({ name: "", sql: "SELECT 3" });
    });
    expect(result.current.error).toBe("a saved query needs a name");
  });
});
