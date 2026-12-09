"use client";
import { useLocalStorage } from "./useLocalStorage";
import type { MapTheme } from "@/lib/colors";
import { DEFAULT_DENSITY_INTENSITY, DENSITY_INTENSITY_MAX, DENSITY_INTENSITY_MIN } from "@/lib/density-intensity";

/** One stored intensity per map theme: cells that suit a dark map are faint on a light one. */
export function densityIntensityKey(theme: MapTheme): string {
  return `adsb-density-intensity-${theme}`;
}

const usable = (x: unknown): x is number =>
  typeof x === "number" && x >= DENSITY_INTENSITY_MIN && x <= DENSITY_INTENSITY_MAX;

/** The H3 density intensity of the current map theme, and its setter. */
export function useDensityIntensity(theme: MapTheme): [number, (intensity: number) => void] {
  const [stored, setStored] = useLocalStorage<number>(densityIntensityKey(theme), DEFAULT_DENSITY_INTENSITY);
  return [usable(stored) ? stored : DEFAULT_DENSITY_INTENSITY, setStored];
}
