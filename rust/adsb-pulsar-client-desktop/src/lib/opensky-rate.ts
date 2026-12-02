/**
 * The OpenSky message rate shown in the metrics bar: distinct reports per
 * second, averaged over a window long enough to span polls.
 *
 * Polls arrive every 20-60 s, so a per-second count would read 0 between them.
 * The rule for "one report" is {@link reportContactMs}, shared with Msg#.
 */
import { reportContactMs, type StatesMessage } from "./opensky";

/** Distinct reports one poll brought, and when it arrived. */
export interface RateSample {
  ms: number;
  count: number;
}

/**
 * How many of a poll's states are reports not seen before, and the updated
 * last-contact map (uppercase hex → epoch ms). The input map is not modified.
 */
export function countNewReports(
  lastContact: ReadonlyMap<string, number>,
  message: StatesMessage,
): { count: number; next: Map<string, number> } {
  const next = new Map(lastContact);
  let count = 0;
  for (const { state } of message.states) {
    const hex = state.icao24.trim().toUpperCase();
    const contact = reportContactMs(state, message);
    const prev = next.get(hex);
    if (prev === undefined || contact > prev) {
      count += 1;
      next.set(hex, contact);
    }
  }
  return { count, next };
}

/** The averaging window: a minute, or two poll intervals when polls are slower. */
export function rateWindowMs(intervalSeconds: number | null | undefined): number {
  return Math.max(60_000, 2 * (intervalSeconds ?? 0) * 1000);
}

/** Reports per second over the window ending at `now`, and the samples still in it. */
export function openSkyRate(
  samples: readonly RateSample[],
  now: number,
  windowMs: number,
): { perSec: number; inWindow: RateSample[] } {
  const inWindow = samples.filter((s) => now - s.ms <= windowMs);
  const total = inWindow.reduce((sum, s) => sum + s.count, 0);
  return { perSec: total / (windowMs / 1000), inWindow };
}
