import { describe, it, expect, beforeEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useTrackIntensity, trackIntensityKey } from "../useTrackIntensity";
import { DEFAULT_TRACK_INTENSITY } from "@/lib/track-intensity";
import type { ActiveMode } from "@/lib/types";

beforeEach(() => localStorage.clear());

describe("useTrackIntensity", () => {
  it("starts at the defaults", () => {
    const { result } = renderHook(() => useTrackIntensity("live"));
    expect(result.current[0]).toEqual(DEFAULT_TRACK_INTENSITY);
  });

  it("keeps one setting per mode, changing one field at a time", () => {
    const { result, rerender } = renderHook(({ mode }: { mode: ActiveMode }) => useTrackIntensity(mode), {
      initialProps: { mode: "live" },
    });
    act(() => result.current[1]({ unselected: 0.3 }));
    act(() => result.current[1]({ selected: 0.9 }));
    expect(result.current[0]).toEqual({ ...DEFAULT_TRACK_INTENSITY, unselected: 0.3, selected: 0.9 });

    rerender({ mode: "analysis" });
    expect(result.current[0]).toEqual(DEFAULT_TRACK_INTENSITY);
    act(() => result.current[1]({ unfocused: 0.1 }));

    rerender({ mode: "live" });
    expect(result.current[0]).toEqual({ ...DEFAULT_TRACK_INTENSITY, unselected: 0.3, selected: 0.9 });
  });

  it("repairs a damaged stored value", () => {
    localStorage.setItem(trackIntensityKey("live"), JSON.stringify({ selected: 7, focused: 0.5 }));
    const { result } = renderHook(() => useTrackIntensity("live"));
    expect(result.current[0]).toEqual({ ...DEFAULT_TRACK_INTENSITY, focused: 0.5 });
  });
});
