import { describe, it, expect, beforeEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useDensityIntensity, densityIntensityKey } from "../useDensityIntensity";
import { DEFAULT_DENSITY_INTENSITY } from "@/lib/density-intensity";
import type { MapTheme } from "@/lib/colors";

beforeEach(() => localStorage.clear());

describe("useDensityIntensity", () => {
  it("starts at the default in both themes", () => {
    for (const theme of ["dark", "light"] as const) {
      const { result } = renderHook(() => useDensityIntensity(theme));
      expect(result.current[0]).toBe(DEFAULT_DENSITY_INTENSITY);
    }
  });

  it("keeps one value per theme", () => {
    const { result, rerender } = renderHook(({ theme }: { theme: MapTheme }) => useDensityIntensity(theme), {
      initialProps: { theme: "light" },
    });
    act(() => result.current[1](3));
    expect(result.current[0]).toBe(3);

    rerender({ theme: "dark" });
    expect(result.current[0]).toBe(DEFAULT_DENSITY_INTENSITY);
    act(() => result.current[1](0.5));
    expect(result.current[0]).toBe(0.5);

    rerender({ theme: "light" });
    expect(result.current[0]).toBe(3);
  });

  it("persists each theme under its own key", () => {
    const { result } = renderHook(() => useDensityIntensity("light"));
    act(() => result.current[1](2.5));
    expect(localStorage.getItem(densityIntensityKey("light"))).toBe("2.5");
    expect(localStorage.getItem(densityIntensityKey("dark"))).toBeNull();
    expect(densityIntensityKey("light")).not.toBe(densityIntensityKey("dark"));
  });

  it("restores a stored value on mount", () => {
    localStorage.setItem(densityIntensityKey("dark"), "1.75");
    const { result } = renderHook(() => useDensityIntensity("dark"));
    expect(result.current[0]).toBe(1.75);
  });

  it("falls back to the default for a stored value out of range or not a number", () => {
    localStorage.setItem(densityIntensityKey("dark"), "\"high\"");
    localStorage.setItem(densityIntensityKey("light"), "99");
    expect(renderHook(() => useDensityIntensity("dark")).result.current[0]).toBe(DEFAULT_DENSITY_INTENSITY);
    expect(renderHook(() => useDensityIntensity("light")).result.current[0]).toBe(DEFAULT_DENSITY_INTENSITY);
  });
});
