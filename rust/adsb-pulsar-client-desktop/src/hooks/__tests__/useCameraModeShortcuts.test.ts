import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { useCameraModeShortcuts } from "../useCameraModeShortcuts";

function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
}

afterEach(() => {
  document.body.innerHTML = "";
});

function setup(active = false, enabled = true) {
  const h = { onFocus: vi.fn(), onFollow: vi.fn(), onStop: vi.fn(), onAddFocus: vi.fn(), active };
  renderHook(() => useCameraModeShortcuts(enabled, h));
  return h;
}

describe("useCameraModeShortcuts", () => {
  it("F focuses, Shift+F follows", () => {
    const h = setup();
    press("f");
    press("F", { shiftKey: true });
    expect(h.onFocus).toHaveBeenCalledTimes(1);
    expect(h.onFollow).toHaveBeenCalledTimes(1);
  });

  it("A adds the selected aircraft to the focus, or removes it", () => {
    const h = setup(true);
    press("a");
    press("A", { shiftKey: true });
    expect(h.onAddFocus).toHaveBeenCalledTimes(1);
  });

  it("Esc stops a running mode, and does nothing when none runs", () => {
    const on = setup(true);
    press("Escape");
    expect(on.onStop).toHaveBeenCalledTimes(1);
    document.body.innerHTML = "";
  });

  it("Esc is left alone when no mode runs", () => {
    const off = setup(false);
    press("Escape");
    expect(off.onStop).not.toHaveBeenCalled();
  });

  it("ignores modified presses and key repeat", () => {
    const h = setup(true);
    press("f", { metaKey: true });
    press("f", { ctrlKey: true });
    press("f", { altKey: true });
    press("f", { repeat: true });
    expect(h.onFocus).not.toHaveBeenCalled();
  });

  it("ignores presses typed in a field, Esc included", () => {
    const h = setup(true);
    const input = document.createElement("input");
    document.body.appendChild(input);
    press("f", {}, input);
    press("Escape", {}, input);
    expect(h.onFocus).not.toHaveBeenCalled();
    expect(h.onStop).not.toHaveBeenCalled();
  });

  it("does nothing when disabled", () => {
    const h = setup(true, false);
    press("f");
    press("Escape");
    expect(h.onFocus).not.toHaveBeenCalled();
    expect(h.onStop).not.toHaveBeenCalled();
  });

  it("calls the latest handlers", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = renderHook(({ f }) => useCameraModeShortcuts(true, { onFocus: f, onFollow: vi.fn(), onStop: vi.fn(), active: false }), {
      initialProps: { f: first },
    });
    rerender({ f: second });
    press("f");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
