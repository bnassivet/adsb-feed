/**
 * Synthetic live fleet for the trails bench (`npm run bench:trails`):
 * N aircraft, each with a trail of P points, advanced IN PLACE the way
 * AircraftTrackingContext advances live tracks -- the trail array and the
 * track object are mutated; only the outer list is new on each flush.
 * (The map bench's `liveStep` copies every trail per tick, which the app
 * does not do and which would bury the cost being measured.)
 */
import type { AircraftTrack } from "@/lib/types";
import { rng } from "./data";

/** Degrees moved per flush: ~450 kt at 2 flushes/s. */
const STEP_DEG = 0.001;

export function trailFleet(aircraft: number, points: number, center: [number, number], seed: number): AircraftTrack[] {
  const rand = rng(seed);
  return Array.from({ length: aircraft }, (_, i) => {
    let lat = center[0] + (rand() - 0.5) * 5;
    let lng = center[1] + (rand() - 0.5) * 7;
    const heading = rand() * 2 * Math.PI;
    const alt = Math.round(2_000 + rand() * 38_000);
    const positions: [number, number, number | null][] = [];
    for (let k = 0; k < points; k++) {
      lat += Math.cos(heading) * STEP_DEG;
      lng += Math.sin(heading) * STEP_DEG;
      positions.push([lat, lng, alt]);
    }
    return {
      hex_ident: (0xf00000 + i).toString(16).toUpperCase(),
      callsign: `LD${String(i).padStart(4, "0")}`,
      altitude: alt,
      ground_speed: 450,
      track: (heading * 180) / Math.PI,
      latitude: lat,
      longitude: lng,
      vertical_rate: 0,
      squawk: "1200",
      is_on_ground: false,
      timestamp: "",
      positions,
      first_seen: 0,
      last_seen: 0,
      message_count: points,
    };
  });
}

/** One flush: every aircraft gains a point; returns a new list of the same objects. */
export function advance(fleet: AircraftTrack[], nowMs: number): AircraftTrack[] {
  for (const t of fleet) {
    const rad = ((t.track ?? 0) * Math.PI) / 180;
    t.latitude = (t.latitude ?? 0) + Math.cos(rad) * STEP_DEG;
    t.longitude = (t.longitude ?? 0) + Math.sin(rad) * STEP_DEG;
    (t.positions as [number, number, number | null][]).push([t.latitude, t.longitude, t.altitude]);
    t.last_seen = nowMs;
    t.message_count += 1;
  }
  return fleet.slice();
}
