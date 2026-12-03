"use client";
import { useSyncExternalStore } from "react";
import { timeAgo } from "@/lib/format";

// One shared one-second clock for every TimeAgo on screen. Each cell re-renders itself
// when the second turns, so a table can keep its rows memoized and still show ages
// that move.
//
// The store's snapshot is the time itself, and the age is computed from it. The React
// Compiler memoizes on what a render reads, and `Date.now()` inside a helper is
// invisible to it: when the snapshot was a bare tick counter that the render ignored,
// the compiler cached the text on `ms` alone and every age froze at "0s ago".
let now = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (timer === null) {
    // Restart from the current time; React re-checks the snapshot after subscribing,
    // so a first render made from a slightly old `now` is corrected straight away.
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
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

// While nothing is subscribed the clock is stopped, so `now` can be arbitrarily old
// when the first TimeAgo mounts. Refresh it then, but at most once a second: React
// requires consecutive snapshot reads to agree. `abs`, because the clock can also move
// back (a system clock correction, or fake timers in tests).
function getNow() {
  if (timer === null && Math.abs(Date.now() - now) >= 1000) now = Date.now();
  return now;
}

/** "12s ago" / "3m ago" for an epoch-ms time, updated every second. */
export function TimeAgo({ ms }: { ms: number }) {
  const clock = useSyncExternalStore(subscribe, getNow, getNow);
  return <>{timeAgo(ms, clock)}</>;
}
