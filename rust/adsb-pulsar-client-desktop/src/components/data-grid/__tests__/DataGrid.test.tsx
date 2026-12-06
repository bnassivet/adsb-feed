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

