import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RangePreview } from "../db-history/RangePreview";
import type { RangePreview as Preview } from "@/lib/types";

const preview: Preview = {
  aircraft_count: 5298,
  flight_count: 26245,
  position_count: 8_238_539,
  raw_message_count: 51_706_762,
  opensky_state_count: 0,
  opensky_track_count: 0,
  opensky_track_position_count: 0,
  first_ms: 1_000,
  last_ms: 2_000,
};
const formatTime = (ms: number) => `t${ms}`;

describe("RangePreview", () => {
  it("shows the range's counts and its first and last record", () => {
    render(<RangePreview preview={preview} error={null} phase="previewed" formatTime={formatTime} onLoad={vi.fn()} />);
    expect(screen.getByTestId("dbhist-preview-aircraft")).toHaveTextContent("5,298");
    expect(screen.getByTestId("dbhist-preview-flights")).toHaveTextContent("26,245");
    expect(screen.getByTestId("dbhist-preview-positions")).toHaveTextContent("8,238,539");
    expect(screen.getByTestId("dbhist-preview-raw")).toHaveTextContent("51,706,762");
    expect(screen.getByTestId("dbhist-preview-span")).toHaveTextContent("t1000");
    expect(screen.getByTestId("dbhist-preview-span")).toHaveTextContent("t2000");
  });

  it("shows OpenSky counts only when there are any", () => {
    const { rerender } = render(<RangePreview preview={preview} error={null} phase="previewed" formatTime={formatTime} onLoad={vi.fn()} />);
    expect(screen.queryByTestId("dbhist-preview-opensky")).toBeNull();
    rerender(
      <RangePreview preview={{ ...preview, opensky_state_count: 27_199, opensky_track_count: 46 }} error={null} phase="previewed" formatTime={formatTime} onLoad={vi.fn()} />,
    );
    expect(screen.getByTestId("dbhist-preview-opensky")).toHaveTextContent("27,199");
    expect(screen.getByTestId("dbhist-preview-opensky")).toHaveTextContent("46");
  });

  it("says when the range holds nothing", () => {
    const empty: Preview = { ...preview, aircraft_count: 0, flight_count: 0, position_count: 0, raw_message_count: 0, first_ms: null, last_ms: null };
    render(<RangePreview preview={empty} error={null} phase="previewed" formatTime={formatTime} onLoad={vi.fn()} />);
    expect(screen.getByTestId("dbhist-preview-span")).toHaveTextContent("No positions");
  });

  it("calls onLoad, and is disabled while previewing or loading", async () => {
    const onLoad = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(<RangePreview preview={preview} error={null} phase="previewed" formatTime={formatTime} onLoad={onLoad} />);
    await user.click(screen.getByTestId("dbhist-range-load"));
    expect(onLoad).toHaveBeenCalledTimes(1);

    rerender(<RangePreview preview={null} error={null} phase="previewing" formatTime={formatTime} onLoad={onLoad} />);
    expect(screen.getByTestId("dbhist-range-load")).toBeDisabled();
    rerender(<RangePreview preview={preview} error={null} phase="loading" formatTime={formatTime} onLoad={onLoad} />);
    expect(screen.getByTestId("dbhist-range-load")).toBeDisabled();
    expect(screen.getByTestId("dbhist-range-load")).toHaveTextContent("Loading…");
  });

  it("offers a reload once loaded", () => {
    render(<RangePreview preview={preview} error={null} phase="loaded" formatTime={formatTime} onLoad={vi.fn()} />);
    expect(screen.getByTestId("dbhist-range-load")).toHaveTextContent("Reload");
  });

  it("shows a failed preview's error and still allows a load", () => {
    render(<RangePreview preview={null} error="Storage not available" phase="previewed" formatTime={formatTime} onLoad={vi.fn()} />);
    expect(screen.getByTestId("dbhist-preview-error")).toHaveTextContent("Storage not available");
    expect(screen.getByTestId("dbhist-range-load")).toBeEnabled();
  });
});
