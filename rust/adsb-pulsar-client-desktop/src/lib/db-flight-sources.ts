/**
 * The DB History flight list across both sources: the receiver's recorded
 * flights (`flights` table) and flights built from stored OpenSky states.
 *
 * A receiver flight that an OpenSky flight of the same aircraft overlaps is
 * Mixed, and carries that OpenSky flight with it. An OpenSky flight that
 * overlaps no receiver flight is listed on its own. The two are never merged
 * into one track: loading a Mixed flight gives the receiver's track and
 * OpenSky's, as history does everywhere else.
 * Design: docs/DESIGN.md → DB History → Flight sources.
 */
import type { AircraftTrack, FlightSummary } from "./types";

export type FlightSource = "receiver" | "opensky" | "mixed";

/** A flight list row: a flight summary and where its positions came from. */
export interface DbFlightRow extends FlightSummary {
  source: FlightSource;
}

export interface MergedFlights {
  rows: DbFlightRow[];
  /** OpenSky tracks to load with a row, by `flight_id`: its own for an OpenSky row, the overlapping ones for a Mixed row. */
  openSkyByFlight: Map<string, AircraftTrack[]>;
}

const overlaps = (f: FlightSummary, t: AircraftTrack): boolean =>
  f.hex_ident.toUpperCase() === t.hex_ident.toUpperCase() &&
  t.first_seen <= f.last_seen_ms &&
  t.last_seen >= f.first_seen_ms;

/** `osky:HEX_<n>` → n; 0 when the id carries no number. */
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

export function mergeFlightSources(receiver: FlightSummary[], openSky: AircraftTrack[]): MergedFlights {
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

/** Rows per source, for the flight list's counter. */
export function countFlightSources(rows: readonly DbFlightRow[]): Record<FlightSource, number> {
  const counts: Record<FlightSource, number> = { receiver: 0, mixed: 0, opensky: 0 };
  for (const r of rows) counts[r.source]++;
  return counts;
}
