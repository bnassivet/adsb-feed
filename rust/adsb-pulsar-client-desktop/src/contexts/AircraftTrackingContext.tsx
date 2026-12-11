"use client";
import { createContext, useContext, useCallback, useRef, useState, useMemo, useEffect, ReactNode } from "react";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { perf } from "@/lib/perf/perf-recorder";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import { queryOpenSkyHistoryArrow, queryOpenSkyTracksHistory } from "@/lib/commands";
import { arrowToOpenSkyStateRows } from "@/lib/arrow-utils";
import { preloadHistory } from "@/lib/history-preload";
import { recordsToFlightTracks } from "@/lib/history-convert";
import { openSkyRowsToHistoryTracks, openSkyTrackRowsToRecords, withOpenSkyHistory, withoutOpenSkyHistory } from "@/lib/opensky-history-tracks";
import type { AircraftPosition, AircraftTrack } from "@/lib/types";

const TRACK_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_POSITIONS = 100_000; // Max position history per track
const CLEANUP_INTERVAL_MS = 15_000; // TTL cleanup every 15 seconds

export const TRACK_HISTORY_HOURS_KEY = "adsb-track-history-hours";
/** Whether track history also loads recorded OpenSky states (off by default). */
export const INCLUDE_OPENSKY_HISTORY_KEY = "adsb-history-include-opensky";
export const DEFAULT_TRACK_HISTORY_HOURS = 24;

/** Returns the unique key for a track: track_id if set, otherwise hex_ident. */
export const trackKey = (t: AircraftTrack) => t.track_id ?? t.hex_ident;

type SetValue<T> = (value: T | ((prev: T) => T)) => void;

interface AircraftTrackingContextValue {
  tracks: Map<string, AircraftTrack>;
  history: Map<string, AircraftTrack>;
  imported: Map<string, AircraftTrack>;
  dbHistory: Map<string, AircraftTrack>;
  analysis: Map<string, AircraftTrack>;
  /** @deprecated Use liveVersion or staticVersion instead */
  version: number;
  /** Bumped on every live feed batch + TTL cleanup (every ~500ms when feed is active) */
  liveVersion: number;
  /** Bumped only on explicit user actions: import, dbHistory load, analysis add/remove/clear */
  staticVersion: number;
  importTracks: (tracks: AircraftTrack[]) => void;
  clearImported: () => void;
  loadDbHistoryTracks: (tracks: AircraftTrack[]) => void;
  clearDbHistory: () => void;
  addAnalysisTracks: (tracks: AircraftTrack[]) => void;
  removeAnalysisTrack: (trackId: string) => void;
  clearAnalysis: () => void;
  trackHistoryHours: number;
  setTrackHistoryHours: SetValue<number>;
  /** Track history includes OpenSky's recorded states, as separate `osky:` tracks. */
  includeOpenSkyHistory: boolean;
  setIncludeOpenSkyHistory: SetValue<boolean>;
}

const AircraftTrackingContext = createContext<AircraftTrackingContextValue | null>(null);

/**
 * Append a position to a live track's tuple positions array, capping at MAX_POSITIONS. Mutates in place.
 * `timeMs` goes into `position_times` only while that array is in step with `positions`.
 */
export function appendPosition(track: AircraftTrack, lat: number, lng: number, altitude: number | null, timeMs?: number) {
  const pos = track.positions as [number, number, number | null][];
  const times = track.position_times;
  const timed = timeMs !== undefined && Array.isArray(times) && times.length === pos.length;
  pos.push([lat, lng, altitude]);
  if (timed) times.push(timeMs);
  if (pos.length > MAX_POSITIONS) {
    pos.shift();
    if (timed) times.shift();
  }
}

/**
 * When a position was transmitted, as near as the feed knows: its message's
 * generated time. NaN when it came without one, rather than the flush time,
 * which runs up to a flush interval late and would pass for the real thing.
 */
const positionTime = (pos: AircraftPosition) => pos.position_time_ms ?? NaN;

/** Apply position fields from an incoming message onto an existing track. Mutates in place. */
export function mergePositionInto(track: AircraftTrack, pos: AircraftPosition, now: number) {
  track.callsign = pos.callsign ?? track.callsign;
  track.altitude = pos.altitude ?? track.altitude;
  track.ground_speed = pos.ground_speed ?? track.ground_speed;
  track.track = pos.track ?? track.track;
  track.latitude = pos.latitude ?? track.latitude;
  track.longitude = pos.longitude ?? track.longitude;
  track.vertical_rate = pos.vertical_rate ?? track.vertical_rate;
  track.squawk = pos.squawk ?? track.squawk;
  track.is_on_ground = pos.is_on_ground ?? track.is_on_ground;
  track.timestamp = pos.timestamp;
  track.last_seen = now;
  track.message_count += pos.message_count;

  if (pos.latitude !== null && pos.longitude !== null) {
    appendPosition(track, pos.latitude, pos.longitude, pos.altitude ?? track.altitude, positionTime(pos));
    track.last_position_ms = now;
  }
}

/**
 * Global aircraft tracking provider that keeps running across page navigation.
 * Maintains active tracks and 24-hour history in memory.
 */
export function AircraftTrackingProvider({ children }: { children: ReactNode }) {
  const tracksRef = useRef<Map<string, AircraftTrack>>(new Map());
  const historyRef = useRef<Map<string, AircraftTrack>>(new Map());
  const importedRef = useRef<Map<string, AircraftTrack>>(new Map());
  const dbHistoryRef = useRef<Map<string, AircraftTrack>>(new Map());
  const analysisRef = useRef<Map<string, AircraftTrack>>(new Map());
  const [liveVersion, setLiveVersion] = useState(0);
  const [staticVersion, setStaticVersion] = useState(0);
  const [trackHistoryHours, setTrackHistoryHours] = useLocalStorage<number>(
    TRACK_HISTORY_HOURS_KEY,
    DEFAULT_TRACK_HISTORY_HOURS,
  );
  const [includeOpenSkyHistory, setIncludeOpenSkyHistory] = useLocalStorage<boolean>(
    INCLUDE_OPENSKY_HISTORY_KEY,
    false,
  );

  const importTracks = useCallback((tracks: AircraftTrack[]) => {
    const map = importedRef.current;
    map.clear();
    for (const t of tracks) {
      map.set(trackKey(t), t);
    }
    setStaticVersion((c) => c + 1);
  }, []);

  const clearImported = useCallback(() => {
    importedRef.current.clear();
    setStaticVersion((c) => c + 1);
  }, []);

  const loadDbHistoryTracks = useCallback((tracks: AircraftTrack[]) => {
    const map = dbHistoryRef.current;
    map.clear();
    for (const t of tracks) {
      map.set(trackKey(t), t);
    }
    setStaticVersion((c) => c + 1);
  }, []);

  const clearDbHistory = useCallback(() => {
    dbHistoryRef.current.clear();
    setStaticVersion((c) => c + 1);
  }, []);

  const addAnalysisTracks = useCallback((tracks: AircraftTrack[]) => {
    const map = analysisRef.current;
    for (const t of tracks) {
      map.set(trackKey(t), t);
    }
    setStaticVersion((c) => c + 1);
  }, []);

  const removeAnalysisTrack = useCallback((trackId: string) => {
    analysisRef.current.delete(trackId);
    setStaticVersion((c) => c + 1);
  }, []);

  const clearAnalysis = useCallback(() => {
    analysisRef.current.clear();
    setStaticVersion((c) => c + 1);
  }, []);

  const handleBatch = useCallback((batch: AircraftPosition[]) => {
    // Load-test probe (lib/perf): one boolean check unless the overlay is on.
    const mergeStarted = perf.enabled ? performance.now() : 0;
    const now = Date.now();
    const map = tracksRef.current;
    const histMap = historyRef.current;

    for (const pos of batch) {
      const existing = map.get(pos.hex_ident);

      if (existing) {
        // Fix 3: mutate in-place instead of allocating a new object
        mergePositionInto(existing, pos, now);
      } else {
        // First sighting — create new track
        const track: AircraftTrack = {
          hex_ident: pos.hex_ident,
          callsign: pos.callsign ?? null,
          altitude: pos.altitude ?? null,
          ground_speed: pos.ground_speed ?? null,
          track: pos.track ?? null,
          latitude: pos.latitude ?? null,
          longitude: pos.longitude ?? null,
          vertical_rate: pos.vertical_rate ?? null,
          squawk: pos.squawk ?? null,
          is_on_ground: pos.is_on_ground ?? null,
          timestamp: pos.timestamp,
          positions: [],
          position_times: [],
          first_seen: now,
          last_seen: now,
          message_count: pos.message_count,
        };
        if (pos.latitude !== null && pos.longitude !== null) {
          appendPosition(track, pos.latitude, pos.longitude, pos.altitude ?? null, positionTime(pos));
          track.last_position_ms = now;
        }
        map.set(pos.hex_ident, track);
      }

      // Fix 5: consolidated history sync using same helper
      const histEntry = histMap.get(pos.hex_ident);
      if (histEntry) {
        mergePositionInto(histEntry, pos, now);
      }
    }

    setLiveVersion((c) => c + 1);
    if (perf.enabled) perf.batch(mergeStarted, performance.now() - mergeStarted);
  }, []);

  // Fix 6: TTL cleanup on a separate interval instead of every batch
  useEffect(() => {
    const historyTtlMs = trackHistoryHours * 60 * 60 * 1000;
    const id = setInterval(() => {
      const now = Date.now();
      const map = tracksRef.current;
      const histMap = historyRef.current;
      let changed = false;

      for (const [key, track] of map) {
        if (now - track.last_seen > TRACK_TTL_MS) {
          if (!histMap.has(key)) {
            histMap.set(key, track);
          }
          map.delete(key);
          changed = true;
        }
      }

      for (const [key, track] of histMap) {
        if (now - track.last_seen > historyTtlMs) {
          histMap.delete(key);
          changed = true;
        }
      }

      if (changed) {
        setLiveVersion((c) => c + 1);
      }
    }, CLEANUP_INTERVAL_MS);

    return () => clearInterval(id);
  }, [trackHistoryHours]);

  // Auto-load tracks from DuckDB on startup using configured history window.
  // StrictMode's two mounts share one request; only the mount still alive
  // applies the answer.
  useEffect(() => {
    let cancelled = false;
    const historyTtlMs = trackHistoryHours * 60 * 60 * 1000;
    preloadHistory(Date.now() - historyTtlMs)
      .then((records) => {
        if (!cancelled && records.length > 0) {
          const tracks = recordsToFlightTracks(records);
          const map = historyRef.current;
          for (const t of tracks) {
            map.set(trackKey(t), t);
          }
          setLiveVersion((c) => c + 1);
        }
      })
      .catch(() => {
        // DuckDB unavailable — graceful degradation, no-op
      });
    return () => {
      cancelled = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // OpenSky's recorded states, and the flights fetched from /tracks (the gap
  // filler's backfills), join the history window when asked for, as tracks of
  // their own; switched off, they leave it. Reloaded when the window changes.
  // The TTL sweep above ages them out like any history track.
  useEffect(() => {
    const map = historyRef.current;
    if (!includeOpenSkyHistory) {
      if (withoutOpenSkyHistory(map)) setLiveVersion((c) => c + 1);
      return;
    }
    let cancelled = false;
    const end = Date.now();
    const start = end - trackHistoryHours * 60 * 60 * 1000;
    // Each read is optional on its own: storage unavailable, or a server
    // without OpenSky recording, answers nothing rather than failing both.
    // Arrow, not JSON, for the states: up to 500,000.
    const states = queryOpenSkyHistoryArrow(start, end)
      .then((bytes) => (bytes instanceof ArrayBuffer ? arrowToOpenSkyStateRows(bytes) : []))
      .catch(() => []);
    const fetched = queryOpenSkyTracksHistory(start, end)
      .then((rows) => (Array.isArray(rows) ? openSkyTrackRowsToRecords(rows, start, end) : []))
      .catch(() => []);
    Promise.all([states, fetched]).then(([rows, waypoints]) => {
      if (cancelled) return;
      withoutOpenSkyHistory(map);
      withOpenSkyHistory(map, openSkyRowsToHistoryTracks(rows, undefined, waypoints));
      setLiveVersion((c) => c + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [includeOpenSkyHistory, trackHistoryHours]);

  useTauriEvent<AircraftPosition[]>("adsb:message", handleBatch);

  // Composite version for backward compat — bumps on either live or static change
  const version = liveVersion + staticVersion;

  // Deliberate mutable-store design: the five Maps live in refs and are mutated in place at high
  // frequency (throttled feed), with `liveVersion`/`staticVersion` driving re-renders. Reading
  // `*.current` here to build the context value is intentional and correct given the version-bump
  // re-render trigger, so react-hooks/refs is suppressed for this block. The React Compiler
  // independently bails out on this provider (leaving it as-is); it is already hand-optimized.
  /* eslint-disable react-hooks/refs -- intentional ref-backed store read; see note above */
  // Fix 4: memoize context value — only creates new object when a version changes
  const value = useMemo<AircraftTrackingContextValue>(
    () => ({
      tracks: tracksRef.current,
      history: historyRef.current,
      imported: importedRef.current,
      dbHistory: dbHistoryRef.current,
      analysis: analysisRef.current,
      version,
      liveVersion,
      staticVersion,
      importTracks,
      clearImported,
      loadDbHistoryTracks,
      clearDbHistory,
      addAnalysisTracks,
      removeAnalysisTrack,
      clearAnalysis,
      trackHistoryHours,
      setTrackHistoryHours,
      includeOpenSkyHistory,
      setIncludeOpenSkyHistory,
    }),
    [version, liveVersion, staticVersion, importTracks, clearImported, loadDbHistoryTracks, clearDbHistory, addAnalysisTracks, removeAnalysisTrack, clearAnalysis, trackHistoryHours, setTrackHistoryHours, includeOpenSkyHistory, setIncludeOpenSkyHistory],
  );

  return (
    <AircraftTrackingContext.Provider value={value}>
      {children}
    </AircraftTrackingContext.Provider>
  );
  /* eslint-enable react-hooks/refs */
}

/**
 * Hook to access global aircraft tracking data.
 * Must be used within AircraftTrackingProvider.
 */
export function useAircraftTrackingContext() {
  const context = useContext(AircraftTrackingContext);
  if (!context) {
    throw new Error("useAircraftTrackingContext must be used within AircraftTrackingProvider");
  }
  return context;
}
