"use client";
import { useLocalStorage } from "./useLocalStorage";
import { clampExaggeration, DEFAULT_EXAGGERATION } from "@/lib/map-gl/altitude";

export const ALTITUDE_EXAGGERATION_KEY = "adsb-map-altitude-exaggeration";

/**
 * The tilted map's vertical exaggeration, shared through local storage: the
 * Map Layers slider and the map each call this and follow one another, so no
 * prop has to travel from the page through the panels.
 */
export function useAltitudeExaggeration(): [number, (x: number) => void] {
  const [stored, setStored] = useLocalStorage<number>(ALTITUDE_EXAGGERATION_KEY, DEFAULT_EXAGGERATION);
  return [clampExaggeration(stored), (x) => setStored(clampExaggeration(x))];
}
