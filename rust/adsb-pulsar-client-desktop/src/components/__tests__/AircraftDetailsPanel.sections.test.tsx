import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
// First: its vi.mock of @tauri-apps/api/core must be registered before the panel imports it.
import { clearMockResponses, emitMockEvent, mockInvokeResponse } from "@/test/mocks/tauri";
import { AircraftDetailsPanel } from "../AircraftDetailsPanel";
import type { AircraftTrack, RawMessageQuery, RawSbsRecord } from "@/lib/types";

function makeTrack(overrides?: Partial<AircraftTrack>): AircraftTrack {
  return {
    hex_ident: "ABC123",
    callsign: "UAL123",
    altitude: 35000,
    ground_speed: 450,
    track: 180,
    latitude: 45.5,
    longitude: -73.6,
    vertical_rate: 0,
    squawk: "1200",
    is_on_ground: false,
    timestamp: "",
    positions: [
      [45.5, -73.6, 34000],
      [45.6, -73.7, 35000],
    ],
    first_seen: 1_000,
    last_seen: 2_000,
    message_count: 42,
    ...overrides,
  };
}

const LINE = "MSG,3,1,1,ABC123,1,2024/01/15,10:30:00.000,2024/01/15,10:30:00.000,,35000,,,45.5,-73.6,,,,,,0";
const rec = (timestamp_ms: number): RawSbsRecord => ({
  hex_ident: "ABC123",
  msg_type: "MSG",
  transmission_type: 3,
  timestamp: "",
  timestamp_ms,
  raw_message: LINE.replace("10:30:00.000", `10:30:0${timestamp_ms % 10}.000`),
  source_id: "s",
});

let watches: (string | null)[];
let queries: RawMessageQuery[];

beforeEach(() => {
  localStorage.clear();
  clearMockResponses();
  watches = [];
  queries = [];
  mockInvokeResponse("set_raw_watch", (a: { hexIdent: string | null }) => {
    watches.push(a.hexIdent);
  });
  mockInvokeResponse("get_raw_messages", (a: { query: RawMessageQuery }) => {
    queries.push(a.query);
    return [rec(1)];
  });
});

type PanelProps = ComponentProps<typeof AircraftDetailsPanel>;
const renderPanel = (props: Partial<PanelProps> = {}) =>
  render(<AircraftDetailsPanel track={makeTrack()} isOpen width={320} onToggle={vi.fn()} onWidthChange={vi.fn()} isLive {...props} />);

const header = (name: RegExp) => screen.getByRole("button", { name });

describe("AircraftDetailsPanel sections", () => {
  it("groups the details under foldable headers", () => {
    renderPanel();
    expect(header(/Location & movement/)).toHaveAttribute("aria-expanded", "true");
    expect(header(/Squawk/)).toHaveAttribute("aria-expanded", "true");
    expect(header(/Messages/)).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps the altitude graph inside Location & movement", () => {
    renderPanel();
    const region = screen.getByRole("region", { name: "Location & movement" });
    expect(within(region).getByText("Altitude")).toBeInTheDocument();
    expect(within(region).getByTestId("sparkline-alt-max")).toBeInTheDocument();
  });

  it("folds a section and remembers it for the next aircraft", async () => {
    const user = userEvent.setup();
    const { unmount } = renderPanel();
    await user.click(header(/Location & movement/));
    expect(screen.queryByText("Altitude")).not.toBeInTheDocument();
    unmount();

    renderPanel({ track: makeTrack({ hex_ident: "DDEEFF" }) });
    expect(header(/Location & movement/)).toHaveAttribute("aria-expanded", "false");
  });

  it("still shows an emergency squawk with its section folded", async () => {
    const user = userEvent.setup();
    renderPanel({ track: makeTrack({ squawk: "7700" }) });
    await user.click(header(/Squawk/));
    expect(screen.getByText("EMERGENCY")).toBeInTheDocument();
  });

  it("shows the message count on the folded Messages header", () => {
    renderPanel();
    expect(within(header(/Messages/)).getByText("42")).toBeInTheDocument();
  });

  it("only shows an OpenSky section when there is OpenSky data", () => {
    renderPanel();
    expect(screen.queryByRole("button", { name: /OpenSky/ })).not.toBeInTheDocument();
  });
});

describe("AircraftDetailsPanel Messages", () => {
  it("neither queries nor streams while Messages is folded", async () => {
    renderPanel();
    await act(async () => {});
    expect(watches).toEqual([]);
    expect(queries).toEqual([]);
  });

  it("streams a live aircraft's messages once opened, and stops when folded", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(header(/Messages/));
    await waitFor(() => expect(screen.getAllByTestId("aircraft-message")).toHaveLength(1));
    expect(watches.at(-1)).toBe("ABC123");

    act(() => emitMockEvent("adsb:raw-messages", [rec(2)]));
    expect(screen.getAllByTestId("aircraft-message")).toHaveLength(2);

    await user.click(header(/Messages/));
    await act(async () => {});
    expect(watches.at(-1)).toBeNull();
  });

  it("lists a recorded track's messages over its own span, without streaming", async () => {
    const user = userEvent.setup();
    renderPanel({ isLive: false, isDbHistory: true });
    await user.click(header(/Messages/));
    await waitFor(() => expect(screen.getAllByTestId("aircraft-message")).toHaveLength(1));
    expect(queries.at(-1)).toEqual({ hex_ident: "ABC123", start_ms: 1_000, end_ms: 2_000 });
    expect(watches).toEqual([]);
  });

  it("has no messages to show for a simulated aircraft", async () => {
    const user = userEvent.setup();
    renderPanel({ isSimulated: true });
    await user.click(header(/Messages/));
    expect(screen.getByText(/no SBS-1 messages/i)).toBeInTheDocument();
    expect(queries).toEqual([]);
    expect(watches).toEqual([]);
  });
});

describe("AircraftDetailsPanel width", () => {
  it("widens up to 720 px, room for the Messages table", () => {
    const onWidthChange = vi.fn();
    renderPanel({ onWidthChange });
    const edge = screen.getByRole("separator", { name: "Resize details panel" });
    fireEvent.mouseDown(edge, { clientX: 1000 });
    fireEvent.mouseMove(document, { clientX: 0 });
    fireEvent.mouseUp(document);
    expect(onWidthChange).toHaveBeenLastCalledWith(720);
  });
});

describe("AircraftDetailsPanel Messages counts and window", () => {
  const openMessages = async () => {
    const user = userEvent.setup();
    await user.click(header(/Messages/));
  };

  it("names a history track's count as recorded positions, and shows the flight's window", async () => {
    renderPanel({ isLive: false });
    await openMessages();
    const region = screen.getByRole("region", { name: "Messages" });
    expect(within(region).getByText("Recorded positions")).toBeInTheDocument();
    expect(within(region).queryByText("Merged messages")).not.toBeInTheDocument();
    expect(within(region).getByText(/^Flight \d\d:\d\d:\d\d – \d\d:\d\d:\d\d$/)).toBeInTheDocument();
  });

  it("names a live track's count as merged messages, and shows since when", async () => {
    renderPanel();
    await openMessages();
    const region = screen.getByRole("region", { name: "Messages" });
    expect(within(region).getByText("Merged messages")).toBeInTheDocument();
    expect(within(region).getByText(/^Since \d\d:\d\d:\d\d$/)).toBeInTheDocument();
  });

  it("counts what the table lists per source", async () => {
    renderPanel();
    await openMessages();
    await waitFor(() => expect(screen.getAllByTestId("aircraft-message")).toHaveLength(1));
    act(() =>
      emitMockEvent("adsb:opensky", {
        version: 1,
        fetched_ms: 5_000,
        data_time: 5,
        states: [{ state: { icao24: "abc123", time_position: 5, on_ground: false }, matched: [{ kind: "aircraft" }] }],
      }),
    );
    expect(screen.getByText("1 receiver line · 1 OpenSky state")).toBeInTheDocument();
  });

  it("labels the folded count by what it counts", () => {
    renderPanel({ isLive: false });
    expect(within(header(/Messages/)).getByText("pos")).toBeInTheDocument();
  });
});
