import { beforeEach, describe, expect, it } from "vitest";
import { act, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { DetailsSection } from "../DetailsSection";
import { sectionOpen, useDetailsSections } from "@/hooks/useDetailsSections";

beforeEach(() => localStorage.clear());

function Harness({ initial = true }: { initial?: boolean }) {
  const [open, setOpen] = useState(initial);
  return (
    <DetailsSection title="Squawk" open={open} onToggle={() => setOpen((o) => !o)} summary={<span>EMERGENCY</span>}>
      <div>body</div>
    </DetailsSection>
  );
}

describe("DetailsSection", () => {
  it("shows its body while open, and folds from its header", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const header = screen.getByRole("button", { name: /Squawk/ });
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("body")).toBeInTheDocument();

    await user.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("body")).not.toBeInTheDocument();
  });

  it("shows the summary only while folded", async () => {
    const user = userEvent.setup();
    render(<Harness initial={false} />);
    expect(screen.getByText("EMERGENCY")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Squawk/ }));
    expect(screen.queryByText("EMERGENCY")).not.toBeInTheDocument();
  });

  it("names its region by its title", () => {
    render(<Harness />);
    expect(screen.getByRole("region", { name: "Squawk" })).toBeInTheDocument();
  });
});

describe("useDetailsSections", () => {
  it("opens every section by default except Messages", () => {
    expect(sectionOpen({}, "movement")).toBe(true);
    expect(sectionOpen({}, "messages")).toBe(false);
    expect(sectionOpen({ messages: true, movement: false }, "messages")).toBe(true);
    expect(sectionOpen({ messages: true, movement: false }, "movement")).toBe(false);
  });

  it("toggles a section and remembers it across mounts", () => {
    const first = renderHook(() => useDetailsSections());
    act(() => first.result.current.toggle("messages"));
    expect(first.result.current.isOpen("messages")).toBe(true);
    first.unmount();

    const second = renderHook(() => useDetailsSections());
    expect(second.result.current.isOpen("messages")).toBe(true);
  });
});
