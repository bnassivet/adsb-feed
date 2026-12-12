/**
 * AIS: the types the backend sends and the pure rules the Live AIS tab and the
 * map layers apply. The backend decodes NMEA (`src-tauri/src/ais.rs`) and emits,
 * once a second, what changed: `adsb:ais` (vessels, SAR aircraft included),
 * `adsb:ais-stations` (base stations, aids to navigation) and
 * `adsb:ais-messages` (new text, binary and link-management messages).
 */

/** One vessel in the live picture (`VesselView` in Rust). */
export interface Vessel {
  mmsi: number;
  /**
   * "A" (SOLAS ships), "B" (smaller craft), "SAR" (a search-and-rescue
   * aircraft, type 9); null while only long-range reports (type 27) are heard.
   */
  class: "A" | "B" | "SAR" | null;
  name: string | null;
  callsign: string | null;
  imo: number | null;
  ship_type: number | null;
  length_m: number | null;
  beam_m: number | null;
  draught_m: number | null;
  destination: string | null;
  /** "MM-DD HH:MM" UTC, as sent. */
  eta: string | null;
  latitude: number | null;
  longitude: number | null;
  sog_kn: number | null;
  cog_deg: number | null;
  heading_deg: number | null;
  nav_status: number | null;
  rot_deg_min: number | null;
  /** SAR aircraft only: metres above sea level. */
  altitude_m?: number | null;
  receiver: string | null;
  last_position_ms: number | null;
  last_seen_ms: number;
  message_count: number;
}

/** A recorded position report (`AisPositionRow` in Rust). */
export interface AisPositionRow {
  timestamp_ms: number;
  receiver_id: string | null;
  mmsi: number;
  /** "A", "B", "SAR", or null for a long-range report (type 27). */
  vessel_class: string | null;
  msg_type: number;
  latitude: number;
  longitude: number;
  sog_kn: number | null;
  cog_deg: number | null;
  heading_deg: number | null;
  nav_status: number | null;
  rot_deg_min: number | null;
  /** SAR aircraft only. */
  altitude_m?: number | null;
}

/** What is recorded about a vessel (`AisVesselRow` in Rust). */
export interface AisVesselRow {
  mmsi: number;
  vessel_class: string | null;
  name: string | null;
  callsign: string | null;
  imo: number | null;
  ship_type: number | null;
  length_m: number | null;
  beam_m: number | null;
  draught_m: number | null;
  destination: string | null;
  eta: string | null;
  first_seen_ms: number;
  last_seen_ms: number;
}

/** A vessel unheard this long leaves the live picture (as in the backend). */
export const VESSEL_TTL_MS = 30 * 60 * 1000;

/** A batch replaces each vessel it names; the others stay. */
export function mergeVessels(
  current: ReadonlyMap<number, Vessel>,
  batch: readonly Vessel[],
): Map<number, Vessel> {
  const next = new Map(current);
  for (const v of batch) next.set(v.mmsi, v);
  return next;
}

/** Drops vessels unheard since `nowMs - ttlMs`; the same map when none go. */
export function pruneVessels(
  current: ReadonlyMap<number, Vessel>,
  nowMs: number,
  ttlMs = VESSEL_TTL_MS,
): ReadonlyMap<number, Vessel> {
  let next: Map<number, Vessel> | null = null;
  for (const [mmsi, v] of current) {
    if (nowMs - v.last_seen_ms > ttlMs) {
      next ??= new Map(current);
      next.delete(mmsi);
    }
  }
  return next ?? current;
}

const NAV_STATUS: Record<number, string> = {
  0: "Under way using engine",
  1: "At anchor",
  2: "Not under command",
  3: "Restricted manoeuvrability",
  4: "Constrained by draught",
  5: "Moored",
  6: "Aground",
  7: "Engaged in fishing",
  8: "Under way sailing",
  14: "AIS-SART active",
};

/** Navigational status in words; Class B reports none. */
export function navStatusLabel(status: number | null | undefined): string {
  if (status == null || status === 15) return "—";
  return NAV_STATUS[status] ?? `Status ${status}`;
}

/** Anchored or moored: drawn as a dot, not a hull pointing somewhere. */
export function isAtRest(v: Pick<Vessel, "nav_status" | "sog_kn">): boolean {
  return v.nav_status === 1 || v.nav_status === 5 || (v.sog_kn != null && v.sog_kn < 0.5);
}

export type ShipCategory =
  | "cargo"
  | "tanker"
  | "passenger"
  | "fishing"
  | "sailing"
  | "pleasure"
  | "high-speed"
  | "service"
  | "other"
  | "unknown";

/** The AIS ship type (0-99) as a category. */
export function shipCategory(type: number | null | undefined): ShipCategory {
  if (type == null || type === 0) return "unknown";
  if (type >= 70 && type <= 79) return "cargo";
  if (type >= 80 && type <= 89) return "tanker";
  if (type >= 60 && type <= 69) return "passenger";
  if (type === 30) return "fishing";
  if (type === 36) return "sailing";
  if (type === 37) return "pleasure";
  if (type >= 40 && type <= 49) return "high-speed";
  if ((type >= 31 && type <= 35) || (type >= 50 && type <= 59)) return "service";
  return "other";
}

const CATEGORY_LABEL: Record<ShipCategory, string> = {
  cargo: "Cargo",
  tanker: "Tanker",
  passenger: "Passenger",
  fishing: "Fishing",
  sailing: "Sailing",
  pleasure: "Pleasure craft",
  "high-speed": "High-speed craft",
  service: "Tug / pilot / service",
  other: "Other",
  unknown: "Unknown",
};

export function shipCategoryLabel(type: number | null | undefined): string {
  return CATEGORY_LABEL[shipCategory(type)];
}

/** One colour per category, for dark backgrounds: the dark map, tables, tooltips. */
export const SHIP_CATEGORY_COLOR: Record<ShipCategory, string> = {
  cargo: "#22c55e",
  tanker: "#ef4444",
  passenger: "#3b82f6",
  fishing: "#f97316",
  sailing: "#e879f9",
  pleasure: "#c084fc",
  "high-speed": "#facc15",
  service: "#2dd4bf",
  other: "#94a3b8",
  unknown: "#cbd5e1",
};

/** The same hues, darker, for the light map: an unknown type is near-black, not white. */
export const SHIP_CATEGORY_COLOR_LIGHT: Record<ShipCategory, string> = {
  cargo: "#15803d",
  tanker: "#b91c1c",
  passenger: "#1d4ed8",
  fishing: "#c2410c",
  sailing: "#a21caf",
  pleasure: "#7e22ce",
  "high-speed": "#a16207",
  service: "#0f766e",
  other: "#475569",
  unknown: "#1e293b",
};

/** The ship type's colour for what it is drawn on (dark by default). */
export function shipColor(type: number | null | undefined, theme: "light" | "dark" = "dark"): string {
  return (theme === "light" ? SHIP_CATEGORY_COLOR_LIGHT : SHIP_CATEGORY_COLOR)[shipCategory(type)];
}

/** Which way the icon points: the true heading, else the course over ground. */
export function vesselHeading(v: Pick<Vessel, "heading_deg" | "cog_deg">): number | null {
  return v.heading_deg ?? v.cog_deg ?? null;
}

/** The name a person reads: the vessel name, else its MMSI. */
export function vesselLabel(v: Pick<Vessel, "name" | "mmsi">): string {
  return v.name ?? `MMSI ${v.mmsi}`;
}

/** Vessels that can be drawn (have a position), as an array by MMSI. */
export function positionedVessels(vessels: Iterable<Vessel>): Vessel[] {
  const out: Vessel[] = [];
  for (const v of vessels) if (v.latitude != null && v.longitude != null) out.push(v);
  return out.sort((a, b) => a.mmsi - b.mmsi);
}

/** A search-and-rescue aircraft (type 9), kept with the vessels. */
export function isSar(v: Pick<Vessel, "class">): boolean {
  return v.class === "SAR";
}

/** A base station or aid to navigation (`StationView` in Rust). */
export interface Station {
  mmsi: number;
  kind: "base" | "aton";
  name: string | null;
  /** 0-31, see `aidTypeLabel`. */
  aid_type: number | null;
  latitude: number | null;
  longitude: number | null;
  /** Broadcast for a mark that has no physical AIS on it. */
  virtual_aid: boolean;
  /** A floating aid away from where it should be. */
  off_position: boolean;
  epfd: number | null;
  length_m: number | null;
  beam_m: number | null;
  /** The station's own clock at its last report (base stations). */
  utc_ms: number | null;
  receiver: string | null;
  last_seen_ms: number;
  message_count: number;
}

/** A recorded station (`AisStationRow` in Rust). */
export interface AisStationRow {
  mmsi: number;
  kind: "base" | "aton";
  name: string | null;
  aid_type: number | null;
  latitude: number | null;
  longitude: number | null;
  virtual_aid: boolean | null;
  off_position: boolean | null;
  epfd: number | null;
  length_m: number | null;
  beam_m: number | null;
  last_utc_ms: number | null;
  receiver_id: string | null;
  first_seen_ms: number;
  last_seen_ms: number;
}

/** A text, binary or link-management message (`AisMessageView` in Rust). */
export interface AisMessageView {
  received_ms: number;
  receiver: string;
  msg_type: number;
  mmsi: number;
  dest_mmsi: number | null;
  /** Binary messages: application id (designated area code, function id). */
  dac: number | null;
  fi: number | null;
  text: string | null;
  payload_hex: string | null;
  /** The whole decoded message, as stored in `ais_messages.details_json`. */
  details: Record<string, unknown>;
}

/** A recorded message (`AisMessageRow` in Rust). */
export interface AisMessageRow {
  timestamp_ms: number;
  receiver_id: string | null;
  msg_type: number;
  mmsi: number;
  dest_mmsi: number | null;
  dac: number | null;
  fi: number | null;
  text: string | null;
  payload_hex: string | null;
  details_json: string;
}

/** Messages received per type (`AisStats` in Rust). */
export interface AisStats {
  /** Types 1-27, then 0 for every reserved type. */
  by_type: { msg_type: number; name: string; count: number }[];
  /** Decoded but left out by `[ais] ignore_types`. */
  filtered: number;
  /** Lines that did not decode. */
  rejected: number;
  ignored_types: number[];
}

/** As `msg_type_name` in `adsb_data_engine::ais_parser`. */
const MSG_TYPE: Record<number, string> = {
  1: "Position report (Class A)",
  2: "Position report (Class A)",
  3: "Position report (Class A)",
  4: "Base station report",
  5: "Static and voyage data",
  6: "Binary addressed",
  7: "Binary acknowledge",
  8: "Binary broadcast",
  9: "SAR aircraft position",
  10: "UTC/date inquiry",
  11: "UTC/date response",
  12: "Safety text addressed",
  13: "Safety acknowledge",
  14: "Safety text broadcast",
  15: "Interrogation",
  16: "Assigned mode command",
  17: "DGNSS corrections",
  18: "Position report (Class B)",
  19: "Extended position report (Class B)",
  20: "Data link management",
  21: "Aid to navigation",
  22: "Channel management",
  23: "Group assignment",
  24: "Static data (Class B)",
  25: "Binary single slot",
  26: "Binary multiple slot",
  27: "Long-range position",
};

export function msgTypeLabel(type: number): string {
  return MSG_TYPE[type] ?? "Reserved";
}

/** As `aid_type_name` in `adsb_data_engine::ais_parser`. */
const AID_TYPE = [
  "Not specified", "Reference point", "RACON", "Fixed structure off shore",
  "Emergency wreck marking buoy", "Light, without sectors", "Light, with sectors",
  "Leading light front", "Leading light rear", "Beacon, cardinal N", "Beacon, cardinal E",
  "Beacon, cardinal S", "Beacon, cardinal W", "Beacon, port hand", "Beacon, starboard hand",
  "Beacon, preferred channel port hand", "Beacon, preferred channel starboard hand",
  "Beacon, isolated danger", "Beacon, safe water", "Beacon, special mark", "Cardinal mark N",
  "Cardinal mark E", "Cardinal mark S", "Cardinal mark W", "Port hand mark", "Starboard hand mark",
  "Preferred channel port hand", "Preferred channel starboard hand", "Isolated danger",
  "Safe water", "Special mark", "Light vessel / LANBY / rig",
];

export function aidTypeLabel(type: number | null | undefined): string {
  if (type == null) return "—";
  return AID_TYPE[type] ?? "Not specified";
}

export type AidFamily = "cardinal" | "port" | "starboard" | "danger" | "safe" | "special" | "light" | "other";

/** What an aid marks, for its colour: IALA's families, beacons and buoys alike. */
export function aidTypeFamily(type: number | null | undefined): AidFamily {
  switch (type) {
    case 9: case 10: case 11: case 12: case 20: case 21: case 22: case 23:
      return "cardinal";
    case 13: case 15: case 24: case 26:
      return "port";
    case 14: case 16: case 25: case 27:
      return "starboard";
    case 4: case 17: case 28:
      return "danger";
    case 18: case 29:
      return "safe";
    case 19: case 30:
      return "special";
    case 5: case 6: case 7: case 8: case 31:
      return "light";
    default:
      return "other";
  }
}

const EPFD = ["Undefined", "GPS", "GLONASS", "GPS/GLONASS", "Loran-C", "Chayka", "Integrated", "Surveyed", "Galileo"];

/** The position fix device a station or aid reports. */
export function epfdLabel(epfd: number | null | undefined): string {
  if (epfd == null) return "—";
  return EPFD[epfd] ?? (epfd === 15 ? "Internal GNSS" : `Device ${epfd}`);
}

/** A station unheard this long leaves the live picture (as in the backend). */
export const STATION_TTL_MS = VESSEL_TTL_MS;

/** A batch replaces each station it names; the others stay. */
export function mergeStations(
  current: ReadonlyMap<number, Station>,
  batch: readonly Station[],
): Map<number, Station> {
  const next = new Map(current);
  for (const st of batch) next.set(st.mmsi, st);
  return next;
}

/** Drops stations unheard since `nowMs - ttlMs`; the same map when none go. */
export function pruneStations(
  current: ReadonlyMap<number, Station>,
  nowMs: number,
  ttlMs = STATION_TTL_MS,
): ReadonlyMap<number, Station> {
  let next: Map<number, Station> | null = null;
  for (const [mmsi, st] of current) {
    if (nowMs - st.last_seen_ms > ttlMs) {
      next ??= new Map(current);
      next.delete(mmsi);
    }
  }
  return next ?? current;
}

/** Stations that can be drawn (have a position), as an array by MMSI. */
export function positionedStations(stations: Iterable<Station>): Station[] {
  const out: Station[] = [];
  for (const st of stations) if (st.latitude != null && st.longitude != null) out.push(st);
  return out.sort((a, b) => a.mmsi - b.mmsi);
}

/** Messages kept for the Messages view, as in the backend's ring. */
export const AIS_MESSAGES_KEPT = 500;

/** Appends a batch (oldest first), keeping the newest `AIS_MESSAGES_KEPT`. */
export function appendMessages(
  current: readonly AisMessageView[],
  batch: readonly AisMessageView[],
): AisMessageView[] {
  const all = current.concat(batch);
  return all.length > AIS_MESSAGES_KEPT ? all.slice(all.length - AIS_MESSAGES_KEPT) : all;
}

/** One line for a message: its text, its application id, or its kind. */
export function messageSummary(
  m: Pick<AisMessageView, "dest_mmsi" | "text" | "dac" | "fi" | "payload_hex" | "details">,
): string {
  const parts: string[] = [];
  if (m.dest_mmsi != null) parts.push(`→ ${m.dest_mmsi}`);
  if (m.text != null) {
    parts.push(m.text);
  } else if (m.dac != null || m.payload_hex != null) {
    if (m.dac != null) parts.push(`DAC ${m.dac}`);
    if (m.fi != null) parts.push(`FI ${m.fi}`);
    if (m.payload_hex != null) parts.push(`${Math.floor(m.payload_hex.length / 2)} bytes`);
  } else if (typeof m.details.kind === "string") {
    parts.push(m.details.kind.replace(/_/g, " "));
  }
  return parts.join(" · ");
}
