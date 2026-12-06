import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SqlJobBar, formatElapsed } from "../SqlJobBar";
import type { SqlJobInfo } from "@/lib/types";

function job(change: Partial<SqlJobInfo> = {}): SqlJobInfo {
  return {
    job_id: "j1",
    session_id: "s1",
    kind: { kind: "query" },
    sql: "SELECT 1",
    state: "succeeded",
    execution: "server",
    submitted_at_ms: 1_000,
    started_at_ms: 1_000,
    finished_at_ms: 1_012,
    queue_ms: 0,
    exec_ms: 12,
    row_count: 2,
    truncated: false,
    columns: [],
    output_bytes: null,
    error: null,
    session_lost: false,
    ...change,
  };
}

function bar(props: Partial<Parameters<typeof SqlJobBar>[0]> = {}) {
  const handlers = {
    onRun: vi.fn(),
    onStop: vi.fn(),
    onExport: vi.fn(),
    onExecutionChange: vi.fn(),
  };
  render(
    <SqlJobBar
      job={null}
      sessionReady
      remote={false}
      execution="server"
      canExport={false}
      {...handlers}
      {...props}
    />,
  );
  return handlers;
}

describe("formatElapsed", () => {
  it("reads at a glance from milliseconds to minutes", () => {
    expect(formatElapsed(12)).toBe("12 ms");
    expect(formatElapsed(1_234)).toBe("1.23 s");
    expect(formatElapsed(83_000)).toBe("1:23");
  });
});

describe("SqlJobBar", () => {
  afterEach(() => vi.useRealTimers());

  it("runs when the session is ready, and not before", async () => {
    const { onRun } = bar();
    await userEvent.click(screen.getByRole("button", { name: /run/i }));
    expect(onRun).toHaveBeenCalled();
  });

  it("cannot run without a session", () => {
    bar({ sessionReady: false });
    expect(screen.getByRole("button", { name: /run/i })).toBeDisabled();
  });

  it("shows a finished query's rows and time, and when the preview is cut", () => {
    bar({ job: job({ row_count: 10_000, truncated: true, exec_ms: 1_234 }) });
    expect(screen.getByTestId("sql-job-state")).toHaveTextContent("Succeeded");
    expect(screen.getByTestId("sql-job-rows")).toHaveTextContent("10,000 rows");
    expect(screen.getByTestId("sql-job-truncated")).toHaveTextContent(/first 10,000/i);
    expect(screen.getByTestId("sql-job-time")).toHaveTextContent("1.23 s");
    expect(screen.queryByRole("button", { name: /stop/i })).toBeNull();
  });

  it("counts a running job's time and stops it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(5_000);
    const { onStop } = bar({ job: job({ state: "running", started_at_ms: 4_000, finished_at_ms: null, exec_ms: null }) });
    expect(screen.getByTestId("sql-job-time")).toHaveTextContent("1.00 s");
    // Advancing the timers moves the clock too: 7,250 + 250 = 7,500.
    act(() => {
      vi.setSystemTime(7_250);
      vi.advanceTimersByTime(250);
    });
    expect(screen.getByTestId("sql-job-time")).toHaveTextContent("3.50 s");
    await userEvent.click(screen.getByRole("button", { name: /stop/i }));
    expect(onStop).toHaveBeenCalledWith("j1");
  });

  it("says how long a queued job has waited", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(3_000);
    bar({ job: job({ state: "queued", submitted_at_ms: 1_000, started_at_ms: null, finished_at_ms: null }) });
    expect(screen.getByTestId("sql-job-state")).toHaveTextContent("Queued");
    expect(screen.getByTestId("sql-job-time")).toHaveTextContent("waiting 2.00 s");
  });

  it("shows why a job failed, and the guard's refusal", () => {
    bar({ job: job({ state: "failed", error: "Catalog Error: no table nope" }) });
    expect(screen.getByTestId("sql-job-error")).toHaveTextContent("no table nope");
  });

  it("shows a refused statement over the last job", () => {
    bar({ job: job(), submitError: "only queries are allowed" });
    expect(screen.getByTestId("sql-job-error")).toHaveTextContent("only queries are allowed");
  });

  it("reports a finished export's file", () => {
    bar({
      job: job({
        kind: { kind: "export", format: "parquet", path: "/tmp/out.parquet" },
        output_bytes: 2_097_152,
        row_count: 20_000,
      }),
    });
    expect(screen.getByTestId("sql-job-rows")).toHaveTextContent("20,000 rows");
    expect(screen.getByTestId("sql-job-export")).toHaveTextContent("2.00 MB");
    expect(screen.getByTestId("sql-job-export")).toHaveTextContent("/tmp/out.parquet");
  });

  it("switches Server / Local in a remote session only", async () => {
    const { onExecutionChange } = bar({ remote: true });
    await userEvent.click(screen.getByRole("button", { name: "Local" }));
    expect(onExecutionChange).toHaveBeenCalledWith("local");
  });

  it("has no Server / Local switch in a local session", () => {
    bar();
    expect(screen.queryByRole("button", { name: "Local" })).toBeNull();
  });

  it("exports a result in the chosen format", async () => {
    const { onExport } = bar({ job: job(), canExport: true });
    await userEvent.selectOptions(screen.getByLabelText(/export/i), "parquet");
    expect(onExport).toHaveBeenCalledWith("parquet");
  });

  it("offers no export without a result", () => {
    bar({ canExport: false });
    expect(screen.getByLabelText(/export/i)).toBeDisabled();
  });
});
