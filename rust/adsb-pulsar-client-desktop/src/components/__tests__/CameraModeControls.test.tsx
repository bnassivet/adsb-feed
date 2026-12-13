import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CameraModeButton, CameraModePill, type FocusList } from "../CameraModeControls";
import type { FocusMember } from "@/lib/camera-mode";

describe("CameraModeButton", () => {
  it("names each mode and its shortcut", () => {
    render(
      <>
        <CameraModeButton kind="focus" active={false} disabled={false} onClick={() => {}} />
        <CameraModeButton kind="follow" active={false} disabled={false} onClick={() => {}} />
      </>,
    );
    expect(screen.getByRole("button", { name: "Focus on track" })).toHaveAttribute("title", expect.stringContaining("(F)"));
    expect(screen.getByRole("button", { name: "Follow with camera" })).toHaveAttribute("title", expect.stringContaining("(Shift+F)"));
  });

  it("shows when it is on, and offers to stop", async () => {
    const onClick = vi.fn();
    render(<CameraModeButton kind="follow" active disabled={false} onClick={onClick} />);
    const b = screen.getByRole("button");
    expect(b).toHaveAttribute("aria-pressed", "true");
    expect(b).toHaveAttribute("title", expect.stringMatching(/^Stop following/));
    await userEvent.click(b);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("is disabled without a selected aircraft", async () => {
    const onClick = vi.fn();
    render(<CameraModeButton kind="focus" active={false} disabled onClick={onClick} />);
    const b = screen.getByRole("button");
    expect(b).toBeDisabled();
    expect(b).toHaveAttribute("title", "No selected aircraft on the map");
    await userEvent.click(b);
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe("CameraModePill", () => {
  it("says what is followed and stops on ×", async () => {
    const onStop = vi.fn();
    render(<CameraModePill kind="follow" name="AFR123" onStop={onStop} />);
    expect(screen.getByText(/Following AFR123/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Stop following" }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("counts the aircraft added to the focus", () => {
    render(<CameraModePill kind="focus" name="AFR123" added={2} onStop={() => {}} />);
    expect(screen.getByText(/Focus on AFR123 \+2/)).toBeInTheDocument();
  });

  it("words focus as focus", () => {
    render(<CameraModePill kind="focus" name="4CA7B2" onStop={() => {}} />);
    expect(screen.getByText(/Focus on 4CA7B2/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop focus" })).toBeInTheDocument();
  });
});

describe("CameraModePill: the focus list", () => {
  const members: FocusMember[] = [
    { key: "A", name: "AFR1", hex: "AAAAAA", altitude: 12000, focused: true, selected: true },
    { key: "B", name: "BBBBBB", hex: "BBBBBB", altitude: null, focused: false, selected: false },
  ];
  function setup(over: Partial<FocusList> = {}) {
    const list: FocusList = { members, onSelect: vi.fn(), onSelectAll: vi.fn(), onRemove: vi.fn(), ...over };
    const onStop = vi.fn();
    render(<CameraModePill kind="focus" name="AFR1" added={1} onStop={onStop} list={list} />);
    return { list, onStop };
  }
  const open = () => userEvent.click(screen.getByRole("button", { name: /Focus on AFR1 \+1/ }));

  it("keeps the band's text, and opens the list from it", async () => {
    setup();
    const toggle = screen.getByRole("button", { name: /Focus on AFR1 \+1/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await open();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const rows = screen.getAllByRole("option");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("AFR1");
    expect(rows[0]).toHaveTextContent("focused");
    expect(rows[0]).toHaveTextContent("12,000 ft");
    await userEvent.click(toggle);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("ticks the aircraft in the selection, and a tick adds to it", async () => {
    const { list } = setup();
    await open();
    expect(screen.getByRole("checkbox", { name: "Select AFR1" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Select BBBBBB" })).not.toBeChecked();
    await userEvent.click(screen.getByRole("checkbox", { name: "Select BBBBBB" }));
    expect(list.onSelect).toHaveBeenCalledWith("B", true);
  });

  it("goes to an aircraft by its name: selects it alone", async () => {
    const { list } = setup();
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Go to BBBBBB" }));
    expect(list.onSelect).toHaveBeenCalledWith("B", false);
  });

  it("selects them all", async () => {
    const { list } = setup();
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(list.onSelectAll).toHaveBeenCalledTimes(1);
  });

  it("removes an added aircraft, never the focused one", async () => {
    const { list } = setup();
    await open();
    expect(screen.queryByRole("button", { name: "Remove AFR1 from focus" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove BBBBBB from focus" }));
    expect(list.onRemove).toHaveBeenCalledWith("B");
  });

  it("closes on Esc without letting the Esc stop the focus", async () => {
    const onWindowKey = vi.fn();
    window.addEventListener("keydown", onWindowKey);
    setup();
    await open();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(onWindowKey).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onWindowKey).toHaveBeenCalledTimes(1);
    window.removeEventListener("keydown", onWindowKey);
  });

  it("closes on a press outside it", async () => {
    setup();
    await open();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("has no list without one, nor while following", () => {
    render(<CameraModePill kind="focus" name="AFR1" onStop={() => {}} />);
    expect(screen.queryByRole("button", { name: /Focus on AFR1/ })).not.toBeInTheDocument();
  });
});
