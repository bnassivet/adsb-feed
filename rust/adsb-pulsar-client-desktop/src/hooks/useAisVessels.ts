"use client";
import { useEffect, useState } from "react";
import { useTauriEvent } from "./useTauriEvent";
import { getAisVessels } from "@/lib/commands";
import { mergeVessels, pruneVessels, type Vessel } from "@/lib/ais";

/** How often ships unheard for the TTL are dropped. */
export const AIS_PRUNE_EVERY_MS = 30_000;

/**
 * The live ships: seeded from the backend's book on mount, then kept current
 * by `adsb:ais` batches (vessels that changed, once a second).
 *
 * The seed can arrive after a batch, so it fills in only what the batches have
 * not already given newer.
 */
export function useAisVessels(): ReadonlyMap<number, Vessel> {
  const [vessels, setVessels] = useState<ReadonlyMap<number, Vessel>>(() => new Map());

  useTauriEvent<Vessel[]>("adsb:ais", (batch) => {
    setVessels((current) => mergeVessels(current, batch));
  });

  useEffect(() => {
    let cancelled = false;
    getAisVessels()
      .then((seed) => {
        if (cancelled || !Array.isArray(seed)) return;
        setVessels((current) =>
          mergeVessels(
            current,
            seed.filter((v) => (current.get(v.mmsi)?.last_seen_ms ?? -Infinity) < v.last_seen_ms),
          ),
        );
      })
      // No feed yet, or not on MQTT: the batches will fill it.
      .catch(() => {});
    const timer = setInterval(() => setVessels((current) => pruneVessels(current, Date.now())), AIS_PRUNE_EVERY_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  return vessels;
}
