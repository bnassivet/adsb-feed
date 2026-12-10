import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CloudControls, type CloudControlsProps } from "../CloudControls";
import { altitudeToColor } from "@/lib/colors";

const T = Date.UTC(2026, 11, 10, 20, 15);

function props(over: Partial<CloudControlsProps> = {}): CloudControlsProps {
  return {
    show: true, onToggle: vi.fn(), product: "mask", onProductChange: vi.fn(),
    validTimeMs: T, nowMs: T + 21 * 60_000, loading: false, error: null, onReload: vi.fn(),
    opacity: 0.6, onOpacityChange: vi.fn(), theme: "dark",
    ...over,
  };
}

describe("CloudControls", () => {
  it("toggles the layer and hides the rest while off", async () => {
    const p = props({ show: false });
    render(<CloudControls {...p} />);
    await userEvent.click(screen.getByRole("checkbox", { name: /clouds/i }));
    expect(p.onToggle).toHaveBeenCalledOnce();
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("chooses between cloud cover and cloud-top height", async () => {
    const p = props();
    render(<CloudControls {...p} />);
    expect(screen.getByRole("radio", { name: /cloud cover/i })).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: /cloud-top height/i }));
    expect(p.onProductChange).toHaveBeenCalledWith("top");
  });

  it("shows the frame's time and age, and refreshes", async () => {
    const p = props();
    render(<CloudControls {...p} />);
    expect(screen.getByText(/Image 20:15 UTC · 21 min ago/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /refresh/i }));
    expect(p.onReload).toHaveBeenCalledOnce();
  });

  it("has an opacity slider", () => {
    const p = props();
    render(<CloudControls {...p} />);
    fireEvent.change(screen.getByRole("slider", { name: /opacity/i }), { target: { value: "40" } });
    expect(p.onOpacityChange).toHaveBeenCalledWith(0.4);
  });

  it("keys cloud-top height in the aircraft's altitude colours, in feet", () => {
    const { rerender } = render(<CloudControls {...props()} />);
    expect(screen.queryByTestId("cloud-top-legend")).toBeNull();
    rerender(<CloudControls {...props({ product: "top" })} />);
    const bar = screen.getByTestId("cloud-top-legend");
    expect(bar.style.backgroundImage).toContain(altitudeToColor(0, "dark").replace(/,/g, ", "));
    expect(screen.getByText(/cloud tops, ft/i)).toBeInTheDocument();
    expect(screen.getByText("25k")).toBeInTheDocument();
  });

  it("follows the map's theme in that key", () => {
    render(<CloudControls {...props({ product: "top", theme: "light" })} />);
    expect(screen.getByTestId("cloud-top-legend").style.backgroundImage).toContain(altitudeToColor(0, "light").replace(/,/g, ", "));
  });

  it("keys cloud cover from thin to dense", () => {
    render(<CloudControls {...props()} />);
    expect(screen.getByTestId("cloud-density-legend")).toBeInTheDocument();
    expect(screen.getByText(/thin, low/i)).toBeInTheDocument();
    expect(screen.getByText(/dense, high/i)).toBeInTheDocument();
  });

  it("says when the last check failed, keeping the frame it has", () => {
    render(<CloudControls {...props({ error: "EUMETSAT: HTTP 502" })} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/HTTP 502/);
    expect(screen.getByText(/Image 20:15 UTC/)).toBeInTheDocument();
  });

  it("says it is loading before the first frame", () => {
    render(<CloudControls {...props({ validTimeMs: null, loading: true })} />);
    expect(screen.getByText(/loading/i)).toBeInTheDocument();
  });

  it("credits EUMETSAT", () => {
    render(<CloudControls {...props()} />);
    expect(screen.getByRole("link", { name: /eumetsat/i })).toHaveAttribute("href", "https://www.eumetsat.int");
  });
});
