import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearMockResponses, mockInvokeResponse } from "@/test/mocks/tauri";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { VesselTable } from "../VesselTable";
import { VesselInfo } from "../VesselInfo";
import { AisAnalysisContent } from "../AisAnalysisContent";
import { vessel } from "@/lib/__tests__/ais-fixtures";
import type { AisPositionRow } from "@/lib/ais";
import { groupAisTracks, type AisTrack } from "@/lib/ais-analysis";

beforeEach(() => {
  clearMockResponses();
  localStorage.clear();
});

describe("VesselTable", () => {
  const ships = [vessel({ mmsi: 1, name: "BRAVO" }), vessel({ mmsi: 2, name: "ALPHA", class: "B", nav_status: 1 })];

  it("lists every ship by name, with status and class", async () => {
    render(<VesselTable vessels={ships} selectedMmsi={null} onSelect={vi.fn()} nowMs={2_000} />);
    const rows = await screen.findAllByTestId("vessel-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("ALPHA");
    expect(rows[0]).toHaveTextContent("At anchor");
    expect(rows[1]).toHaveTextContent("BRAVO");
  });

  it("selects on click and deselects the selected ship", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const { rerender } = render(<VesselTable vessels={ships} selectedMmsi={null} onSelect={onSelect} nowMs={0} />);
    await user.click(within((await screen.findAllByTestId("vessel-row"))[1]).getByText("BRAVO"));
    expect(onSelect).toHaveBeenLastCalledWith(1);
    rerender(<VesselTable vessels={ships} selectedMmsi={1} onSelect={onSelect} nowMs={0} />);
    await user.click(within(screen.getAllByTestId("vessel-row")[1]).getByText("BRAVO"));
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it("says where ships come from when there are none", () => {
    render(<VesselTable vessels={[]} selectedMmsi={null} onSelect={vi.fn()} nowMs={0} />);
    expect(screen.getByText(/No ships heard/)).toBeInTheDocument();
  });
});

describe("VesselInfo", () => {
  it("shows identity, voyage and movement, and closes", async () => {
    const onClose = vi.fn();
    render(<VesselInfo vessel={vessel({ nav_status: 5, imo: 9134270, eta: "05-15 14:00" })} nowMs={61_000} onClose={onClose} />);
    const card = screen.getByTestId("vessel-info");
    expect(card).toHaveTextContent("SIM ATLANTIQUE");
    expect(card).toHaveTextContent("9134270");
    expect(card).toHaveTextContent("Moored");
    expect(card).toHaveTextContent("180 × 28 m");
    expect(card).toHaveTextContent("SIM PORT");
    expect(card).toHaveTextContent("05-15 14:00");
    expect(card).toHaveTextContent("14.5 kn");
    await userEvent.setup().click(screen.getByRole("button", { name: "Close ship details" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("hides what a Class B ship does not send", () => {
    render(<VesselInfo vessel={vessel({ class: "B", nav_status: 15, imo: null, eta: null })} nowMs={0} onClose={vi.fn()} />);
    const card = screen.getByTestId("vessel-info");
    expect(card).not.toHaveTextContent("Status");
    expect(card).not.toHaveTextContent("IMO");
  });

  it("renders nothing without a vessel", () => {
    const { container } = render(<VesselInfo vessel={null} nowMs={0} onClose={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("AisAnalysisContent", () => {
  const row = (mmsi: number, t: number): AisPositionRow => ({
    timestamp_ms: t, receiver_id: "rx", mmsi, vessel_class: "A", msg_type: 1,
    latitude: 46, longitude: -2, sog_kn: 5, cog_deg: null, heading_deg: null, nav_status: 0, rot_deg_min: null,
  });

  function setup(initial: AisTrack[] = [], selected: number | null = null) {
    const onTracksChange = vi.fn();
    const onSelect = vi.fn();
    const utils = render(
      <AisAnalysisContent tracks={initial} onTracksChange={onTracksChange} selectedMmsi={selected} onSelect={onSelect} now={() => 10_000_000} />,
    );
    return { ...utils, onTracksChange, onSelect };
  }

  it("loads the chosen window and adds the vessels' tracks", async () => {
    const sent: unknown[] = [];
    mockInvokeResponse("query_ais_tracks_history", (a: unknown) => {
      sent.push(a);
      return [row(1, 1), row(1, 2), row(2, 1)];
    });
    mockInvokeResponse("query_ais_vessels_history", [{ mmsi: 1, name: "ALPHA", vessel_class: "A", callsign: null, imo: null, ship_type: 70, length_m: null, beam_m: null, draught_m: null, destination: null, eta: null, first_seen_ms: 0, last_seen_ms: 2 }]);
    const user = userEvent.setup();
    const { onTracksChange } = setup();
    await user.selectOptions(screen.getByLabelText("AIS time window"), "15 min");
    await user.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() => expect(onTracksChange).toHaveBeenCalled());
    expect(sent).toEqual([{ startMs: 10_000_000 - 15 * 60_000, endMs: 10_000_000, mmsi: null, limit: null }]);
    const tracks = onTracksChange.mock.calls[0][0] as AisTrack[];
    expect(tracks.map((t) => [t.mmsi, t.name, t.path.length])).toEqual([[1, "ALPHA", 2], [2, null, 1]]);
    expect(screen.getByText(/2 vessel\(s\), 3 report\(s\)/)).toBeInTheDocument();
  });

  it("asks for one vessel when given an MMSI", async () => {
    const sent: { mmsi: number | null }[] = [];
    mockInvokeResponse("query_ais_tracks_history", (a: { mmsi: number | null }) => {
      sent.push(a);
      return [];
    });
    mockInvokeResponse("query_ais_vessels_history", []);
    const user = userEvent.setup();
    const { onTracksChange } = setup();
    await user.type(screen.getByLabelText("Vessel name, call sign or MMSI"), "227000001{Enter}");
    await waitFor(() => expect(onTracksChange).toHaveBeenCalled());
    expect(sent[0].mmsi).toBe(227000001);
  });

  it("shows a load error", async () => {
    mockInvokeResponse("query_ais_tracks_history", () => Promise.reject("Storage not available"));
    mockInvokeResponse("query_ais_vessels_history", []);
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "Load" }));
    expect(await screen.findByText("Storage not available")).toBeInTheDocument();
  });

  it("removes one track and deselects it, selects by row", async () => {
    const tracks = groupAisTracks([row(1, 1), row(2, 1)]);
    const user = userEvent.setup();
    const { onTracksChange, onSelect } = setup(tracks, 1);
    expect(screen.getAllByTestId("ais-track-row")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Remove 1" }));
    expect((onTracksChange.mock.calls[0][0] as AisTrack[]).map((t) => t.mmsi)).toEqual([2]);
    expect(onSelect).toHaveBeenCalledWith(null);
    await user.click(screen.getByText("MMSI 2"));
    expect(onSelect).toHaveBeenLastCalledWith(2);
  });
});
