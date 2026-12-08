"use client";
import { useCallback, useEffect, useRef } from "react";
import type { ReceiverPoint } from "@/lib/aircraft-details";
import type { CacheContext } from "@/lib/tile-cache/context";
import { recordStoreFailure } from "@/lib/tile-cache/health";
import { sharedTileStore } from "@/lib/tile-cache/shared";
import { useTileCacheSettings } from "./useTileCacheSettings";

/** Debounce for the LRU pass after new tiles are stored: one scan per burst, not per tile. */
export const EVICT_DEBOUNCE_MS = 5000;

/**
 * The tile cache's context for the map, as a stable getter: the base map
 * reads it on every tile, so changing the radius or the cap never reloads
 * the visible map. Changing the footprint or the cap prunes the store
 * straight away -- including on mount, which covers a receiver that moved
 * while the app was closed. The MapLibre `cached://` protocol reads it, and
 * so could any other tile consumer.
 */
export function useTileCacheContext(origin: ReceiverPoint | undefined): () => CacheContext {
  const [{ enabled, radiusNm, maxSizeMb }] = useTileCacheSettings();
  const lat = origin?.lat;
  const lon = origin?.lng;
  const maxBytes = maxSizeMb * 1024 * 1024;
  const ctxRef = useRef<CacheContext | null>(null);
  const evictTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const store = sharedTileStore();
    const footprint = lat != null && lon != null ? { lat, lon, radiusNm } : null;
    ctxRef.current = {
      store,
      enabled,
      footprint,
      onStoreError: recordStoreFailure,
      onStored: () => {
        if (evictTimer.current) return;
        evictTimer.current = setTimeout(() => {
          evictTimer.current = null;
          void store.then((s) => s?.evictTo(maxBytes)).catch(() => {});
        }, EVICT_DEBOUNCE_MS);
      },
    };
    void store
      .then(async (s) => {
        if (!s) return;
        if (footprint) await s.pruneOutside(footprint.lat, footprint.lon, footprint.radiusNm);
        await s.evictTo(maxBytes);
      })
      .catch(() => {});
  }, [enabled, radiusNm, maxBytes, lat, lon]);

  useEffect(
    () => () => {
      if (evictTimer.current) clearTimeout(evictTimer.current);
    },
    [],
  );

  // Stable: the map holds the getter for every tile and reads the ref, which
  // the effect above keeps current. Before that effect has run, nothing is stored.
  return useCallback(() => ctxRef.current ?? { store: sharedTileStore(), enabled: false, footprint: null }, []);
}
