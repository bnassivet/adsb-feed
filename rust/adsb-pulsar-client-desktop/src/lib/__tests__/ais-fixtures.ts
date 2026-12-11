import type { Vessel } from "@/lib/ais";

/** A Class A cargo ship under way, every field set; override what a test needs. */
export function vessel(over: Partial<Vessel> = {}): Vessel {
  return {
    mmsi: 227000001,
    class: "A",
    name: "SIM ATLANTIQUE",
    callsign: "FSIM1",
    imo: null,
    ship_type: 70,
    length_m: 180,
    beam_m: 28,
    draught_m: 9.4,
    destination: "SIM PORT",
    eta: null,
    latitude: 46.5,
    longitude: -2.7,
    sog_kn: 14.5,
    cog_deg: 335,
    heading_deg: 336,
    nav_status: 0,
    rot_deg_min: 0,
    receiver: "rx",
    last_position_ms: 1_000,
    last_seen_ms: 1_000,
    message_count: 3,
    ...over,
  };
}
