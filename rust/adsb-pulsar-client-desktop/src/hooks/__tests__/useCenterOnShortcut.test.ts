import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { useCenterOnShortcut } from "../useCenterOnShortcut";

function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("useCenterOnShortcut", () => {
  it("fires on C and c", () => {
    const onCenter = vi.fn();
    renderHook(() => useCenterOnShortcut(true, onCenter));
    press("c");
    press("C", { shiftKey: true });
    expect(onCenter).toHaveBeenCalledTimes(2);
  });

  it("ignores other keys and modified presses", () => {
    const onCenter = vi.fn();
    renderHook(() => useCenterOnShortcut(true, onCenter));
    press("x");
    press("c", { metaKey: true });
    press("c", { ctrlKey: true });
    press("c", { altKey: true });
    expect(onCenter).not.toHaveBeenCalled();
  });

  it("ignores a press typed in a field", () => {
    const onCenter = vi.fn();
    renderHook(() => useCenterOnShortcut(true, onCenter));
    const input = document.createElement("input");
    document.body.appendChild(input);
    press("c", {}, input);
    expect(onCenter).not.toHaveBeenCalled();
  });

  it("ignores a repeat from a held key", () => {
    const onCenter = vi.fn();
    renderHook(() => useCenterOnShortcut(true, onCenter));
    press("c", { repeat: true });
    expect(onCenter).not.toHaveBeenCalled();
  });

  it("does nothing while disabled, and stops listening on unmount", () => {
    const onCenter = vi.fn();
    const { rerender, unmount } = renderHook(({ on }) => useCenterOnShortcut(on, onCenter), { initialProps: { on: false } });
    press("c");
    expect(onCenter).not.toHaveBeenCalled();
    rerender({ on: true });
    press("c");
    expect(onCenter).toHaveBeenCalledTimes(1);
    unmount();
    press("c");
    expect(onCenter).toHaveBeenCalledTimes(1);
  });

  it("calls the latest callback", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = renderHook(({ cb }) => useCenterOnShortcut(true, cb), { initialProps: { cb: first } });
    rerender({ cb: second });
    press("c");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
