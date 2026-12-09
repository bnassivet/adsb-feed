"use client";
import { useLocalStorage } from "./useLocalStorage";
import { DEFAULT_TRACK_LEGS, normalizeTrackLegs, type TrackLegSettings } from "@/lib/map-gl/track-legs";

export const TRACK_LEGS_KEY = "adsb-map-track-legs";

/**
 * The tilted map's track legs (Map Layers → 3D view), shared through local
 * storage like `useAltitudeExaggeration`: the control and the map each call
 * this, so no prop travels from the page through the panels.
 */
export function useTrackLegs(): [TrackLegSettings, (patch: Partial<TrackLegSettings>) => void] {
  const [stored, setStored] = useLocalStorage<unknown>(TRACK_LEGS_KEY, DEFAULT_TRACK_LEGS);
  return [normalizeTrackLegs(stored), (patch) => setStored((prev: unknown) => normalizeTrackLegs({ ...normalizeTrackLegs(prev), ...patch }))];
}
