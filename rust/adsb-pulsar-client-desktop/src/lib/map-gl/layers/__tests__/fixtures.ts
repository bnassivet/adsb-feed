import type { AircraftTrack, Positions } from "@/lib/types";

export function track(hex: string, positions: Positions, extra: Partial<AircraftTrack> = {}): AircraftTrack {
  return {
    hex_ident: hex, callsign: null, altitude: 30_000, ground_speed: null, track: null,
    latitude: null, longitude: null, vertical_rate: null, squawk: null, is_on_ground: null,
    timestamp: "", positions, first_seen: 0, last_seen: 0, ...extra,
  } as AircraftTrack;
}
