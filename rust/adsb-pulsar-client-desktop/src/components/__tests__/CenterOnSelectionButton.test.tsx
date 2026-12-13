import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CenterOnSelectionButton } from "../CenterOnSelectionButton";

describe("CenterOnSelectionButton", () => {
  it("renders an accessible button to center on the selection", () => {
    render(<CenterOnSelectionButton onClick={() => {}} count={1} />);
    expect(screen.getByRole("button", { name: /center map on selection/i })).toBeInTheDocument();
  });

  it("calls onClick when clicked", async () => {
    const onClick = vi.fn();
    render(<CenterOnSelectionButton onClick={onClick} count={2} />);
    await userEvent.click(screen.getByRole("button"));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("names the shortcut and the count in its title", () => {
    render(<CenterOnSelectionButton onClick={() => {}} count={3} />);
    expect(screen.getByRole("button")).toHaveAttribute("title", expect.stringMatching(/3 .*\(C\)/));
  });

  it("is disabled with nothing to center on", async () => {
    const onClick = vi.fn();
    render(<CenterOnSelectionButton onClick={onClick} count={0} />);
    const button = screen.getByRole("button");
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", "No selected track on the map");
    await userEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });
});
