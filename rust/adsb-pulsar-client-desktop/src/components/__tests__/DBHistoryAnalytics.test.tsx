import { beforeEach, describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DBHistoryAnalytics } from "../DBHistoryAnalytics";
import type { AircraftSummary, AircraftTrack, DetectionRangeSector, FlightSummary, HourlyHeatmapCell } from "@/lib/types";

function makeSummary(overrides: Partial<AircraftSummary> = {}): AircraftSummary {
  return {
    hex_ident: "A1B2C3",
    callsign: "TEST",
    position_count: 10,
    first_seen_ms: 1705315800000,
    last_seen_ms: 1705316100000,
    min_altitude: 30000,
    max_altitude: 35000,
    ...overrides,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const JAN15 = Date.UTC(2024, 0, 15);

function makeCell(
  day_ms: number,
  hour: number,
  aircraft_count: number,
  message_count: number,
  raw_message_count: number = 0,
): HourlyHeatmapCell {
  return { day_ms, hour, aircraft_count, message_count, raw_message_count };
}

describe("DBHistoryAnalytics — Summary stats", () => {
  const defaultProps = {
    summaries: [makeSummary({ position_count: 42 })],
    timeBuckets: [],
    tzName: "UTC",
  };

  const flight = (first: number, last: number): FlightSummary => ({
    hex_ident: "A1B2C3", flight_num: 0, flight_id: `A1B2C3_${first}`, callsign: null,
    position_count: 2, first_seen_ms: first, last_seen_ms: last, min_altitude: null, max_altitude: null,
  });
  const osky = (first: number, last: number) =>
    ({ hex_ident: "3C6444", positions: [], first_seen: first, last_seen: last, message_count: 0, source: "opensky" }) as unknown as AircraftTrack;
  const H = 3_600_000;

  it("shows durations and OpenSky detail, not the counts the Browse preview already shows", () => {
    render(<DBHistoryAnalytics {...defaultProps} flightSummaries={[flight(0, H)]} />);
    for (const label of ["Aircraft", "Positions", "Raw Msgs"]) {
      expect(screen.queryByText(label, { selector: "div.uppercase" })).toBeNull();
    }
    expect(screen.queryByText("Flights", { selector: "div.uppercase" })).toBeNull();
    expect(screen.getByTestId("dbhist-summary-avg-duration")).toBeInTheDocument();
    expect(screen.getByTestId("dbhist-summary-max-duration")).toBeInTheDocument();
  });

  it("gives average and longest flight per source, receiver then OpenSky", () => {
    render(
      <DBHistoryAnalytics
        {...defaultProps}
        flightSummaries={[flight(0, H), flight(0, 3 * H)]}
        openSkyTracks={[osky(0, 30 * 60_000), osky(0, 90 * 60_000)]}
      />,
    );
    const avg = screen.getByTestId("dbhist-summary-avg-duration");
    expect(within(avg).getByTestId("dbhist-duration-receiver")).toHaveTextContent("2.0h");
    expect(within(avg).getByTestId("dbhist-duration-opensky")).toHaveTextContent("1.0h");
    const max = screen.getByTestId("dbhist-summary-max-duration");
    expect(within(max).getByTestId("dbhist-duration-receiver")).toHaveTextContent("3.0h");
    expect(within(max).getByTestId("dbhist-duration-opensky")).toHaveTextContent("1.5h");
  });

  it("reads '—' for OpenSky durations when no OpenSky flight was loaded", () => {
    render(<DBHistoryAnalytics {...defaultProps} flightSummaries={[flight(0, H)]} />);
    const avg = within(screen.getByTestId("dbhist-summary-avg-duration"));
    expect(avg.getByTestId("dbhist-duration-opensky")).toHaveTextContent("—");
    expect(avg.getByTestId("dbhist-duration-opensky")).toHaveAttribute("title", expect.stringMatching(/Include OpenSky flights/));
  });

  it("shows OpenSky states, tracks and track positions only when the range holds any", () => {
    const { rerender } = render(<DBHistoryAnalytics {...defaultProps} openSky={{ states: 0, tracks: 0, trackPositions: 0 }} />);
    expect(screen.queryByTestId("dbhist-summary-opensky")).toBeNull();
    rerender(<DBHistoryAnalytics {...defaultProps} openSky={{ states: 2048, tracks: 27, trackPositions: 5310 }} />);
    const tile = screen.getByTestId("dbhist-summary-opensky");
    expect(within(tile).getByTestId("dbhist-summary-opensky-states")).toHaveTextContent("2,048");
    expect(within(tile).getByTestId("dbhist-summary-opensky-tracks")).toHaveTextContent("27");
    expect(within(tile).getByTestId("dbhist-summary-opensky-track-positions")).toHaveTextContent("5,310");
  });

  it("offers OpenSky states as a histogram metric", () => {
    render(
      <DBHistoryAnalytics
        {...defaultProps}
        timeBuckets={[{ bucket_ms: 1_705_315_800_000, count: 3 }]}
        timeMetric="positions"
        onTimeMetricChange={() => {}}
      />,
    );
    expect(screen.getByTestId("dbhist-metric-opensky_states")).toHaveTextContent("OpenSky");
  });

});

describe("DBHistoryAnalytics — Activity Heatmap", () => {
  const defaultProps = {
    summaries: [makeSummary()],
    timeBuckets: [],
    tzName: "UTC",
  };

  it("renders heatmap section when cells are provided", () => {
    const cells = [makeCell(JAN15, 10, 5, 100)];
    render(
      <DBHistoryAnalytics
        {...defaultProps}
        heatmapCells={cells}
        startMs={JAN15}
        endMs={JAN15 + DAY_MS}
      />,
    );
    // Open the details
    const details = screen.getByTestId("dbhist-analytics");
    details.setAttribute("open", "");
    expect(screen.getByTestId("heatmap-section")).toBeInTheDocument();
    expect(screen.getByText("Activity Heatmap")).toBeInTheDocument();
  });

  it("does not render heatmap when no cells", () => {
    render(<DBHistoryAnalytics {...defaultProps} heatmapCells={[]} startMs={JAN15} endMs={JAN15 + DAY_MS} />);
    const details = screen.getByTestId("dbhist-analytics");
    details.setAttribute("open", "");
    expect(screen.queryByTestId("heatmap-section")).not.toBeInTheDocument();
  });

  it("does not render heatmap when cells prop is undefined", () => {
    render(<DBHistoryAnalytics {...defaultProps} />);
    const details = screen.getByTestId("dbhist-analytics");
    details.setAttribute("open", "");
    expect(screen.queryByTestId("heatmap-section")).not.toBeInTheDocument();
  });

  it("shows Aircraft/Messages/Raw Msgs toggle", () => {
    const cells = [makeCell(JAN15, 10, 5, 100, 300)];
    render(
      <DBHistoryAnalytics
        {...defaultProps}
        heatmapCells={cells}
        startMs={JAN15}
        endMs={JAN15 + DAY_MS}
      />,
    );
    const details = screen.getByTestId("dbhist-analytics");
    details.setAttribute("open", "");
    expect(screen.getByTestId("heatmap-metric-toggle")).toBeInTheDocument();
    expect(screen.getByTestId("heatmap-metric-aircraft")).toBeInTheDocument();
    expect(screen.getByTestId("heatmap-metric-messages")).toBeInTheDocument();
    expect(screen.getByTestId("heatmap-metric-raw_messages")).toBeInTheDocument();
  });

  it("toggles between aircraft, messages, and raw_messages metric", async () => {
    const user = userEvent.setup();
    const cells = [makeCell(JAN15, 10, 5, 100, 300)];
    render(
      <DBHistoryAnalytics
        {...defaultProps}
        heatmapCells={cells}
        startMs={JAN15}
        endMs={JAN15 + DAY_MS}
      />,
    );
    const details = screen.getByTestId("dbhist-analytics");
    details.setAttribute("open", "");

    // Aircraft button should be active initially (cyan text)
    const aircraftBtn = screen.getByTestId("heatmap-metric-aircraft");
    const messagesBtn = screen.getByTestId("heatmap-metric-messages");
    const rawBtn = screen.getByTestId("heatmap-metric-raw_messages");
    expect(aircraftBtn.className).toContain("text-cyan-300");

    // Click Messages
    await user.click(messagesBtn);
    expect(messagesBtn.className).toContain("text-cyan-300");

    // Click Raw Msgs
    await user.click(rawBtn);
    expect(rawBtn.className).toContain("text-cyan-300");
  });

  it("renders correct number of hour columns", () => {
    const cells = [makeCell(JAN15, 10, 5, 100)];
    const { container } = render(
      <DBHistoryAnalytics
        {...defaultProps}
        heatmapCells={cells}
        startMs={JAN15}
        endMs={JAN15 + DAY_MS}
      />,
    );
    const details = screen.getByTestId("dbhist-analytics");
    details.setAttribute("open", "");
    // Header row has 24 hour labels (0–23)
    const hourHeaders = container.querySelectorAll("[data-testid='heatmap-section'] .inline-grid > div");
    // First row: 1 label + 24 hours = 25, then data rows
    // Just check that "23" appears (last hour) and "0" appears (first hour)
    expect(screen.getByText("23")).toBeInTheDocument();
    expect(screen.getAllByText("0").length).toBeGreaterThanOrEqual(1);
    expect(hourHeaders.length).toBeGreaterThanOrEqual(25);
  });
});

describe("DBHistoryAnalytics — Raw message types", () => {
  const T0 = Date.UTC(2024, 0, 15, 10, 0);
  const T1 = Date.UTC(2024, 0, 15, 11, 0);
  const typeRows = [
    { bucket_ms: T0, transmission_type: 3, count: 6 },
    { bucket_ms: T0, transmission_type: 4, count: 2 },
    { bucket_ms: T1, transmission_type: 3, count: 2 },
  ];
  const rawProps = {
    summaries: [makeSummary()],
    timeBuckets: [
      { bucket_ms: T0, count: 8 },
      { bucket_ms: T1, count: 2 },
    ],
    tzName: "UTC",
    timeMetric: "raw_messages" as const,
    onTimeMetricChange: () => {},
    messageTypeBuckets: typeRows,
  };

  beforeEach(() => {
    localStorage.clear();
  });

  it("offers a 'By type' toggle on the Raw Msgs histogram, stacked by default, with a legend", () => {
    render(<DBHistoryAnalytics {...rawProps} />);
    const toggle = screen.getByTestId("dbhist-stack-toggle");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    const legend = screen.getByTestId("dbhist-type-legend");
    // Only the types present in the range are listed
    expect(legend).toHaveTextContent("MSG3 Position");
    expect(legend).toHaveTextContent("MSG4 Velocity");
    expect(legend).not.toHaveTextContent("MSG1 ID");
  });

  it("toggling off hides the legend and remembers the choice", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<DBHistoryAnalytics {...rawProps} />);
    await user.click(screen.getByTestId("dbhist-stack-toggle"));
    expect(screen.getByTestId("dbhist-stack-toggle")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("dbhist-type-legend")).not.toBeInTheDocument();
    unmount();
    render(<DBHistoryAnalytics {...rawProps} />);
    expect(screen.getByTestId("dbhist-stack-toggle")).toHaveAttribute("aria-pressed", "false");
  });

  it("each legend type is a single-click toggle, on by default", async () => {
    const user = userEvent.setup();
    render(<DBHistoryAnalytics {...rawProps} />);
    const t3 = screen.getByTestId("dbhist-type-legend-t3");
    const t4 = screen.getByTestId("dbhist-type-legend-t4");
    expect(t3).toHaveAttribute("aria-pressed", "true");
    expect(t4).toHaveAttribute("aria-pressed", "true");

    await user.click(t4);
    expect(t4).toHaveAttribute("aria-pressed", "false");
    expect(t3).toHaveAttribute("aria-pressed", "true");

    await user.click(t4);
    expect(t4).toHaveAttribute("aria-pressed", "true");
  });

  describe("double-click", () => {
    const threeTypes = {
      ...rawProps,
      messageTypeBuckets: [...typeRows, { bucket_ms: T1, transmission_type: 1, count: 1 }],
    };
    const pressed = (key: string) => screen.getByTestId(`dbhist-type-legend-${key}`).getAttribute("aria-pressed");

    it("with every type on, switches off all the others", async () => {
      const user = userEvent.setup();
      render(<DBHistoryAnalytics {...threeTypes} />);
      await user.dblClick(screen.getByTestId("dbhist-type-legend-t3"));
      expect([pressed("t1"), pressed("t3"), pressed("t4")]).toEqual(["false", "true", "false"]);
    });

    it("with any type off, switches every type back on", async () => {
      const user = userEvent.setup();
      render(<DBHistoryAnalytics {...threeTypes} />);
      await user.click(screen.getByTestId("dbhist-type-legend-t4"));
      await user.dblClick(screen.getByTestId("dbhist-type-legend-t1"));
      expect([pressed("t1"), pressed("t3"), pressed("t4")]).toEqual(["true", "true", "true"]);
    });

    it("works from a type that is currently off", async () => {
      const user = userEvent.setup();
      render(<DBHistoryAnalytics {...threeTypes} />);
      await user.dblClick(screen.getByTestId("dbhist-type-legend-t3")); // isolate t3
      await user.dblClick(screen.getByTestId("dbhist-type-legend-t4")); // t4 is off
      expect([pressed("t1"), pressed("t3"), pressed("t4")]).toEqual(["true", "true", "true"]);
    });

    it("alternates isolate / show all", async () => {
      const user = userEvent.setup();
      render(<DBHistoryAnalytics {...threeTypes} />);
      const t3 = screen.getByTestId("dbhist-type-legend-t3");
      await user.dblClick(t3);
      await user.dblClick(t3);
      expect([pressed("t1"), pressed("t3"), pressed("t4")]).toEqual(["true", "true", "true"]);
      await user.dblClick(t3);
      expect([pressed("t1"), pressed("t3"), pressed("t4")]).toEqual(["false", "true", "false"]);
    });
  });

  it("will not switch off the last visible type", async () => {
    const user = userEvent.setup();
    render(<DBHistoryAnalytics {...rawProps} />);
    await user.click(screen.getByTestId("dbhist-type-legend-t4"));
    const t3 = screen.getByTestId("dbhist-type-legend-t3");
    await user.click(t3);
    expect(t3).toHaveAttribute("aria-pressed", "true");
  });

  it("remembers which types are switched off", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<DBHistoryAnalytics {...rawProps} />);
    await user.click(screen.getByTestId("dbhist-type-legend-t4"));
    unmount();
    render(<DBHistoryAnalytics {...rawProps} />);
    expect(screen.getByTestId("dbhist-type-legend-t4")).toHaveAttribute("aria-pressed", "false");
  });

  describe("Message Types filter (shared with the stacked histogram)", () => {
    it("has its own MSG filter row", () => {
      render(<DBHistoryAnalytics {...rawProps} />);
      expect(screen.getByTestId("msgtype-filter-t3")).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByTestId("msgtype-filter-t4")).toHaveAttribute("aria-pressed", "true");
    });

    it("hiding a type removes it from the bars and rebases the shares", async () => {
      const user = userEvent.setup();
      render(<DBHistoryAnalytics {...rawProps} />);
      await user.click(screen.getByTestId("msgtype-filter-t4"));
      expect(screen.queryByTestId("msgtype-row-t4")).not.toBeInTheDocument();
      expect(within(screen.getByTestId("msgtype-row-t3")).getByText("100.0%")).toBeInTheDocument();
    });

    it("hiding a type removes its slice from the donut", async () => {
      const user = userEvent.setup();
      render(<DBHistoryAnalytics {...rawProps} />);
      await user.click(screen.getByTestId("msgtype-show-pie"));
      await user.click(screen.getByTestId("msgtype-filter-t4"));
      expect(screen.queryByTestId("msgtype-slice-t4")).not.toBeInTheDocument();
      expect(screen.getByTestId("msgtype-donut-center")).toHaveTextContent("8"); // visible total only
    });

    it("is one selection: hiding in Message Types hides in the histogram legend too", async () => {
      const user = userEvent.setup();
      render(<DBHistoryAnalytics {...rawProps} />);
      await user.click(screen.getByTestId("msgtype-filter-t4"));
      expect(screen.getByTestId("dbhist-type-legend-t4")).toHaveAttribute("aria-pressed", "false");
    });

    it("...and the other way round", async () => {
      const user = userEvent.setup();
      render(<DBHistoryAnalytics {...rawProps} />);
      await user.click(screen.getByTestId("dbhist-type-legend-t4"));
      expect(screen.getByTestId("msgtype-filter-t4")).toHaveAttribute("aria-pressed", "false");
      expect(screen.queryByTestId("msgtype-row-t4")).not.toBeInTheDocument();
    });

    it("works under any metric, where the histogram has no legend", async () => {
      const user = userEvent.setup();
      render(<DBHistoryAnalytics {...rawProps} timeMetric="aircraft" />);
      await user.click(screen.getByTestId("msgtype-filter-t4"));
      expect(screen.queryByTestId("msgtype-row-t4")).not.toBeInTheDocument();
    });

    it("double-click isolates, then shows all", async () => {
      const user = userEvent.setup();
      render(<DBHistoryAnalytics {...rawProps} />);
      await user.dblClick(screen.getByTestId("msgtype-filter-t3"));
      expect(screen.queryByTestId("msgtype-row-t4")).not.toBeInTheDocument();
      await user.dblClick(screen.getByTestId("msgtype-filter-t3"));
      expect(screen.getByTestId("msgtype-row-t4")).toBeInTheDocument();
    });

    it("hovering a Message Types row does not dim the others", async () => {
      const user = userEvent.setup();
      render(<DBHistoryAnalytics {...rawProps} />);
      await user.hover(screen.getByTestId("msgtype-row-t3"));
      expect(screen.getByTestId("msgtype-row-t4").style.opacity).not.toBe("0.25");
    });
  });

  it("does not offer the toggle for other metrics", () => {
    render(<DBHistoryAnalytics {...rawProps} timeMetric="positions" />);
    expect(screen.queryByTestId("dbhist-stack-toggle")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dbhist-type-legend")).not.toBeInTheDocument();
  });

  it("does not offer the toggle when there is no type breakdown", () => {
    render(<DBHistoryAnalytics {...rawProps} messageTypeBuckets={[]} />);
    expect(screen.queryByTestId("dbhist-stack-toggle")).not.toBeInTheDocument();
  });

  it("shows a message type distribution with counts and shares, whatever the metric", () => {
    render(<DBHistoryAnalytics {...rawProps} timeMetric="aircraft" />);
    const dist = screen.getByTestId("msgtype-distribution");
    const rows = within(dist).getAllByTestId(/^msgtype-row-/);
    expect(rows.map((r) => r.dataset.testid)).toEqual(["msgtype-row-t3", "msgtype-row-t4"]);
    expect(within(rows[0]).getByText("MSG3 Position")).toBeInTheDocument();
    expect(within(rows[0]).getByText("8")).toBeInTheDocument();
    expect(within(rows[0]).getByText("80.0%")).toBeInTheDocument();
    expect(within(rows[1]).getByText("20.0%")).toBeInTheDocument();
  });

  it("shows bars by default and adds the pie alongside them (not exclusive)", async () => {
    const user = userEvent.setup();
    render(<DBHistoryAnalytics {...rawProps} />);
    expect(screen.getByTestId("msgtype-show-bars")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("msgtype-show-pie")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("msgtype-pie")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("msgtype-show-pie"));
    expect(screen.getByTestId("msgtype-row-t3")).toBeInTheDocument();
    const pie = screen.getByTestId("msgtype-pie");
    expect(within(pie).getByTestId("msgtype-slice-t3")).toBeInTheDocument();
    expect(within(pie).getByTestId("msgtype-slice-t4")).toBeInTheDocument();
    const key = screen.getByTestId("msgtype-pie-key");
    expect(key).toHaveTextContent("MSG3 Position");
    expect(key).toHaveTextContent("80.0%");
  });

  it("draws the pie as a donut with the total in the centre, and the hovered type on hover", async () => {
    const user = userEvent.setup();
    render(<DBHistoryAnalytics {...rawProps} />);
    await user.click(screen.getByTestId("msgtype-show-pie"));
    expect(screen.getByTestId("msgtype-pie")).toHaveAttribute("width", "120"); // 25% up from 96
    const centre = screen.getByTestId("msgtype-donut-center");
    expect(centre).toHaveTextContent("10");
    expect(centre).toHaveTextContent("msgs");

    await user.hover(screen.getByTestId("msgtype-slice-t3"));
    expect(centre).toHaveTextContent("80.0%");
    expect(centre).toHaveTextContent("MSG3");

    await user.unhover(screen.getByTestId("msgtype-pie"));
    expect(centre).toHaveTextContent("10");
  });

  it("can show the pie alone, but never neither", async () => {
    const user = userEvent.setup();
    render(<DBHistoryAnalytics {...rawProps} />);
    await user.click(screen.getByTestId("msgtype-show-pie"));
    await user.click(screen.getByTestId("msgtype-show-bars"));
    expect(screen.queryByTestId("msgtype-row-t3")).not.toBeInTheDocument();
    expect(screen.getByTestId("msgtype-pie")).toBeInTheDocument();

    await user.click(screen.getByTestId("msgtype-show-pie")); // last one on: refused
    expect(screen.getByTestId("msgtype-show-pie")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("msgtype-pie")).toBeInTheDocument();
  });

  it("remembers which displays are on", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<DBHistoryAnalytics {...rawProps} />);
    await user.click(screen.getByTestId("msgtype-show-pie"));
    unmount();
    render(<DBHistoryAnalytics {...rawProps} />);
    expect(screen.getByTestId("msgtype-pie")).toBeInTheDocument();
    expect(screen.getByTestId("msgtype-row-t3")).toBeInTheDocument();
  });

  it.each(["bars", "pie"] as const)("toggles counts and percentages independently (%s alone)", async (view) => {
    const user = userEvent.setup();
    render(<DBHistoryAnalytics {...rawProps} />);
    if (view === "pie") {
      await user.click(screen.getByTestId("msgtype-show-pie"));
      await user.click(screen.getByTestId("msgtype-show-bars"));
    }
    const dist = screen.getByTestId("msgtype-distribution");
    expect(within(dist).getByText("8")).toBeInTheDocument();
    expect(within(dist).getByText("80.0%")).toBeInTheDocument();

    await user.click(screen.getByTestId("msgtype-show-count"));
    expect(screen.getByTestId("msgtype-show-count")).toHaveAttribute("aria-pressed", "false");
    expect(within(dist).queryByText("8")).not.toBeInTheDocument();
    expect(within(dist).getByText("80.0%")).toBeInTheDocument();

    await user.click(screen.getByTestId("msgtype-show-pct"));
    expect(within(dist).queryByText("80.0%")).not.toBeInTheDocument();
    // Labels survive with both values off (in the filter row and the chart)
    expect(within(dist).getAllByText("MSG3 Position").length).toBeGreaterThan(0);
  });

  it("value toggles apply to both displays when both are on", async () => {
    const user = userEvent.setup();
    render(<DBHistoryAnalytics {...rawProps} />);
    await user.click(screen.getByTestId("msgtype-show-pie"));
    const dist = screen.getByTestId("msgtype-distribution");
    expect(within(dist).getAllByText("80.0%")).toHaveLength(2);
    await user.click(screen.getByTestId("msgtype-show-pct"));
    expect(within(dist).queryAllByText("80.0%")).toHaveLength(0);
  });

  it("remembers the count / percentage choices", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<DBHistoryAnalytics {...rawProps} />);
    await user.click(screen.getByTestId("msgtype-show-pct"));
    unmount();
    render(<DBHistoryAnalytics {...rawProps} />);
    expect(screen.getByTestId("msgtype-show-pct")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("msgtype-show-count")).toHaveAttribute("aria-pressed", "true");
  });

  it("hides the distribution when there are no raw messages", () => {
    render(<DBHistoryAnalytics {...rawProps} messageTypeBuckets={[]} />);
    expect(screen.queryByTestId("msgtype-distribution")).not.toBeInTheDocument();
  });
});

describe("DBHistoryAnalytics — time zone labels", () => {
  it("names the zone on both the time chart and the heatmap", () => {
    render(
      <DBHistoryAnalytics
        summaries={[makeSummary()]}
        timeBuckets={[{ bucket_ms: JAN15 + 10 * 3_600_000, count: 3 }]}
        rangeMs={DAY_MS}
        heatmapCells={[makeCell(JAN15, 10, 5, 100)]}
        startMs={JAN15}
        endMs={JAN15 + DAY_MS}
        zoneName="Europe/Paris"
      />,
    );
    screen.getByTestId("dbhist-analytics").setAttribute("open", "");
    expect(screen.getByTestId("time-distribution-zone")).toHaveTextContent("Europe/Paris");
    expect(within(screen.getByTestId("heatmap-section")).getByTestId("heatmap-zone")).toHaveTextContent("Europe/Paris");
  });
});

describe("DBHistoryAnalytics — heatmap zone", () => {
  const props = {
    summaries: [makeSummary()],
    timeBuckets: [{ bucket_ms: JAN15 + 10 * 3_600_000, count: 3 }],
    rangeMs: DAY_MS,
    // 23:00 UTC on Jan 15, from the server, which always counts in UTC.
    heatmapCells: [makeCell(JAN15, 23, 5, 100)],
    startMs: Date.UTC(2024, 0, 15, 23, 30),
    endMs: Date.UTC(2024, 0, 16, 22, 30),
  };

  it("shows the server's UTC cells in the display zone", () => {
    render(<DBHistoryAnalytics {...props} zoneName="Europe/Paris" />);
    screen.getByTestId("dbhist-analytics").setAttribute("open", "");
    const heatmap = screen.getByTestId("heatmap-section");
    expect(within(heatmap).getByTestId("heatmap-zone")).toHaveTextContent("Europe/Paris");
    expect(within(heatmap).getByText("Tue 1/16")).toBeInTheDocument();
    expect(within(heatmap).queryByText("Mon 1/15")).toBeNull();
  });

  it("shows the moved cell's numbers in its tooltip, not the UTC cell's", () => {
    render(<DBHistoryAnalytics {...props} zoneName="Europe/Paris" />);
    screen.getByTestId("dbhist-analytics").setAttribute("open", "");
    const heatmap = screen.getByTestId("heatmap-section");
    const midnight = heatmap.querySelector('[title^="Tue 1/16 0:00"]');
    expect(midnight?.getAttribute("title")).toContain("5 aircraft");
    expect(heatmap.querySelector('[title^="Tue 1/16 23:00"]')?.getAttribute("title")).toContain("0 aircraft");
  });

  it("says UTC, and why, in a zone whose hours straddle UTC hours", () => {
    render(<DBHistoryAnalytics {...props} zoneName="Asia/Kolkata" />);
    screen.getByTestId("dbhist-analytics").setAttribute("open", "");
    expect(screen.getByTestId("time-distribution-zone")).toHaveTextContent("Asia/Kolkata");
    const label = within(screen.getByTestId("heatmap-section")).getByTestId("heatmap-zone");
    expect(label).toHaveTextContent("UTC");
    expect(label).toHaveAttribute("title", expect.stringMatching(/Asia\/Kolkata/));
  });
});

describe("DBHistoryAnalytics — Detection range controls", () => {
  const sectors: DetectionRangeSector[] = Array.from({ length: 36 }, (_, i) => ({
    bearing_deg: i * 10,
    max_distance_nm: i === 0 ? 100 : 0,
    position_count: i === 0 ? 10 : 0,
    min_altitude: null,
    max_altitude: null,
    flight_count: 0,
    band_counts: i === 0 ? [4, 0, 1, 0, 0, 6] : undefined,
  }));
  const props = { summaries: [makeSummary()], timeBuckets: [], tzName: "UTC", detectionSectors: sectors };

  beforeEach(() => localStorage.clear());

  it("changes the ring labels when another step is chosen", async () => {
    const user = userEvent.setup();
    render(<DBHistoryAnalytics {...props} />);
    expect(screen.getAllByTestId("ring-label")[0].textContent).toBe("25 NM");

    await user.selectOptions(screen.getByTestId("radar-ring-step"), "50");
    expect(screen.getAllByTestId("ring-label").map((l) => l.textContent)).toEqual(["50 NM", "100 NM"]);
  });

  it("remembers the chosen step", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<DBHistoryAnalytics {...props} />);
    await user.selectOptions(screen.getByTestId("radar-ring-step"), "auto");
    unmount();

    render(<DBHistoryAnalytics {...props} />);
    expect(screen.getByTestId("radar-ring-step")).toHaveValue("auto");
  });

  // Polar, 25 NM rings: [0-25: 5, 25-50: 6] → 2 cells. Polygon, 10 NM cells: [4, 1, 6] → 3.
  it.each([
    ["Polar", 2],
    ["Polygon", 3],
  ] as const)("toggles the density overlay in %s mode", async (modeLabel, cells) => {
    const user = userEvent.setup();
    render(<DBHistoryAnalytics {...props} />);
    const toggle = within(screen.getByTestId("radar-mode-toggle"));
    await user.click(toggle.getByRole("button", { name: modeLabel }));
    expect(screen.queryAllByTestId("density-cell")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Density" }));
    expect(screen.getAllByTestId("density-cell")).toHaveLength(cells);
    expect(screen.getByRole("button", { name: "Density" })).toHaveAttribute("aria-pressed", "true");
  });
});
