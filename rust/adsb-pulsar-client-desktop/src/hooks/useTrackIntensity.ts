"use client";
import { useCallback, useMemo } from "react";
import { useLocalStorage } from "./useLocalStorage";
import type { ActiveMode } from "@/lib/types";
import { DEFAULT_TRACK_INTENSITY, sanitizeTrackIntensity, type TrackIntensity } from "@/lib/track-intensity";

/** One stored setting per mode: Live and Analysis call for different contrast. */
export function trackIntensityKey(mode: ActiveMode): string {
  return `adsb-track-intensity-${mode}`;
}

/** The current mode's track intensity, and a setter that changes the fields it is given. */
export function useTrackIntensity(mode: ActiveMode): [TrackIntensity, (change: Partial<TrackIntensity>) => void] {
  const [stored, setStored] = useLocalStorage<TrackIntensity>(trackIntensityKey(mode), { ...DEFAULT_TRACK_INTENSITY });
  const update = useCallback(
    (change: Partial<TrackIntensity>) => setStored((prev) => ({ ...sanitizeTrackIntensity(prev), ...change })),
    [setStored],
  );
  // Stable while the stored value is: the map's layer list depends on it.
  const value = useMemo(() => sanitizeTrackIntensity(stored), [stored]);
  return [value, update];
}
