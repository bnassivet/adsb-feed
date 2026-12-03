"use client";
/**
 * Track-table benchmark page (BENCH=1 builds only; driver: bench/table.mjs).
 *
 *   /bench/table/?variant=grid|legacy&size=2000&height=256
 *
 * Renders the table over `size` synthetic tracks, in a box `height` px tall (the app's
 * default table height is 256), and runs a live flush every 500 ms the way the bridge
 * does: a tenth of the tracks are mutated in place, then the list is handed over as a
 * new array. `legacy` is the table before the DataGrid rewrite, fed through the old
 * page-level sort so both do the same work.
 *
 * Exposes window.__tableBench for the driver: scroll stability, last-row reachability
 * and frame times while scrolling during flushes.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { AircraftTable } from "@/components/AircraftTable";
import { LegacyAircraftTable } from "@/test/reference/LegacyAircraftTable";
import { sortTracks } from "@/test/reference/legacySortTracks";
import type { AircraftTrack } from "@/lib/types";

const FLUSH_MS = 500;

interface FrameStats {
  frames: number;
  p50: number;
  p95: number;
  worst: number;
}

declare global {
  interface Window {
    __tableBench?: {
      variant: string;
      size: number;
      /** Selects the 6th row, scrolls away, waits `flushes`; reports whether the view moved. */
      scrollStability: (flushes: number) => Promise<{ before: number; after: number; moved: boolean }>;
      /** Scrolls to the bottom; is the last track's row fully inside the box? */
      lastRowReachable: () => Promise<{ reachable: boolean; overflowPx: number; lastKey: string | null; expectedKey: string }>;
      /** Scrolls top→bottom→top in `ms` while flushes run; frame-time stats. */
      scrollFrames: (ms: number) => Promise<FrameStats>;
      /** Times React's commit of `n` flushes (ms each, median and worst). */
      flushCost: (n: number) => Promise<{ median: number; worst: number }>;
    };
    __tableBenchError?: string;
  }
}

function makeTracks(n: number): AircraftTrack[] {
  const now = Date.now();
  return Array.from({ length: n }, (_, i) => ({
    hex_ident: `H${i.toString(16).padStart(6, "0").toUpperCase()}`,
    callsign: i % 7 === 0 ? null : `CS${String((i * 7919) % 100000).padStart(5, "0")}`,
    altitude: (i * 37) % 45000,
    ground_speed: (i * 13) % 600,
    track: (i * 11) % 360,
    latitude: 45 + (i % 1000) / 1000,
    longitude: 2 + (i % 997) / 1000,
    vertical_rate: ((i * 17) % 4000) - 2000,
    squawk: String(1000 + (i % 6000)),
    is_on_ground: false,
    timestamp: "",
    positions: [],
    first_seen: now,
    last_seen: now - (i % 300) * 1000,
    message_count: i,
  }));
}

const nextFrame = () => new Promise<number>(ok => requestAnimationFrame(ok));
const sleep = (ms: number) => new Promise(ok => setTimeout(ok, ms));
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))] ?? 0;
};

export function TableBench() {
  const params = useMemo(() => new URLSearchParams(typeof window === "undefined" ? "" : window.location.search), []);
  const variant = params.get("variant") === "legacy" ? "legacy" : "grid";
  const size = Number(params.get("size") ?? 2000);
  const height = Number(params.get("height") ?? 256);

  const base = useMemo(() => makeTracks(size), [size]);
  const [tracks, setTracks] = useState(() => base.slice());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [lastSelected, setLastSelected] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const flushTimes = useRef<number[]>([]);
  const flushStart = useRef<number | null>(null);

  // The live feed: mutate a tenth of the tracks in place, then hand over a new array.
  useEffect(() => {
    let round = 0;
    const id = setInterval(() => {
      round += 1;
      const now = Date.now();
      for (let i = round % 10; i < base.length; i += 10) {
        const t = base[i];
        t.last_seen = now;
        t.message_count += 1;
        t.altitude = ((t.altitude ?? 0) + 25) % 45000;
      }
      flushStart.current = performance.now();
      setTracks(base.slice());
    }, FLUSH_MS);
    return () => clearInterval(id);
  }, [base]);

  // Commit time of each flush: from setTracks to the effect after the commit.
  useEffect(() => {
    if (flushStart.current !== null) {
      flushTimes.current.push(performance.now() - flushStart.current);
      flushStart.current = null;
    }
  }, [tracks]);

  const sorted = useMemo(() => (variant === "legacy" ? sortTracks(tracks, "callsign", true) : tracks), [variant, tracks]);
  const order = useMemo(() => sortTracks(tracks, "callsign", true).map(t => t.hex_ident), [tracks]);

  useEffect(() => {
    const scroller = () => {
      const box = boxRef.current!;
      return (box.querySelector("[role=grid]") ?? box.firstElementChild) as HTMLElement;
    };
    const rowElements = () =>
      [...boxRef.current!.querySelectorAll<HTMLElement>("[data-key], [data-hex]")].map(el =>
        variant === "legacy" ? (el.closest("[data-index]") as HTMLElement) : el,
      );

    window.__tableBench = {
      variant,
      size,
      async scrollStability(flushes) {
        const key = order[5];
        setSelected(new Set([key]));
        setLastSelected(key);
        await sleep(100);
        const el = scroller();
        el.scrollTop = el.scrollHeight / 2;
        await nextFrame();
        const before = el.scrollTop;
        await sleep(flushes * FLUSH_MS + 100);
        const after = el.scrollTop;
        return { before, after, moved: Math.abs(after - before) > 1 };
      },
      async lastRowReachable() {
        const el = scroller();
        el.scrollTop = el.scrollHeight;
        await nextFrame();
        await nextFrame();
        el.scrollTop = el.scrollHeight;
        await nextFrame();
        await sleep(50);
        const box = el.getBoundingClientRect();
        let last: HTMLElement | null = null;
        let lastBottom = -Infinity;
        for (const r of rowElements()) {
          const b = r.getBoundingClientRect().bottom;
          if (b > lastBottom) {
            lastBottom = b;
            last = r;
          }
        }
        const keyEl = last?.matches("[data-key], [data-hex]") ? last : last?.querySelector("[data-key], [data-hex]");
        const lastKey = keyEl?.getAttribute("data-key") ?? keyEl?.getAttribute("data-hex") ?? null;
        // A horizontal scrollbar takes room from the bottom of the box.
        const visibleBottom = box.top + el.clientHeight;
        const overflowPx = Math.max(0, lastBottom - visibleBottom);
        const expectedKey = order[order.length - 1];
        return { reachable: overflowPx <= 1 && lastKey === expectedKey, overflowPx, lastKey, expectedKey };
      },
      async scrollFrames(ms) {
        const el = scroller();
        el.scrollTop = 0;
        await nextFrame();
        const span = el.scrollHeight - el.clientHeight;
        const deltas: number[] = [];
        const t0 = await nextFrame();
        let prev = t0;
        for (;;) {
          const t = await nextFrame();
          deltas.push(t - prev);
          prev = t;
          const phase = (t - t0) / ms;
          if (phase >= 1) break;
          // Triangle wave: down to the bottom, back to the top.
          el.scrollTop = span * (phase < 0.5 ? phase * 2 : 2 - phase * 2);
        }
        return { frames: deltas.length, p50: pct(deltas, 0.5), p95: pct(deltas, 0.95), worst: Math.max(...deltas) };
      },
      async flushCost(n) {
        flushTimes.current = [];
        await sleep(n * FLUSH_MS + 200);
        const xs = flushTimes.current.slice(0, n);
        return { median: pct(xs, 0.5), worst: Math.max(...xs) };
      },
    };
  }, [variant, size, order]);

  const onSelect = (key: string) => {
    setSelected(new Set([key]));
    setLastSelected(key);
  };

  return (
    <div style={{ padding: 16, background: "#0f172a", minHeight: "100vh" }}>
      <div ref={boxRef} className="bg-slate-900 overflow-hidden" style={{ height, width: 1100 }}>
        {variant === "legacy" ? (
          <LegacyAircraftTable
            tracks={sorted}
            sortKey="callsign"
            sortAsc
            onSort={() => {}}
            selectedHexIdents={selected}
            lastSelectedHexIdent={lastSelected}
            onSelectTrack={onSelect}
          />
        ) : (
          <AircraftTable
            tracks={sorted}
            selectedHexIdents={selected}
            lastSelectedHexIdent={lastSelected}
            onSelectTrack={onSelect}
          />
        )}
      </div>
    </div>
  );
}
