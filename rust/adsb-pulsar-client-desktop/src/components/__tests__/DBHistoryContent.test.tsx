import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockInvokeResponse, clearMockResponses } from "@/test/mocks/tauri";
import { DBHistoryContent, INCLUDE_OPENSKY_FLIGHTS_KEY } from "../DBHistoryContent";
import type { StorageStats, AircraftSummary, FlightSummary, RangePreview } from "@/lib/types";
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
  mockInvokeResponse("get_range_preview", samplePreview);
}

const samplePreview: RangePreview = {
  aircraft_count: 1,
  flight_count: 1,
  position_count: 42,
  raw_message_count: 1234,
  opensky_state_count: 0,
  opensky_track_count: 0,
  opensky_track_position_count: 0,
  first_ms: 1705315800000,
  last_ms: 1705316100000,
};

/**
 * Browse a preset (counts only), then Load it: what one preset click did
 * before Browse and Load were split. Waits for the preview, since Load stays
 * disabled until there is one (a click on a disabled button is dropped).
 */
async function loadPreset(user: ReturnType<typeof userEvent.setup>, preset: string) {
  await user.click(await screen.findByTestId(`dbhist-preset-${preset}`));
  const load = await screen.findByTestId("dbhist-range-load");
  await waitFor(() => expect(load).toBeEnabled());
  await user.click(load);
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

  it("Load re-reads the range's counts: OpenSky detail in Analytics, load-time figures in the preview", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const sent: { startMs: number; endMs: number }[] = [];
    let call = 0;
    mockInvokeResponse("get_range_preview", (args: unknown) => {
      sent.push(args as { startMs: number; endMs: number });
      call++;
      // The recorder keeps writing between Browse and Load.
      return { ...samplePreview, raw_message_count: call === 1 ? 1234 : 1240, opensky_state_count: 456, opensky_track_count: 27, opensky_track_position_count: 5310 };
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await loadPreset(user, "48h");

    const tile = await screen.findByTestId("dbhist-summary-opensky");
    expect(within(tile).getByTestId("dbhist-summary-opensky-states")).toHaveTextContent("456");
    expect(within(tile).getByTestId("dbhist-summary-opensky-tracks")).toHaveTextContent("27");
    expect(within(tile).getByTestId("dbhist-summary-opensky-track-positions")).toHaveTextContent("5,310");
    await waitFor(() => expect(screen.getByTestId("dbhist-preview-raw")).toHaveTextContent("1,240"));
    expect(sent).toHaveLength(2);
    for (const r of sent) expect(r.endMs - r.startMs).toBe(48 * 60 * 60 * 1000);
    // Later tests read the first get_time_distribution call; leave none behind.
    const { invoke } = await import("@tauri-apps/api/core");
    (invoke as ReturnType<typeof vi.fn>).mockClear();
  });

  it("Load no longer counts raw messages or OpenSky states on its own", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await screen.findByTestId("dbhist-preset-24h");
    const before = await callCount();
    await loadPreset(user, "24h");
    await waitFor(() => expect(screen.getByText("TEST123")).toBeInTheDocument());
    const calls = await callsSince(before);
    expect(calls).not.toContain("get_raw_message_count");
    expect(calls).not.toContain("get_opensky_state_count");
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
    await loadPreset(user, "24h");

    await waitFor(() => expect(onSummariesLoaded).toHaveBeenCalledWith([sampleSummary]));
  });

  it("Rejected Positions sits between the analytics and Status Timeline", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await loadPreset(user, "24h");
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
    await loadPreset(user, "24h");
    const analytics = await screen.findByTestId("dbhist-analytics");
    const rates = screen.getByTestId("dbhist-message-rates");
    expect(rates.parentElement).toBe(analytics.parentElement);
    expect(analytics.nextElementSibling).toBe(rates);
    expect(rates.tagName).toBe("DETAILS");
  });

  const rateStatsAnswer = {
    resolution_s: 1,
    bucket_width_ms: 300_000,
    offline_gap_ms: 105_000,
    summary: { mean: 12, stddev: 3, p05: 2, p50: 11, p95: 20, max: 31, active_seconds: 80_000, offline_seconds: 6_400 },
    buckets: [{ bucket_ms: 0, mean: 12, stddev: 3, p05: 2, p50: 11, p95: 20, max: 31 }],
    histogram: [{ lo: 0, hi: 10, count: 80_000 }],
  };

  it("Message Rates is closed by default and queries the loaded range once opened", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const queries: { start_ms: number; end_ms: number; metric: string }[] = [];
    mockInvokeResponse("get_rate_stats", ({ query }: { query: { start_ms: number; end_ms: number; metric: string } }) => {
      queries.push(query);
      return rateStatsAnswer;
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await loadPreset(user, "24h");
    const section = await screen.findByTestId("dbhist-message-rates");
    expect(section).not.toHaveAttribute("open");
    expect(queries).toHaveLength(0);

    await user.click(screen.getByText("Message Rates"));
    expect(await screen.findByTestId("rate-stats-table")).toBeInTheDocument();
    expect(queries.map((q) => q.metric).sort()).toEqual(["opensky_states", "positions", "raw_messages"]);
    // The loaded range, not the popover's own.
    expect(queries[0].end_ms - queries[0].start_ms).toBe(24 * 3_600_000);
  });

  it("Message Rates waits for Load, and a new preview does not query it", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const queries: { start_ms: number; end_ms: number }[] = [];
    mockInvokeResponse("get_rate_stats", ({ query }: { query: { start_ms: number; end_ms: number } }) => {
      queries.push(query);
      return rateStatsAnswer;
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await user.click(await screen.findByTestId("dbhist-preset-1w"));
    await waitFor(() => expect(screen.getByTestId("dbhist-range-load")).toBeEnabled());

    await user.click(screen.getByText("Message Rates"));
    expect(screen.getByTestId("dbhist-rates-wait")).toBeInTheDocument();
    expect(queries).toHaveLength(0);

    await user.click(screen.getByTestId("dbhist-range-load"));
    expect(await screen.findByTestId("rate-stats-table")).toBeInTheDocument();
    expect(queries[0].end_ms - queries[0].start_ms).toBe(7 * 24 * 3_600_000);

    const asked = queries.length;
    await user.click(screen.getByTestId("dbhist-preset-48h"));
    await waitFor(() => expect(screen.getByTestId("dbhist-rates-wait")).toBeInTheDocument());
    expect(queries).toHaveLength(asked);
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
    mockBrowseResponses();
    const queries: { start_ms: number; end_ms: number }[] = [];
    const answer = {
      total: 1,
      rows: [{
        hex_ident: "4CAE9A", callsign: null, latitude: 83.72, longitude: 58.21,
        altitude: 39000, timestamp_ms: Date.now() - 60_000, source_id: "dev",
        reason: "out_of_range", distance_nm: 2402, rejected_at_ms: Date.now(),
      }],
    };
    mockInvokeResponse("get_rejected_positions", ({ query }: { query: { start_ms: number; end_ms: number } }) => {
      queries.push(query);
      return answer;
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    const section = await screen.findByTestId("dbhist-rejected-positions");
    expect(section).not.toHaveAttribute("open");
    expect(screen.queryByTestId("rejected-row")).not.toBeInTheDocument();

    // Open before any Load: it waits, and queries nothing.
    await user.click(screen.getByText("Rejected Positions"));
    expect(screen.getByTestId("dbhist-rejected-wait")).toBeInTheDocument();
    expect(queries).toHaveLength(0);

    await loadPreset(user, "24h");
    expect(await screen.findByTestId("rejected-row")).toHaveTextContent("4CAE9A");
    expect(queries[0].end_ms - queries[0].start_ms).toBe(24 * 3_600_000);
  });

  it("Rejected Positions keeps the loaded range while the inputs are edited", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const queries: { start_ms: number; end_ms: number }[] = [];
    mockInvokeResponse("get_rejected_positions", ({ query }: { query: { start_ms: number; end_ms: number } }) => {
      queries.push(query);
      return { total: 0, rows: [] };
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await user.click(await screen.findByTestId("dbhist-preset-custom"));
    await user.click(screen.getByTestId("dbhist-browse-btn"));
    await waitFor(() => expect(screen.getByTestId("dbhist-range-load")).toBeEnabled());
    await user.click(screen.getByTestId("dbhist-range-load"));
    await user.click(screen.getByText("Rejected Positions"));
    await waitFor(() => expect(queries).toHaveLength(1));

    const start = screen.getByLabelText("Start");
    fireEvent.change(start, { target: { value: "2020-01-01T00:00" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(queries).toHaveLength(1);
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
    mockBrowseResponses();
    await loadPreset(user, "24h");
    await user.click(await screen.findByText("Rejected Positions"));
    await user.click(await screen.findByRole("button", { name: "Show all" }));
    expect(onRejectedShownChange).toHaveBeenLastCalledWith([row]);
  });

  /** The invoke calls made since `from` (the mock keeps every earlier test's). */
  async function callsSince(from: number): Promise<string[]> {
    const { invoke } = await import("@tauri-apps/api/core");
    return (invoke as ReturnType<typeof vi.fn>).mock.calls.slice(from).map((c: unknown[]) => c[0] as string);
  }
  async function callCount(): Promise<number> {
    const { invoke } = await import("@tauri-apps/api/core");
    return (invoke as ReturnType<typeof vi.fn>).mock.calls.length;
  }
  const HEAVY = ["get_aircraft_summary_arrow", "get_flight_summary_arrow", "get_hourly_heatmap", "get_detection_range", "get_time_distribution"];

  it("a preset click previews the range: counts only, nothing computed", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const onBrowse = vi.fn();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} onBrowse={onBrowse} receiverLat={45} receiverLon={-73} />);
    await screen.findByTestId("dbhist-preset-48h");

    const before = await callCount();
    await user.click(screen.getByTestId("dbhist-preset-48h"));

    await waitFor(() => expect(screen.getByTestId("dbhist-preview-raw")).toHaveTextContent("1,234"));
    const calls = await callsSince(before);
    expect(calls).toContain("get_range_preview");
    expect(calls.filter((c) => HEAVY.includes(c))).toEqual([]);
    expect(onBrowse).not.toHaveBeenCalled();
    expect(screen.queryByTestId("dbhist-track-list")).not.toBeInTheDocument();
    expect(screen.getByTestId("dbhist-range-load")).toBeEnabled();
  });

  it("previews the preset's whole range", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    let sent: { startMs: number; endMs: number } | undefined;
    mockInvokeResponse("get_range_preview", (args: unknown) => {
      sent = args as { startMs: number; endMs: number };
      return samplePreview;
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await user.click(await screen.findByTestId("dbhist-preset-1w"));
    await waitFor(() => expect(sent).toBeDefined());
    expect(sent!.endMs - sent!.startMs).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("Load computes what the preview did not", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} receiverLat={45} receiverLon={-73} />);
    await screen.findByTestId("dbhist-preset-24h");
    mockInvokeResponse("get_detection_range", []);

    const before = await callCount();
    await loadPreset(user, "24h");
    await waitFor(() => expect(screen.getByText("TEST123")).toBeInTheDocument());
    const calls = await callsSince(before);
    for (const c of HEAVY) expect(calls).toContain(c);
  });

  it("lists the flights before the charts' queries answer", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    // The charts' queries hang until released; the flight list's does not.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const held = (answer: unknown) => async () => { await gate; return answer; };
    mockInvokeResponse("get_aircraft_summary_arrow", held(buildAircraftSummaryIPC([sampleSummary])));
    mockInvokeResponse("get_time_distribution", held([{ bucket_ms: 1705315800000, count: 3 }]));
    mockInvokeResponse("get_hourly_heatmap", held([]));
    mockInvokeResponse("get_message_type_distribution", held([]));
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await loadPreset(user, "24h");

    expect(await screen.findByText("TEST123")).toBeInTheDocument();
    expect(screen.queryByTestId("dbhist-analytics")).not.toBeInTheDocument();
    // Still loading: what follows Load waits for all of it.
    expect(screen.getByTestId("dbhist-range-load")).toHaveTextContent("Loading…");

    release();
    expect(await screen.findByTestId("dbhist-analytics")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("dbhist-range-load")).toHaveTextContent("Reload"));
  });

  it("says when the preview failed, and still allows a load", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    mockInvokeResponse("get_range_preview", () => {
      throw new Error("preview boom");
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await loadPreset(user, "24h");
    expect(screen.getByTestId("dbhist-preview-error")).toHaveTextContent("preview boom");
    await waitFor(() => expect(screen.getByText("TEST123")).toBeInTheDocument());
  });

  it("a new preview clears the flights an earlier load listed", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await loadPreset(user, "24h");
    await waitFor(() => expect(screen.getByTestId("dbhist-track-list")).toBeInTheDocument());

    await user.click(screen.getByTestId("dbhist-preset-48h"));
    await waitFor(() => expect(screen.queryByTestId("dbhist-track-list")).not.toBeInTheDocument());
    expect(screen.queryByTestId("dbhist-analytics")).not.toBeInTheDocument();
  });

  it("a granularity or metric change re-queries only the histogram", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();
    mockInvokeResponse("get_time_distribution", [{ bucket_ms: Date.now() - 3_600_000, count: 3 }]);
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);
    await loadPreset(user, "24h");
    await screen.findByTestId("dbhist-gran-4h");

    let before = await callCount();
    await user.click(screen.getByTestId("dbhist-gran-4h"));
    await waitFor(async () => expect(await callsSince(before)).toContain("get_time_distribution"));
    let calls = await callsSince(before);
    expect(new Set(calls)).toEqual(new Set(["get_time_distribution", "get_message_type_distribution"]));
    const { invoke } = await import("@tauri-apps/api/core");
    const dist = (invoke as ReturnType<typeof vi.fn>).mock.calls.findLast((c: unknown[]) => c[0] === "get_time_distribution");
    expect(dist![1].query.num_buckets).toBe(6);

    before = await callCount();
    await user.click(screen.getByTestId("dbhist-metric-aircraft"));
    await waitFor(async () => expect(await callsSince(before)).toContain("get_time_distribution"));
    calls = await callsSince(before);
    expect(new Set(calls)).toEqual(new Set(["get_time_distribution", "get_message_type_distribution"]));
    // The flight list was not fetched again.
    expect(screen.getByText("TEST123")).toBeInTheDocument();
  });

  it("loading a preset lists its flights", async () => {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses();

    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument();
    });

    await loadPreset(user, "24h");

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
    await waitFor(() => expect(screen.getByTestId("dbhist-range-load")).toBeEnabled());
    await user.click(screen.getByTestId("dbhist-range-load"));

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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

    await loadPreset(user, "48h");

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
    await loadPreset(user, "24h");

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

    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await loadPreset(user, "24h");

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
    await waitFor(() => expect(screen.getByTestId("dbhist-range-load")).toBeEnabled());
    await user.click(screen.getByTestId("dbhist-range-load"));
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
    await loadPreset(user, "24h");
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
    await loadPreset(user, "24h");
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


/** Stored OpenSky states, as `query_opensky_history_arrow` sends them. */
function openSkyStatesIPC(states: { icao24: string; timeS: number; callsign: string | null; alt: number | null }[]): ArrayBuffer {
  const table = makeTable({
    icao24: vectorFromArray(states.map(s => s.icao24), new Utf8()),
    time_position_s: vectorFromArray(states.map(s => BigInt(s.timeS)), new Int64()),
    fetched_ms: vectorFromArray(states.map(() => BigInt(0)), new Int64()),
    data_time_s: vectorFromArray(states.map(() => BigInt(0)), new Int64()),
    callsign: vectorFromArray(states.map(s => s.callsign), new Utf8()),
    latitude: vectorFromArray(states.map(() => 47), new Float64()),
    longitude: vectorFromArray(states.map(() => -2), new Float64()),
    altitude_ft: vectorFromArray(states.map(s => s.alt), new Float64()),
    ground_speed_kt: vectorFromArray(states.map(() => 450), new Float64()),
    track_deg: vectorFromArray(states.map(() => 270), new Float64()),
    vertical_rate_fpm: vectorFromArray(states.map(() => null), new Float64()),
    on_ground: vectorFromArray(states.map(() => false), new Bool()),
    matched: vectorFromArray(states.map(() => "icao24"), new Utf8()),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- makeTable generics don't match Vector types
  } as any);
  const u8 = tableToIPC(table, "stream");
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
}

describe("DBHistoryContent flight sources", () => {
  // A1B2C3_0 (1705315800–1705316100 s) is overlapped by an OpenSky state: Mixed.
  // D4E5F6_0 has none: Receiver. 3c6444 was only ever fetched: an OpenSky row.
  const flights: FlightSummary[] = [
    sampleFlight,
    { ...sampleFlight, hex_ident: "D4E5F6", flight_id: "D4E5F6_0", callsign: "OTHER99" },
  ];
  const states = [
    { icao24: "a1b2c3", timeS: 1705315900, callsign: "TEST123 ", alt: 34000 },
    { icao24: "3c6444", timeS: 1705300000, callsign: "DLH9LF  ", alt: 35000 },
    { icao24: "3c6444", timeS: 1705300060, callsign: "DLH9LF  ", alt: 36000 },
  ];
  let trajectoryQueries: unknown[];

  let openSkyQueries: number;
  /** What `query_opensky_tracks_history` answers: the stored /tracks flights. */
  let fetchedFlights: unknown;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(INCLUDE_OPENSKY_FLIGHTS_KEY, "true");
    clearMockResponses();
    trajectoryQueries = [];
    openSkyQueries = 0;
    fetchedFlights = [];
  });

  async function renderList(props: Record<string, unknown> = {}, openSky: ArrayBuffer | null = openSkyStatesIPC(states)) {
    mockInvokeResponse("get_storage_stats", sampleStats);
    mockBrowseResponses([sampleSummary], flights);
    if (openSky) {
      mockInvokeResponse("query_opensky_history_arrow", () => {
        openSkyQueries++;
        return openSky;
      });
    }
    mockInvokeResponse("query_opensky_tracks_history", fetchedFlights);
    mockInvokeResponse("get_trajectories_batch_arrow", (args: { queries: unknown }) => {
      trajectoryQueries.push(args.queries);
      return buildMockArrowIPC([
        { hex_ident: "A1B2C3", callsign: "TEST123", latitude: 45.5, longitude: -73.5, altitude: 35000, ground_speed: 450,
          track: 90, vertical_rate: 0, squawk: null, is_on_ground: false, timestamp_ms: BigInt(1705315800000), flight_id: "A1B2C3_0" },
      ]);
    });
    const user = userEvent.setup();
    render(<DBHistoryContent {...baseProps} {...props} />);
    await waitFor(() => expect(screen.getByTestId("dbhist-preset-24h")).toBeInTheDocument());
    await loadPreset(user, "24h");
    await waitFor(() => expect(screen.getByTestId("dbhist-load-A1B2C3_0")).toBeInTheDocument());
    return user;
  }

  const sourceOf = (flightId: string) => within(screen.getByTestId(`dbhist-load-${flightId}`)).getByTestId("dbhist-source").textContent;

  it("lists OpenSky-only flights beside the receiver's, each with its source", async () => {
    await renderList();
    await waitFor(() => expect(screen.getByTestId("dbhist-load-osky:3C6444_0")).toBeInTheDocument());
    expect(sourceOf("A1B2C3_0")).toBe("Mixed");
    expect(sourceOf("D4E5F6_0")).toBe("Receiver");
    expect(sourceOf("osky:3C6444_0")).toBe("OpenSky");
    expect(within(screen.getByTestId("dbhist-load-osky:3C6444_0")).getByText("DLH9LF")).toBeInTheDocument();
  });

  it("lists a flight known only from /tracks as an OpenSky flight", async () => {
    // Inside the 24 h window the browse asks for.
    const t0 = Math.floor(Date.now() / 1000) - 3600;
    fetchedFlights = [{
      icao24: "4ca7b2", callsign: "RYR1AB", start_time_s: t0, end_time_s: t0 + 600, fetched_ms: 0, waypoint_count: 2,
      path_json: JSON.stringify([t0, t0 + 600].map((time) => ({ time, latitude: 48, longitude: -1, altitude_ft: 30000, track_deg: 90, on_ground: false }))),
    }];
    await renderList();
    await waitFor(() => expect(screen.getByTestId("dbhist-load-osky:4CA7B2_0")).toBeInTheDocument());
    expect(sourceOf("osky:4CA7B2_0")).toBe("OpenSky");
    expect(within(screen.getByTestId("dbhist-load-osky:4CA7B2_0")).getByText("RYR1AB")).toBeInTheDocument();
  });

  it("filters the list by source", async () => {
    const user = await renderList();
    await waitFor(() => expect(screen.getByTestId("dbhist-load-osky:3C6444_0")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: /Filters/ }));
    await user.click(screen.getByRole("button", { name: "Source filter: all" }));
    const choices = within(screen.getByRole("group", { name: "Source values" })).getAllByRole("checkbox");
    expect(choices.map(c => c.closest("label")!.textContent)).toEqual(["Receiver", "OpenSky", "Mixed"]);
    await user.click(screen.getByRole("checkbox", { name: "Receiver" }));
    await user.click(screen.getByRole("checkbox", { name: "Mixed" }));
    expect(screen.queryByTestId("dbhist-load-A1B2C3_0")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dbhist-load-D4E5F6_0")).not.toBeInTheDocument();
    expect(screen.getByTestId("dbhist-load-osky:3C6444_0")).toBeInTheDocument();
  });

  it("loads an OpenSky flight from what the browse fetched, with no trajectory query", async () => {
    const onLoadTracks = vi.fn();
    const user = await renderList({ onLoadTracks });
    await waitFor(() => expect(screen.getByTestId("dbhist-load-osky:3C6444_0")).toBeInTheDocument());
    await user.click(screen.getByTestId("dbhist-load-osky:3C6444_0"));
    await waitFor(() => expect(onLoadTracks).toHaveBeenCalled());
    expect(trajectoryQueries).toHaveLength(0);
    const [tracks] = onLoadTracks.mock.calls[0];
    expect(tracks).toEqual([expect.objectContaining({ track_id: "osky:3C6444_0", source: "opensky" })]);
    expect(tracks[0].positions).toHaveLength(2);
  });

  it("loads a Mixed flight as the receiver's track and OpenSky's, kept apart", async () => {
    const onLoadTracks = vi.fn();
    const user = await renderList({ onLoadTracks });
    await waitFor(() => expect(sourceOf("A1B2C3_0")).toBe("Mixed"));
    await user.click(screen.getByTestId("dbhist-load-A1B2C3_0"));
    await waitFor(() => expect(onLoadTracks).toHaveBeenCalled());
    const ids = onLoadTracks.mock.calls[0][0].map((t: { track_id: string }) => t.track_id);
    expect(ids).toEqual(["A1B2C3_0", "osky:A1B2C3_0"]);
  });

  it("→ Live loads the OpenSky flights selected and queries only the receiver's", async () => {
    const onLoadTracks = vi.fn();
    const user = await renderList({ onLoadTracks });
    await waitFor(() => expect(screen.getByTestId("dbhist-load-osky:3C6444_0")).toBeInTheDocument());
    await user.click(screen.getByTestId("dbhist-check-osky:3C6444_0"));
    await user.click(screen.getByTestId("dbhist-check-A1B2C3_0"));
    await user.click(screen.getByTestId("dbhist-load-to-live"));
    await waitFor(() => expect(onLoadTracks).toHaveBeenCalled());
    expect(trajectoryQueries).toEqual([[[expect.objectContaining({ hex_ident: "A1B2C3" }), "A1B2C3_0"]]]);
    const ids = onLoadTracks.mock.calls[0][0].map((t: { track_id: string }) => t.track_id).sort();
    expect(ids).toEqual(["A1B2C3_0", "osky:3C6444_0", "osky:A1B2C3_0"]);
  });

  it("counts the flights listed per source, beside the total", async () => {
    await renderList();
    await waitFor(() => expect(screen.getByTestId("dbhist-load-osky:3C6444_0")).toBeInTheDocument());
    expect(screen.getByTestId("dbhist-flights-loaded")).toHaveTextContent("Flights (3)");
    expect(screen.getByTestId("dbhist-flights-loaded-receiver")).toHaveTextContent("1 Receiver");
    expect(screen.getByTestId("dbhist-flights-loaded-mixed")).toHaveTextContent("1 Mixed");
    expect(screen.getByTestId("dbhist-flights-loaded-opensky")).toHaveTextContent("1 OpenSky");
  });

  it("leaves out the sources no flight has", async () => {
    localStorage.removeItem(INCLUDE_OPENSKY_FLIGHTS_KEY);
    await renderList();
    expect(screen.getByTestId("dbhist-flights-loaded")).toHaveTextContent("Flights (2)");
    expect(screen.getByTestId("dbhist-flights-loaded-receiver")).toHaveTextContent("2 Receiver");
    expect(screen.queryByTestId("dbhist-flights-loaded-mixed")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dbhist-flights-loaded-opensky")).not.toBeInTheDocument();
  });

  it("is off by default: no OpenSky query, every flight Receiver", async () => {
    localStorage.removeItem(INCLUDE_OPENSKY_FLIGHTS_KEY);
    await renderList();
    expect(screen.getByTestId("dbhist-include-opensky")).not.toBeChecked();
    expect(openSkyQueries).toBe(0);
    expect(sourceOf("A1B2C3_0")).toBe("Receiver");
    expect(screen.queryByTestId(/^dbhist-load-osky:/)).not.toBeInTheDocument();
  });

  it("browses again when turned on, adds the OpenSky flights and remembers the choice", async () => {
    localStorage.removeItem(INCLUDE_OPENSKY_FLIGHTS_KEY);
    const user = await renderList();
    await user.click(screen.getByTestId("dbhist-include-opensky"));
    await waitFor(() => expect(screen.getByTestId("dbhist-load-osky:3C6444_0")).toBeInTheDocument());
    expect(openSkyQueries).toBe(1);
    expect(sourceOf("A1B2C3_0")).toBe("Mixed");
    expect(localStorage.getItem(INCLUDE_OPENSKY_FLIGHTS_KEY)).toBe("true");

    await user.click(screen.getByTestId("dbhist-include-opensky"));
    await waitFor(() => expect(screen.queryByTestId("dbhist-load-osky:3C6444_0")).not.toBeInTheDocument());
    expect(sourceOf("A1B2C3_0")).toBe("Receiver");
    expect(openSkyQueries).toBe(1);
  });

  it("lists the receiver's flights alone when OpenSky history can't be read", async () => {
    await renderList({}, null);
    expect(sourceOf("A1B2C3_0")).toBe("Receiver");
    expect(sourceOf("D4E5F6_0")).toBe("Receiver");
    expect(screen.queryByTestId(/^dbhist-load-osky:/)).not.toBeInTheDocument();
  });
});
