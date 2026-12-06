import { describe, it, expect, beforeEach } from "vitest";
import { StrictMode, createElement, type ReactNode } from "react";
import { renderHook, act, waitFor } from "@testing-library/react";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { mockInvokeResponse, clearMockResponses, emitMockEvent } from "@/test/mocks/tauri";
import { MAX_SQL_TABS, useSqlWorkbook, forgetSessionSweep, type SqlTab } from "../useSqlWorkbook";
import { SQL_JOB_EVENT, SQL_SESSIONS_RESET_EVENT } from "@/lib/sql-workbook/commands";
import type { SqlJobInfo, SqlJobState } from "@/lib/types";

interface Backend {
  /** Every session call, in order: "list", "open", "close:<id>". */
  calls: string[];
  opened: string[];
  closed: unknown[];
  submitted: unknown[];
  previews: unknown[];
}

/** A backend whose sessions are s1, s2, ... and whose jobs are queued. */
function backend({ remote = false, leftOver = [] as string[] } = {}): Backend {
  const b: Backend = { calls: [], opened: [], closed: [], submitted: [], previews: [] };
  mockInvokeResponse("sql_list_sessions", () => {
    b.calls.push("list");
    return leftOver.map((id) => ({ session_id: id, title: "old", opened_at_ms: 0, remote }));
  });
  mockInvokeResponse("sql_open_session", ({ title }: { title: string }) => {
    b.calls.push("open");
    b.opened.push(title);
    return { session_id: `s${b.opened.length}`, title, opened_at_ms: 0, remote };
  });
  mockInvokeResponse("sql_close_session", (args: { sessionId: string }) => {
    b.calls.push(`close:${args.sessionId}`);
    b.closed.push(args);
    return null;
  });
  mockInvokeResponse("sql_schema", []);
  mockInvokeResponse("sql_submit", (args: { sessionId: string; sql: string }) => {
    b.submitted.push(args);
    return job(`j${b.submitted.length}`, "queued", args.sessionId);
  });
  mockInvokeResponse("sql_job_result_arrow", (args: unknown) => {
    b.previews.push(args);
    const ipc = tableToIPC(tableFromArrays({ n: Int32Array.from([1, 2]) }), "stream");
    return ipc.buffer.slice(ipc.byteOffset, ipc.byteOffset + ipc.byteLength);
  });
  return b;
}

function job(id: string, state: SqlJobState, session = "s1", kind: SqlJobInfo["kind"] = { kind: "query" }): SqlJobInfo {
  return {
    job_id: id,
    session_id: session,
    kind,
    sql: "SELECT 1",
    state,
    execution: "server",
    submitted_at_ms: 0,
    started_at_ms: null,
    finished_at_ms: null,
    queue_ms: null,
    exec_ms: null,
    row_count: state === "succeeded" ? 2 : null,
    truncated: false,
    columns: [],
    output_bytes: null,
    error: null,
    session_lost: false,
  };
}

const strict = ({ children }: { children: ReactNode }) => createElement(StrictMode, null, children);

/** Renders the hook enabled and waits until the first tab's session is open. */
async function openWorkbook(options: { wrapper?: typeof strict } = {}) {
  const hook = renderHook(({ enabled }) => useSqlWorkbook({ enabled }), {
    initialProps: { enabled: true },
    wrapper: options.wrapper,
  });
  await waitFor(() => expect(hook.result.current.runtime(hook.result.current.tabs[0].id).session.status).toBe("open"));
  return hook;
}

/** Lets the event listeners registered by the hook settle. */
async function emit(event: string, payload: unknown) {
  await act(async () => {
    await Promise.resolve();
    emitMockEvent(event, payload);
  });
}

describe("useSqlWorkbook", () => {
  beforeEach(() => {
    clearMockResponses();
    localStorage.clear();
    forgetSessionSweep();
  });

  it("first closes the sessions an earlier load of the page left open", async () => {
    // The backend outlives a webview reload; the sessions it holds then belong to nobody.
    const b = backend({ leftOver: ["old1", "old2", "old3", "old4"] });
    await openWorkbook();
    expect(b.calls).toEqual(["list", "close:old1", "close:old2", "close:old3", "close:old4", "open"]);
  });

  it("sweeps once per page load, so a remount keeps the sessions this page opened", async () => {
    const b = backend();
    const first = await openWorkbook();
    first.unmount();
    await openWorkbook();
    expect(b.calls.filter((c) => c === "list")).toEqual(["list"]);
    expect(b.calls.filter((c) => c.startsWith("close"))).toEqual([]);
  });

  it("still opens a session when the sweep fails", async () => {
    const b = backend();
    mockInvokeResponse("sql_list_sessions", () => {
      throw "Storage not available";
    });
    await openWorkbook();
    expect(b.opened).toHaveLength(1);
  });

  it("opens no session until enabled, then one per tab", async () => {
    const b = backend();
    const hook = renderHook(({ enabled }) => useSqlWorkbook({ enabled }), { initialProps: { enabled: false } });
    expect(hook.result.current.tabs).toHaveLength(1);
    expect(hook.result.current.runtime(hook.result.current.tabs[0].id).session.status).toBe("closed");
    await act(async () => {});
    expect(b.opened).toEqual([]);

    hook.rerender({ enabled: true });
    await waitFor(() => expect(b.opened).toEqual(["Query 1"]));
  });

  it("opens each tab once under StrictMode", async () => {
    const b = backend();
    await openWorkbook({ wrapper: strict });
    expect(b.opened).toHaveLength(1);
  });

  it("runs a statement on its tab's session and loads the preview once it succeeds", async () => {
    const b = backend();
    const { result } = await openWorkbook();
    const tab = result.current.tabs[0].id;

    await act(async () => {
      await result.current.run(tab, "SELECT 1");
    });
    // A local session takes no execution: the engine ignores it there.
    expect(b.submitted).toEqual([{ sessionId: "s1", sql: "SELECT 1" }]);
    expect(result.current.runtime(tab).jobs.map((j) => j.state)).toEqual(["queued"]);

    await emit(SQL_JOB_EVENT, job("j1", "running"));
    await emit(SQL_JOB_EVENT, job("j1", "succeeded"));
    await waitFor(() => expect(result.current.result("j1")).toMatchObject({ rows: [[1], [2]] }));
    expect(b.previews).toEqual([{ jobId: "j1" }]);

    await emit(SQL_JOB_EVENT, job("j1", "succeeded"));
    expect(b.previews).toHaveLength(1);
  });

  it("sends the tab's execution to a remote session", async () => {
    const b = backend({ remote: true });
    const { result } = await openWorkbook();
    const tab = result.current.tabs[0].id;
    act(() => result.current.setExecution(tab, "local"));
    await act(async () => {
      await result.current.run(tab, "SELECT 1");
    });
    expect(b.submitted).toEqual([{ sessionId: "s1", sql: "SELECT 1", execution: "local" }]);
  });

  it("shows the guard's refusal on the tab, with no job", async () => {
    backend();
    mockInvokeResponse("sql_submit", () => {
      throw "only queries are allowed";
    });
    const { result } = await openWorkbook();
    const tab = result.current.tabs[0].id;
    await act(async () => {
      await result.current.run(tab, "DELETE FROM positions");
    });
    expect(result.current.runtime(tab).submitError).toBe("only queries are allowed");
    expect(result.current.runtime(tab).jobs).toEqual([]);
  });

  it("loads no preview for an export or another app's session", async () => {
    const b = backend();
    const { result } = await openWorkbook();
    const tab = result.current.tabs[0].id;
    const exported = job("e1", "succeeded", "s1", { kind: "export", format: "csv", path: "/tmp/a.csv" });
    await emit(SQL_JOB_EVENT, exported);
    await emit(SQL_JOB_EVENT, job("x1", "succeeded", "someone-else"));
    expect(result.current.runtime(tab).jobs.map((j) => j.job_id)).toEqual(["e1"]);
    expect(b.previews).toEqual([]);
  });

  it("reopens every tab after a reset and says the session state is gone", async () => {
    const b = backend();
    const { result } = await openWorkbook();
    const tab = result.current.tabs[0].id;
    await emit(SQL_JOB_EVENT, job("j1", "succeeded"));

    await emit(SQL_SESSIONS_RESET_EVENT, { reason: "storage released" });
    await waitFor(() => expect(b.opened).toHaveLength(2));
    await waitFor(() => expect(result.current.runtime(tab).session).toMatchObject({ status: "open", sessionId: "s2" }));
    expect(result.current.runtime(tab).jobs).toEqual([]);
    expect(result.current.runtime(tab).notice).toMatch(/storage released/);

    act(() => result.current.dismissNotice(tab));
    expect(result.current.runtime(tab).notice).toBeNull();
  });

  it("tells a restored tab that ran before that its session is new", async () => {
    backend();
    const tabs: SqlTab[] = [
      { id: "a", title: "Busy hours", text: "SELECT 1", execution: "server", ranBefore: true },
      { id: "b", title: "Scratch", text: "", execution: "server", ranBefore: false },
    ];
    localStorage.setItem("adsb-sql-tabs", JSON.stringify(tabs));
    const { result } = await openWorkbook();
    await waitFor(() => expect(result.current.runtime("b").session.status).toBe("open"));
    expect(result.current.tabs.map((t) => t.text)).toEqual(["SELECT 1", ""]);
    expect(result.current.runtime("a").notice).toMatch(/TEMP/);
    expect(result.current.runtime("b").notice).toBeNull();
  });

  it("remembers that a tab ran something, for the next start", async () => {
    backend();
    const { result } = await openWorkbook();
    const tab = result.current.tabs[0].id;
    await act(async () => {
      await result.current.run(tab, "SELECT 1");
    });
    const stored = JSON.parse(localStorage.getItem("adsb-sql-tabs")!) as SqlTab[];
    expect(stored[0].ranBefore).toBe(true);
  });

  it("opens at most four tabs, and closing one closes its session", async () => {
    const b = backend();
    const { result } = await openWorkbook();
    for (let i = 1; i < MAX_SQL_TABS; i++) act(() => void result.current.addTab());
    expect(result.current.tabs.map((t) => t.title)).toEqual(["Query 1", "Query 2", "Query 3", "Query 4"]);
    expect(result.current.canAddTab).toBe(false);
    act(() => void result.current.addTab());
    expect(result.current.tabs).toHaveLength(MAX_SQL_TABS);
    await waitFor(() => expect(b.opened).toHaveLength(4));
    await waitFor(() => expect(result.current.runtime(result.current.tabs[3].id).session.status).toBe("open"));

    const second = result.current.tabs[1];
    const session = result.current.runtime(second.id).session;
    await act(async () => {
      await result.current.closeTab(second.id);
    });
    expect(result.current.tabs.map((t) => t.title)).toEqual(["Query 1", "Query 3", "Query 4"]);
    expect(b.closed).toEqual([{ sessionId: (session as { sessionId: string }).sessionId }]);
  });

  it("keeps the last tab", async () => {
    backend();
    const { result } = await openWorkbook();
    await act(async () => {
      await result.current.closeTab(result.current.tabs[0].id);
    });
    expect(result.current.tabs).toHaveLength(1);
  });

  it("shows why a session could not open, and opens it on retry", async () => {
    mockInvokeResponse("sql_open_session", () => {
      throw "Storage not available";
    });
    const hook = renderHook(() => useSqlWorkbook({ enabled: true }));
    const tab = hook.result.current.tabs[0].id;
    await waitFor(() =>
      expect(hook.result.current.runtime(tab).session).toEqual({ status: "error", error: "Storage not available" }),
    );

    const b = backend();
    act(() => hook.result.current.retry(tab));
    await waitFor(() => expect(hook.result.current.runtime(tab).session.status).toBe("open"));
    expect(b.opened).toHaveLength(1);
  });

  it("opens a new session when a job finds its connection lost, and says so", async () => {
    const b = backend({ remote: true });
    const hook = await openWorkbook();
    const tabId = hook.result.current.tabs[0].id;
    await emit(SQL_JOB_EVENT, {
      ...job("j1", "failed", "s1"),
      error: "Invalid Input Error: Invalid connection id",
      session_lost: true,
    });
    await waitFor(() => expect(hook.result.current.runtime(tabId).session).toMatchObject({ status: "open", sessionId: "s2" }));
    expect(b.closed).toEqual([{ sessionId: "s1" }]);
    expect(hook.result.current.runtime(tabId).notice).toMatch(/connection to the server was lost/i);
    expect(hook.result.current.runtime(tabId).jobs.map((j) => j.job_id)).toEqual(["j1"]);
  });

  it("opens a new session when a submit is refused because the session is lost", async () => {
    const b = backend({ remote: true });
    const hook = await openWorkbook();
    const tabId = hook.result.current.tabs[0].id;
    mockInvokeResponse("sql_submit", () => {
      throw "the connection to the server was lost (Could not connect to server); open a new session";
    });
    await act(async () => {
      await hook.result.current.run(tabId, "SELECT 1");
    });
    await waitFor(() => expect(hook.result.current.runtime(tabId).session).toMatchObject({ status: "open", sessionId: "s2" }));
    expect(b.closed).toEqual([{ sessionId: "s1" }]);
    expect(hook.result.current.runtime(tabId).submitError).toBeNull();
    expect(hook.result.current.runtime(tabId).notice).toBe(
      "The connection to the server was lost (Could not connect to server). A new session was opened: TEMP tables, settings and variables are gone.",
    );
  });
});
