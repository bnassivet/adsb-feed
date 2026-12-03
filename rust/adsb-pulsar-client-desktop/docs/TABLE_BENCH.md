# Track table benchmark

The DataGrid track table against the table it replaced, in real browsers.
Design: `docs/DESIGN.md` → Track Table (DataGrid). Plan:
`docs/plans/2026-12-03-track-table-data-grid.md`.

```bash
npm run bench:table                                   # webkit, 200 / 2k / 20k tracks, 3 reps
npm run bench:table -- --no-build --sizes 8,9,200,2000,20000 --engines webkit,chromium
```

`bench/table.mjs` builds the `BENCH=1` pages (shared with the map bench), opens
`/bench/table/?variant=grid|legacy&size=N&height=256` (`src/bench/TableBench.tsx`) and,
per run:

| Measure | How |
|---|---|
| Flush cost | Time from handing over a new track array to the commit, over 6 live flushes (10% of tracks mutated in place every 500 ms, as the bridge does) |
| Scroll frames | rAF frame deltas while scrolling top → bottom → top over 3 s, with flushes running |
| Last row | Scrolled to the bottom: is the last track's row fully inside the box? |
| Scroll stays | Select a row, scroll to the middle, wait 4 flushes: did `scrollTop` move? |

`legacy` is fed through the old page-level `sortTracks`, so both variants do the same
work. Headless by default (DOM, not WebGL); a result counts only with idle rAF ≥ 45 Hz.
WebKit is listed first because the desktop app runs in WKWebView.

## Results — 2026-12-03, Apple M4 Max, headless, 256 px box, median of 3

| Engine | Tracks | Table | Flush median (ms) | Flush worst (ms) | Scroll p95 (ms) | Scroll worst (ms) | Last row | Scroll stays |
|---|---:|---|---:|---:|---:|---:|---|---|
| webkit | 8 | grid | 1.0 | 1.0 | 17.0 | 18.0 | reachable | yes |
| webkit | 8 | legacy | 3.0 | 4.0 | 17.0 | 18.0 | reachable | yes |
| webkit | 200 | grid | 3.0 | 5.0 | 17.0 | 18.0 | reachable | yes |
| webkit | 200 | legacy | 6.0 | 11.0 | 17.0 | 18.0 | reachable | yes |
| webkit | 2000 | grid | 5.0 | 7.0 | 17.0 | 20.0 | reachable | yes |
| webkit | 2000 | legacy | 9.0 | 12.0 | 18.0 | 29.0 | reachable | yes |
| webkit | 20000 | grid | 18.0 | 24.0 | 17.0 | 24.0 | reachable | yes |
| webkit | 20000 | legacy | 17.0 | 24.0 | 22.0 | 42.0 | reachable | **pulled back 3/3** |
| chromium | 8 | grid | 1.3 | 2.1 | 16.7 | 16.8 | reachable | yes |
| chromium | 8 | legacy | 2.7 | 5.0 | 16.7 | 16.8 | reachable | yes |
| chromium | 200 | grid | 2.2 | 3.6 | 16.8 | 16.8 | reachable | yes |
| chromium | 200 | legacy | 3.7 | 6.4 | 16.8 | 16.8 | reachable | yes |
| chromium | 2000 | grid | 3.6 | 6.3 | 16.8 | 16.8 | reachable | yes |
| chromium | 2000 | legacy | 4.2 | 7.7 | 16.7 | 16.8 | reachable | yes |
| chromium | 20000 | grid | 15.7 | 25.4 | 16.8 | 16.8 | reachable | yes |
| chromium | 20000 | legacy | 16.7 | 24.1 | 16.7 | 16.8 | reachable | **pulled back 3/3** |

(9 tracks matched 8 and is left out. WebKit's `performance.now()` is rounded to 1 ms.)

## Findings

- **The old table pulled the scroll position back at 20k tracks, in both engines,
  every run**, even with the snap-to-selection fix (49043dd) in it. Its rows were
  measured against a 32 px estimate; each correction shifts the content above the view
  and the virtualizer compensates by moving `scrollTop`. The grid's rows have a fixed
  height and never moved. This is a second cause of "hard to scroll" besides the
  per-flush snap.
- **Flush cost**: the grid is ~2× cheaper up to 2k tracks in WebKit and modestly
  cheaper in Chromium. At 20k both cost 16–18 ms per flush, dominated by sorting 20k
  rows on every flush (`localeCompare`), not by the DOM. If 20k-row sections become
  normal, the next step is to skip the re-sort when no sort-column value changed.
- **Scrolling frames** stay at the display rate for the grid at every size; the old
  table's worst frame reached 42 ms at 20k in WebKit.
- **"One row more than fits"**: the last row was reachable for both tables at every
  size, including 8 and 9 tracks in a box that fits ~7. The harness did not reproduce
  the report, so it is not claimed as fixed by evidence; the grid's exact row heights
  remove the measured/estimated mismatch it would have come from. Check it in the app.
- jsdom (`AircraftTable.perf.test.tsx`) shows the same direction at 5k: 2.8 ms against
  4.2 ms (×1.47), and understates the old table, whose mocked rows measure 192 px.
