import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SqlWorkbookPanel, SqlTabControls } from "../SqlWorkbookPanel";

function panel(props: Partial<Parameters<typeof SqlWorkbookPanel>[0]> = {}) {
  const handlers = {
    onToggle: vi.fn(),
    onWidthChange: vi.fn(),
    onDockedExpandedChange: vi.fn(),
    onFloatingChange: vi.fn(),
    onFloatPosChange: vi.fn(),
    onFloatSizeChange: vi.fn(),
    onDockChange: vi.fn(),
  };
  render(
    <SqlWorkbookPanel
      isOpen
      width={520}
      dockedExpanded
      floating={false}
      dock="right"
      floatX={100}
      floatY={80}
      floatW={700}
      floatH={600}
      {...handlers}
      {...props}
    >
      <div>body</div>
    </SqlWorkbookPanel>,
  );
  return handlers;
}

describe("SqlWorkbookPanel", () => {
  it("renders nothing when closed", () => {
    panel({ isOpen: false });
    expect(screen.queryByText("body")).toBeNull();
  });

  it("docks on the right with its title, and collapses or floats on request", async () => {
    const { onDockedExpandedChange, onFloatingChange } = panel();
    expect(screen.getByTestId("sql-panel-docked")).toHaveStyle({ width: "520px" });
    expect(screen.getByText("SQL")).toBeInTheDocument();
    expect(screen.getByText("body")).toBeInTheDocument();
    await userEvent.click(screen.getByTitle("Collapse panel"));
    expect(onDockedExpandedChange).toHaveBeenCalledWith(false);
    await userEvent.click(screen.getByTitle("Undock to floating window"));
    expect(onFloatingChange).toHaveBeenCalledWith(true);
  });

  it("collapses to a strip that expands it again", async () => {
    const { onDockedExpandedChange } = panel({ dockedExpanded: false });
    expect(screen.queryByText("body")).toBeNull();
    await userEvent.click(screen.getByTitle("Expand SQL"));
    expect(onDockedExpandedChange).toHaveBeenCalledWith(true);
  });

  it("floats where it was left, and docks or closes", async () => {
    const { onFloatingChange, onToggle } = panel({ floating: true });
    expect(screen.getByTestId("sql-panel-floating")).toHaveStyle({ left: "100px", top: "80px", width: "700px" });
    await userEvent.click(screen.getByTitle("Dock on the right side"));
    expect(onFloatingChange).toHaveBeenCalledWith(false);
    await userEvent.click(screen.getByTitle("Close"));
    expect(onToggle).toHaveBeenCalled();
  });

  it("moves into a tab beside Live and Analysis", async () => {
    const right = panel();
    await userEvent.click(screen.getByTitle("Dock as a tab beside Live and Analysis"));
    expect(right.onDockChange).toHaveBeenCalledWith("bottom");
  });

  it("a floating panel docks back where it was docked", () => {
    panel({ floating: true, dock: "bottom" });
    expect(screen.getByTitle("Dock as a tab beside Live and Analysis")).toBeInTheDocument();
  });

  it("docked on the right, grows no wider than 1000 px", () => {
    const right = panel();
    const edge = screen.getByRole("separator", { name: "Resize SQL panel" });
    fireEvent.mouseDown(edge, { clientX: 1000 });
    fireEvent.mouseMove(document, { clientX: 100 });
    fireEvent.mouseUp(document);
    expect(right.onWidthChange).toHaveBeenLastCalledWith(1000);
  });
});

describe("SqlTabControls", () => {
  it("docks the tab back on the right, floats it, or closes it", async () => {
    const onDockRight = vi.fn();
    const onFloat = vi.fn();
    const onClose = vi.fn();
    render(<SqlTabControls onDockRight={onDockRight} onFloat={onFloat} onClose={onClose} />);
    await userEvent.click(screen.getByTitle("Dock on the right side"));
    await userEvent.click(screen.getByTitle("Undock to floating window"));
    await userEvent.click(screen.getByTitle("Close SQL panel"));
    expect(onDockRight).toHaveBeenCalled();
    expect(onFloat).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});
