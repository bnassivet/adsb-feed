import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { renderHook } from "@testing-library/react";
import { AltitudeExaggerationControl } from "../AltitudeExaggerationControl";
import { useAltitudeExaggeration, ALTITUDE_EXAGGERATION_KEY } from "@/hooks/useAltitudeExaggeration";
import { DEFAULT_EXAGGERATION, MAX_EXAGGERATION } from "@/lib/map-gl/altitude";

beforeEach(() => localStorage.clear());

describe("useAltitudeExaggeration", () => {
  it("defaults to x5", () => {
    const { result } = renderHook(() => useAltitudeExaggeration());
    expect(result.current[0]).toBe(DEFAULT_EXAGGERATION);
  });

  it("clamps a stored value out of range", () => {
    localStorage.setItem(ALTITUDE_EXAGGERATION_KEY, "40");
    const { result } = renderHook(() => useAltitudeExaggeration());
    expect(result.current[0]).toBe(MAX_EXAGGERATION);
  });
});

describe("AltitudeExaggerationControl", () => {
  it("shows the current factor and stores a new one, which the map's hook follows", async () => {
    const map = renderHook(() => useAltitudeExaggeration());
    render(<AltitudeExaggerationControl />);
    const slider = screen.getByRole("slider", { name: /altitude exaggeration/i });
    expect(screen.getByText("×5")).toBeInTheDocument();
    await act(async () => {
      fireEvent.change(slider, { target: { value: "8" } });
      await Promise.resolve();
    });
    expect(screen.getByText("×8")).toBeInTheDocument();
    expect(map.result.current[0]).toBe(8);
  });

  it("ranges from x1 to the maximum", () => {
    render(<AltitudeExaggerationControl />);
    const slider = screen.getByRole("slider", { name: /altitude exaggeration/i });
    expect(slider).toHaveAttribute("min", "1");
    expect(slider).toHaveAttribute("max", String(MAX_EXAGGERATION));
  });
});
