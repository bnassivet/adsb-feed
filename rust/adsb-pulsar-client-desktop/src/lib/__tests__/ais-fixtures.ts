import type { AisMessageView, Station, Vessel } from "@/lib/ais";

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

/** A real AtoN (type 21), every field set; override what a test needs. */
export function station(over: Partial<Station> = {}): Station {
  return {
    mmsi: 992271001,
    kind: "aton",
    name: "SIM CARDINAL N",
    aid_type: 20,
    latitude: 46.6,
    longitude: -2.6,
    virtual_aid: false,
    off_position: false,
    epfd: 1,
    length_m: 4,
    beam_m: 2,
    utc_ms: null,
    receiver: "rx",
    last_seen_ms: 1_000,
    message_count: 1,
    ...over,
  };
}

/** A safety broadcast (type 14); override what a test needs. */
export function aisMessage(over: Partial<AisMessageView> = {}): AisMessageView {
  return {
    received_ms: 1_000,
    receiver: "rx",
    msg_type: 14,
    mmsi: 227000001,
    dest_mmsi: null,
    dac: null,
    fi: null,
    text: "SECURITE TEST",
    payload_hex: null,
    details: { text: "SECURITE TEST" },
    ...over,
  };
}
