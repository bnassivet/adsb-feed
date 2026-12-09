import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent, act, renderHook } from "@testing-library/react";
import { TrackLegsControl } from "../TrackLegsControl";
import { useTrackLegs, TRACK_LEGS_KEY } from "@/hooks/useTrackLegs";
import { DEFAULT_TRACK_LEGS } from "@/lib/map-gl/track-legs";

beforeEach(() => localStorage.clear());

const flush = () => act(async () => { await Promise.resolve(); });

describe("useTrackLegs", () => {
  it("defaults to faint lines", () => {
    const { result } = renderHook(() => useTrackLegs());
    expect(result.current[0]).toEqual(DEFAULT_TRACK_LEGS);
  });

  it("normalises a corrupt stored value", () => {
    localStorage.setItem(TRACK_LEGS_KEY, JSON.stringify({ opacity: 9, style: "curtain" }));
    const { result } = renderHook(() => useTrackLegs());
    expect(result.current[0]).toEqual({ ...DEFAULT_TRACK_LEGS, opacity: 1 });
  });

  it("updates one field and keeps the others", async () => {
    const { result } = renderHook(() => useTrackLegs());
    await act(async () => result.current[1]({ style: "markers" }));
    await act(async () => result.current[1]({ opacity: 0.6 }));
    expect(result.current[0]).toEqual({ ...DEFAULT_TRACK_LEGS, opacity: 0.6, style: "markers" });
    expect(JSON.parse(localStorage.getItem(TRACK_LEGS_KEY)!)).toEqual({ ...DEFAULT_TRACK_LEGS, opacity: 0.6, style: "markers" });
  });
});

describe("TrackLegsControl", () => {
  it("writes each control into the setting the map's hook follows", async () => {
    const map = renderHook(() => useTrackLegs());
    render(<TrackLegsControl />);

    const opacity = screen.getByRole("slider", { name: /leg opacity/i });
    expect(screen.getByText("30%")).toBeInTheDocument();
    fireEvent.change(opacity, { target: { value: "70" } });
    await flush();
    expect(screen.getByText("70%")).toBeInTheDocument();
    expect(map.result.current[0].opacity).toBeCloseTo(0.7);

    fireEvent.click(screen.getByRole("radio", { name: /ground markers/i }));
    await flush();
    expect(map.result.current[0].style).toBe("markers");
    expect(screen.getByRole("radio", { name: /ground markers/i })).toBeChecked();

    fireEvent.click(screen.getByRole("checkbox", { name: /ground track/i }));
    await flush();
    expect(map.result.current[0].groundTrack).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: /legs for opensky/i }));
    await flush();
    expect(map.result.current[0].includeOpenSky).toBe(true);

    expect(screen.getByRole("radio", { name: /by altitude/i })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: /grey/i }));
    await flush();
    expect(map.result.current[0].color).toBe("shade");

    fireEvent.click(screen.getByRole("checkbox", { name: /ground legs/i }));
    await flush();
    expect(map.result.current[0].enabled).toBe(false);
  });

  it("ranges the opacity from 5 to 100 %", () => {
    render(<TrackLegsControl />);
    const opacity = screen.getByRole("slider", { name: /leg opacity/i });
    expect(opacity).toHaveAttribute("min", "5");
    expect(opacity).toHaveAttribute("max", "100");
  });

  it("disables opacity and style while legs are off", () => {
    localStorage.setItem(TRACK_LEGS_KEY, JSON.stringify({ enabled: false }));
    render(<TrackLegsControl />);
    expect(screen.getByRole("checkbox", { name: /ground legs/i })).not.toBeChecked();
    expect(screen.getByRole("slider", { name: /leg opacity/i })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /lines to ground/i })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /ground markers/i })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /ground track/i })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /legs for opensky/i })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /grey/i })).toBeDisabled();
  });
});
