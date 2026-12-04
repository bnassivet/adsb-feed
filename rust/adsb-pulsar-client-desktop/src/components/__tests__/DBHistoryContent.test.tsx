import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockInvokeResponse, clearMockResponses } from "@/test/mocks/tauri";
import { DBHistoryContent } from "../DBHistoryContent";
import type { StorageStats, AircraftSummary, FlightSummary } from "@/lib/types";
import { tableToIPC, makeTable, vectorFromArray, Float64, Int32, Utf8, Bool, Int64 } from "apache-arrow";

/** Build Arrow IPC bytes matching get_trajectories_batch_arrow output schema. */
function buildMockArrowIPC(rows: {
  hex_ident: string; callsign: string | null; latitude: number; longitude: number;
  altitude: number | null; ground_speed: number | null; track: number | null;
  vertical_rate: number | null; squawk: string | null; is_on_ground: boolean | null;
  timestamp_ms: bigint; flight_id: string;
}[]): ArrayBuffer {
  const table = makeTable({
    hex_ident: vectorFromArray(rows.map(r => r.hex_ident), new Utf8()),
    callsign: vectorFromArray(rows.map(r => r.callsign), new Utf8()),
    latitude: vectorFromArray(rows.map(r => r.latitude), new Float64()),
    longitude: vectorFromArray(rows.map(r => r.longitude), new Float64()),
    altitude: vectorFromArray(rows.map(r => r.altitude), new Float64()),
    ground_speed: vectorFromArray(rows.map(r => r.ground_speed), new Float64()),
    track: vectorFromArray(rows.map(r => r.track), new Float64()),
    vertical_rate: vectorFromArray(rows.map(r => r.vertical_rate), new Float64()),
    squawk: vectorFromArray(rows.map(r => r.squawk), new Utf8()),
    is_on_ground: vectorFromArray(rows.map(r => r.is_on_ground), new Bool()),
    timestamp_ms: vectorFromArray(rows.map(r => r.timestamp_ms), new Int64()),
    flight_id: vectorFromArray(rows.map(r => r.flight_id), new Utf8()),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const u8 = tableToIPC(table, "stream");
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
}

/** Build Arrow IPC bytes matching get_flight_summary_arrow output schema. */
/** Build Arrow IPC bytes matching get_aircraft_summary_arrow output schema. */
function buildAircraftSummaryIPC(summaries: AircraftSummary[]): ArrayBuffer {
  const table = makeTable({
    hex_ident: vectorFromArray(summaries.map(s => s.hex_ident), new Utf8()),
    callsign: vectorFromArray(summaries.map(s => s.callsign), new Utf8()),
    position_count: vectorFromArray(summaries.map(s => BigInt(s.position_count)), new Int64()),
    first_seen_ms: vectorFromArray(summaries.map(s => BigInt(s.first_seen_ms)), new Int64()),
    last_seen_ms: vectorFromArray(summaries.map(s => BigInt(s.last_seen_ms)), new Int64()),
    min_altitude: vectorFromArray(summaries.map(s => s.min_altitude), new Float64()),
    max_altitude: vectorFromArray(summaries.map(s => s.max_altitude), new Float64()),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- makeTable generics don't match Vector types
  } as any);
  const bytes = tableToIPC(table, "stream");
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function buildFlightSummaryIPC(flights: FlightSummary[]): ArrayBuffer {
  const table = makeTable({
    hex_ident: vectorFromArray(flights.map(f => f.hex_ident), new Utf8()),
    flight_num: vectorFromArray(flights.map(f => f.flight_num), new Int32()),
    flight_id: vectorFromArray(flights.map(f => f.flight_id), new Utf8()),
    callsign: vectorFromArray(flights.map(f => f.callsign), new Utf8()),
    position_count: vectorFromArray(flights.map(f => BigInt(f.position_count)), new Int64()),
    first_seen_ms: vectorFromArray(flights.map(f => BigInt(f.first_seen_ms)), new Int64()),
    last_seen_ms: vectorFromArray(flights.map(f => BigInt(f.last_seen_ms)), new Int64()),
    min_altitude: vectorFromArray(flights.map(f => f.min_altitude), new Float64()),
    max_altitude: vectorFromArray(flights.map(f => f.max_altitude), new Float64()),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  const u8 = tableToIPC(table, "stream");
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
}

const sampleStats: StorageStats = {
  row_count: 1000,
  db_size_bytes: 1128000,
  oldest_timestamp_ms: 1705315800000,
  newest_timestamp_ms: 1705316100000,
  raw_message_count: 5000,
  raw_db_size_bytes: 1000000,
  flight_count: 42,
  flight_size_bytes: 6720,
  status_event_count: 5,
};

const sampleSummary: AircraftSummary = {
  hex_ident: "A1B2C3",
  callsign: "TEST123",
  position_count: 42,
  first_seen_ms: 1705315800000,
  last_seen_ms: 1705316100000,
  min_altitude: 30000,
  max_altitude: 35000,
};

const sampleFlight: FlightSummary = {
  hex_ident: "A1B2C3",
  flight_num: 0,
  flight_id: "A1B2C3_0",
  callsign: "TEST123",
  position_count: 42,
  first_seen_ms: 1705315800000,
  last_seen_ms: 1705316100000,
  min_altitude: 30000,
  max_altitude: 35000,
};

const baseProps = {
  onLoadTracks: vi.fn(),
  onClearTracks: vi.fn(),
  dbHistoryCount: 0,
};

/** Set up mocks for a successful browse (summaries + flights + time distribution + heatmap + raw count). */
function mockBrowseResponses(
  summaries: AircraftSummary[] = [sampleSummary],
  flights: FlightSummary[] = [sampleFlight],
) {
  mockInvokeResponse("get_aircraft_summary_arrow", buildAircraftSummaryIPC(summaries));
  mockInvokeResponse("get_flight_summary_arrow", buildFlightSummaryIPC(flights));
  mockInvokeResponse("get_time_distribution", []);
  mockInvokeResponse("get_hourly_heatmap", []);
  mockInvokeResponse("get_raw_message_count", 0);
}

beforeEach(() => {
  clearMockResponses();
  vi.restoreAllMocks();
  // StatusTimeline mounts eagerly (always visible), so all tests need this mock
  mockInvokeResponse("get_status_timeline", []);
});

describe("DBHistoryContent", () => {
  it("renders stats strip with row_count and db_size after loading", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-row-count")).toBeInTheDocument();
    });
    expect(screen.getByText("1,000")).toBeInTheDocument();
  });

  it("renders flight count and flight size in stats strip", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-flight-count")).toBeInTheDocument();
    });
    expect(screen.getByText("42")).toBeInTheDocument();
    expect(screen.getByTestId("dbhist-flight-size")).toBeInTheDocument();
  });

  it("shows OpenSky states and tracks in the stats when any are stored", async () => {
    mockInvokeResponse("get_storage_stats", { ...sampleStats, opensky_state_count: 3210, opensky_track_count: 7 });
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-opensky-states")).toHaveTextContent("3,210");
    });
    expect(screen.getByTestId("dbhist-opensky-tracks")).toHaveTextContent("7");
  });

  it("hides the OpenSky rows when none are stored", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-row-count")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("dbhist-opensky-states")).toBeNull();
    expect(screen.queryByTestId("dbhist-opensky-tracks")).toBeNull();
  });

  it("counts OpenSky states over the browsed range", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    let sent: { startMs: number; endMs: number } | undefined;
    mockInvokeResponse("get_opensky_state_count", (args: unknown) => {
      sent = args as { startMs: number; endMs: number };
      return 456;
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-48h")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-preset-48h"));

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-summary-opensky")).toHaveTextContent("456");
    });
    expect(sent!.endMs - sent!.startMs).toBe(48 * 60 * 60 * 1000);
    // Later tests read the first get_time_distribution call; leave none behind.
    const { invoke } = await import("@tauri-apps/api/core");
    (invoke as ReturnType<typeof vi.fn>).mockClear();
  });

  it("shows 'History unavailable' when storage returns error string", async () => {
    mockInvokeResponse("get_storage_stats", "Storage not available");
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-unavailable")).toBeInTheDocument();
    });
    expect(screen.getByText("History unavailable")).toBeInTheDocument();
  });

  it("preset 24h is highlighted by default", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-presets")).toBeInTheDocument();
    });

    const btn24h = screen.getByTestId("dbhist-preset-24h");
    expect(btn24h).toHaveClass("bg-cyan-900/60");
  });

  it("OpenSky Credits sits between DB Stats and the time range, folded", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockInvokeResponse("get_opensky_credits", { daily_limit: 4000, generated_ms: 0, hours: [] });
    render(<DBHistoryContent {...baseProps} />);
    const credits = await screen.findByTestId("dbhist-opensky-credits");
    const stats = screen.getByTestId("dbhist-stats-section");
    const range = screen.getByText("Time Range");
    const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(stats.compareDocumentPosition(credits) & FOLLOWING).toBeTruthy();
    expect(credits.compareDocumentPosition(range) & FOLLOWING).toBeTruthy();
    expect(credits.tagName).toBe("DETAILS");
    expect(credits).not.toHaveAttribute("open");
  });

  it("has no OpenSky Credits section without an OpenSky service", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    render(<DBHistoryContent {...baseProps} />);
    await screen.findByTestId("dbhist-stats-section");
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByTestId("dbhist-opensky-credits")).toBeNull();
  });

  it("browses the aircraft summary over Arrow and reports it", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses(); // no JSON get_aircraft_summary mock: using it would fail the browse
    const onSummariesLoaded = vi.fn();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} onSummariesLoaded={onSummariesLoaded} />);
    await user.click(await screen.findByTestId("dbhist-preset-24h"));

    await waitFor(() => expect(onSummariesLoaded).toHaveBeenCalledWith([sampleSummary]));
  });

  it("Rejected Positions sits between the analytics and Status Timeline", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await user.click(await screen.findByTestId("dbhist-preset-24h"));
    // Detection Range is the analytics block's last chart (needs a receiver).
    const detection = await screen.findByTestId("dbhist-analytics");

    const rejected = screen.getByTestId("dbhist-rejected-positions");
    const timeline = screen.getByTestId("dbhist-status-timeline");
    const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(detection.compareDocumentPosition(rejected) & FOLLOWING).toBeTruthy();
    expect(rejected.compareDocumentPosition(timeline) & FOLLOWING).toBeTruthy();
  });

  it("Message Rates sits right under Analytics, at the same level", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await user.click(await screen.findByTestId("dbhist-preset-24h"));
    const analytics = await screen.findByTestId("dbhist-analytics");
    const rates = screen.getByTestId("dbhist-message-rates");
    expect(rates.parentElement).toBe(analytics.parentElement);
    expect(analytics.nextElementSibling).toBe(rates);
    expect(rates.tagName).toBe("DETAILS");
  });

  it("Message Rates is closed by default and queries the browsed range once opened", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const queries: { start_ms: number; end_ms: number; metric: string }[] = [];
    mockInvokeResponse("get_rate_stats", ({ query }: { query: { start_ms: number; end_ms: number; metric: string } }) => {
      queries.push(query);
      return {
        resolution_s: 1,
        bucket_width_ms: 300_000,
        offline_gap_ms: 105_000,
        summary: { mean: 12, stddev: 3, p05: 2, p50: 11, p95: 20, max: 31, active_seconds: 80_000, offline_seconds: 6_400 },
        buckets: [{ bucket_ms: 0, mean: 12, stddev: 3, p05: 2, p50: 11, p95: 20, max: 31 }],
        histogram: [{ lo: 0, hi: 10, count: 80_000 }],
      };
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await user.click(await screen.findByTestId("dbhist-preset-24h"));
    const section = await screen.findByTestId("dbhist-message-rates");
    expect(section).not.toHaveAttribute("open");
    expect(queries).toHaveLength(0);

    await user.click(screen.getByText("Message Rates"));
    expect(await screen.findByTestId("rate-stats-table")).toBeInTheDocument();
    expect(queries.map((q) => q.metric).sort()).toEqual(["opensky_states", "positions", "raw_messages"]);
    // The browsed range, not the popover's own.
    expect(queries[0].end_ms - queries[0].start_ms).toBe(24 * 3_600_000);
  });

  it("Rejected Positions is closed by default and loads only once opened", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockInvokeResponse("get_rejected_positions", {
      total: 1,
      rows: [{
        hex_ident: "4CAE9A", callsign: null, latitude: 83.72, longitude: 58.21,
        altitude: 39000, timestamp_ms: Date.now() - 60_000, source_id: "dev",
        reason: "out_of_range", distance_nm: 2402, rejected_at_ms: Date.now(),
      }],
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    const section = await screen.findByTestId("dbhist-rejected-positions");
    expect(section).not.toHaveAttribute("open");
    expect(screen.queryByTestId("rejected-row")).not.toBeInTheDocument();

    await user.click(screen.getByText("Rejected Positions"));
    expect(await screen.findByTestId("rejected-row")).toHaveTextContent("4CAE9A");
  });

  it("Rejected Positions hands map show/hide to the page", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    const row = {
      hex_ident: "4CAE9A", callsign: null, latitude: 83.72, longitude: 58.21,
      altitude: 39000, timestamp_ms: Date.now() - 60_000, source_id: "dev",
      reason: "out_of_range" as const, distance_nm: 2402, rejected_at_ms: Date.now(),
      implied_speed_kt: null,
    };
    mockInvokeResponse("get_rejected_positions", { total: 1, rows: [row] });
    const onRejectedShownChange = vi.fn();
    const user = userEvent.setup();
    render(
      <DBHistoryContent
        {...baseProps}
        rejectedShown={[]}
        onRejectedShownChange={onRejectedShownChange}
      />
    );
    await user.click(await screen.findByText("Rejected Positions"));
    await user.click(await screen.findByRole("button", { name: "Show all" }));
    expect(onRejectedShownChange).toHaveBeenLastCalledWith([row]);
  });

  it("clicking a preset triggers browse with flight summaries", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });

    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      expect(screen.getByText("TEST123")).toBeInTheDocument();
    });
  });

  it("custom preset shows datetime inputs, non-custom hides them", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-presets")).toBeInTheDocument();
    });

    // Initially 24h is selected — no datetime inputs visible
    expect(screen.queryByTestId("dbhist-custom-inputs")).not.toBeInTheDocument();

    // Click Custom → datetime inputs should appear
    await user.click(screen.getByTestId("dbhist-preset-custom"));
    expect(screen.getByTestId("dbhist-custom-inputs")).toBeInTheDocument();

    // Click 1w → datetime inputs should disappear
    await user.click(screen.getByTestId("dbhist-preset-1w"));
    await waitFor(() => {
      expect(screen.queryByTestId("dbhist-custom-inputs")).not.toBeInTheDocument();
    });
  });

  it("custom mode shows Browse button that triggers query", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-presets")).toBeInTheDocument();
    });

    await user.click(screen.getByTestId("dbhist-preset-custom"));
    expect(screen.getByTestId("dbhist-browse-btn")).toBeInTheDocument();

    await user.click(screen.getByTestId("dbhist-browse-btn"));

    await waitFor(() => {
      expect(screen.getByText("TEST123")).toBeInTheDocument();
    });
  });

  it("load button calls getTrajectory then onLoadTracks with track_id", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    mockInvokeResponse("get_trajectories_batch_arrow", buildMockArrowIPC([
      {
        hex_ident: "A1B2C3",
        callsign: "TEST123",
        latitude: 45.5,
        longitude: -73.5,
        altitude: 35000,
        ground_speed: 450,
        track: 90,
        vertical_rate: 0,
        squawk: "1200",
        is_on_ground: false,
        timestamp_ms: BigInt(1705315800000),
        flight_id: "A1B2C3_0",
      },
    ]));

    const onLoad = vi.fn();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} onLoadTracks={onLoad} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-load-A1B2C3_0")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-load-A1B2C3_0"));

    await waitFor(() => {
      expect(onLoad).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ hex_ident: "A1B2C3", track_id: "A1B2C3_0", callsign: "TEST123" }),
        ]),
      );
    });
  });

  it("wraps track list in a foldable details/summary with Flights label", async () => {
    const twoFlights: FlightSummary[] = [
      sampleFlight,
      { ...sampleFlight, hex_ident: "D4E5F6", flight_num: 0, flight_id: "D4E5F6_0", callsign: "OTHER99", position_count: 10, min_altitude: 20000, max_altitude: 25000 },
    ];
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses(
      [sampleSummary, { ...sampleSummary, hex_ident: "D4E5F6", callsign: "OTHER99", position_count: 10, min_altitude: 20000, max_altitude: 25000 }],
      twoFlights,
    );

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-track-list")).toBeInTheDocument();
    });

    const details = screen.getByTestId("dbhist-track-list");
    expect(details.tagName).toBe("DETAILS");
    expect(details.querySelector("summary")).toHaveTextContent("Flights (2)");
    expect(details).not.toHaveAttribute("open");
  });

  it("clear button calls onClearTracks when dbHistoryCount > 0", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();

    const onClear = vi.fn();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} onClearTracks={onClear} dbHistoryCount={2} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-clear-btn")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-clear-btn"));
    expect(onClear).toHaveBeenCalled();
  });

  it("calls onBrowse callback with time range when preset is clicked", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();

    const onBrowse = vi.fn();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} onBrowse={onBrowse} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-48h")).toBeInTheDocument();
    });

    await user.click(screen.getByTestId("dbhist-preset-48h"));

    await waitFor(() => {
      expect(onBrowse).toHaveBeenCalledWith(
        expect.any(Number),
        expect.any(Number),
      );
    });
    const [startMs, endMs] = onBrowse.mock.calls[0];
    // 48h preset → endMs - startMs should be ~48h
    const diffMs = endMs - startMs;
    expect(diffMs).toBe(48 * 60 * 60 * 1000);
  });

  it("renders all 7 preset buttons", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-presets")).toBeInTheDocument();
    });

    for (const preset of ["24h", "48h", "1w", "2w", "1m", "3m", "custom"]) {
      expect(screen.getByTestId(`dbhist-preset-${preset}`)).toBeInTheDocument();
    }
  });

  it("shows refresh button after browsing that re-triggers query", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();

    const onBrowse = vi.fn();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} onBrowse={onBrowse} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });

    // Click 24h to trigger initial browse
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      expect(onBrowse).toHaveBeenCalledTimes(1);
    });

    // Refresh button should now be visible
    const refreshBtn = screen.getByTestId("dbhist-refresh-btn");
    expect(refreshBtn).toBeInTheDocument();

    // Set up mocks for the refresh query
    mockBrowseResponses();

    // Click refresh — should trigger another browse
    await user.click(refreshBtn);

    await waitFor(() => {
      expect(onBrowse).toHaveBeenCalledTimes(2);
    });
  });

  it("refresh button is not visible before browsing", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-presets")).toBeInTheDocument();
    });

    expect(screen.queryByTestId("dbhist-refresh-btn")).not.toBeInTheDocument();
  });

  it("uses granularity to compute num_buckets in time distribution query", async () => {
    // The default granularity is "1h" and with a 24h preset, that gives num_buckets = 24
    const { invoke } = await import("@tauri-apps/api/core");
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });

    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      const calls = (invoke as ReturnType<typeof vi.fn>).mock.calls;
      const timeDist = calls.find((c: unknown[]) => c[0] === "get_time_distribution");
      expect(timeDist).toBeDefined();
      // Args are { query: { start_ms, end_ms, num_buckets } }
      // 24h range / 1h granularity = 24 buckets
      expect(timeDist![1].query.num_buckets).toBe(24);
    });
  });

  it("asks for 5 NM distance bands with the detection range", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    mockInvokeResponse("get_detection_range", []);

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} receiverLat={45} receiverLon={-73} />);
    await waitFor(() => expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument());
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      const calls = (invoke as ReturnType<typeof vi.fn>).mock.calls;
      const range = calls.find((c: unknown[]) => c[0] === "get_detection_range");
      expect(range).toBeDefined();
      expect(range![1].query.band_width_nm).toBe(5);
    });
  });

  it("asks for the selected receiver's range, measured from its stored locations", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    mockInvokeResponse("get_detection_range", []);

    const user = userEvent.setup();
    render(
      <DBHistoryContent {...baseProps} receiverSourceId="pi-a" receiverLat={45} receiverLon={-73} />
    );
    await waitFor(() => expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument());
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      const calls = (invoke as ReturnType<typeof vi.fn>).mock.calls;
      // The mock keeps every earlier test's calls: read this test's, the last.
      const range = calls.findLast((c: unknown[]) => c[0] === "get_detection_range");
      expect(range).toBeDefined();
      expect(range![1].query.source_id).toBe("pi-a");
      expect(range![1].query.receiver_lat).toBe(45);
    });
  });

  it("draws a receiver's radar from its stored history alone, with no fallback position", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    mockInvokeResponse("get_detection_range", []);

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} receiverSourceId="pi-b" />);
    await waitFor(() => expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument());
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      const calls = (invoke as ReturnType<typeof vi.fn>).mock.calls;
      // The mock keeps every earlier test's calls: read this test's, the last.
      const range = calls.findLast((c: unknown[]) => c[0] === "get_detection_range");
      expect(range).toBeDefined();
      expect(range![1].query.source_id).toBe("pi-b");
      expect(range![1].query.receiver_lat).toBeNull();
    });
  });

  it("queries the message type breakdown with the histogram's bucket count", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    mockInvokeResponse("get_message_type_distribution", [
      { bucket_ms: Date.now() - 3_600_000, transmission_type: 3, count: 5 },
    ]);

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await waitFor(() => expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument());
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      const calls = (invoke as ReturnType<typeof vi.fn>).mock.calls;
      const byType = calls.find((c: unknown[]) => c[0] === "get_message_type_distribution");
      expect(byType).toBeDefined();
      expect(byType![1].query.num_buckets).toBe(24);
    });
    await waitFor(() => expect(screen.getByTestId("msgtype-distribution")).toBeInTheDocument());
  });

  it("still lists flights when the message type breakdown fails", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    mockInvokeResponse("get_message_type_distribution", () => {
      throw new Error("boom");
    });

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await waitFor(() => expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument());
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => expect(screen.getByText("TEST123")).toBeInTheDocument());
    expect(screen.queryByTestId("msgtype-distribution")).not.toBeInTheDocument();
  });

  it("wraps DB Stats in a foldable <details> open by default", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-stats-section")).toBeInTheDocument();
    });

    const details = screen.getByTestId("dbhist-stats-section");
    expect(details.tagName).toBe("DETAILS");
    expect(details).toHaveAttribute("open");
    // Stats rows are visible inside it
    expect(screen.getByTestId("dbhist-row-count")).toBeInTheDocument();
  });

  it("Status Timeline section is visible without browsing", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-stats-section")).toBeInTheDocument();
    });

    // Status Timeline should be present even though we haven't clicked any preset
    expect(screen.getByTestId("dbhist-status-timeline")).toBeInTheDocument();
  });

  it("Status Timeline remains visible when browsing", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      expect(screen.getByText("TEST123")).toBeInTheDocument();
    });

    // Status Timeline still present
    expect(screen.getByTestId("dbhist-status-timeline")).toBeInTheDocument();
  });
});

describe("DBHistoryContent multi-selection", () => {
  const twoFlights: FlightSummary[] = [
    sampleFlight,
    { ...sampleFlight, hex_ident: "D4E5F6", flight_num: 0, flight_id: "D4E5F6_0", callsign: "OTHER99", position_count: 10, min_altitude: 20000, max_altitude: 25000 },
  ];
  const twoSummaries: AircraftSummary[] = [
    sampleSummary,
    { ...sampleSummary, hex_ident: "D4E5F6", callsign: "OTHER99", position_count: 10, min_altitude: 20000, max_altitude: 25000 },
  ];

  async function renderWithSummaries(extraProps: Partial<typeof baseProps & { onAddToAnalysis: ReturnType<typeof vi.fn>; onSwitchToAnalysis: ReturnType<typeof vi.fn> }> = {}) {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses(twoSummaries, twoFlights);

    const user = userEvent.setup();
    const result = render(<DBHistoryContent {...baseProps} {...extraProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-track-list")).toBeInTheDocument();
    });

    return { user, ...result };
  }

  it("renders checkboxes per flight row keyed by flight_id", async () => {
    await renderWithSummaries();
    expect(screen.getByTestId("dbhist-check-A1B2C3_0")).toBeInTheDocument();
    expect(screen.getByTestId("dbhist-check-D4E5F6_0")).toBeInTheDocument();
  });

  it("Select All toggles all checkboxes", async () => {
    const { user } = await renderWithSummaries();

    const selectAll = screen.getByTestId("dbhist-select-all").querySelector("input")!;
    expect(selectAll.checked).toBe(false);

    await user.click(selectAll);

    const check1 = screen.getByTestId("dbhist-check-A1B2C3_0") as HTMLInputElement;
    const check2 = screen.getByTestId("dbhist-check-D4E5F6_0") as HTMLInputElement;
    expect(check1.checked).toBe(true);
    expect(check2.checked).toBe(true);

    // Click again to deselect all
    await user.click(selectAll);
    expect(check1.checked).toBe(false);
    expect(check2.checked).toBe(false);
  });

  it("'→ Live' button disabled when none selected", async () => {
    await renderWithSummaries();
    const btn = screen.getByTestId("dbhist-load-to-live");
    expect(btn).toBeDisabled();
  });

  it("'→ Analysis' button visible when onAddToAnalysis provided", async () => {
    await renderWithSummaries({ onAddToAnalysis: vi.fn() });
    expect(screen.getByTestId("dbhist-load-to-analysis")).toBeInTheDocument();
  });

  it("'→ Analysis' button hidden when onAddToAnalysis not provided", async () => {
    await renderWithSummaries();
    expect(screen.queryByTestId("dbhist-load-to-analysis")).not.toBeInTheDocument();
  });

  it("'→ Analysis' calls onAddToAnalysis with fetched tracks including track_id", async () => {
    mockInvokeResponse("get_trajectories_batch_arrow", buildMockArrowIPC([
      {
        hex_ident: "A1B2C3",
        callsign: "TEST123",
        latitude: 45.5,
        longitude: -73.5,
        altitude: 35000,
        ground_speed: 450,
        track: 90,
        vertical_rate: 0,
        squawk: "1200",
        is_on_ground: false,
        timestamp_ms: BigInt(1705315800000),
        flight_id: "A1B2C3_0",
      },
    ]));

    const onAdd = vi.fn();
    const onSwitch = vi.fn();
    const { user } = await renderWithSummaries({ onAddToAnalysis: onAdd, onSwitchToAnalysis: onSwitch });

    // Select first flight
    await user.click(screen.getByTestId("dbhist-check-A1B2C3_0"));

    // Click "→ Analysis"
    await user.click(screen.getByTestId("dbhist-load-to-analysis"));

    await waitFor(() => {
      expect(onAdd).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ hex_ident: "A1B2C3", track_id: "A1B2C3_0", callsign: "TEST123" }),
        ]),
      );
    });
    expect(onSwitch).toHaveBeenCalled();
  });
});

describe("DBHistoryContent flight segmentation", () => {
  const twoFlightsSameHex: FlightSummary[] = [
    {
      hex_ident: "A1B2C3",
      flight_num: 1,
      flight_id: "A1B2C3_1",
      callsign: "FLT200",
      position_count: 20,
      first_seen_ms: 1705320000000,
      last_seen_ms: 1705323600000,
      min_altitude: 10000,
      max_altitude: 15000,
    },
    {
      hex_ident: "A1B2C3",
      flight_num: 0,
      flight_id: "A1B2C3_0",
      callsign: "FLT100",
      position_count: 42,
      first_seen_ms: 1705315800000,
      last_seen_ms: 1705316100000,
      min_altitude: 30000,
      max_altitude: 35000,
    },
  ];

  function mockFlightBrowse(flights: FlightSummary[] = twoFlightsSameHex) {
    mockInvokeResponse("get_aircraft_summary_arrow", buildAircraftSummaryIPC([sampleSummary]));
    mockInvokeResponse("get_flight_summary_arrow", buildFlightSummaryIPC(flights));
    mockInvokeResponse("get_time_distribution", []);
    mockInvokeResponse("get_hourly_heatmap", []);
    mockInvokeResponse("get_raw_message_count", 0);
  }

  it("two flights for same hex_ident render with distinct keys", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockFlightBrowse();

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-check-A1B2C3_0")).toBeInTheDocument();
      expect(screen.getByTestId("dbhist-check-A1B2C3_1")).toBeInTheDocument();
    });
    // Both render with distinct callsigns
    expect(screen.getByText("FLT100")).toBeInTheDocument();
    expect(screen.getByText("FLT200")).toBeInTheDocument();
  });

  it("selecting one flight doesn't select another of same hex", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockFlightBrowse();

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-check-A1B2C3_0")).toBeInTheDocument();
    });

    // Select only flight 0
    await user.click(screen.getByTestId("dbhist-check-A1B2C3_0"));

    const check0 = screen.getByTestId("dbhist-check-A1B2C3_0") as HTMLInputElement;
    const check1 = screen.getByTestId("dbhist-check-A1B2C3_1") as HTMLInputElement;
    expect(check0.checked).toBe(true);
    expect(check1.checked).toBe(false);
  });

  it("trajectory uses flight's own time range", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockFlightBrowse();
    mockInvokeResponse("get_trajectories_batch_arrow", buildMockArrowIPC([
      {
        hex_ident: "A1B2C3",
        callsign: "FLT100",
        latitude: 45.5,
        longitude: -73.5,
        altitude: 35000,
        ground_speed: 450,
        track: 90,
        vertical_rate: 0,
        squawk: "1200",
        is_on_ground: false,
        timestamp_ms: BigInt(1705315800000),
        flight_id: "A1B2C3_0",
      },
    ]));

    const { invoke } = await import("@tauri-apps/api/core");
    const onLoad = vi.fn();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} onLoadTracks={onLoad} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-load-A1B2C3_0")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-load-A1B2C3_0"));

    await waitFor(() => {
      expect(onLoad).toHaveBeenCalled();
    });

    // Verify batch arrow was called with flight's own time range
    const calls = (invoke as ReturnType<typeof vi.fn>).mock.calls;
    const trajCall = calls.find((c: unknown[]) => c[0] === "get_trajectories_batch_arrow");
    expect(trajCall).toBeDefined();
    const query = trajCall![1].queries[0][0]; // first query tuple's TrajectoryQuery
    expect(query.start_ms).toBe(1705315800000); // flight's first_seen_ms
    expect(query.end_ms).toBe(1705316100000);   // flight's last_seen_ms
  });

  it("loaded tracks have track_id set to flight_id", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockFlightBrowse();
    mockInvokeResponse("get_trajectories_batch_arrow", buildMockArrowIPC([
      {
        hex_ident: "A1B2C3",
        callsign: "FLT100",
        latitude: 45.5,
        longitude: -73.5,
        altitude: 35000,
        ground_speed: 450,
        track: 90,
        vertical_rate: 0,
        squawk: "1200",
        is_on_ground: false,
        timestamp_ms: BigInt(1705315800000),
        flight_id: "A1B2C3_0",
      },
    ]));

    const onLoad = vi.fn();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} onLoadTracks={onLoad} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-preset-24h"));

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-load-A1B2C3_0")).toBeInTheDocument();
    });
    await user.click(screen.getByTestId("dbhist-load-A1B2C3_0"));

    await waitFor(() => {
      expect(onLoad).toHaveBeenCalled();
      const tracks = onLoad.mock.calls[0][0];
      expect(tracks[0].track_id).toBe("A1B2C3_0");
    });
  });
});

describe("DBHistoryContent — display time zone", () => {
  beforeEach(() => {
    localStorage.clear();
    mockInvokeResponse("get_config", { dump1090_tz: "Pacific/Kiritimati" });
  });

  it("selects the zone beside the time range, shared with Settings", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await waitFor(() => expect(screen.getByTestId("dbhist-tz")).toBeInTheDocument());
    expect(screen.getByTestId("dbhist-tz-local")).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByTestId("dbhist-tz-utc"));
    expect(screen.getByTestId("dbhist-tz-utc")).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem("adsb-display-tz")).toBe(JSON.stringify("utc"));
  });

  it("reads the custom range in the selected zone", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    let sent: { start_ms?: number; end_ms?: number } = {};
    mockInvokeResponse("get_hourly_heatmap", (args: { query: { start_ms: number; end_ms: number } }) => {
      sent = args.query;
      return [];
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await waitFor(() => expect(screen.getByTestId("dbhist-tz")).toBeInTheDocument());
    await user.click(screen.getByTestId("dbhist-tz-utc"));
    await user.click(screen.getByTestId("dbhist-preset-custom"));
    const [start, end] = screen.getAllByDisplayValue(/T/) as HTMLInputElement[];
    fireEvent.change(start, { target: { value: "2024-01-15T10:00" } });
    fireEvent.change(end, { target: { value: "2024-01-15T12:00" } });
    expect(start.value).toBe("2024-01-15T10:00");
    await user.click(screen.getByTestId("dbhist-browse-btn"));
    await waitFor(() => expect(sent.start_ms).toBe(Date.UTC(2024, 0, 15, 10)));
    expect(sent.end_ms).toBe(Date.UTC(2024, 0, 15, 12));
  });

  it("re-draws the heatmap in the zone picked after a browse, with no new query", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    let heatmapQueries = 0;
    const now = Date.now();
    const lastHour = Math.floor(now / 3_600_000) - 1;
    mockInvokeResponse("get_hourly_heatmap", () => {
      heatmapQueries += 1;
      const day = Math.floor(lastHour / 24) * 86_400_000;
      return [{ day_ms: day, hour: lastHour % 24, aircraft_count: 5, message_count: 50, raw_message_count: 0, flight_count: 1 }];
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await waitFor(() => expect(screen.getByTestId("dbhist-tz")).toBeInTheDocument());
    await user.click(screen.getByTestId("dbhist-tz-source"));
    await user.click(screen.getByTestId("dbhist-preset-24h"));
    await waitFor(() => expect(screen.getByTestId("heatmap-zone")).toHaveTextContent("Pacific/Kiritimati"));
    await user.click(screen.getByTestId("dbhist-tz-utc"));
    await waitFor(() => expect(screen.getByTestId("heatmap-zone")).toHaveTextContent("UTC"));
    expect(heatmapQueries).toBe(1);
  });
});

describe("DBHistoryContent flight list grid", () => {
  const flights: FlightSummary[] = [
    { ...sampleFlight, flight_id: "A1B2C3_0", position_count: 42, last_seen_ms: 1705316100000 },
    { ...sampleFlight, hex_ident: "D4E5F6", flight_id: "D4E5F6_0", callsign: "OTHER99", position_count: 10, last_seen_ms: 1705316200000 },
    { ...sampleFlight, hex_ident: "778899", flight_id: "778899_0", callsign: null, position_count: 99, last_seen_ms: 1705316000000 },
  ];

  beforeEach(() => {
    localStorage.clear();
  });

  async function renderList(props: Partial<typeof baseProps> = {}) {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses([sampleSummary], flights);
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} {...props} />);
    await waitFor(() => expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument());
    await user.click(screen.getByTestId("dbhist-preset-24h"));
    await waitFor(() => expect(screen.getByTestId("dbhist-load-A1B2C3_0")).toBeInTheDocument());
    return user;
  }

  /** Flight ids in display order. */
  const shownFlights = () =>
    screen.queryAllByTestId(/^dbhist-load-(?!to-)/).map(r => r.getAttribute("data-testid")!.slice("dbhist-load-".length));

  it("shows the flights as a grid, newest last-seen first, like the server", async () => {
    await renderList();
    expect(screen.getByRole("columnheader", { name: /Callsign/ })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /Pts/ })).toBeInTheDocument();
    expect(shownFlights()).toEqual(["D4E5F6_0", "A1B2C3_0", "778899_0"]);
  });

  it("sorts by any column", async () => {
    const user = await renderList();
    await user.click(screen.getByRole("columnheader", { name: /Pts/ }));
    expect(shownFlights()).toEqual(["D4E5F6_0", "A1B2C3_0", "778899_0"]); // 10, 42, 99 points
    await user.click(screen.getByRole("columnheader", { name: /Pts/ }));
    expect(shownFlights()).toEqual(["778899_0", "A1B2C3_0", "D4E5F6_0"]);
  });

  it("narrows the list with the search box, falling back to the hex for flights without a callsign", async () => {
    const user = await renderList();
    await user.type(screen.getByRole("searchbox", { name: "Search rows" }), "other");
    expect(shownFlights()).toEqual(["D4E5F6_0"]);
    await user.clear(screen.getByRole("searchbox", { name: "Search rows" }));
    await user.type(screen.getByRole("searchbox", { name: "Search rows" }), "7788");
    expect(shownFlights()).toEqual(["778899_0"]);
  });

  it("selects with the checkbox without loading the trajectory", async () => {
    const onLoadTracks = vi.fn();
    const user = await renderList({ onLoadTracks });
    await user.click(screen.getByTestId("dbhist-check-A1B2C3_0"));
    expect(screen.getByTestId("dbhist-check-A1B2C3_0")).toBeChecked();
    expect(screen.getByTestId("dbhist-load-A1B2C3_0")).toHaveAttribute("aria-selected", "true");
    expect(onLoadTracks).not.toHaveBeenCalled();
  });

  it("offers Select shown only while a search hides flights, and selects exactly those", async () => {
    const user = await renderList();
    expect(screen.queryByTestId("dbhist-select-shown")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("dbhist-check-A1B2C3_0"));
    await user.type(screen.getByRole("searchbox", { name: "Search rows" }), "other");
    const btn = screen.getByTestId("dbhist-select-shown");
    expect(btn).toHaveTextContent("Select shown (1)");
    await user.click(btn);
    expect(screen.getByTestId("dbhist-check-D4E5F6_0")).toBeChecked();
    // The hidden flight selected earlier is dropped: the selection is the shown rows.
    await user.clear(screen.getByRole("searchbox", { name: "Search rows" }));
    expect(screen.getByTestId("dbhist-check-A1B2C3_0")).not.toBeChecked();
    expect(screen.getByTestId("dbhist-check-D4E5F6_0")).toBeChecked();
  });
});

