"use client";
import { useEffect, useRef } from "react";
import { isTypingTarget } from "@/lib/center-on";

/**
 * The `C` key centers the map on the selection (lib/center-on.ts). Not while
 * typing in a field, not with a modifier (Cmd+C is copy), not on key repeat.
 * The latest `onCenter` is called: it is read through a ref, so a caller can
 * pass a fresh closure every render without re-subscribing.
 */
export function useCenterOnShortcut(enabled: boolean, onCenter: () => void): void {
  const cb = useRef(onCenter);
  useEffect(() => {
    cb.current = onCenter;
  }, [onCenter]);

  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "c" && e.key !== "C") return;
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target)) return;
      cb.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}
