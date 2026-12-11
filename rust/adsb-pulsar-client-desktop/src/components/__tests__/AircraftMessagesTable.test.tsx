import { beforeEach, describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AircraftMessagesTable } from "../AircraftMessagesTable";
import { fromOpenSkyRow, toMessageRow } from "@/lib/aircraft-messages";
import type { RawSbsRecord } from "@/lib/types";

const MSG3 = "MSG,3,1,1,A1B2C3,1,2024/01/15,10:30:00.000,2024/01/15,10:30:00.000,,35000,,,45.5017,-73.5673,,,,,,0";
const MSG1 = "MSG,1,1,1,A1B2C3,1,2024/01/15,10:30:01.000,2024/01/15,10:30:01.000,AFR123,,,,,,,,,,,0";

const rec = (raw: string, timestamp_ms: number, transmission_type: number): RawSbsRecord => ({
  hex_ident: "A1B2C3",
  msg_type: "MSG",
  transmission_type,
  timestamp: "",
  timestamp_ms,
  raw_message: raw,
  source_id: "s",
});

const rows = [toMessageRow(rec(MSG3, 1_705_314_600_000, 3)), toMessageRow(rec(MSG1, 1_705_314_601_000, 1))];

beforeEach(() => localStorage.clear());

function shownRows() {
  return screen.getAllByTestId("aircraft-message");
}

describe("AircraftMessagesTable", () => {
  it("lists one row per message, newest first", () => {
    render(<AircraftMessagesTable rows={rows} tzName="UTC" />);
    const shown = shownRows();
    expect(shown).toHaveLength(2);
    expect(within(shown[0]).getByText("AFR123")).toBeInTheDocument();
    expect(within(shown[1]).getByText("35,000")).toBeInTheDocument();
  });

  it("shows the message type with its name in the tooltip, and the time to the millisecond", () => {
    render(<AircraftMessagesTable rows={rows} tzName="UTC" />);
    const type = within(shownRows()[1]).getByText("MSG3");
    expect(type.closest("[title]")).toHaveAttribute("title", expect.stringContaining("airborne position"));
    expect(within(shownRows()[1]).getByText("10:30:00.000")).toBeInTheDocument();
  });

  it("hides the raw line until asked for", () => {
    render(<AircraftMessagesTable rows={rows} tzName="UTC" />);
    expect(screen.queryByRole("columnheader", { name: /Raw/ })).not.toBeInTheDocument();
    expect(screen.queryByText(MSG3)).not.toBeInTheDocument();
  });

  it("filters Type by choosing among MSG1 to MSG8", async () => {
    const user = userEvent.setup();
    render(<AircraftMessagesTable rows={rows} tzName="UTC" />);
    await user.click(screen.getByRole("button", { name: /Filters/ }));
    await user.click(screen.getByRole("button", { name: "Type filter: all" }));
    const choices = within(screen.getByRole("group", { name: "Type values" })).getAllByRole("checkbox");
    expect(choices.map((c) => c.closest("label")!.textContent)).toEqual([
      "MSG1 ID", "MSG2 Surface", "MSG3 Position", "MSG4 Velocity", "MSG5 Altitude", "MSG6 Squawk", "MSG7 Air-air", "MSG8 All-call", "OpenSky",
    ]);
    expect(choices[2].closest("label")).toHaveAttribute("title", expect.stringContaining("airborne position"));

    await user.click(screen.getByRole("button", { name: "None" }));
    await user.click(screen.getByRole("checkbox", { name: "MSG3 Position" }));
    expect(shownRows()).toHaveLength(1);
    expect(within(shownRows()[0]).getByText("MSG3")).toBeInTheDocument();
  });

  const openSkyRow = () =>
    fromOpenSkyRow({
      icao24: "a1b2c3",
      time_position_s: 1_705_314_602,
      fetched_ms: 1_705_314_605_000,
      data_time_s: 1_705_314_604,
      callsign: null,
      latitude: 45.6,
      longitude: -73.6,
      altitude_ft: 35100,
      ground_speed_kt: null,
      track_deg: null,
      vertical_rate_fpm: null,
      on_ground: false,
      matched: "icao24",
    });

  it("names each row's source and filters on it", async () => {
    const user = userEvent.setup();
    const openSky = fromOpenSkyRow({
      icao24: "a1b2c3",
      time_position_s: 1_705_314_602,
      fetched_ms: 1_705_314_605_000,
      data_time_s: 1_705_314_604,
      callsign: null,
      latitude: 45.6,
      longitude: -73.6,
      altitude_ft: 35100,
      ground_speed_kt: null,
      track_deg: null,
      vertical_rate_fpm: null,
      on_ground: false,
      matched: "icao24",
    });
    render(<AircraftMessagesTable rows={[...rows, openSky]} tzName="UTC" />);
    const newest = shownRows()[0];
    expect(within(newest).getAllByText("OpenSky")).toHaveLength(2); // Source and Type
    expect(within(newest).getByTitle("OpenSky state vector: no SBS-1 type")).toHaveTextContent("OpenSky");
    expect(within(shownRows()[1]).getByText("Receiver")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Filters/ }));
    await user.click(screen.getByRole("button", { name: "Source filter: all" }));
    const choices = within(screen.getByRole("group", { name: "Source values" })).getAllByRole("checkbox");
    expect(choices.map((c) => c.closest("label")!.textContent)).toEqual(["Receiver", "OpenSky"]);
    await user.click(screen.getByRole("checkbox", { name: "Receiver" }));
    expect(shownRows()).toHaveLength(1);
    expect(within(shownRows()[0]).getAllByText("OpenSky")).toHaveLength(2);
  });

  it("filters OpenSky rows in or out from the Type filter", async () => {
    const user = userEvent.setup();
    render(<AircraftMessagesTable rows={[...rows, openSkyRow()]} tzName="UTC" />);
    const all = shownRows().length;
    await user.click(screen.getByRole("button", { name: /Filters/ }));
    await user.click(screen.getByRole("button", { name: "Type filter: all" }));
    await user.click(screen.getByRole("checkbox", { name: "OpenSky" }));
    expect(shownRows()).toHaveLength(all - 1);
    expect(screen.queryByTitle("OpenSky state vector: no SBS-1 type")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Invert selection" }));
    expect(shownRows()).toHaveLength(1);
    expect(within(shownRows()[0]).getByTitle("OpenSky state vector: no SBS-1 type")).toBeInTheDocument();
  });

  it("sorts by Type with OpenSky after the SBS-1 types", async () => {
    const user = userEvent.setup();
    render(<AircraftMessagesTable rows={[openSkyRow(), ...rows]} tzName="UTC" />);
    await user.click(screen.getByRole("columnheader", { name: /^Type/ }));
    const types = shownRows().map((r) =>
      within(r).queryByTitle("OpenSky state vector: no SBS-1 type") ? "OpenSky" : within(r).getByText(/^MSG\d$/).textContent,
    );
    expect(types[types.length - 1]).toBe("OpenSky");
    expect(types.slice(0, -1)).toEqual([...types.slice(0, -1)].sort());
  });

  it("says when there is nothing yet", () => {
    render(<AircraftMessagesTable rows={[]} tzName="UTC" emptyMessage="Waiting for messages…" />);
    expect(screen.getByText("Waiting for messages…")).toBeInTheDocument();
  });
});
