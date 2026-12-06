/**
 * Performance measures for the track table (DataGrid). jsdom measures work, not paint,
 * so these assert how the work SCALES and how it compares with the previous table,
 * interleaved — never an absolute millisecond budget, which passes on one machine and
 * fails on CI. Frame times and real scrolling are measured by `npm run bench`
 * (bench/table), in a browser.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import { AircraftTable } from "../AircraftTable";
import { DataGrid, type GridColumn } from "../data-grid/DataGrid";
import { LegacyAircraftTable } from "@/test/reference/LegacyAircraftTable";
import { sortTracks } from "@/test/reference/legacySortTracks";
import { matchesSearch } from "@/lib/data-grid/filter-fns";
import type { AircraftTrack } from "@/lib/types";

function makeTracks(n: number): AircraftTrack[] {
  const now = Date.now();
  return Array.from({ length: n }, (_, i) => ({
    hex_ident: `H${i.toString(16).padStart(6, "0")}`,
    callsign: i % 7 === 0 ? null : `CS${(i * 7919) % 100000}`,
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

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** Time one synchronous React update, in ms. */
function timeIt(fn: () => void): number {
  const t0 = performance.now();
  act(fn);
  return performance.now() - t0;
}

const dataRows = (container: HTMLElement) => container.querySelectorAll("[data-key], [data-hex]").length;

beforeEach(() => {
  localStorage.clear();
});

describe("track table performance", () => {
  it("keeps the rendered rows bounded however many tracks there are", () => {
    const counts: number[] = [];
    for (const n of [200, 2_000, 20_000]) {
      const { container } = render(<AircraftTable tracks={makeTracks(n)} />);
      counts.push(dataRows(container));
      cleanup();
    }
    // Visible rows + overscan, the same at every size: virtualization holds.
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts[0]).toBeLessThanOrEqual(40);
    expect(new Set(counts).size).toBe(1);
  });

  it("refreshes no slower than the previous table once both are warm, measured interleaved", () => {
    const N = 5_000;
    const tracks = makeTracks(N);
    const next = () => tracks.slice(); // a flush: same tracks, new array

    const grid = render(<AircraftTable tracks={next()} />);
    // The old table was handed arrays page.tsx had already sorted: time that sort too.
    const legacyTable = () => (
      <LegacyAircraftTable tracks={sortTracks(next(), "callsign", true)} sortKey="callsign" sortAsc onSort={() => {}} />
    );
    const legacy = render(legacyTable());

    // Warm-up, not counted. In its first ~15 renders the old table is not yet optimised
    // by the JIT and costs ~1.5x the grid; after that both cost the same here (~2.1 ms).
    // Measuring before that point measured the JIT, and CI's slower runner crossed it
    // mid-measure (ratio 1.24 against the old 1.25 floor).
    for (let i = 0; i < 20; i++) {
      timeIt(() => grid.rerender(<AircraftTable tracks={next()} />));
      timeIt(() => legacy.rerender(legacyTable()));
    }
    const tNew: number[] = [];
    const tOld: number[] = [];
    for (let i = 0; i < 15; i++) {
      tNew.push(timeIt(() => grid.rerender(<AircraftTable tracks={next()} />)));
      tOld.push(timeIt(() => legacy.rerender(legacyTable())));
    }
    const ratio = median(tOld) / median(tNew);
    console.info(`[perf] refresh @${N}: legacy ${median(tOld).toFixed(2)} ms, grid ${median(tNew).toFixed(2)} ms, ratio ${ratio.toFixed(2)}`);
    expect(ratio).toBeGreaterThanOrEqual(RATIO_VS_LEGACY);
  });

  it("refresh cost grows no faster than O(N log N) in the number of tracks", () => {
    const small = makeTracks(2_000);
    const large = makeTracks(20_000);
    const a = render(<AircraftTable tracks={small} />);
    const b = render(<AircraftTable tracks={large} />);
    const ts: number[] = [];
    const tl: number[] = [];
    for (let i = 0; i < 11; i++) {
      ts.push(timeIt(() => a.rerender(<AircraftTable tracks={small.slice()} />)));
      tl.push(timeIt(() => b.rerender(<AircraftTable tracks={large.slice()} />)));
    }
    const ratio = median(tl) / median(ts);
    console.info(`[perf] refresh 2k ${median(ts).toFixed(2)} ms, 20k ${median(tl).toFixed(2)} ms, ratio ${ratio.toFixed(2)}`);
    expect(ratio).toBeLessThanOrEqual(SCALE_LIMIT);
  });

  it("re-renders only the row whose track changed on a refresh", () => {
    const tracks = makeTracks(50);
    const renders = new Map<string, number>();
    // A column whose cell counts its own renders: a row that re-renders renders it.
    const columns: GridColumn<AircraftTrack>[] = [
      {
        id: "callsign",
        header: "Callsign",
        size: 100,
        value: t => t.callsign,
        cell: t => {
          renders.set(t.hex_ident, (renders.get(t.hex_ident) ?? 0) + 1);
          return t.callsign;
        },
      },
    ];
    const grid = (list: AircraftTrack[]) => (
      <DataGrid<AircraftTrack>
        columns={columns}
        groups={[{ id: "live", label: "Live", rows: list }]}
        getRowKey={t => t.hex_ident}
        getRowVersion={t => `${t.last_seen}|${t.message_count}`}
        storageKey="perf-grid"
      />
    );
    const { rerender } = render(grid(tracks));
    const shown = [...renders.keys()];
    expect(shown.length).toBeGreaterThan(3);
    const before = new Map(renders);

    // The bridge mutates live tracks in place; one aircraft reports, the list is new.
    const changed = tracks.find(t => t.hex_ident === shown[2])!;
    changed.last_seen += 500;
    changed.message_count += 3;
    rerender(grid(tracks.slice()));

    const rerendered = shown.filter(k => renders.get(k) !== before.get(k));
    expect(rerendered).toEqual([changed.hex_ident]);
  });

  it("search scales linearly with the number of rows", () => {
    const small = makeTracks(2_000);
    const large = makeTracks(20_000);
    const values = (t: AircraftTrack) => [t.callsign, t.hex_ident, t.squawk];
    const ts: number[] = [];
    const tl: number[] = [];
    for (let i = 0; i < 11; i++) {
      let t0 = performance.now();
      small.filter(t => matchesSearch(values(t), "cs12"));
      ts.push(performance.now() - t0);
      t0 = performance.now();
      large.filter(t => matchesSearch(values(t), "cs12"));
      tl.push(performance.now() - t0);
    }
    const ratio = median(tl) / Math.max(median(ts), 0.01);
    console.info(`[perf] search 2k ${median(ts).toFixed(3)} ms, 20k ${median(tl).toFixed(3)} ms, ratio ${ratio.toFixed(2)}`);
    expect(ratio).toBeLessThanOrEqual(15);
  });
});

// Warm, both tables cost the same in jsdom (ratio ~0.95–1.05, M-series laptop,
// 2026-12-06), so this floor catches the grid becoming clearly slower than the table it
// replaced, not a few percent of noise. Whether the grid is *faster* is the bench's
// question (`npm run bench`, bench/table): real layout and paint, which jsdom lacks. jsdom
// also understates the old table: the setup's layout mocks make each of its measured rows
// 192 px tall, so it renders ~11 rows to the grid's ~17.
const RATIO_VS_LEGACY = 0.8;
// 10x the rows: linear work gives ~10, the O(N log N) sort at most ~13; measured ~7.7
// because of fixed costs. Anything quadratic (a per-row lookup over all rows, as the old
// table's getSectionKeys was) lands far above.
const SCALE_LIMIT = 13;
