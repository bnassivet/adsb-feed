import { describe, it, expect, beforeEach } from "vitest";
import { mockInvokeResponse, clearMockResponses } from "@/test/mocks/tauri";
import {
  sqlCancel,
  sqlCloseSession,
  sqlExport,
  sqlHistory,
  sqlHistoryClear,
  sqlHistoryDelete,
  sqlJobResultArrow,
  sqlJobs,
  sqlListSessions,
  sqlOpenSession,
  sqlSavedDelete,
  sqlSavedList,
  sqlSavedUpsert,
  sqlSchema,
  sqlSubmit,
} from "../commands";

/** Records the arguments each command receives, answering `reply`. */
function capture(command: string, reply: unknown = null): unknown[] {
  const sent: unknown[] = [];
  mockInvokeResponse(command, (args: unknown) => {
    sent.push(args);
    return reply;
  });
  return sent;
}

describe("SQL workbook commands", () => {
  beforeEach(() => clearMockResponses());

  it("names arguments as Tauri expects them (camelCase of the Rust names)", async () => {
    const open = capture("sql_open_session");
    const close = capture("sql_close_session");
    const jobs = capture("sql_jobs", []);
    const cancel = capture("sql_cancel");
    const schema = capture("sql_schema", []);
    await sqlOpenSession("Tab 1");
    await sqlCloseSession("s1");
    await sqlJobs("s1");
    await sqlCancel("j1");
    await sqlSchema("s1");
    expect(open).toEqual([{ title: "Tab 1" }]);
    expect(close).toEqual([{ sessionId: "s1" }]);
    expect(jobs).toEqual([{ sessionId: "s1" }]);
    expect(cancel).toEqual([{ jobId: "j1" }]);
    expect(schema).toEqual([{ sessionId: "s1" }]);
  });

  it("submits with only the options given", async () => {
    const sent = capture("sql_submit");
    await sqlSubmit("s1", "SELECT 1");
    await sqlSubmit("s1", "SELECT 2", { execution: "local", maxRows: 50, timeoutMs: 0 });
    expect(sent).toEqual([
      { sessionId: "s1", sql: "SELECT 1" },
      { sessionId: "s1", sql: "SELECT 2", execution: "local", maxRows: 50, timeoutMs: 0 },
    ]);
  });

  it("exports to a path in a format", async () => {
    const sent = capture("sql_export");
    await sqlExport("s1", "SELECT 1", "parquet", "/tmp/out.parquet", { execution: "server" });
    expect(sent).toEqual([
      { sessionId: "s1", sql: "SELECT 1", format: "parquet", path: "/tmp/out.parquet", execution: "server" },
    ]);
  });

  it("returns a preview's Arrow bytes as they come", async () => {
    const bytes = new ArrayBuffer(8);
    const sent = capture("sql_job_result_arrow", bytes);
    await expect(sqlJobResultArrow("j1")).resolves.toBe(bytes);
    expect(sent).toEqual([{ jobId: "j1" }]);
  });

  it("lists sessions, history and saved queries", async () => {
    mockInvokeResponse("sql_list_sessions", []);
    const history = capture("sql_history", []);
    const deleted = capture("sql_history_delete", true);
    mockInvokeResponse("sql_history_clear", 3);
    mockInvokeResponse("sql_saved_list", []);
    const upsert = capture("sql_saved_upsert", { id: "q1" });
    const savedDelete = capture("sql_saved_delete");
    await expect(sqlListSessions()).resolves.toEqual([]);
    await sqlHistory(50);
    await expect(sqlHistoryDelete("h1")).resolves.toBe(true);
    await expect(sqlHistoryClear()).resolves.toBe(3);
    await expect(sqlSavedList()).resolves.toEqual([]);
    await sqlSavedUpsert({ name: "busy hours", sql: "SELECT 1" });
    await sqlSavedDelete("q1");
    expect(history).toEqual([{ limit: 50 }]);
    expect(deleted).toEqual([{ id: "h1" }]);
    expect(upsert).toEqual([{ query: { name: "busy hours", sql: "SELECT 1" } }]);
    expect(savedDelete).toEqual([{ id: "q1" }]);
  });
});
