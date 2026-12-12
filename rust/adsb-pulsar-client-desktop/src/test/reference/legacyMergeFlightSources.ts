// Test-only reference: mergeFlightSources as it was before it grouped OpenSky
// tracks by aircraft (src/lib/db-flight-sources.ts at 9031dfe): every receiver
// flight scanned every OpenSky track. Used to pin the result and to time the old path.
import type { DbFlightRow, MergedFlights } from "@/lib/db-flight-sources";
import type { AircraftTrack, FlightSummary } from "@/lib/types";

const overlaps = (f: FlightSummary, t: AircraftTrack): boolean =>
  f.hex_ident.toUpperCase() === t.hex_ident.toUpperCase() &&
  t.first_seen <= f.last_seen_ms &&
  t.last_seen >= f.first_seen_ms;

function flightNum(trackId: string | undefined): number {
  const n = Number(trackId?.slice(trackId.lastIndexOf("_") + 1));
  return Number.isInteger(n) ? n : 0;
}

function openSkyRow(t: AircraftTrack): DbFlightRow {
  let min: number | null = null;
  let max: number | null = null;
  for (const [, , alt] of t.positions) {
    if (alt === null || Number.isNaN(alt)) continue;
    if (min === null || alt < min) min = alt;
    if (max === null || alt > max) max = alt;
  }
  return {
    hex_ident: t.hex_ident,
    flight_num: flightNum(t.track_id),
    flight_id: t.track_id ?? t.hex_ident,
    callsign: t.callsign ?? null,
    position_count: t.positions.length,
    first_seen_ms: t.first_seen,
    last_seen_ms: t.last_seen,
    min_altitude: min,
    max_altitude: max,
    source: "opensky",
  };
}

export function legacyMergeFlightSources(receiver: FlightSummary[], openSky: AircraftTrack[]): MergedFlights {
  const openSkyByFlight = new Map<string, AircraftTrack[]>();
  const absorbed = new Set<AircraftTrack>();
  const rows: DbFlightRow[] = receiver.map((f) => {
    const matching = openSky.filter((t) => overlaps(f, t));
    if (matching.length === 0) return { ...f, source: "receiver" };
    for (const t of matching) absorbed.add(t);
    openSkyByFlight.set(f.flight_id, matching);
    return { ...f, source: "mixed" };
  });
  for (const t of openSky) {
    if (absorbed.has(t)) continue;
    const row = openSkyRow(t);
    rows.push(row);
    openSkyByFlight.set(row.flight_id, [t]);
  }
  return { rows, openSkyByFlight };
}
