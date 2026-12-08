"use client";
/**
 * Trails bench page (`npm run bench:trails`, docs/LOAD_TEST.md): the shipping
 * map (MapGlInner, MapLibre + deck.gl) under a live fleet whose trails grow in place, as in the app.
 * Answers "what does a flush cost as trail points pile up, and how much of it
 * is drawing the trail dots or the labels?".
 *
 *   /bench/trails/?aircraft=2000&points=1250&positions=1&labels=1
 */
import { useEffect, useRef, useState } from "react";
import { MapGlInner } from "@/components/map-gl/MapGlInner";
import type { AircraftTrack } from "@/lib/types";
import { BENCH_CENTER } from "./data";
import { nextFrame } from "./harness";
import { median, summarizeFrames, type FrameSummary } from "./stats";
import { advance, trailFleet } from "./trails-data";

const FLUSH_MS = 500;
const NO_SELECTION = new Set<string>();
const noop = () => {};

export interface TrailsResult {
  aircraft: number;
  points: number;
  frames: FrameSummary;
  /** setState -> committed and effects run, per flush. */
  flushMs: number;
  flushMax: number;
}

declare global {
  interface Window {
    __trails?: { run(durationMs: number): Promise<TrailsResult> };
  }
}

function param(name: string, fallback: number): number {
  const v = Number(new URLSearchParams(window.location.search).get(name) ?? fallback);
  return Number.isFinite(v) ? v : fallback;
}

export default function TrailsBench() {
  const [cfg] = useState(() => ({
    aircraft: param("aircraft", 2000),
    points: param("points", 300),
    positions: param("positions", 1) === 1,
    labels: param("labels", 0) === 1,
  }));
  const fleet = useRef<AircraftTrack[] | null>(null);
  const [data, setData] = useState<{ tracks: AircraftTrack[]; version: number }>({ tracks: [], version: 0 });
  const pending = useRef<(() => void) | null>(null);

  useEffect(() => {
    pending.current?.();
    pending.current = null;
  }, [data.version]);

  useEffect(() => {
    const update = (tracks: AircraftTrack[]) =>
      new Promise<void>((resolve) => {
        pending.current = resolve;
        setData((d) => ({ tracks, version: d.version + 1 }));
      });
    fleet.current = trailFleet(cfg.aircraft, cfg.points, BENCH_CENTER, 1);
    void update(fleet.current.slice()).then(() => {
      window.__trails = {
        async run(durationMs) {
          const deltas: number[] = [];
          let last = 0;
          let running = true;
          const loop = (t: number) => {
            if (!running) return;
            if (last) deltas.push(t - last);
            last = t;
            requestAnimationFrame(loop);
          };
          requestAnimationFrame(loop);
          const costs: number[] = [];
          const end = performance.now() + durationMs;
          let now = 0;
          while (performance.now() < end) {
            await new Promise((r) => setTimeout(r, FLUSH_MS));
            now += FLUSH_MS;
            const t0 = performance.now();
            await update(advance(fleet.current!, now));
            costs.push(performance.now() - t0);
          }
          await nextFrame();
          running = false;
          return {
            aircraft: cfg.aircraft,
            points: fleet.current![0].positions.length,
            frames: summarizeFrames(deltas),
            flushMs: median(costs),
            flushMax: Math.max(...costs),
          };
        },
      };
    });
  }, [cfg]);

  return (
    <div style={{ position: "fixed", inset: 0 }}>
      <MapGlInner
        tracks={data.tracks}
        historyTracks={[]}
        mapTheme="dark"
        onToggleTheme={noop}
        trajectoryStyle="dots"
        showPositions={cfg.positions}
        showLabels={cfg.labels}
        showDensity={false}
        densityMetric="positions"
        densityTracks={[]}
        densityAltitudeMin={0}
        densityAltitudeMax={50_000}
        densityTooltipMode="off"
        liveColorMode="plot"
        historyColorMode="plot"
        selectedHexIdents={NO_SELECTION}
        onSelectTrack={noop}
      />
    </div>
  );
}
