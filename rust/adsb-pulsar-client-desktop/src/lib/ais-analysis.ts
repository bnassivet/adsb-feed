/**
 * Analysis AIS: recorded position rows grouped into one track per vessel,
 * joined with what is recorded about each vessel.
 */
import type { AisPositionRow, AisVesselRow } from "./ais";

export interface AisTrack {
  mmsi: number;
  /** The last class a row gave ("A", "B", "SAR"), else the vessel's, else "?". */
  vesselClass: string;
  name: string | null;
  callsign: string | null;
  shipType: number | null;
  destination: string | null;
  /** [lon, lat], oldest first: deck.gl's order. */
  path: [number, number][];
  times: number[];
  firstMs: number;
  lastMs: number;
  /** Max speed over ground seen, knots. */
  maxSogKn: number | null;
}

/** Groups rows by MMSI, each track oldest first, tracks by MMSI. */
export function groupAisTracks(
  rows: readonly AisPositionRow[],
  vessels: readonly AisVesselRow[] = [],
): AisTrack[] {
  const info = new Map(vessels.map((v) => [v.mmsi, v]));
  const byMmsi = new Map<number, AisPositionRow[]>();
  for (const r of rows) {
    const list = byMmsi.get(r.mmsi);
    if (list) list.push(r);
    else byMmsi.set(r.mmsi, [r]);
  }
  const tracks: AisTrack[] = [];
  for (const [mmsi, list] of byMmsi) {
    list.sort((a, b) => a.timestamp_ms - b.timestamp_ms);
    const v = info.get(mmsi);
    let maxSog: number | null = null;
    for (const r of list) if (r.sog_kn != null) maxSog = Math.max(maxSog ?? 0, r.sog_kn);
    // A long-range report (type 27) has no class: the last KNOWN one, not the
    // last row's, or one such row would wipe it.
    let cls: string | null = null;
    for (let i = list.length - 1; i >= 0 && cls == null; i--) cls = list[i].vessel_class;
    tracks.push({
      mmsi,
      vesselClass: cls ?? v?.vessel_class ?? "?",
      name: v?.name ?? null,
      callsign: v?.callsign ?? null,
      shipType: v?.ship_type ?? null,
      destination: v?.destination ?? null,
      path: list.map((r) => [r.longitude, r.latitude]),
      times: list.map((r) => r.timestamp_ms),
      firstMs: list[0].timestamp_ms,
      lastMs: list[list.length - 1].timestamp_ms,
      maxSogKn: maxSog,
    });
  }
  return tracks.sort((a, b) => a.mmsi - b.mmsi);
}

/** Adds loaded tracks to those already shown: a vessel loaded again is replaced. */
export function addAisTracks(current: readonly AisTrack[], loaded: readonly AisTrack[]): AisTrack[] {
  const byMmsi = new Map(current.map((t) => [t.mmsi, t]));
  for (const t of loaded) byMmsi.set(t.mmsi, t);
  return [...byMmsi.values()].sort((a, b) => a.mmsi - b.mmsi);
}

/** Keeps the tracks matching a name, call sign or MMSI fragment (case-insensitive). */
export function filterAisTracks(tracks: readonly AisTrack[], query: string): AisTrack[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...tracks];
  return tracks.filter(
    (t) =>
      String(t.mmsi).includes(q) ||
      (t.name ?? "").toLowerCase().includes(q) ||
      (t.callsign ?? "").toLowerCase().includes(q),
  );
}
