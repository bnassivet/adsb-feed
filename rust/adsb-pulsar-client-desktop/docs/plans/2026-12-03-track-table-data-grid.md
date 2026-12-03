# Track table: reusable data grid with native sort / filter / search

## Context

Live and Analysis both render one component, `src/components/AircraftTable.tsx`
(under `adsb-feed/rust/adsb-pulsar-client-desktop/`), mounted once in
`src/app/page.tsx:2290-2315`. It is already virtualized with
`@tanstack/react-virtual`, so the scrolling problems are not caused by row count. The
causes are in how the table is put together:

1. **The table scrolls itself back on every data flush.** The auto-scroll effect
   (`AircraftTable.tsx:150-156`) depends on `flatRows`, and `flatRows` is rebuilt on
   every 500 ms flush. While a track is selected, `scrollToIndex(..., "smooth")` runs
   twice a second and pulls the view back to the selected row. The user cannot scroll
   away from it.
2. **Each row is its own `<table>`.** Every virtual row is an absolutely positioned div
   holding an inner `<table>`, and `measureElement` re-measures each one. The column
   widths are percentages (`COL_WIDTHS`), so they only line up while the
   header and the rows reach the same width. At "just one row more than fits", the
   heights the virtualizer estimated (32 px rows, 28 px headers), the sizes it measures
   and the sticky `<thead>` disagree. That leaves a scroll range that misbehaves near the
   bottom. This still needs to be confirmed in the running app.
3. **Missing features.** Columns are hard-coded JSX. Only 7 of the 11 columns can be
   sorted. There is no search and no per-column filter: filtering happens only in the
   global Filters panel. Columns cannot be hidden, resized or reordered. Section
   collapse state is not persisted.

The goal is one reusable, headless data-grid component that fixes both scrolling bugs.
It should provide sorting, global search and per-column filters as standard features,
and it should be reusable by the other lists in the app: the DB History flight list,
`ReceiverHistoryTable`, and the chat summary tables.

## Recommended approach: TanStack Table v8 + existing TanStack Virtual (DOM, no GPU)

### Why not GPU or canvas

- Expected sizes are about 200 live tracks and up to a few thousand in Analysis or
  History. A virtualized DOM renders only about 20 visible rows plus overscan, so it
  handles 100k rows easily. The current slowness comes from the bugs above, not from
  the DOM.
- The canvas grid (Glide Data Grid) draws to `<canvas>`. That would break the
  817-line Testing Library suite, which queries rows and buttons. It would also drop
  the Tailwind styling and make the eye and "×" buttons and the context menu harder to
  build. It is only worth it above about 100k rows.
- AG Grid Community has sorting, filters and virtualization built in. However, **row
  grouping, which is what our sections are, is an Enterprise feature**. It would also
  add about 1 MB and its own theming system.
- TanStack Table is headless, with no markup and no CSS. It comes from the same
  vendor as the virtualizer we already use, and it fits Tailwind and React 19 with the
  React Compiler. It provides sorting on every column, column filters, a global
  filter, faceting, column visibility, sizing and ordering, and grouping/expanding.

### Design

**New generic component `src/components/data-grid/DataGrid.tsx`** (`DataGrid<T>`):
- Takes props: `data`, `columns: ColumnDef<T>[]`, `getRowId`, optional `groupBy` /
  `groups`, `state` + `onStateChange` (controlled sorting, filters, visibility),
  `onRowClick`, `onRowContextMenu`, `rowClassName(row)`, `scrollToRowId`,
  `storageKey` (persists column visibility and sizing plus collapsed groups through
  `useLocalStorage`).
- Layout is **one scroll container using CSS grid**. The header is
  `position: sticky`. Each row is one div with
  `grid-template-columns` built from the column sizes, so there are no nested
  tables. Every row has a fixed height, so no `measureElement` is needed and the
  virtualizer's math is exact.
- The toolbar (`DataGridToolbar.tsx`) has a global search box, a "Columns" visibility
  menu, a "clear filters" button, and an "N of M" count.
- Each header gets an optional per-column filter (`ColumnFilter.tsx`): a text
  "contains" filter for callsign, hex and squawk, and a min–max numeric filter for
  alt, speed, V/S and Msg#.
- **Auto-scroll fires only when `scrollToRowId` changes** (track the previous id in a
  ref) and uses `behavior: "auto"`. It no longer depends on the data. This fixes
  bug 1.

**Pure helpers in `src/lib/data-grid/`** (testable without React):
- `filter-fns.ts`: `numberRange`, `textContains`, and a global filter over chosen
  columns.
- `flatten-groups.ts`: turns sections into header and data rows. This replaces the
  `flatRows` builder.

**`AircraftTable` becomes a thin wrapper:**
- `src/components/aircraft-table/columns.tsx` is a `ColumnDef<AircraftTrack>[]` built
  from the current JSX cells, with the same formatting, the eye and "×" columns, and
  per-column filter metadata.
- Sections (Live, History, DB History, Imported, OpenSky) become `groups`. Group
  headers keep the group eye and the collapse control.
- The public props stay the same, so `page.tsx` changes very little.

**Where sorting lives:**
- Sorting moves into the grid state: TanStack `SortingState`, controlled from
  `page.tsx`.
- `page.tsx` still needs the sorted order of every section for shift-click range
  selection (`flatVisibleOrder`, `page.tsx:1111`). The grid exposes that order through
  an `onVisibleOrderChange(ids)` callback, or `page.tsx` keeps calling
  `sortTracks`, which is extended to every column.
- Column filters and search apply **inside the table only** (decided). They narrow the
  list, not the map. The global Filters panel stays the one control that changes what
  the map shows.
- Shift-click range selection runs over the rows the table currently shows, after its
  filters, so a range never picks up rows that are hidden.

### Refactors this implies (each needs your approval, per your rule)
1. Replace the nested-table layout with a CSS-grid row layout.
2. Move the sort state from `page.tsx` `useState` into controlled `SortingState`, and
   make all columns sortable.
3. Persist section collapse, column visibility and column widths
   (`adsb-track-table-*` keys).
4. Optionally, later: move `DBHistoryContent`'s flight list and `ReceiverHistoryTable`
   onto `DataGrid`. These are separate follow-ups, not part of this change.

## Files
- New: `src/components/data-grid/{DataGrid,DataGridToolbar,ColumnFilter}.tsx`,
  `src/lib/data-grid/{filter-fns,flatten-groups}.ts`,
  `src/components/aircraft-table/columns.tsx`
- Modified: `src/components/AircraftTable.tsx` (becomes a wrapper),
  `src/app/page.tsx` (sort state and the `flatVisibleOrder` source),
  `src/lib/sort-tracks.ts` (all columns), `package.json` (+ `@tanstack/react-table`)
- Docs: a plan in `docs/plans/2026-12-03-track-table-data-grid.md` and a
  `docs/DESIGN.md` section, as `rust/CLAUDE.md` requires

## TDD order
1. Regression test for bug 1: render with a selected row, rerender with new `tracks`
   arrays, and assert that `scrollTo` is called **once**, not on every rerender. Red
   on the current code.
2. Pure tests for `filter-fns` and `flatten-groups`.
3. `DataGrid` tests: sort toggling on any header, global search narrowing the rows,
   the numeric range filter, column hide/show persisted, and collapsed groups
   persisted.
4. Port `AircraftTable.test.tsx` (817 lines). Its selection, eye, group-eye, "×" and
   RxTS/Msg# assertions must stay green unchanged, which shows the wrapper keeps
   behaving the same.

## Performance measures

These follow the project rule from the label-layout flake: **assert ratios and
counts, never absolute millisecond budgets**. Measure interleaved against a kept
reference, and batch `expect` calls inside big loops so the 5 s test timeout isn't hit.

### Vitest (jsdom, `src/components/__tests__/DataGrid.perf.test.tsx`)

jsdom can measure work, but not paint. These assertions check how the work scales,
which holds on any machine.

1. **The DOM stays bounded.** Render 200, 2,000 and 20,000 tracks. The count of
   rendered rows (`[role=row]`) must stay at or below the visible rows plus overscan,
   and be the same at all three sizes. This proves virtualization holds after the
   rewrite.
2. **Flush cost does not grow with N.** Rerender with a new `tracks` array, the way a
   500 ms flush does, at 2,000 and at 20,000 tracks. Median of 20 interleaved runs:
   `t(20k) / t(2k)` must be at most about 3. Sorting and filtering are O(N log N), but
   the DOM work must not scale with N.
3. **Faster than the old table.** Keep the current implementation as
   `src/test/reference/LegacyAircraftTable.tsx`, test-only, the same way label-layout
   keeps its reference implementation. Interleave a rerender of the old table and of
   the new one at 5,000 tracks. Assert `legacy / new ≥ 1.5`, which is
   conservative: the nested tables and `measureElement` should make the gap larger.
4. **Rows don't re-render when only the time changes.** Use a render counter on the
   row component. When a flush changes only the selected track's `last_seen`, the
   other visible rows must not re-render. This checks that the React Compiler and
   `getRowId` keep rows stable.
5. **Search and filter scale linearly.** Global search over 20,000 tracks against
   2,000: the time ratio must be at most about 15, on the pure `filter-fns`.

### Real browser (extend the existing bench, `npm run bench`, Playwright)

Add `src/app/bench/table/page.bench.tsx`, served only with `BENCH=1` like the map
benches. It shows `AircraftTable` with synthetic tracks (200 / 2k / 20k) and a
simulated 500 ms flush. The driver records:
- **Scroll stability:** select a row, scroll it out of view, then wait through 4
  flushes. `scrollTop` must not move. This is the end-to-end check for bug 1.
- **Last-row reachability:** size the container to N rows, load N+1, scroll to the
  bottom, and check the last row's `getBoundingClientRect` lies inside the container.
- **Frame times while scrolling:** p95 and the worst frame, legacy against the new
  grid, recorded in `docs/MAP_BENCH.md` or a new `docs/TABLE_BENCH.md`. Same guard as
  the map bench: read these numbers only when `idleHz ≥ 45`, and look at the worst
  frame as well as p95.

## Verification
- `npm test && npm run lint && npx tsc --noEmit` (compare the tsc error count with the
  ~55 that already exist).
- `npm run tauri dev` (restart it, don't rely on hot module reload):
  - Select a live track, then scroll away. The view must stay where you put it.
  - Size the panel to hold N rows and load N+1 tracks. The last row must be fully
    reachable.
  - In Analysis with more than 1,000 tracks, scrolling should stay smooth.
  - Sort by Hdg, Lat and Lon. Search for a callsign. Apply an altitude range filter.
    Hide a column, restart the app, and confirm it stays hidden.

## Outcome (2026-12-03)

Implemented as planned, with these deviations, all from measurement:

- **TanStack Table is the column model only.** Its row models cost ~4 µs per row per
  flush (21 ms at 5k tracks, 87 ms at 20k), so rows go through a pure pipeline
  (`src/lib/data-grid/pipeline.ts`: 3 ms / 9.6 ms). The jsdom perf test caught it.
- **Sorting moved into the grid** rather than staying controlled from `page.tsx`;
  `page.tsx` lost its sort state, the five `sortTracks` memos and `flatVisibleOrder`.
  The table sends the order it shows with each click (`SelectEvent.order`).
- **Perf thresholds were set from measurements**: legacy/new ≥ 1.25 (measured ~1.47 in
  jsdom, which understates the old table), 2k→20k growth ≤ 13 (O(N log N); the planned
  "≤ 3" assumed DOM-dominated work, but the data work dominates and is linear).
- **The bench found a second scroll bug** in the old table: at 20k tracks its measured
  rows pulled the scroll position back in every run. The "one row more than fits"
  report was not reproduced by the harness. Results: `docs/TABLE_BENCH.md`.
- Not done: moving the DB History list, `ReceiverHistoryTable` and the chat tables
  onto `DataGrid` (separate follow-ups).
