/**
 * AIS ships: the types the backend sends and the pure rules the Live AIS tab
 * and the ships layer apply. The backend decodes NMEA (`src-tauri/src/ais.rs`)
 * and emits `adsb:ais` once a second with the vessels that changed.
 */

/** One vessel in the live picture (`VesselView` in Rust). */
export interface Vessel {
  mmsi: number;
  /** "A" (SOLAS ships) or "B" (smaller craft). */
  class: "A" | "B" | null;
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
  vessel_class: string;
  msg_type: number;
  latitude: number;
  longitude: number;
  sog_kn: number | null;
  cog_deg: number | null;
  heading_deg: number | null;
  nav_status: number | null;
  rot_deg_min: number | null;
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
