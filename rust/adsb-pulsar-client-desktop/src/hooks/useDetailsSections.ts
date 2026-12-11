"use client";
import { useCallback } from "react";
import { useLocalStorage } from "./useLocalStorage";

/** The Aircraft Details panel's foldable sections. */
export type DetailsSectionId = "flightInfo" | "openSky" | "movement" | "squawk" | "messages";

/**
 * Open unless stored otherwise, except Messages: an open Messages section
 * streams the aircraft's lines on every flush, so it starts on request.
 */
const DEFAULT_OPEN: Record<DetailsSectionId, boolean> = {
  flightInfo: true,
  openSky: true,
  movement: true,
  squawk: true,
  messages: false,
};

export function sectionOpen(stored: Partial<Record<string, boolean>>, id: DetailsSectionId): boolean {
  return stored[id] ?? DEFAULT_OPEN[id];
}

/** Which sections are open, remembered across selections and restarts. */
export function useDetailsSections() {
  const [stored, setStored] = useLocalStorage<Partial<Record<string, boolean>>>("adsb-details-sections", {});
  const isOpen = useCallback((id: DetailsSectionId) => sectionOpen(stored, id), [stored]);
  const toggle = useCallback(
    (id: DetailsSectionId) => setStored((prev) => ({ ...prev, [id]: !sectionOpen(prev, id) })),
    [setStored],
  );
  return { isOpen, toggle };
}
