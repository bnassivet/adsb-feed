"use client";
import { useEffect, useRef, useState } from "react";
import { useTauriEvent } from "./useTauriEvent";
import { appendSample, rateSampleFrom, type CounterSnapshot, type RateSample } from "@/lib/rate-history";
import type { MetricsSnapshot } from "@/lib/types";

/**
 * The session's message-rate history: one sample per `adsb:metrics` tick
 * (1 s), up to an hour, kept in memory for the status bar's rate popover.
 *
 * Subscribes to the event itself rather than reading `useMetrics`' windowed
 * rates, so each point is the true rate over its own second. Call it from the
 * page, not from the popover, so history accumulates while the popover is closed.
 *
 * `useTauriEvent` keeps the first render's handler forever, so everything the
 * handler needs that can change (the OpenSky rate) is read through a ref.
 */
export function useRateHistory(oskyRate: number | null): RateSample[] {
  const [samples, setSamples] = useState<RateSample[]>([]);
  const prevRef = useRef<CounterSnapshot | null>(null);
  const oskyRef = useRef(oskyRate);

  useEffect(() => {
    oskyRef.current = oskyRate;
  }, [oskyRate]);

  useTauriEvent<MetricsSnapshot>("adsb:metrics", (m) => {
    const s = rateSampleFrom(prevRef.current, m, Date.now(), oskyRef.current);
    prevRef.current = m;
    if (s) setSamples((buf) => appendSample(buf, s));
  });

  return samples;
}
