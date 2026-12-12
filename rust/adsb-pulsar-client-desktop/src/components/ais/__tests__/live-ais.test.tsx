import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearMockResponses, mockInvokeResponse } from "@/test/mocks/tauri";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LiveAisContent } from "../LiveAisContent";
import { StationTable } from "../StationTable";
import { AisMessageList } from "../AisMessageList";
import { AisTypeCounts } from "../AisTypeCounts";
import { AisMessagesHistory } from "../AisMessagesHistory";
import { VesselTable } from "../VesselTable";
import { AisAnalysisContent } from "../AisAnalysisContent";
import { aisMessage, station, vessel } from "@/lib/__tests__/ais-fixtures";
import type { AisStats } from "@/lib/ais";

beforeEach(() => {
  clearMockResponses();
  localStorage.clear();
});

const stats: AisStats = {
  by_type: [
    { msg_type: 1, name: "Position report (Class A)", count: 12 },
    { msg_type: 4, name: "Base station report", count: 0 },
    { msg_type: 21, name: "Aid to navigation", count: 3 },
    { msg_type: 0, name: "Reserved", count: 0 },
  ],
  filtered: 5,
  rejected: 2,
  ignored_types: [4],
};

describe("VesselTable with SAR aircraft", () => {
  it("shows a SAR aircraft's class and altitude", async () => {
    render(
      <VesselTable
        vessels={[vessel({ mmsi: 9, class: "SAR", name: null, altitude_m: 303 })]}
        selectedMmsi={null}
        onSelect={vi.fn()}
        nowMs={2_000}
      />,
    );
    const [row] = await screen.findAllByTestId("vessel-row");
    expect(row).toHaveTextContent("SAR");
    expect(row).toHaveTextContent("303");
  });
});

describe("StationTable", () => {
  it("lists base stations and aids with what they are", async () => {
    render(
      <StationTable
        stations={[
          station({ mmsi: 1, kind: "base", name: null, aid_type: null }),
          station({ mmsi: 2, virtual_aid: true, off_position: true }),
        ]}
        nowMs={2_000}
      />,
    );
    const rows = await screen.findAllByTestId("station-row");
    expect(rows).toHaveLength(2);
    const text = rows.map((r) => r.textContent).join("|");
    expect(text).toContain("Base station");
    expect(text).toContain("Cardinal mark N");
    expect(text).toContain("virtual");
    expect(text).toContain("off position");
  });
});

describe("AisMessageList", () => {
  it("lists messages newest first with type and summary", async () => {
    render(
      <AisMessageList
        messages={[
          aisMessage({ received_ms: 1, text: "OLDER" }),
          aisMessage({ received_ms: 2, msg_type: 8, text: null, dac: 1, fi: 31, payload_hex: "ab" }),
        ]}
        nowMs={3_000}
      />,
    );
    const rows = await screen.findAllByTestId("ais-message-row");
    expect(rows[0]).toHaveTextContent("Binary broadcast");
    expect(rows[0]).toHaveTextContent("DAC 1 · FI 31");
    expect(rows[1]).toHaveTextContent("OLDER");
  });
});

describe("AisTypeCounts", () => {
  it("lists every type with its count, marks ignored ones and totals filtered and rejected", () => {
    render(<AisTypeCounts stats={stats} />);
    expect(screen.getByTestId("ais-type-1")).toHaveTextContent("12");
    expect(screen.getByTestId("ais-type-4")).toHaveTextContent(/ignored/i);
    expect(screen.getByText(/5 filtered/)).toBeInTheDocument();
    expect(screen.getByText(/2 rejected/)).toBeInTheDocument();
  });

  it("says when counts are not yet known", () => {
    render(<AisTypeCounts stats={null} />);
    expect(screen.getByText(/waiting/i)).toBeInTheDocument();
  });
});

describe("LiveAisContent", () => {
  it("switches between ships, stations, messages and types", async () => {
    const user = userEvent.setup();
    mockInvokeResponse("get_ais_stats", stats);
    render(
      <LiveAisContent
        vessels={[vessel()]}
        stations={[station()]}
        messages={[aisMessage()]}
        selectedMmsi={null}
        onSelect={vi.fn()}
        nowMs={2_000}
      />,
    );
    expect(await screen.findByTestId("vessel-table")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: /stations/i }));
    expect(await screen.findByTestId("station-table")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: /messages/i }));
    expect(await screen.findByTestId("ais-message-list")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: /types/i }));
    await waitFor(() => expect(screen.getByTestId("ais-type-1")).toHaveTextContent("12"));
    // Remembered across mounts.
    expect(localStorage.getItem("adsb-live-ais-view")).toContain("types");
  });
});

describe("AisMessagesHistory", () => {
  it("loads recorded messages for the window, newest first", async () => {
    const user = userEvent.setup();
    const sent: unknown[] = [];
    mockInvokeResponse("query_ais_messages_history", (args: unknown) => {
      sent.push(args);
      return [
        { timestamp_ms: 9_000, receiver_id: "rx", msg_type: 14, mmsi: 7, dest_mmsi: null, dac: null, fi: null, text: "RECORDED", payload_hex: null, details_json: "{}" },
      ];
    });
    render(<AisMessagesHistory rangeMs={3_600_000} now={() => 10_000_000} />);
    await user.click(screen.getByRole("button", { name: /load messages/i }));
    const rows = await screen.findAllByTestId("ais-message-row");
    expect(rows[0]).toHaveTextContent("RECORDED");
    expect(sent).toEqual([{ startMs: 10_000_000 - 3_600_000, endMs: 10_000_000, types: null, limit: 5_000 }]);
  });

  it("shows a storage error rather than an empty list", async () => {
    const user = userEvent.setup();
    mockInvokeResponse("query_ais_messages_history", () => Promise.reject("Storage not available"));
    render(<AisMessagesHistory rangeMs={60_000} now={() => 1} />);
    await user.click(screen.getByRole("button", { name: /load messages/i }));
    expect(await screen.findByText(/storage not available/i)).toBeInTheDocument();
  });
});

describe("AisAnalysisContent views", () => {
  it("has a Messages view beside the tracks, loading the chosen window", async () => {
    const user = userEvent.setup();
    const sent: { startMs: number; endMs: number }[] = [];
    mockInvokeResponse("query_ais_messages_history", (args: { startMs: number; endMs: number }) => {
      sent.push(args);
      return [];
    });
    render(<AisAnalysisContent tracks={[]} onTracksChange={vi.fn()} selectedMmsi={null} onSelect={vi.fn()} now={() => 100_000_000} />);
    await user.click(screen.getByRole("tab", { name: /messages/i }));
    await user.selectOptions(screen.getByLabelText(/ais messages time window/i), String(15 * 60_000));
    await user.click(screen.getByRole("button", { name: /load messages/i }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].endMs - sent[0].startMs).toBe(15 * 60_000);
    expect(await screen.findByText(/no message recorded/i)).toBeInTheDocument();
  });
});
