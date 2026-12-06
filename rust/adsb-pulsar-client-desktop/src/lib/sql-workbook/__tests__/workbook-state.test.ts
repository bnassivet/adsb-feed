import { describe, it, expect } from "vitest";
import {
  INITIAL_RUNTIME,
  KEPT_FINISHED_JOBS,
  runtimeReducer,
  tabRuntime,
  type RuntimeState,
} from "../workbook-state";
import type { SqlJobInfo, SqlJobState } from "@/lib/types";
import type { ResultTable } from "../result";

function job(id: string, state: SqlJobState, session = "s1"): SqlJobInfo {
  return {
    job_id: id,
    session_id: session,
    kind: { kind: "query" },
    sql: "SELECT 1",
    state,
    execution: "server",
    submitted_at_ms: 0,
    started_at_ms: null,
    finished_at_ms: null,
    queue_ms: null,
    exec_ms: null,
    row_count: null,
    truncated: false,
    columns: [],
    output_bytes: null,
    error: null,
    session_lost: false,
  };
}

const RESULT: ResultTable = { columns: [], rows: [] };

function opened(state: RuntimeState = INITIAL_RUNTIME, tab = "t1", session = "s1"): RuntimeState {
  return runtimeReducer(state, {
    type: "opened",
    tabId: tab,
    session: { session_id: session, title: "Query 1", opened_at_ms: 0, remote: false },
  });
}

describe("runtimeReducer", () => {
  it("shows a tab with no runtime as opening when the workbook is enabled", () => {
    expect(tabRuntime(INITIAL_RUNTIME, "t1", true).session).toEqual({ status: "opening" });
    expect(tabRuntime(INITIAL_RUNTIME, "t1", false).session).toEqual({ status: "closed" });
    expect(tabRuntime(opened(), "t1", true).session).toEqual({
      status: "open",
      sessionId: "s1",
      remote: false,
    });
  });

  it("replaces a job by id and keeps submission order", () => {
    let state = opened();
    state = runtimeReducer(state, { type: "job", tabId: "t1", job: job("a", "queued") });
    state = runtimeReducer(state, { type: "job", tabId: "t1", job: job("b", "queued") });
    state = runtimeReducer(state, { type: "job", tabId: "t1", job: job("a", "running") });
    expect(tabRuntime(state, "t1", true).jobs.map((j) => [j.job_id, j.state])).toEqual([
      ["a", "running"],
      ["b", "queued"],
    ]);
  });

  it("never moves a job back: submit's reply can arrive after its events", () => {
    let state = opened();
    state = runtimeReducer(state, { type: "job", tabId: "t1", job: job("a", "succeeded") });
    state = runtimeReducer(state, { type: "job", tabId: "t1", job: job("a", "queued") });
    expect(tabRuntime(state, "t1", true).jobs[0].state).toBe("succeeded");
    state = runtimeReducer(opened(), { type: "job", tabId: "t1", job: job("b", "running") });
    state = runtimeReducer(state, { type: "job", tabId: "t1", job: job("b", "queued") });
    expect(tabRuntime(state, "t1", true).jobs[0].state).toBe("running");
  });

  it("keeps the latest finished jobs, every pending one, and only their results", () => {
    let state = opened();
    state = runtimeReducer(state, { type: "job", tabId: "t1", job: job("pending", "running") });
    for (let i = 0; i < KEPT_FINISHED_JOBS + 2; i++) {
      state = runtimeReducer(state, { type: "job", tabId: "t1", job: job(`j${i}`, "succeeded") });
      state = runtimeReducer(state, { type: "result", jobId: `j${i}`, result: RESULT });
    }
    const ids = tabRuntime(state, "t1", true).jobs.map((j) => j.job_id);
    expect(ids).toEqual(["pending", "j2", "j3", "j4", "j5", "j6"]);
    expect(Object.keys(state.results).sort()).toEqual(["j2", "j3", "j4", "j5", "j6"]);
  });

  it("ignores a result for a job no longer kept", () => {
    const state = runtimeReducer(opened(), { type: "result", jobId: "gone", result: RESULT });
    expect(state.results).toEqual({});
  });

  it("a refused statement is an error on the tab, cleared by the next job", () => {
    let state = runtimeReducer(opened(), { type: "submitFailed", tabId: "t1", error: "only queries" });
    expect(tabRuntime(state, "t1", true).submitError).toBe("only queries");
    state = runtimeReducer(state, { type: "job", tabId: "t1", job: job("a", "queued") });
    expect(tabRuntime(state, "t1", true).submitError).toBeNull();
  });

  it("a reset forgets sessions, jobs and results and leaves a notice on each tab", () => {
    let state = opened(opened(INITIAL_RUNTIME, "t1", "s1"), "t2", "s2");
    state = runtimeReducer(state, { type: "job", tabId: "t1", job: job("a", "succeeded") });
    state = runtimeReducer(state, { type: "result", jobId: "a", result: RESULT });
    state = runtimeReducer(state, { type: "reset", tabIds: ["t1", "t2"], notice: "gone" });
    expect(tabRuntime(state, "t1", true).session).toEqual({ status: "opening" });
    expect(tabRuntime(state, "t1", true).jobs).toEqual([]);
    expect(state.results).toEqual({});
    expect(tabRuntime(state, "t2", true).notice).toBe("gone");
  });

  it("a lost session reopens with a notice, keeping the tab's jobs and results", () => {
    let state = opened();
    state = runtimeReducer(state, { type: "job", tabId: "t1", job: job("a", "succeeded") });
    state = runtimeReducer(state, { type: "result", jobId: "a", result: RESULT });
    state = runtimeReducer(state, { type: "submitFailed", tabId: "t1", error: "refused" });
    state = runtimeReducer(state, { type: "lost", tabId: "t1", notice: "connection lost" });
    const tab = tabRuntime(state, "t1", true);
    expect(tab.session).toEqual({ status: "opening" });
    expect(tab.notice).toBe("connection lost");
    expect(tab.submitError).toBeNull();
    expect(tab.jobs.map((j) => j.job_id)).toEqual(["a"]);
    expect(state.results.a).toBe(RESULT);
  });

  it("a notice outlives the reopening, until dismissed", () => {
    let state = runtimeReducer(INITIAL_RUNTIME, { type: "reset", tabIds: ["t1"], notice: "gone" });
    state = opened(state);
    expect(tabRuntime(state, "t1", true).notice).toBe("gone");
    state = runtimeReducer(state, { type: "dismissNotice", tabId: "t1" });
    expect(tabRuntime(state, "t1", true).notice).toBeNull();
  });

  it("closing a tab drops it and its results", () => {
    let state = opened();
    state = runtimeReducer(state, { type: "job", tabId: "t1", job: job("a", "succeeded") });
    state = runtimeReducer(state, { type: "result", jobId: "a", result: RESULT });
    state = runtimeReducer(state, { type: "tabClosed", tabId: "t1" });
    expect(state.tabs).toEqual({});
    expect(state.results).toEqual({});
  });

  it("an open that failed shows its error until retried", () => {
    let state = runtimeReducer(INITIAL_RUNTIME, { type: "openFailed", tabId: "t1", error: "Storage not available" });
    expect(tabRuntime(state, "t1", true).session).toEqual({ status: "error", error: "Storage not available" });
    state = runtimeReducer(state, { type: "retry", tabId: "t1" });
    expect(tabRuntime(state, "t1", true).session).toEqual({ status: "opening" });
  });
});
