"use client";
/**
 * DataGrid: a reusable, grouped, virtualized grid. TanStack Table is the headless
 * column model: headers, sort and filter state, column visibility and sizing. The rows
 * themselves go through `applyPipeline` (lib/data-grid/pipeline.ts), not TanStack's row
 * models, which cost ~4 µs per row on every refresh. TanStack Virtual renders only the
 * visible rows. The markup is one scroll container laid out with
 * CSS grid: a sticky header and fixed-height rows, so the virtualizer's sums are exact
 * and no row has to be measured.
 *
 * Rows are grouped (the track table's Live / History / DB History / ... sections).
 * Sorting and filtering run over every group at once, then rows are bucketed back
 * into their group, so the order within a group follows the sort.
 *
 * Keyboard: the grid is focusable and keeps an active cell (by row key, so it follows its
 * row through refreshes and re-sorts), moved by arrows, PageUp/Down, Home/End and
 * Ctrl/Cmd+Home/End; Enter/Space act as a row click. Opt-in `follow` sticks the view to
 * the top or bottom edge as rows stream in and otherwise holds the rows on screen.
 *
 * Design: docs/DESIGN.md → Track Table (DataGrid).
 */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type ColumnFiltersState,
  type ColumnSizingState,
  type FilterFn,
  type SortingState,
  type VisibilityState,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import type { CellValue, RangeValue } from "@/lib/data-grid/filter-fns";
import { flattenGroups, type FlatRow, type GroupEntry } from "@/lib/data-grid/flatten-groups";
import { applyPipeline, type FilterKind, type PipelineColumn } from "@/lib/data-grid/pipeline";
import { moveActive } from "@/lib/data-grid/grid-nav";
import { anchorAt, countNew, edgeOf, restoreScrollTop, type Anchor, type Edge } from "@/lib/data-grid/scroll-follow";
import { ColumnFilter } from "./ColumnFilter";
import { DataGridToolbar } from "./DataGridToolbar";

/** What a cell or a row-class callback knows about its row. */
export interface RowContext {
  groupId: string;
  key: string;
  selected: boolean;
}

export interface FilterOption {
  value: string | number;
  label: string;
  /** Tooltip on the choice. */
  title?: string;
}

export interface GridColumn<T> {
  id: string;
  header: string;
  /** Tooltip on the header. */
  title?: string;
  /** The value sorting, filtering and search use. Without it the column only displays. */
  value?: (row: T) => CellValue;
  cell: (row: T, ctx: RowContext) => ReactNode;
  /** Width weight in px: the column's share of the free width, and its resize start. */
  size: number;
  minSize?: number;
  /** Fixed px width: not resizable, not hideable (icon columns). */
  fixed?: boolean;
  /** Defaults to true when the column has a `value`. */
  sortable?: boolean;
  filter?: FilterKind;
  /** The choices of a "select" filter, in display order; `value` is compared with the column's `value`. */
  filterOptions?: readonly FilterOption[];
  /** Whether the search box looks in this column. */
  searchable?: boolean;
  /** Defaults to true unless `fixed`. */
  hideable?: boolean;
  /** Hidden until shown from the Columns menu (before any choice is stored). */
  defaultHidden?: boolean;
  cellClassName?: string;
}

export interface GridGroup<T> {
  id: string;
  label: string;
  rows: readonly T[];
  testId?: string;
  labelClassName?: string;
  headerClassName?: string;
}

export interface SortSpec {
  id: string;
  desc: boolean;
}

export interface DataGridProps<T> {
  columns: readonly GridColumn<T>[];
  groups: readonly GridGroup<T>[];
  getRowKey: (row: T) => string;
  /**
   * Re-render a row only when this changes (or its selection, class or the columns do).
   * Needed when rows are mutated in place, as live tracks are. Omit to compare the row
   * object itself.
   */
  getRowVersion?: (row: T) => string | number;
  rowTestId?: (ctx: RowContext) => string;
  rowClassName?: (row: T, ctx: RowContext) => string;
  selectedKeys?: ReadonlySet<string>;
  /** Scrolls this row into view when it changes, not on every data refresh. */
  scrollToKey?: string | null;
  /**
   * `order` is every row key passing the filters, in display order (for range selection).
   * Enter and Space on the active cell call it too, with the keyboard event.
   */
  onRowClick?: (key: string, event: MouseEvent | KeyboardEvent, order: readonly string[]) => void;
  onRowContextMenu?: (key: string, event: MouseEvent) => void;
  /** Extra controls on a group header; `keys` are all of the group's rows, unfiltered. */
  renderGroupExtra?: (group: GridGroup<T>, keys: readonly string[]) => ReactNode;
  /** Prefix of the localStorage keys holding sort, columns, widths and collapsed groups. */
  storageKey: string;
  defaultSort?: SortSpec;
  emptyMessage?: string;
  rowHeight?: number;
  /**
   * Group header rows (label, count, collapse). Off for a single-group list whose
   * container already names it; groups then cannot be collapsed.
   */
  showGroupHeaders?: boolean;
  /** Every row key passing the search and filters, in display order, whenever it changes. */
  onVisibleKeysChange?: (keys: readonly string[]) => void;
  /**
   * "fill" (default): columns share the width and shrink to their minimum before the grid
   * scrolls. "scroll": each column keeps at least its size (resized or not), so a wide
   * result scrolls sideways instead of squeezing every column.
   */
  columnWidths?: "fill" | "scroll";
  /**
   * Edge-follow scrolling for rows that stream in: scrolled to the top or the bottom, the
   * view stays at that edge as rows arrive; anywhere else it holds the rows on screen.
   * The value is the edge followed at first. The toolbar shows the state and, while held,
   * how many rows arrived and a button back to the edge. Do not combine with `scrollToKey`.
   */
  follow?: Edge;
}

const HEADER_HEIGHT = 26;
const FILTER_ROW_HEIGHT = 28;
const GROUP_HEIGHT = 24;
const DEFAULT_ROW_HEIGHT = 28;
const DEFAULT_MIN_SIZE = 44;

type Entry<T> = GroupEntry<T>;

// TanStack never filters rows here (manualFiltering); these exist for `autoRemove`, which
// drops a column's filter from the state once its input is emptied.
const textFilter: FilterFn<Entry<unknown>> = () => true;
textFilter.autoRemove = (v) => v === undefined || String(v).trim() === "";
const rangeFilter: FilterFn<Entry<unknown>> = () => true;
rangeFilter.autoRemove = (v) => !v || ((v as RangeValue)[0] === undefined && (v as RangeValue)[1] === undefined);
const selectFilter: FilterFn<Entry<unknown>> = () => true;
// Every choice ticked is sent as undefined; an empty selection is a real filter (show none).
selectFilter.autoRemove = (v) => v === undefined;
const FILTER_FNS: Record<FilterKind, FilterFn<Entry<unknown>>> = { text: textFilter, range: rangeFilter, select: selectFilter };

// The table gets no rows: it is the column model only.
const NO_ROWS: never[] = [];
const NONE_COLLAPSED: ReadonlySet<string> = new Set();

export function DataGrid<T>({
  columns,
  groups,
  getRowKey,
  getRowVersion,
  rowTestId,
  rowClassName,
  selectedKeys,
  scrollToKey,
  onRowClick,
  onRowContextMenu,
  renderGroupExtra,
  storageKey,
  defaultSort,
  emptyMessage = "No rows",
  rowHeight = DEFAULT_ROW_HEIGHT,
  showGroupHeaders = true,
  onVisibleKeysChange,
  columnWidths = "fill",
  follow,
}: DataGridProps<T>) {
  const [sorting, setSorting] = useLocalStorage<SortingState>(
    `${storageKey}-sort`,
    defaultSort ? [defaultSort] : [],
  );
  const [columnVisibility, setColumnVisibility] = useLocalStorage<VisibilityState>(
    `${storageKey}-columns`,
    Object.fromEntries(columns.filter(c => c.defaultHidden).map(c => [c.id, false])),
  );
  const [columnSizing, setColumnSizing] = useLocalStorage<ColumnSizingState>(`${storageKey}-sizes`, {});
  const [collapsedList, setCollapsedList] = useLocalStorage<string[]>(`${storageKey}-collapsed`, []);
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([]);
  const [globalFilter, setGlobalFilter] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  // Bumped by Clear so the filter inputs, which keep their own text, start empty.
  const [filterGeneration, setFilterGeneration] = useState(0);

  const collapsed = useMemo(() => new Set(collapsedList), [collapsedList]);

  const data = useMemo(
    () => groups.flatMap(g => g.rows.map(item => ({ groupId: g.id, key: getRowKey(item), item }))),
    [groups, getRowKey],
  );

  const tableColumns = useMemo<ColumnDef<Entry<T>>[]>(
    () =>
      columns.map(c => ({
        id: c.id,
        header: c.header,
        accessorFn: (e: Entry<T>) => c.value?.(e.item) ?? undefined,
        size: c.size,
        minSize: c.fixed ? c.size : (c.minSize ?? DEFAULT_MIN_SIZE),
        enableSorting: c.sortable ?? c.value !== undefined,
        enableColumnFilter: c.filter !== undefined,
        filterFn: FILTER_FNS[c.filter ?? "text"] as FilterFn<Entry<T>>,
        enableGlobalFilter: c.searchable ?? false,
        enableHiding: c.hideable ?? !c.fixed,
        enableResizing: !c.fixed,
        meta: c,
      })),
    [columns],
  );

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Table returns non-memoizable functions; this component memoizes by hand
  const table = useReactTable<Entry<T>>({
    data: NO_ROWS,
    columns: tableColumns,
    state: { sorting, columnFilters, globalFilter, columnVisibility, columnSizing },
    onSortingChange: setSorting,
    onColumnFiltersChange: setColumnFilters,
    onGlobalFilterChange: setGlobalFilter,
    onColumnVisibilityChange: setColumnVisibility,
    onColumnSizingChange: setColumnSizing,
    getRowId: e => `${e.groupId}\u0000${e.key}`,
    getCoreRowModel: getCoreRowModel(),
    manualSorting: true,
    manualFiltering: true,
    enableSortingRemoval: false,
    enableMultiSort: false,
    sortDescFirst: false,
    columnResizeMode: "onChange",
  });

  const pipelineColumns = useMemo<PipelineColumn<Entry<T>>[]>(
    () =>
      columns.map(c => ({
        id: c.id,
        value: c.value ? (e: Entry<T>) => c.value!(e.item) : undefined,
        filter: c.filter,
        searchable: c.searchable,
      })),
    [columns],
  );
  const sortedEntries = useMemo(
    () => applyPipeline(data, pipelineColumns, { sorting, columnFilters, globalFilter }),
    [data, pipelineColumns, sorting, columnFilters, globalFilter],
  );
  const groupInfo = useMemo(() => groups.map(g => ({ id: g.id, total: g.rows.length })), [groups]);
  const flat = useMemo(() => {
    // Without headers a group cannot be reopened, so a remembered collapse must not apply.
    const f = flattenGroups(groupInfo, sortedEntries, showGroupHeaders ? collapsed : NONE_COLLAPSED);
    return showGroupHeaders ? f : { ...f, rows: f.rows.filter(r => r.kind === "data") };
  }, [groupInfo, sortedEntries, collapsed, showGroupHeaders]);
  const groupById = useMemo(() => new Map(groups.map(g => [g.id, g])), [groups]);
  const groupKeys = useMemo(
    () => new Map(groups.map(g => [g.id, g.rows.map(getRowKey)])),
    [groups, getRowKey],
  );

  const leafColumns = table.getVisibleLeafColumns();
  const visibleColumns = useMemo(
    () => leafColumns.map(c => c.columnDef.meta as GridColumn<T>),
    [leafColumns],
  );
  const floor = (c: (typeof leafColumns)[number]) =>
    columnWidths === "scroll" ? c.getSize() : (c.columnDef.minSize ?? DEFAULT_MIN_SIZE);
  const template = leafColumns
    .map(c => {
      const meta = c.columnDef.meta as GridColumn<T>;
      return meta.fixed ? `${meta.size}px` : `minmax(${floor(c)}px, ${c.getSize()}fr)`;
    })
    .join(" ");
  const minWidth = leafColumns.reduce((sum, c) => {
    const meta = c.columnDef.meta as GridColumn<T>;
    return sum + (meta.fixed ? meta.size : floor(c));
  }, 0);

  const headerHeight = HEADER_HEIGHT + (filtersOpen ? FILTER_ROW_HEIGHT : 0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: flat.rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: i => (flat.rows[i].kind === "group" ? GROUP_HEIGHT : rowHeight),
    getItemKey: i => {
      const r = flat.rows[i];
      return r.kind === "group" ? `#${r.id}` : `${r.groupId}\u0000${r.key}`;
    },
    overscan: 10,
    // The rows start below the sticky header, which also covers the top of the view.
    scrollMargin: headerHeight,
    scrollPaddingStart: headerHeight,
  });

  // Scroll to the requested row once per request. Keyed on the key alone: the row list is
  // rebuilt on every data refresh, and scrolling on that would pin the view to the row.
  const scrolledToRef = useRef<string | null>(null);
  useEffect(() => {
    if (!scrollToKey) {
      scrolledToRef.current = null;
      return;
    }
    if (scrolledToRef.current === scrollToKey) return;
    const idx = flat.rows.findIndex(r => r.kind === "data" && r.key === scrollToKey);
    if (idx >= 0) {
      scrolledToRef.current = scrollToKey;
      virtualizer.scrollToIndex(idx, { align: "auto" });
    }
  }, [scrollToKey, flat.rows, virtualizer]);

  // Computed on demand (scroll, key press, a held refresh), never on every refresh: an
  // O(n) pass per flush is measurable on the 20k-row track table (perf test).
  const contentHeight = headerHeight + virtualizer.getTotalSize();

  // ── Follow ──
  // The edge stuck to (null = held), and the row held on, live in refs: the scroll
  // handler and the restoring layout effect both run outside render. State mirrors
  // what the toolbar shows.
  const stuckRef = useRef<Edge | null>(follow ?? null);
  const lastEdgeRef = useRef<Edge>(follow ?? "top");
  const anchorRef = useRef<Anchor | null>(null);
  const [followView, setFollowView] = useState<{ stuck: Edge | null; lastEdge: Edge }>({
    stuck: follow ?? null,
    lastEdge: follow ?? "top",
  });
  // Keys on screen-or-off when the hold began: what is not in it is new.
  const [heldSeen, setHeldSeen] = useState<ReadonlySet<string> | null>(null);
  const followLatest = useRef({ rows: flat.rows, contentHeight, order: flat.order });
  useLayoutEffect(() => {
    followLatest.current = { rows: flat.rows, contentHeight, order: flat.order };
  });

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!follow || !el) return;
    const { rows, contentHeight: ch, order } = followLatest.current;
    const edge = edgeOf(el.scrollTop, ch, el.clientHeight);
    if (edge) {
      anchorRef.current = null;
      lastEdgeRef.current = edge;
      if (stuckRef.current !== edge) {
        stuckRef.current = edge;
        setFollowView({ stuck: edge, lastEdge: edge });
        setHeldSeen(null);
      }
      return;
    }
    const g = rowsGeometry(rows, rowHeight);
    anchorRef.current = anchorAt(g.keys, g.tops, g.heights, el.scrollTop);
    if (stuckRef.current !== null) {
      stuckRef.current = null;
      setFollowView({ stuck: null, lastEdge: lastEdgeRef.current });
      setHeldSeen(new Set(order));
    }
  }, [follow, rowHeight]);

  // Before paint, put the view back on its edge or its held row.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!follow || !el) return;
    const anchor = anchorRef.current;
    let anchorTop: number | null = null;
    if (anchor && stuckRef.current === null) {
      const g = rowsGeometry(flat.rows, rowHeight);
      const i = g.keys.indexOf(anchor.key);
      if (i >= 0) anchorTop = g.tops[i];
    }
    const next = restoreScrollTop({
      stuck: stuckRef.current,
      anchorTop,
      anchorOffset: anchor?.offset ?? 0,
      maxScrollTop: contentHeight - el.clientHeight,
      current: el.scrollTop,
    });
    if (next !== el.scrollTop) el.scrollTop = next;
  }, [follow, flat.rows, rowHeight, contentHeight]);

  const jumpToEdge = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = lastEdgeRef.current === "top" ? 0 : Math.max(0, contentHeight - el.clientHeight);
    handleScroll();
  };

  const newCount = useMemo(
    () => (heldSeen && followView.stuck === null ? countNew(flat.order, heldSeen) : 0),
    [heldSeen, followView.stuck, flat.order],
  );

  // ── Keyboard ──
  const gridId = useId();
  const [active, setActive] = useState<{ groupId: string; key: string; colId: string } | null>(null);
  // Derived, so a row that left the view simply has no active cell. One allocation-free
  // scan per refresh, and only while a cell is active.
  const activeIndex = useMemo(
    () => (active ? flat.rows.findIndex(r => r.kind === "data" && r.key === active.key && r.groupId === active.groupId) : -1),
    [active, flat.rows],
  );
  const cellId = (flatIndex: number, colId: string) => `${gridId}-${flatIndex}-${colId}`;

  // Reported when the order itself changes, not when the callback's identity does.
  const onVisibleKeysRef = useRef(onVisibleKeysChange);
  useLayoutEffect(() => {
    onVisibleKeysRef.current = onVisibleKeysChange;
  });
  useEffect(() => {
    onVisibleKeysRef.current?.(flat.order);
  }, [flat.order]);

  // Row handlers stay stable across data refreshes so memoized rows are not re-rendered;
  // they read the latest callbacks and order from here.
  const latest = useRef({ onRowClick, onRowContextMenu, order: flat.order });
  useLayoutEffect(() => {
    latest.current = { onRowClick, onRowContextMenu, order: flat.order };
  });
  const handleRowClick = useCallback((key: string, e: MouseEvent) => {
    latest.current.onRowClick?.(key, e, latest.current.order);
  }, []);
  const handleRowContextMenu = useCallback((key: string, e: MouseEvent) => {
    const handler = latest.current.onRowContextMenu;
    if (!handler) return;
    e.preventDefault();
    handler(key, e);
  }, []);

  const handleCellClick = useCallback((groupId: string, key: string, colId: string) => {
    setActive({ groupId, key, colId });
  }, []);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Keys typed into the filter inputs in the sticky header are theirs.
    if (e.target !== e.currentTarget) return;
    const el = scrollRef.current;
    if (e.key === "Enter" || e.key === " ") {
      if (activeIndex < 0 || !active) return;
      e.preventDefault();
      latest.current.onRowClick?.(active.key, e, latest.current.order);
      return;
    }
    const colIds = visibleColumns.map(c => c.id);
    const col = active ? Math.max(0, colIds.indexOf(active.colId)) : 0;
    const pageRows = Math.max(1, Math.floor(((el?.clientHeight ?? 0) - headerHeight) / rowHeight));
    const { dataRows } = rowsGeometry(flat.rows, rowHeight);
    const rowCount = dataRows.length;
    const activeRow = activeIndex < 0 ? null : dataRows.indexOf(activeIndex);
    const pos = moveActive(activeRow === null ? null : { row: activeRow, col }, e, rowCount, colIds.length, pageRows);
    if (!pos) return;
    e.preventDefault();
    const flatIndex = dataRows[pos.row];
    const r = flat.rows[flatIndex];
    if (r.kind !== "data") return;
    setActive({ groupId: r.groupId, key: r.key, colId: colIds[pos.col] });
    const toEnds = (e.ctrlKey || e.metaKey) && (e.key === "Home" || e.key === "End" || e.key === "ArrowUp" || e.key === "ArrowDown");
    if (el && toEnds && pos.row === 0) {
      el.scrollTop = 0;
      handleScroll();
    } else if (el && toEnds && pos.row === rowCount - 1) {
      el.scrollTop = Math.max(0, contentHeight - el.clientHeight);
      handleScroll();
    } else {
      virtualizer.scrollToIndex(flatIndex, { align: "auto" });
    }
    // Reveal the cell sideways once it is rendered.
    requestAnimationFrame(() => {
      document.getElementById(cellId(flatIndex, colIds[pos.col]))?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    });
  };

  const toggleGroup = (id: string) =>
    setCollapsedList(prev => (prev.includes(id) ? prev.filter(g => g !== id) : [...prev, id]));

  const total = data.length;
  const shown = flat.order.length;
  const filtering = globalFilter.trim() !== "" || columnFilters.length > 0;
  const clearFilters = () => {
    setGlobalFilter("");
    setColumnFilters([]);
    setFilterGeneration(g => g + 1);
  };

  const hideable = table
    .getAllLeafColumns()
    .filter(c => c.getCanHide())
    .map(c => ({ id: c.id, label: (c.columnDef.meta as GridColumn<T>).header, visible: c.getIsVisible(), toggle: () => c.toggleVisibility() }));

  return (
    <div className="flex flex-col h-full text-xs">
      <DataGridToolbar
        search={globalFilter}
        onSearch={setGlobalFilter}
        filtersOpen={filtersOpen}
        onToggleFilters={() => setFiltersOpen(o => !o)}
        activeFilterCount={columnFilters.length}
        canClear={filtering}
        onClear={clearFilters}
        shown={shown}
        total={total}
        filtering={filtering}
        columns={hideable}
        follow={follow ? { stuck: followView.stuck, lastEdge: followView.lastEdge, newCount, onJump: jumpToEdge } : undefined}
      />
      <div
        ref={scrollRef}
        role="grid"
        aria-rowcount={shown}
        tabIndex={0}
        aria-activedescendant={activeIndex >= 0 && active ? cellId(activeIndex, active.colId) : undefined}
        onKeyDown={handleKeyDown}
        onScroll={follow ? handleScroll : undefined}
        // The browser's own scroll anchoring would fight the follow logic.
        style={follow ? { overflowAnchor: "none" } : undefined}
        className="flex-1 min-h-0 overflow-auto focus:outline-none focus-visible:ring-1 focus-visible:ring-sky-700"
      >
        <div style={{ minWidth }}>
          <div role="rowgroup" className="sticky top-0 z-10 bg-slate-800 text-slate-400">
            {table.getHeaderGroups().map(hg => (
              <div key={hg.id} role="row" className="grid" style={{ gridTemplateColumns: template, height: HEADER_HEIGHT }}>
                {hg.headers.map(h => {
                  const meta = h.column.columnDef.meta as GridColumn<T>;
                  const sorted = h.column.getIsSorted();
                  const canSort = h.column.getCanSort();
                  return (
                    <div
                      key={h.id}
                      role="columnheader"
                      aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
                      title={meta.title}
                      onClick={canSort ? h.column.getToggleSortingHandler() : undefined}
                      className={`relative flex items-center px-2 font-medium truncate select-none ${canSort ? "cursor-pointer hover:text-slate-200" : ""}`}
                    >
                      <span className="truncate">{meta.header}</span>
                      {sorted && <span className="ml-1">{sorted === "asc" ? "▲" : "▼"}</span>}
                      {h.column.getCanResize() && (
                        <div
                          aria-hidden
                          onMouseDown={h.getResizeHandler()}
                          onTouchStart={h.getResizeHandler()}
                          onClick={e => e.stopPropagation()}
                          className={`absolute right-0 top-0 h-full w-1 cursor-col-resize hover:bg-slate-500 ${h.column.getIsResizing() ? "bg-sky-500" : ""}`}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
            {filtersOpen && (
              <div key={filterGeneration} role="row" className="grid border-t border-slate-700" style={{ gridTemplateColumns: template, height: FILTER_ROW_HEIGHT }}>
                {leafColumns.map(c => {
                  const meta = c.columnDef.meta as GridColumn<T>;
                  return (
                    <div key={c.id} className="flex items-center px-1">
                      {c.getCanFilter() && meta.filter && (
                        <ColumnFilter
                          kind={meta.filter}
                          label={meta.header}
                          options={meta.filterOptions}
                          onChange={v => c.setFilterValue(v)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {total === 0 ? (
            <div className="px-3 py-8 text-center text-slate-500">{emptyMessage}</div>
          ) : (
            <>
              <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
                {virtualizer.getVirtualItems().map(v => {
                  const r = flat.rows[v.index];
                  const top = v.start - headerHeight;
                  if (r.kind === "group") {
                    const g = groupById.get(r.id)!;
                    return (
                      <div
                        key={v.key}
                        role="row"
                        data-testid={g.testId}
                        onClick={() => toggleGroup(g.id)}
                        className={`absolute left-0 w-full flex items-center px-3 cursor-pointer select-none border-b border-slate-800 ${g.headerClassName ?? "bg-slate-800/80"}`}
                        style={{ height: GROUP_HEIGHT, transform: `translateY(${top}px)` }}
                      >
                        {renderGroupExtra?.(g, groupKeys.get(g.id) ?? [])}
                        <span className={`text-[10px] uppercase tracking-wider ${g.labelClassName ?? "text-slate-400"}`}>
                          {r.collapsed ? "▸" : "▾"} {g.label} ({r.shown === r.total ? r.total : `${r.shown}/${r.total}`})
                        </span>
                      </div>
                    );
                  }
                  const selected = selectedKeys?.has(r.key) ?? false;
                  const ctx: RowContext = { groupId: r.groupId, key: r.key, selected };
                  const isActive = v.index === activeIndex;
                  return (
                    <GridRow<T>
                      key={v.key}
                      cellIdPrefix={`${gridId}-${v.index}`}
                      activeColId={isActive ? active?.colId : undefined}
                      onCellClick={handleCellClick}
                      item={r.item}
                      groupId={r.groupId}
                      rowKey={r.key}
                      selected={selected}
                      version={getRowVersion ? getRowVersion(r.item) : undefined}
                      className={rowClassName?.(r.item, ctx) ?? ""}
                      testId={rowTestId?.(ctx)}
                      columns={visibleColumns}
                      template={template}
                      height={rowHeight}
                      top={top}
                      onRowClick={handleRowClick}
                      onRowContextMenu={handleRowContextMenu}
                    />
                  );
                })}
              </div>
              {shown === 0 && (
                <div className="px-3 py-4 text-center text-slate-500">No rows match the search and filters</div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Row geometry in the rows' own coordinates (0 = just under the sticky header, which
 * covers the top of the view): row i shows iff tops[i] + heights[i] > scrollTop.
 * `keys` is null for group headers; `dataRows` are the data rows' indices.
 */
function rowsGeometry<T>(rows: readonly FlatRow<T>[], rowHeight: number) {
  const tops: number[] = new Array(rows.length);
  const heights: number[] = new Array(rows.length);
  const keys: (string | null)[] = new Array(rows.length);
  const dataRows: number[] = [];
  let y = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const h = r.kind === "group" ? GROUP_HEIGHT : rowHeight;
    tops[i] = y;
    heights[i] = h;
    y += h;
    if (r.kind === "data") {
      keys[i] = r.key;
      dataRows.push(i);
    } else {
      keys[i] = null;
    }
  }
  return { tops, heights, keys, dataRows };
}

interface GridRowProps<T> {
  item: T;
  groupId: string;
  rowKey: string;
  selected: boolean;
  version: string | number | undefined;
  className: string;
  testId: string | undefined;
  columns: readonly GridColumn<T>[];
  template: string;
  height: number;
  top: number;
  onRowClick: (key: string, e: MouseEvent) => void;
  onRowContextMenu: (key: string, e: MouseEvent) => void;
  /** Cell ids are `${cellIdPrefix}-${columnId}` (aria-activedescendant). */
  cellIdPrefix: string;
  /** The active cell's column, on the active row only, so other rows stay memoized. */
  activeColId: string | undefined;
  onCellClick: (groupId: string, key: string, colId: string) => void;
}

/**
 * One data row. Memoized on plain props: with stable columns and handlers, a data
 * refresh re-renders only the rows whose `version` changed.
 */
const GridRow = memo(function GridRow<T>({
  item,
  groupId,
  rowKey,
  selected,
  className,
  testId,
  columns,
  template,
  height,
  top,
  onRowClick,
  onRowContextMenu,
  cellIdPrefix,
  activeColId,
  onCellClick,
}: GridRowProps<T>) {
  const ctx: RowContext = { groupId, key: rowKey, selected };
  return (
    <div
      role="row"
      aria-selected={selected}
      data-testid={testId}
      data-key={rowKey}
      onMouseDown={e => {
        if (e.shiftKey) e.preventDefault();
      }}
      onClick={e => onRowClick(rowKey, e)}
      onContextMenu={e => onRowContextMenu(rowKey, e)}
      className={`absolute left-0 w-full grid items-center border-b border-slate-800 text-slate-300 ${className}`}
      style={{ gridTemplateColumns: template, height, transform: `translateY(${top}px)` }}
    >
      {columns.map(c => {
        const isActive = c.id === activeColId;
        return (
          <div
            key={c.id}
            id={`${cellIdPrefix}-${c.id}`}
            role="gridcell"
            aria-selected={isActive || undefined}
            onClick={() => onCellClick(groupId, rowKey, c.id)}
            className={`px-2 truncate font-mono ${isActive ? "outline outline-1 -outline-offset-1 outline-sky-500" : ""} ${c.cellClassName ?? ""}`}
          >
            {c.cell(item, ctx)}
          </div>
        );
      })}
    </div>
  );
}) as <T>(props: GridRowProps<T>) => ReactNode;
