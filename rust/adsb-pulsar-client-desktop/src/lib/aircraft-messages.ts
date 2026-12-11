/**
 * Rows of the details panel's Messages table, one per message about the
 * selected aircraft, from two sources:
 * - the receiver: each raw SBS-1 line, recorded (`raw_messages`) or streamed
 *   (`adsb:raw-messages`), both as `RawSbsRecord`;
 * - OpenSky: each state vector, recorded (`opensky_states`) or polled
 *   (`adsb:opensky`).
 * `mergeMessages` joins recorded and live rows where they overlap.
 */
import type { OpenSkyStateRow, RawSbsRecord } from "@/lib/types";
import type { OpenSkyState } from "@/lib/opensky";
import { formatTrackTime } from "@/lib/aircraft-details";

/** The most rows the table holds; past it the oldest are dropped. */
export const MESSAGE_CAP = 5000;

export type MessageSource = "receiver" | "opensky";

export interface SbsMessageRow {
  source: MessageSource;
  /** Generated time (receiver) or position time (OpenSky), ms epoch, resolved in the dump1090 zone by the backend. */
  timeMs: number;
  /** SBS-1 transmission type 1-8; null when the line is not a parsable MSG. */
  transmissionType: number | null;
  callsign: string | null;
  altitude: number | null;
  groundSpeed: number | null;
  track: number | null;
  lat: number | null;
  lon: number | null;
  verticalRate: number | null;
  squawk: string | null;
  alert: boolean | null;
  emergency: boolean | null;
  spi: boolean | null;
  onGround: boolean | null;
  /** The line as received; for OpenSky, the state vector as JSON. */
  raw: string;
}

function num(field: string | undefined): number | null {
  if (field === undefined) return null;
  const t = field.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function text(field: string | undefined): string | null {
  const t = field?.trim();
  return t ? t : null;
}

/** SBS-1 flags: dump1090 writes -1 for true (some feeds 1), 0 for false. */
function flag(field: string | undefined): boolean | null {
  switch (field?.trim()) {
    case "0":
      return false;
    case "-1":
    case "1":
      return true;
    default:
      return null;
  }
}

/** One record as a table row. Fields a message type does not carry stay null. */
export function toMessageRow(record: RawSbsRecord): SbsMessageRow {
  // The 22 fields: MSG, type, session, aircraft, hex, flight, gen date/time,
  // logged date/time, then callsign (10) ... is-on-ground (21).
  const f = record.raw_message.split(",");
  const isMsg = f[0]?.trim() === "MSG";
  const lineType = isMsg ? num(f[1]) : null;
  return {
    source: "receiver",
    timeMs: record.timestamp_ms,
    transmissionType: record.transmission_type ?? lineType,
    callsign: isMsg ? text(f[10]) : null,
    altitude: isMsg ? num(f[11]) : null,
    groundSpeed: isMsg ? num(f[12]) : null,
    track: isMsg ? num(f[13]) : null,
    lat: isMsg ? num(f[14]) : null,
    lon: isMsg ? num(f[15]) : null,
    verticalRate: isMsg ? num(f[16]) : null,
    squawk: isMsg ? text(f[17]) : null,
    alert: isMsg ? flag(f[18]) : null,
    emergency: isMsg ? flag(f[19]) : null,
    spi: isMsg ? flag(f[20]) : null,
    onGround: isMsg ? flag(f[21]) : null,
    raw: record.raw_message,
  };
}

const trimmed = (v: string | null | undefined) => v?.trim() || null;
const orNull = <T>(v: T | null | undefined): T | null => (v === undefined ? null : v);

/** A recorded OpenSky state vector as a row, at its position time. */
export function fromOpenSkyRow(r: OpenSkyStateRow): SbsMessageRow {
  return {
    source: "opensky",
    timeMs: r.time_position_s * 1000,
    transmissionType: null,
    callsign: trimmed(r.callsign),
    altitude: r.altitude_ft,
    groundSpeed: r.ground_speed_kt,
    track: r.track_deg,
    lat: r.latitude,
    lon: r.longitude,
    verticalRate: r.vertical_rate_fpm,
    squawk: null,
    alert: null,
    emergency: null,
    spi: null,
    onGround: r.on_ground,
    raw: JSON.stringify(r),
  };
}

/** A polled OpenSky state vector as a row; null without a position time. */
export function fromOpenSkyState(s: OpenSkyState): SbsMessageRow | null {
  if (s.time_position == null) return null;
  return {
    source: "opensky",
    timeMs: s.time_position * 1000,
    transmissionType: null,
    callsign: trimmed(s.callsign),
    altitude: orNull(s.altitude_ft),
    groundSpeed: orNull(s.ground_speed_kt),
    track: orNull(s.track_deg),
    lat: orNull(s.latitude),
    lon: orNull(s.longitude),
    verticalRate: orNull(s.vertical_rate_fpm),
    squawk: trimmed(s.squawk),
    alert: null,
    emergency: null,
    spi: null,
    onGround: s.on_ground,
    raw: JSON.stringify(s),
  };
}

/** How many rows each source contributes. */
export function countBySource(rows: readonly SbsMessageRow[]): Record<MessageSource, number> {
  const counts: Record<MessageSource, number> = { receiver: 0, opensky: 0 };
  for (const r of rows) counts[r.source] += 1;
  return counts;
}

/**
 * Row identity. A receiver line: the same line at the same time. An OpenSky state:
 * its position time alone, as OpenSky repeats a frozen position across polls and a
 * stored copy is written differently from the polled one.
 */
export function messageKey(row: SbsMessageRow): string {
  return row.source === "opensky" ? `opensky|${row.timeMs}` : `receiver|${row.timeMs}|${row.raw}`;
}

/**
 * Adds `incoming` to `existing` (time-ordered, oldest first): duplicates are
 * dropped, order is kept and only the newest `cap` rows survive. Returns
 * `existing` itself when nothing is added, so a state setter can bail out.
 */
export function mergeMessages(
  existing: readonly SbsMessageRow[],
  incoming: readonly SbsMessageRow[],
  cap: number = MESSAGE_CAP,
): SbsMessageRow[] {
  if (incoming.length === 0) return existing as SbsMessageRow[];
  const seen = new Set(existing.map(messageKey));
  const fresh: SbsMessageRow[] = [];
  for (const row of incoming) {
    const key = messageKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(row);
  }
  if (fresh.length === 0) return existing as SbsMessageRow[];

  const last = existing.length > 0 ? existing[existing.length - 1].timeMs : -Infinity;
  const inOrder = fresh.every((r, i) => r.timeMs >= (i === 0 ? last : fresh[i - 1].timeMs));
  // Live lines arrive in order: append. A backfill lands under them: sort (stable).
  const merged = inOrder
    ? [...existing, ...fresh]
    : [...existing, ...fresh].sort((a, b) => a.timeMs - b.timeMs);
  return merged.length > cap ? merged.slice(merged.length - cap) : merged;
}

/** HH:MM:SS.mmm in the display zone: several messages share each second. */
export function formatMessageTime(ms: number, tzName?: string): string {
  const millis = ((ms % 1000) + 1000) % 1000;
  return `${formatTrackTime(ms, tzName)}.${String(millis).padStart(3, "0")}`;
}
