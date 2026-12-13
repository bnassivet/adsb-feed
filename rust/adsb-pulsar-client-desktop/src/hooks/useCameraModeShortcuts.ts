"use client";
import { useEffect, useRef } from "react";
import { isTypingTarget } from "@/lib/center-on";

export interface CameraModeShortcutHandlers {
  onFocus: () => void;
  onFollow: () => void;
  onStop: () => void;
  /** `A`: the selected aircraft into or out of a running Focus. */
  onAddFocus?: () => void;
  /** A camera mode is running: only then does Esc stop it (Esc closes menus too). */
  active: boolean;
}

/**
 * Camera-mode keys (lib/camera-mode.ts): `F` Focus on track, `Shift+F` Follow
 * with camera, `A` add the selected aircraft to the focus (or remove it),
 * `Esc` stop. Pressing a mode's key again stops it; the caller's
 * handlers toggle. Not while typing in a field, not with Cmd/Ctrl/Alt, not on
 * key repeat. Handlers are read through a ref: a fresh closure every render
 * does not re-subscribe.
 */
export function useCameraModeShortcuts(enabled: boolean, handlers: CameraModeShortcutHandlers): void {
  const h = useRef(handlers);
  useEffect(() => {
    h.current = handlers;
  }, [handlers]);

  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target)) return;
      const cur = h.current;
      if (e.key === "Escape") {
        if (cur.active) cur.onStop();
      } else if (e.key === "a" && !e.shiftKey) {
        cur.onAddFocus?.();
      } else if (e.key === "f" || e.key === "F") {
        if (e.shiftKey) cur.onFollow();
        else cur.onFocus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}
