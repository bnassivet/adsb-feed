import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DataGrid, type GridColumn, type GridGroup } from "../DataGrid";

interface Plane {
  id: string;
  callsign: string | null;
  alt: number | null;
}

const columns: GridColumn<Plane>[] = [
  { id: "callsign", header: "Callsign", value: p => p.callsign, cell: p => p.callsign ?? "—", size: 10, filter: "text", searchable: true },
  { id: "alt", header: "Alt", value: p => p.alt, cell: p => p.alt ?? "—", size: 8, filter: "range" },
];

const planes: Plane[] = [
  { id: "a", callsign: "BAW1", alt: 30000 },
  { id: "b", callsign: "AFR2", alt: 1000 },
  { id: "c", callsign: null, alt: 15000 },
];

function groups(live: Plane[] = planes, history: Plane[] = []): GridGroup<Plane>[] {
  return [
    { id: "live", label: "Live", rows: live, testId: "live-header" },
    { id: "history", label: "History", rows: history, testId: "history-header" },
  ];
}

function renderGrid(extra: Partial<React.ComponentProps<typeof DataGrid<Plane>>> = {}) {
  return render(
    <DataGrid<Plane>
      columns={columns}
      groups={groups()}
      getRowKey={p => p.id}
      rowTestId={({ key }) => `row-${key}`}
      storageKey="test-grid"
      {...extra}
    />,
  );
}

/** Data-row keys in display order. */
function shownKeys(): string[] {
  return screen.queryAllByTestId(/^row-/).map(r => r.getAttribute("data-testid")!.slice(4));
}

beforeEach(() => {
  localStorage.clear();
});

describe("DataGrid sorting", () => {
  it("sorts by the persisted default column, missing values last", () => {
    renderGrid({ defaultSort: { id: "callsign", desc: false } });
    expect(shownKeys()).toEqual(["b", "a", "c"]);
  });

  it("sorts any column by clicking its header, toggling direction on the second click", async () => {
    const user = userEvent.setup();
    renderGrid();
    await user.click(screen.getByRole("columnheader", { name: /Alt/ }));
    expect(shownKeys()).toEqual(["b", "c", "a"]);
    await user.click(screen.getByRole("columnheader", { name: /Alt/ }));
    expect(shownKeys()).toEqual(["a", "c", "b"]);
    expect(screen.getByRole("columnheader", { name: /Alt/ })).toHaveAttribute("aria-sort", "descending");
  });

  it("keeps missing values last when sorting descending", async () => {
    const user = userEvent.setup();
    renderGrid({ defaultSort: { id: "callsign", desc: false } });
    await user.click(screen.getByRole("columnheader", { name: /Callsign/ }));
    expect(shownKeys()).toEqual(["a", "b", "c"]);
  });

  it("sorts within each group, never across them", () => {
    render(
      <DataGrid<Plane>
        columns={columns}
        groups={groups([planes[0]], [planes[1]])}
        getRowKey={p => p.id}
        rowTestId={({ key }) => `row-${key}`}
        storageKey="test-grid"
        defaultSort={{ id: "callsign", desc: false }}
      />,
    );
    // AFR2 sorts before BAW1, but it is in the second group.
    expect(shownKeys()).toEqual(["a", "b"]);
  });
});

describe("DataGrid search and filters", () => {
  it("narrows rows with the search box over searchable columns", async () => {
    const user = userEvent.setup();
    renderGrid();
    await user.type(screen.getByRole("searchbox"), "afr");
    expect(shownKeys()).toEqual(["b"]);
    expect(screen.getByTestId("grid-count")).toHaveTextContent("1 of 3");
  });

  it("filters a numeric column by range", async () => {
    const user = userEvent.setup();
    renderGrid();
    await user.click(screen.getByRole("button", { name: /Filters/ }));
    await user.type(screen.getByLabelText("Alt minimum"), "10000");
    expect(new Set(shownKeys())).toEqual(new Set(["a", "c"]));
    await user.type(screen.getByLabelText("Alt maximum"), "20000");
    expect(shownKeys()).toEqual(["c"]);
  });

  it("filters a text column", async () => {
    const user = userEvent.setup();
    renderGrid();
    await user.click(screen.getByRole("button", { name: /Filters/ }));
    await user.type(screen.getByLabelText("Callsign filter"), "baw");
    expect(shownKeys()).toEqual(["a"]);
  });

  it("filters a select column by ticking its options", async () => {
    const user = userEvent.setup();
    const withBand: GridColumn<Plane>[] = [
      ...columns,
      {
        id: "band",
        header: "Band",
        value: p => (p.alt === null ? null : p.alt >= 10000 ? "high" : "low"),
        cell: p => (p.alt === null ? "—" : p.alt >= 10000 ? "high" : "low"),
        size: 8,
        filter: "select",
        filterOptions: [
          { value: "high", label: "High", title: "10,000 ft and above" },
          { value: "low", label: "Low" },
        ],
      },
    ];
    renderGrid({ columns: withBand });
    await user.click(screen.getByRole("button", { name: /Filters/ }));
    const button = screen.getByRole("button", { name: "Band filter: all" });
    await user.click(button);
    const choices = within(screen.getByRole("group", { name: "Band values" }));
    const high = choices.getByRole("checkbox", { name: "High" });
    const low = choices.getByRole("checkbox", { name: "Low" });
    expect(high.closest("label")).toHaveAttribute("title", "10,000 ft and above");
    expect(high).toBeChecked();
    expect(low).toBeChecked();

    // Ticked = shown.
    await user.click(high);
    expect(shownKeys()).toEqual(["b"]);
    expect(screen.getByRole("button", { name: "Band filter: Low" })).toBeInTheDocument();

    await user.click(choices.getByRole("button", { name: "Invert selection" }));
    expect(high).toBeChecked();
    expect(low).not.toBeChecked();
    expect(shownKeys()).toEqual(["a", "c"]);

    await user.click(choices.getByRole("button", { name: "None" }));
    expect(shownKeys()).toEqual([]);
    expect(screen.getByRole("button", { name: "Band filter: none" })).toBeInTheDocument();

    await user.click(choices.getByRole("button", { name: "All" }));
    expect(shownKeys()).toEqual(["a", "b", "c"]);
    expect(screen.getByRole("button", { name: "Band filter: all" })).toBeInTheDocument();
    // All stays selectable even when everything is already ticked.
    expect(choices.getByRole("button", { name: "All" })).toBeEnabled();
  });

  it("clears search and filters together", async () => {
    const user = userEvent.setup();
    renderGrid();
    await user.type(screen.getByRole("searchbox"), "afr");
    await user.click(screen.getByRole("button", { name: /Clear/ }));
    expect(shownKeys()).toHaveLength(3);
    expect(screen.getByRole("searchbox")).toHaveValue("");
  });

  it("shows filtered and total counts on a group header", async () => {
    const user = userEvent.setup();
    renderGrid();
    await user.type(screen.getByRole("searchbox"), "afr");
    expect(screen.getByTestId("live-header")).toHaveTextContent("(1/3)");
  });

  it("says when the filters leave nothing", async () => {
    const user = userEvent.setup();
    renderGrid();
    await user.type(screen.getByRole("searchbox"), "zzz");
    expect(screen.getByText(/No rows match/)).toBeInTheDocument();
  });

  it("shows the empty message when there is no data at all", () => {
    renderGrid({ groups: groups([], []), emptyMessage: "No aircraft tracked" });
    expect(screen.getByText("No aircraft tracked")).toBeInTheDocument();
  });
});

describe("DataGrid columns and groups", () => {
  it("hides a column from the Columns menu and remembers it", async () => {
    const user = userEvent.setup();
    const { unmount } = renderGrid();
    await user.click(screen.getByText("Columns"));
    await user.click(screen.getByRole("checkbox", { name: "Alt" }));
    expect(screen.queryByRole("columnheader", { name: /Alt/ })).not.toBeInTheDocument();
    unmount();

    renderGrid();
    expect(screen.queryByRole("columnheader", { name: /Alt/ })).not.toBeInTheDocument();
  });

  it("starts a defaultHidden column hidden, and the Columns menu can show it", async () => {
    const user = userEvent.setup();
    const withHidden: GridColumn<Plane>[] = [...columns, { id: "id", header: "Ident", value: p => p.id, cell: p => p.id, size: 8, defaultHidden: true }];
    renderGrid({ columns: withHidden });
    expect(screen.queryByRole("columnheader", { name: /Ident/ })).not.toBeInTheDocument();
    await user.click(screen.getByText("Columns"));
    await user.click(screen.getByRole("checkbox", { name: "Ident" }));
    expect(screen.getByRole("columnheader", { name: /Ident/ })).toBeInTheDocument();
  });

  it("collapses a group from its header and remembers it", async () => {
    const user = userEvent.setup();
    const { unmount } = renderGrid();
    await user.click(screen.getByTestId("live-header"));
    expect(shownKeys()).toEqual([]);
    unmount();

    renderGrid();
    expect(shownKeys()).toEqual([]);
  });

  it("passes the visible order with a row click, for range selection", async () => {
    const onRowClick = vi.fn();
    const user = userEvent.setup();
    renderGrid({ onRowClick, defaultSort: { id: "callsign", desc: false } });
    await user.type(screen.getByRole("searchbox"), "1");
    await user.click(screen.getByTestId("row-a"));
    expect(onRowClick).toHaveBeenCalledWith("a", expect.anything(), ["a"]);
  });

  it("fires the row context menu with the row key", () => {
    const onRowContextMenu = vi.fn();
    renderGrid({ onRowContextMenu });
    fireEvent.contextMenu(screen.getByTestId("row-b"));
    expect(onRowContextMenu).toHaveBeenCalledWith("b", expect.anything());
  });

  it("renders a group header extra without toggling the group when it is clicked", async () => {
    const user = userEvent.setup();
    renderGrid({
      renderGroupExtra: g => (
        <button onClick={e => e.stopPropagation()} data-testid={`extra-${g.id}`}>x</button>
      ),
    });
    await user.click(within(screen.getByTestId("live-header")).getByTestId("extra-live"));
    expect(shownKeys()).toHaveLength(3);
  });

  it("renders no group header rows when showGroupHeaders is false", () => {
    renderGrid({ showGroupHeaders: false, defaultSort: { id: "callsign", desc: false } });
    expect(screen.queryByTestId("live-header")).not.toBeInTheDocument();
    expect(shownKeys()).toEqual(["b", "a", "c"]);
  });

  it("reports the keys passing the search and filters, in display order", async () => {
    const user = userEvent.setup();
    const onVisibleKeysChange = vi.fn();
    renderGrid({ onVisibleKeysChange, defaultSort: { id: "callsign", desc: false } });
    expect(onVisibleKeysChange).toHaveBeenLastCalledWith(["b", "a", "c"]);
    await user.type(screen.getByRole("searchbox", { name: "Search rows" }), "baw");
    expect(onVisibleKeysChange).toHaveBeenLastCalledWith(["a"]);
  });
});

describe("DataGrid column widths", () => {
  const wide: GridColumn<Plane>[] = [
    { ...columns[0], size: 300 },
    { ...columns[1], size: 120 },
  ];

  function header(): HTMLElement {
    return screen.getAllByRole("row")[0];
  }

  it("shares the width by default, shrinking columns down to their minimum", () => {
    renderGrid({ columns: wide });
    expect(header().style.gridTemplateColumns).toBe("minmax(44px, 300fr) minmax(44px, 120fr)");
  });

  it("keeps each column at its size and scrolls sideways when asked to", () => {
    renderGrid({ columns: wide, columnWidths: "scroll" });
    expect(header().style.gridTemplateColumns).toBe("minmax(300px, 300fr) minmax(120px, 120fr)");
    expect(screen.getByRole("grid").firstElementChild).toHaveStyle({ minWidth: "420px" });
  });
});


// ── Follow mode ────────────────────────────────────────────────────────────
// jsdom has no layout: every element is 192 px tall (src/test/setup.ts). The grid
// works out its content height from its own row heights, so the numbers below are
// exact: 26 px header, 24 px rows, max scroll = 26 + 24 * rows - 192.

interface Msg {
  id: string;
  seq: number;
}
const msgColumns: GridColumn<Msg>[] = [
  { id: "seq", header: "Seq", value: m => m.seq, cell: m => m.seq, size: 10 },
  { id: "id", header: "Id", value: m => m.id, cell: m => m.id, size: 10 },
];
const msgs = (from: number, to: number): Msg[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ id: `m${from + i}`, seq: from + i }));

function FollowGrid({ rows, follow, desc = true }: { rows: Msg[]; follow?: "top" | "bottom"; desc?: boolean }) {
  return (
    <DataGrid<Msg>
      columns={msgColumns}
      groups={[{ id: "m", label: "Messages", rows }]}
      getRowKey={m => m.id}
      showGroupHeaders={false}
      rowHeight={24}
      storageKey={`follow-grid-${desc}`}
      defaultSort={{ id: "seq", desc }}
      follow={follow}
    />
  );
}

const maxScroll = (rows: number) => 26 + 24 * rows - 192;

describe("DataGrid follow mode", () => {
  it("stays at the top as rows arrive there, and says it is live", () => {
    const { rerender } = render(<FollowGrid rows={msgs(1, 50)} follow="top" />);
    const grid = screen.getByRole("grid");
    expect(grid.scrollTop).toBe(0);
    rerender(<FollowGrid rows={msgs(1, 52)} follow="top" />);
    expect(grid.scrollTop).toBe(0);
    expect(screen.getByTestId("datagrid-follow")).toHaveTextContent("Live ↑");
  });

  it("holds the rows on screen while scrolled away from the edges, and counts the new ones", () => {
    const { rerender } = render(<FollowGrid rows={msgs(1, 50)} follow="top" />);
    const grid = screen.getByRole("grid");
    grid.scrollTop = 240; // row 10 (m40, newest first) at the top of the view
    fireEvent.scroll(grid);
    expect(screen.getByTestId("datagrid-follow-jump")).toHaveTextContent("Held · 0 new ↑");

    rerender(<FollowGrid rows={msgs(1, 52)} follow="top" />); // two rows land above
    expect(grid.scrollTop).toBe(240 + 2 * 24);
    expect(screen.getByTestId("datagrid-follow-jump")).toHaveTextContent("Held · 2 new ↑");
  });

  it("keeps a row partly scrolled past at the same offset", () => {
    const { rerender } = render(<FollowGrid rows={msgs(1, 50)} follow="top" />);
    const grid = screen.getByRole("grid");
    grid.scrollTop = 250;
    fireEvent.scroll(grid);
    rerender(<FollowGrid rows={msgs(1, 51)} follow="top" />);
    expect(grid.scrollTop).toBe(274);
  });

  it("follows the bottom when sorted oldest first", () => {
    const { rerender } = render(<FollowGrid rows={msgs(1, 50)} follow="bottom" desc={false} />);
    const grid = screen.getByRole("grid");
    expect(grid.scrollTop).toBe(maxScroll(50));
    rerender(<FollowGrid rows={msgs(1, 53)} follow="bottom" desc={false} />);
    expect(grid.scrollTop).toBe(maxScroll(53));
    expect(screen.getByTestId("datagrid-follow")).toHaveTextContent("Live ↓");
  });

  it("sticks to whichever edge the user scrolls to", () => {
    const { rerender } = render(<FollowGrid rows={msgs(1, 50)} follow="top" desc={false} />);
    const grid = screen.getByRole("grid");
    grid.scrollTop = maxScroll(50);
    fireEvent.scroll(grid);
    rerender(<FollowGrid rows={msgs(1, 51)} follow="top" desc={false} />);
    expect(grid.scrollTop).toBe(maxScroll(51));
  });

  it("jumps back to the edge it last followed and clears the count", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<FollowGrid rows={msgs(1, 50)} follow="top" />);
    const grid = screen.getByRole("grid");
    grid.scrollTop = 240;
    fireEvent.scroll(grid);
    rerender(<FollowGrid rows={msgs(1, 52)} follow="top" />);
    await user.click(screen.getByTestId("datagrid-follow-jump"));
    expect(grid.scrollTop).toBe(0);
    expect(screen.getByTestId("datagrid-follow")).toHaveTextContent("Live ↑");
    rerender(<FollowGrid rows={msgs(1, 53)} follow="top" />);
    expect(grid.scrollTop).toBe(0);
  });

  it("changes nothing without follow", () => {
    const { rerender } = render(<FollowGrid rows={msgs(1, 50)} />);
    const grid = screen.getByRole("grid");
    grid.scrollTop = 240;
    fireEvent.scroll(grid);
    rerender(<FollowGrid rows={msgs(1, 52)} />);
    expect(grid.scrollTop).toBe(240);
    expect(screen.queryByTestId("datagrid-follow")).toBeNull();
    expect(screen.queryByTestId("datagrid-follow-jump")).toBeNull();
  });
});

// ── Keyboard navigation ────────────────────────────────────────────────────

function activeCell(): HTMLElement | null {
  const id = screen.getByRole("grid").getAttribute("aria-activedescendant");
  return id ? document.getElementById(id) : null;
}

describe("DataGrid keyboard navigation", () => {
  it("is focusable and moves the active cell with the arrow keys, skipping group headers", () => {
    renderGrid({ groups: groups([planes[0], planes[1]], [planes[2]]) });
    const grid = screen.getByRole("grid");
    expect(grid).toHaveAttribute("tabindex", "0");
    expect(activeCell()).toBeNull();
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    expect(activeCell()).toHaveTextContent("BAW1");
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "ArrowRight" });
    expect(activeCell()).toHaveTextContent("1000");
    expect(activeCell()).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(grid, { key: "ArrowDown" }); // across the History header
    expect(activeCell()).toHaveTextContent("15000");
  });

  it("goes to the first and last row with Ctrl+Home / Ctrl+End, and the row ends with Home / End", () => {
    renderGrid();
    const grid = screen.getByRole("grid");
    fireEvent.keyDown(grid, { key: "End", ctrlKey: true });
    expect(activeCell()).toHaveTextContent("—"); // c: no callsign
    fireEvent.keyDown(grid, { key: "End" });
    expect(activeCell()).toHaveTextContent("15000");
    fireEvent.keyDown(grid, { key: "Home", metaKey: true });
    expect(activeCell()).toHaveTextContent("30000");
    fireEvent.keyDown(grid, { key: "Home" });
    expect(activeCell()).toHaveTextContent("BAW1");
  });

  it("keeps the active cell on its row when the rows re-sort", async () => {
    const user = userEvent.setup();
    renderGrid();
    const grid = screen.getByRole("grid");
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "ArrowDown" }); // AFR2
    await user.click(screen.getByRole("columnheader", { name: /Alt/ })); // b first now
    expect(activeCell()).toHaveTextContent("AFR2");
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    expect(activeCell()).toHaveTextContent("—"); // c (15000) follows b (1000)
  });

  it("makes a clicked cell active", async () => {
    const user = userEvent.setup();
    renderGrid();
    await user.click(screen.getByText("AFR2"));
    expect(activeCell()).toHaveTextContent("AFR2");
  });

  it("acts as a row click on Enter and Space", () => {
    const onRowClick = vi.fn();
    renderGrid({ onRowClick });
    const grid = screen.getByRole("grid");
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter", shiftKey: true });
    expect(onRowClick).toHaveBeenCalledTimes(1);
    expect(onRowClick.mock.calls[0][0]).toBe("b");
    expect(onRowClick.mock.calls[0][1].shiftKey).toBe(true);
    expect(onRowClick.mock.calls[0][2]).toEqual(["a", "b", "c"]);
    fireEvent.keyDown(grid, { key: " " });
    expect(onRowClick).toHaveBeenCalledTimes(2);
  });

  it("leaves keys typed in a filter input alone", async () => {
    const user = userEvent.setup();
    renderGrid();
    await user.click(screen.getByRole("button", { name: /Filters/ }));
    const input = within(screen.getByRole("grid")).getAllByRole("textbox")[0];
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(activeCell()).toBeNull();
  });
});
