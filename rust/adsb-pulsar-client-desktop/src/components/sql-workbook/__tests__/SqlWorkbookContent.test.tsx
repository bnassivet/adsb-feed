import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, waitFor, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditorView } from "@codemirror/view";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import {
  mockInvokeResponse,
  clearMockResponses,
  emitMockEvent,
  mockSaveDialogResponse,
} from "@/test/mocks/tauri";
import { useSqlWorkbook, forgetSessionSweep, type SqlTab } from "@/hooks/useSqlWorkbook";
import { useSqlLibrary } from "@/hooks/useSqlLibrary";
import { SQL_JOB_EVENT, SQL_SESSIONS_RESET_EVENT } from "@/lib/sql-workbook/commands";
import type { SqlHistoryEntry, SqlJobInfo, SqlJobState } from "@/lib/types";
import { SqlWorkbookContent } from "../SqlWorkbookContent";

function Harness({ layout }: { layout?: "stacked" | "side" }) {
  const workbook = useSqlWorkbook({ enabled: true });
  const library = useSqlLibrary({ enabled: true });
  return <SqlWorkbookContent workbook={workbook} library={library} layout={layout} />;
}

function job(id: string, state: SqlJobState, change: Partial<SqlJobInfo> = {}): SqlJobInfo {
  return {
    job_id: id,
    session_id: "s1",
    kind: { kind: "query" },
    sql: "SELECT 2",
    state,
    execution: "server",
    submitted_at_ms: 0,
    started_at_ms: 0,
    finished_at_ms: state === "succeeded" ? 5 : null,
    queue_ms: 0,
    exec_ms: state === "succeeded" ? 5 : null,
    row_count: state === "succeeded" ? 2 : null,
    truncated: false,
    columns: [],
    output_bytes: null,
    error: null,
    session_lost: false,
    ...change,
  };
}

const HISTORY: SqlHistoryEntry = {
  id: "h1",
  session_title: "Query 1",
  sql: "SELECT 'from history'",
  kind: "query",
  execution: "server",
  state: "succeeded",
  submitted_at_ms: 0,
  queue_ms: 0,
  exec_ms: 4,
  row_count: 1,
  truncated: false,
  error: null,
};

let submitted: Array<{ sessionId: string; sql: string }>;
let exported: unknown[];

function startWith(text: string) {
  const tabs: SqlTab[] = [{ id: "t1", title: "Query 1", text, execution: "server", ranBefore: false }];
  localStorage.setItem("adsb-sql-tabs", JSON.stringify(tabs));
}

function editor(): EditorView {
  const view = EditorView.findFromDOM(document.querySelector(".cm-editor") as HTMLElement);
  if (!view) throw new Error("no editor");
  return view;
}

async function emit(event: string, payload: unknown) {
  await act(async () => {
    await Promise.resolve();
    emitMockEvent(event, payload);
  });
}

async function renderOpen() {
  render(<Harness />);
  await waitFor(() => expect(screen.getByRole("button", { name: /run/i })).toBeEnabled());
}

describe("SqlWorkbookContent", () => {
  beforeEach(() => {
    clearMockResponses();
    localStorage.clear();
    forgetSessionSweep();
    mockInvokeResponse("sql_list_sessions", []);
    submitted = [];
    exported = [];
    mockInvokeResponse("sql_open_session", ({ title }: { title: string }) => ({
      session_id: "s1",
      title,
      opened_at_ms: 0,
      remote: false,
    }));
    mockInvokeResponse("sql_schema", []);
    mockInvokeResponse("sql_history", [HISTORY]);
    mockInvokeResponse("sql_saved_list", []);
    mockInvokeResponse("sql_submit", (args: { sessionId: string; sql: string }) => {
      submitted.push(args);
      return job("j1", "queued", { sql: args.sql });
    });
    mockInvokeResponse("sql_export", (args: unknown) => {
      exported.push(args);
      return job("e1", "queued", { kind: { kind: "export", format: "parquet", path: "/tmp/r.parquet" } });
    });
    mockInvokeResponse("sql_job_result_arrow", () => {
      const ipc = tableToIPC(tableFromArrays({ answer: Int32Array.from([41, 42]) }), "stream");
      return ipc.buffer.slice(ipc.byteOffset, ipc.byteOffset + ipc.byteLength);
    });
  });

  it("runs the statement under the cursor and shows its rows", async () => {
    startWith("SELECT 1;\nSELECT 2;");
    await renderOpen();
    act(() => editor().dispatch({ selection: { anchor: "SELECT 1;\nSELECT".length } }));
    await userEvent.click(screen.getByRole("button", { name: /run/i }));
    expect(submitted).toEqual([{ sessionId: "s1", sql: "SELECT 2" }]);

    await emit(SQL_JOB_EVENT, job("j1", "running"));
    await emit(SQL_JOB_EVENT, job("j1", "succeeded"));
    const result = await screen.findByTestId("sql-result");
    expect(within(result).getByText("42")).toBeInTheDocument();
    expect(screen.getByTestId("sql-job-state")).toHaveTextContent("Succeeded");
    expect(screen.getByTestId("sql-job-rows")).toHaveTextContent("2 rows");
  });

  it("exports the shown result to the file the dialog chose", async () => {
    startWith("SELECT 2");
    await renderOpen();
    await userEvent.click(screen.getByRole("button", { name: /run/i }));
    await emit(SQL_JOB_EVENT, job("j1", "succeeded"));
    await screen.findByTestId("sql-result");

    mockSaveDialogResponse("/tmp/r.parquet");
    await userEvent.selectOptions(screen.getByLabelText(/export/i), "parquet");
    await waitFor(() =>
      expect(exported).toEqual([{ sessionId: "s1", sql: "SELECT 2", format: "parquet", path: "/tmp/r.parquet" }]),
    );
  });

  it("exports nothing when the dialog is cancelled", async () => {
    startWith("SELECT 2");
    await renderOpen();
    await userEvent.click(screen.getByRole("button", { name: /run/i }));
    await emit(SQL_JOB_EVENT, job("j1", "succeeded"));
    await screen.findByTestId("sql-result");
    mockSaveDialogResponse(null);
    await userEvent.selectOptions(screen.getByLabelText(/export/i), "csv");
    await act(async () => {});
    expect(exported).toEqual([]);
  });

  it("opens a past query in the editor without running it", async () => {
    startWith("SELECT 1");
    await renderOpen();
    await userEvent.click(screen.getByRole("tab", { name: "History" }));
    const history = await screen.findByTestId("sql-history");
    await userEvent.click(within(history).getByRole("button", { name: "Open" }));
    expect(editor().state.doc.toString()).toBe("SELECT 'from history'");
    expect(submitted).toEqual([]);
  });

  it("says the session was reset, and the notice can be dismissed", async () => {
    startWith("SELECT 1");
    await renderOpen();
    await emit(SQL_SESSIONS_RESET_EVENT, { reason: "storage released" });
    expect(await screen.findByTestId("sql-notice")).toHaveTextContent(/storage released/);
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("sql-notice")).toBeNull();
  });

  it("offers Retry when no session could open", async () => {
    mockInvokeResponse("sql_open_session", () => {
      throw "Storage not available";
    });
    startWith("SELECT 1");
    render(<Harness />);
    expect(await screen.findByText(/no session: storage not available/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /run/i })).toBeDisabled();
    mockInvokeResponse("sql_open_session", ({ title }: { title: string }) => ({
      session_id: "s1",
      title,
      opened_at_ms: 0,
      remote: false,
    }));
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /run/i })).toBeEnabled());
  });

  it("keeps each tab's text and switches between them", async () => {
    startWith("SELECT 1");
    await renderOpen();
    await userEvent.click(screen.getByRole("button", { name: "New tab" }));
    expect(editor().state.doc.toString()).toBe("");
    await userEvent.click(screen.getByTestId("sql-tab-t1"));
    expect(editor().state.doc.toString()).toBe("SELECT 1");
  });

  it("stacks the editor over the result by default", async () => {
    startWith("SELECT 1");
    await renderOpen();
    expect(screen.getByTestId("sql-workbook")).toHaveAttribute("data-layout", "stacked");
  });

  it("puts the editor beside the result when laid out side by side, and still runs", async () => {
    startWith("SELECT 2");
    render(<Harness layout="side" />);
    await waitFor(() => expect(screen.getByRole("button", { name: /run/i })).toBeEnabled());
    expect(screen.getByTestId("sql-workbook")).toHaveAttribute("data-layout", "side");
    const editorPane = screen.getByTestId("sql-editor-pane");
    const resultsPane = screen.getByTestId("sql-results-pane");
    expect(editorPane.parentElement).toBe(resultsPane.parentElement);
    expect(within(editorPane).getByRole("button", { name: /run/i })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /run/i }));
    await emit(SQL_JOB_EVENT, job("j1", "succeeded"));
    expect(within(resultsPane).getByTestId("sql-result")).toBeInTheDocument();
  });
});
