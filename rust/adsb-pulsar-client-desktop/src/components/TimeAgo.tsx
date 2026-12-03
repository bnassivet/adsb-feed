"use client";
import { useSyncExternalStore } from "react";
import { timeAgo } from "@/lib/format";

// One shared one-second clock for every TimeAgo on screen. Each cell re-renders itself
// when the second turns, so a table can keep its rows memoized and still show ages
// that move.
let tick = 0;
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (timer === null) {
    timer = setInterval(() => {
      tick += 1;
      listeners.forEach(l => l());
    }, 1000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

const getTick = () => tick;

/** "12s ago" / "3m ago" for an epoch-ms time, updated every second. */
export function TimeAgo({ ms }: { ms: number }) {
  useSyncExternalStore(subscribe, getTick, getTick);
  return <>{timeAgo(ms)}</>;
}
