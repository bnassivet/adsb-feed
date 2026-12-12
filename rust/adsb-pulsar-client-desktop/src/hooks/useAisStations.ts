"use client";
import { useEffect, useState } from "react";
import { useTauriEvent } from "./useTauriEvent";
import { AIS_PRUNE_EVERY_MS } from "./useAisVessels";
import { getAisMessages, getAisStations, getAisStats } from "@/lib/commands";
import {
  appendMessages,
  mergeStations,
  pruneStations,
  type AisMessageView,
  type AisStats,
  type Station,
} from "@/lib/ais";

export interface AisStationsState {
  stations: ReadonlyMap<number, Station>;
  /** Text, binary and link-management messages, oldest first. */
  messages: readonly AisMessageView[];
}

const EMPTY: AisStationsState = { stations: new Map(), messages: [] };

/**
 * Base stations, aids to navigation and recent messages: seeded from the
 * backend's book on mount, then kept current by `adsb:ais-stations` and
 * `adsb:ais-messages`. A sibling of `useAisVessels`, which stays ships only.
 */
export function useAisStations(): AisStationsState {
  const [state, setState] = useState<AisStationsState>(EMPTY);

  useTauriEvent<Station[]>("adsb:ais-stations", (batch) => {
    setState((s) => ({ ...s, stations: mergeStations(s.stations, batch) }));
  });
  useTauriEvent<AisMessageView[]>("adsb:ais-messages", (batch) => {
    setState((s) => ({ ...s, messages: appendMessages(s.messages, batch) }));
  });

  useEffect(() => {
    let cancelled = false;
    getAisStations()
      .then((seed) => {
        if (cancelled || !Array.isArray(seed)) return;
        setState((s) => ({
          ...s,
          stations: mergeStations(
            s.stations,
            seed.filter((st) => (s.stations.get(st.mmsi)?.last_seen_ms ?? -Infinity) < st.last_seen_ms),
          ),
        }));
      })
      .catch(() => {});
    getAisMessages()
      .then((seed) => {
        if (cancelled || !Array.isArray(seed)) return;
        // The seed is the backend's ring, which already holds any batch that
        // arrived before it: keep only what came after its newest message.
        setState((s) => {
          const newest = seed.length > 0 ? seed[seed.length - 1].received_ms : -Infinity;
          return { ...s, messages: appendMessages(seed, s.messages.filter((m) => m.received_ms > newest)) };
        });
      })
      .catch(() => {});
    const timer = setInterval(
      () =>
        setState((s) => {
          const stations = pruneStations(s.stations, Date.now());
          return stations === s.stations ? s : { ...s, stations };
        }),
      AIS_PRUNE_EVERY_MS,
    );
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  return state;
}

/** How often the Types view refreshes its counts. */
export const AIS_STATS_EVERY_MS = 2_000;

/** Messages per type since start, refreshed while `enabled` (the Types view). */
export function useAisStats(enabled: boolean): AisStats | null {
  const [stats, setStats] = useState<AisStats | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const ask = () =>
      getAisStats()
        .then((s) => {
          if (!cancelled) setStats(s);
        })
        .catch(() => {});
    void ask();
    const timer = setInterval(ask, AIS_STATS_EVERY_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [enabled]);
  return stats;
}
