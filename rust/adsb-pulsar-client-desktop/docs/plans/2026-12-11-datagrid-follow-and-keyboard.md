# DataGrid: edge-follow scrolling + keyboard cell navigation

## Context
Today the Messages table (`AircraftMessagesTable` → `DataGrid`) does not let you choose between reading and watching. Rows arrive every flush (newest first by default). The virtualizer keeps `scrollTop` fixed, so with newest-first, rows inserted above shift what you are reading, and you cannot follow the stream at the edge either. The user wants:
- **Edge sticking.** With the scrollbar at the very top or the very bottom, the table follows new rows live. Anywhere else, it holds the rows on screen. This respects the current sort, so whichever edge new rows land on is the one to stick to.
- **Keyboard navigation** through the cells. Ctrl/Cmd+Home/End go to the first or last row, which sticks the scrollbar to that edge.
- As much of this as possible generic in `DataGrid`.

User decisions:
- Keyboard navigation goes into **every** DataGrid.
- Sticking is **opt-in** (`follow` prop), and only Messages turns it on for now.
- The toolbar gets an **indicator with a new-row count** and a jump-back button.
- **Enter/Space acts as a row click.**

Branch `feature/aircraft-details-sections`; commit only. Save this plan to `adsb-pulsar-client-desktop/docs/plans/2026-12-11-datagrid-follow-and-keyboard.md` first.

## 1. Pure modules (TDD, `src/lib/data-grid/`)
**`scroll-follow.ts`**
- `edgeOf(scrollTop, scrollHeight, clientHeight, tol = 2): "top" | "bottom" | null`. Content that fits gives `"top"`.
- `restoreScrollTop({ stuck, anchor, anchorTop, maxScrollTop, current })`:
  - `top` → 0.
  - `bottom` → `maxScrollTop`.
  - Otherwise, the anchor row's new top minus its saved offset, clamped. If the anchor row is gone (dropped by the 5,000 cap or filtered out), keep `current`.
- `countNew(order, seenAtHold: ReadonlySet<string>)`: the keys not seen when the hold began, which feeds "12 new".

**`grid-nav.ts`**
- `moveActive(active: {row, col} | null, key, rowCount, colCount, pageRows) → {row, col} | null`. Each key moves the active cell as follows:
  - ↑ ↓ ← →
  - PageUp / PageDown: by `pageRows`
  - Home / End: first or last column
  - Ctrl/Cmd+Home / End and Cmd+↑ / ↓: first or last row
- Clamped, and `null` for keys it does not handle.
- Tests cover every key, clamping, the empty grid, and starting from `null` (first key lands on row 0, col 0).

## 2. DataGrid (`src/components/data-grid/DataGrid.tsx`)
**Follow (opt-in):** new prop `follow?: "top" | "bottom"`, naming the edge followed initially.
- **State**
  - `stuck` (edge or null) and `lastEdge` (where the jump button goes) live in a ref, plus state for the indicator.
  - An `onScroll` handler on `scrollRef` recomputes `edgeOf`.
  - When `stuck` becomes null, it records the anchor (first visible data row key + offset; fixed row heights make this `virtualizer.getVirtualItems()` arithmetic) and snapshots `flat.order` into a Set for `countNew`.
  - Scrolling also refreshes the anchor while held.
- **Restoring the position:** a `useLayoutEffect` on `flat.rows` sets `scrollRef.current.scrollTop = restoreScrollTop(...)` before paint. The anchor row's new index comes from `flat.rows`, its top is `index*rowHeight` + group rows (or via `virtualizer.getOffsetForIndex`), and `maxScrollTop` is `scrollHeight - clientHeight`. A programmatic scroll lands on the same edge or anchor, so the scroll handler does not flip the state.
- **Sort awareness comes free:** an edge is an edge. Newest-first sticks at the top, oldest-first at the bottom, and a sort change while held keeps the anchor row in view.
- `scrollToKey` is unchanged and only applies to grids without `follow`. The track table is untouched.

**Keyboard (all grids)**
- **Active cell**
  - Kept as `{ key, colId }`, so it follows its row across refreshes and re-sorts.
  - Cleared if the row disappears.
- **Focus**
  - The scroll container gets `tabIndex={0}` and `aria-activedescendant` pointing at the active cell's id (`${gridId}-${rowIndex}-${colId}`, gridId from `useId`).
  - Cells get `id` and `aria-selected` on the active cell, with a visible ring class (`outline outline-1 outline-sky-500`).
  - `GridRow` gains an `activeColId` prop (undefined for every other row), so memoization still holds.
- **Key handling**
  - `onKeyDown` on the container only, ignoring events whose target is an input (filter row).
  - It maps rows by display index (data rows only, skipping group headers) and calls `moveActive`.
  - It `preventDefault`s handled keys, then `virtualizer.scrollToIndex(idx, { align: "auto" })`.
  - Horizontal reveal goes through `cellEl.scrollIntoView({ block: "nearest", inline: "nearest" })` after render.
  - Ctrl/Cmd+Home/End scrolls fully to the edge, so `follow` sticks naturally.
- **Clicks and Enter**
  - A cell click sets the active cell.
  - Enter/Space calls `onRowClick(key, event, order)`. The handler type widens from `MouseEvent` to `MouseEvent | KeyboardEvent`, since callers read only `shiftKey/metaKey/ctrlKey`; check the 4 callers type-check.

**Toolbar (`DataGridToolbar.tsx`):** an optional `follow` prop `{ stuck, newCount, onJump }`.
- Stuck: a green "Live ↑" or "Live ↓".
- Held: an amber button "Held · N new ↑/↓" that scrolls to `lastEdge`.
- Test ids `datagrid-follow`, `datagrid-follow-jump`.

## 3. Messages
- `AircraftMessagesTable.tsx` passes `follow="top"`, matching its default newest-first sort.
- Nothing else changes. The track table, DB History, receiver history and SQL grids get the keyboard only.

## 4. Tests
- `src/lib/data-grid/__tests__/scroll-follow.test.ts` and `grid-nav.test.ts` (pure).
- `DataGrid.test.tsx` additions, using jsdom's fixed `clientHeight` 192 from `src/test/setup.ts`, define `scrollHeight` per test and set `scrollTop` + `fireEvent.scroll`:
  1. At the top with newest-first, a rerender with a new row keeps scrollTop 0 and shows "Live ↑".
  2. Held in the middle, prepending rows moves scrollTop by exactly the inserted rows' height (the anchor row keeps its offset) and shows "Held · 2 new".
  3. At the bottom with ascending order, appending keeps scrollTop at max.
  4. The jump button returns to the last edge and clears the count.
  5. Without `follow` nothing changes (regression: scrollTop untouched, no indicator).
  6. Keyboard: Tab focus, ↓ ↓ → moves `aria-activedescendant`; Ctrl+End reaches the last row; Enter calls `onRowClick` with the key; typing in a filter input does not move the cell.
- Keep green: `AircraftTable*.test.tsx`, including the perf ratio test, `DBHistoryContent.test.tsx`, `ReceiverHistoryTable`, `SqlResultGrid`, `AircraftMessagesTable.test.tsx`.

## 5. Docs
- `docs/DESIGN.md` → Track Table (DataGrid): Follow mode and Keyboard navigation.
- The AircraftDetailsPanel Messages bullet says it follows at an edge.
- Desktop `CLAUDE.md` DataGrid gotcha:
  - `follow` restores `scrollTop` in a layout effect keyed on the rows, while `scrollToKey` is keyed on the key alone; don't combine them.
  - The active cell is by row key.
- `graphify update .` afterwards.

## Verification
- `npm test`, `npm run lint`, `npx tsc --noEmit` (delta against 67).
- In the app (`make up-desktop`):
  - Select a live aircraft and open Messages: new rows appear at the top while it is scrolled to the top.
  - Scroll down a bit: the rows hold still and "Held · N new" counts up.
  - Click it, or press Ctrl+Home: it is back to Live.
  - Sort by Time ascending and press Ctrl+End: it follows at the bottom.
  - Arrow keys through cells in the track table and DB History, and Enter selects or loads.
