"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { getOpenSkyAircraftStates, getRawMessages, setRawWatch } from "@/lib/commands";
import { fromOpenSkyRow, fromOpenSkyState, mergeMessages, toMessageRow, type SbsMessageRow } from "@/lib/aircraft-messages";
import type { StatesMessage } from "@/lib/opensky";
import type { RawSbsRecord } from "@/lib/types";
import { useTauriEvent } from "./useTauriEvent";

export interface UseAircraftMessagesArgs {
  hex: string;
  /** Off while the Messages section is folded: no query, no stream. */
  enabled: boolean;
  /** A live selection: the backend streams its lines as they arrive. */
  live: boolean;
  /** Recorded messages are read from here (ms epoch)... */
  startMs: number;
  /** ...to here; a live selection reads up to now instead. */
  endMs: number;
}

export interface UseAircraftMessages {
  /** Oldest first. */
  rows: SbsMessageRow[];
  status: "idle" | "loading" | "ready";
  /** Why the recorded messages could not be read; streaming goes on. */
  error: string | null;
}

interface State extends UseAircraftMessages {
  key: string;
}

const initial = (key: string, enabled: boolean): State => ({
  key,
  rows: [],
  status: enabled ? "loading" : "idle",
  error: null,
});

/**
 * Every message about one aircraft, for the details panel's Messages table:
 * - from the receiver, what was recorded (`raw_messages`, when REC raw was on),
 *   then, for a live selection, each flush's new lines (`adsb:raw-messages`,
 *   ~2/s) whether or not raw recording is on. The backend streams only the
 *   aircraft named by `setRawWatch`, so only one watch is held, and only while
 *   enabled;
 * - from OpenSky, its recorded state vectors (`opensky_states`), then, for a
 *   live selection, this aircraft's states in each poll (`adsb:opensky`). Whatever the
 *   poll was for (followed, gap filling, an area): each is OpenSky's report on
 *   this aircraft.
 */
export function useAircraftMessages({ hex, enabled, live, startMs, endMs }: UseAircraftMessagesArgs): UseAircraftMessages {
  const key = `${hex}|${enabled}|${live}`;
  const [state, setState] = useState<State>(() => initial(key, enabled));
  // A new aircraft, or the section folded/unfolded: start over (render-phase reset).
  if (state.key !== key) setState(initial(key, enabled));

  // Recorded messages. A live selection reads up to now; a recorded track over its own span.
  const queryEnd = live ? null : endMs;
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const end = queryEnd ?? Date.now();
    // OpenSky's states are a bonus: unreadable (no storage, never recorded) is not an error.
    const openSky = getOpenSkyAircraftStates(hex, startMs, end).then(
      (states) => states.map(fromOpenSkyRow),
      () => [] as SbsMessageRow[],
    );
    getRawMessages({ hex_ident: hex, start_ms: startMs, end_ms: end })
      .then(
        async (records) => ({ rows: [...records.map(toMessageRow), ...(await openSky)], error: null }),
        async (e: unknown) => ({ rows: await openSky, error: e instanceof Error ? e.message : String(e) }),
      )
      .then(({ rows, error }) => {
        if (cancelled) return;
        setState((s) => (s.key === key ? { ...s, rows: mergeMessages(s.rows, rows), status: "ready", error } : s));
      });
    return () => {
      cancelled = true;
    };
  }, [key, enabled, hex, startMs, queryEnd]);

  // The backend streams one aircraft; name it while the table shows a live one.
  useEffect(() => {
    if (!enabled || !live) return;
    void setRawWatch(hex).catch(() => {});
    return () => {
      void setRawWatch(null).catch(() => {});
    };
  }, [enabled, live, hex]);

  // useTauriEvent keeps the first render's handler: read what changes through a ref.
  const current = useRef({ key, hex, accept: enabled && live });
  useEffect(() => {
    current.current = { key, hex, accept: enabled && live };
  }, [key, hex, enabled, live]);

  const onRaw = useCallback((records: RawSbsRecord[]) => {
    const { key: k, hex: h, accept } = current.current;
    if (!accept) return;
    // An event in flight across a selection change can carry the previous aircraft.
    const mine = records.filter((r) => r.hex_ident.toUpperCase() === h.toUpperCase());
    if (mine.length === 0) return;
    const rows = mine.map(toMessageRow);
    setState((s) => (s.key === k ? { ...s, rows: mergeMessages(s.rows, rows) } : s));
  }, []);
  useTauriEvent<RawSbsRecord[]>("adsb:raw-messages", onRaw);

  const onOpenSky = useCallback((message: StatesMessage) => {
    const { key: k, hex: h, accept } = current.current;
    if (!accept) return;
    const rows = message.states
      .filter(({ state }) => state.icao24.trim().toUpperCase() === h.toUpperCase())
      .map(({ state }) => fromOpenSkyState(state))
      .filter((r): r is SbsMessageRow => r !== null);
    if (rows.length === 0) return;
    setState((s) => (s.key === k ? { ...s, rows: mergeMessages(s.rows, rows) } : s));
  }, []);
  useTauriEvent<StatesMessage>("adsb:opensky", onOpenSky);

  return { rows: state.rows, status: state.status, error: state.error };
}
