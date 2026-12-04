import { queryBboxArrow } from "@/lib/commands";
import { arrowToPositionRecords } from "@/lib/arrow-utils";
import type { PositionRecord } from "@/lib/types";

/** Most positions the startup preload asks for. */
export const PRELOAD_LIMIT = 1_000_000;

let inFlight: Promise<PositionRecord[]> | null = null;

/**
 * The startup history preload: every recorded position since `startMs`.
 *
 * Arrow, not JSON: at the 1M-row limit the JSON path built 1M records plus
 * 218 MB of JSON in the Rust process before sending it.
 *
 * Overlapping calls share one request. In dev, StrictMode mounts, unmounts and
 * remounts the provider, and each mount used to run the full query.
 */
export function preloadHistory(startMs: number): Promise<PositionRecord[]> {
  if (inFlight) return inFlight;
  const request = queryBboxArrow({
    north: 90,
    south: -90,
    east: 180,
    west: -180,
    start_ms: startMs,
    end_ms: null,
    limit: PRELOAD_LIMIT,
  })
    .then(arrowToPositionRecords)
    .finally(() => {
      inFlight = null;
    });
  inFlight = request;
  return request;
}
