import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BuildingsControls } from "../BuildingsControls";

describe("BuildingsControls", () => {
  it("toggles the buildings, hiding the slider while off", async () => {
    const onToggle = vi.fn();
    render(<BuildingsControls show={false} onToggle={onToggle} opacity={0.8} onOpacityChange={vi.fn()} />);
    await userEvent.click(screen.getByRole("checkbox", { name: /buildings/i }));
    expect(onToggle).toHaveBeenCalledOnce();
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("has an opacity slider, the zoom hint and the credit while on", () => {
    const onOpacityChange = vi.fn();
    render(<BuildingsControls show onToggle={vi.fn()} opacity={0.8} onOpacityChange={onOpacityChange} />);
    fireEvent.change(screen.getByRole("slider", { name: /buildings opacity/i }), { target: { value: "50" } });
    expect(onOpacityChange).toHaveBeenCalledWith(0.5);
    expect(screen.getByText("80%")).toBeInTheDocument();
    expect(screen.getByText(/zoom 14/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /openfreemap/i })).toBeInTheDocument();
  });
});
