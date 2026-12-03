/** Format a last_seen timestamp as a human-readable "time ago" string. */
export function timeAgo(lastSeen: number, now: number = Date.now()): string {
  // Clamped: a shared clock that ticks once a second can be just behind a fresh message.
  const seconds = Math.max(0, Math.floor((now - lastSeen) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  const remainMin = minutes % 60;
  return `${hours}h ${remainMin}m ago`;
}

/**
 * Format a timestamp delta as a long-form relative string using months, days, hours.
 * Cascades from months → days → hours → minutes → seconds, showing up to two significant units.
 */
export function timeAgoLong(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  const totalMinutes = Math.floor(totalSeconds / 60);
  const totalHours = Math.floor(totalMinutes / 60);
  const totalDays = Math.floor(totalHours / 24);
  const months = Math.floor(totalDays / 30);

  if (months > 0) {
    const remainDays = totalDays - months * 30;
    return remainDays > 0 ? `${months}mo ${remainDays}d ago` : `${months}mo ago`;
  }
  if (totalDays > 0) {
    const remainHours = totalHours - totalDays * 24;
    return remainHours > 0 ? `${totalDays}d ${remainHours}h ago` : `${totalDays}d ago`;
  }
  if (totalHours > 0) {
    const remainMin = totalMinutes - totalHours * 60;
    return `${totalHours}h ${remainMin}m ago`;
  }
  if (totalMinutes > 0) return `${totalMinutes}m ago`;
  return `${totalSeconds}s ago`;
}

/** A span of time, two units at most: "42s", "5m 09s", "3h 07m". */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => n.toString().padStart(2, "0");
  if (h > 0) return `${h}h ${pad(m)}m`;
  if (m > 0) return `${m}m ${pad(s)}s`;
  return `${s}s`;
}

/**
 * Format an epoch ms as a compact local datetime string for event display.
 * Example: "2026-02-23 15:30"
 */
export function formatEventTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Format a byte count as a human-readable string (B, KB, MB). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

/**
 * Format epoch ms as a human-readable datetime string in the requested timezone.
 *
 * tzMode:
 *   "local"  — machine's local timezone
 *   "utc"    — UTC
 *   "source" — IANA name from sourceTzName; if absent or "Local", falls back to local
 *
 * When an explicit timezone is provided, uses en-GB locale (24-hour clock, unambiguous).
 * When falling back to local time, uses the platform default locale.
 */
export function formatWithTz(
  ms: number,
  tzMode: "local" | "utc" | "source",
  sourceTzName?: string,
): string {
  let timeZone: string | undefined;
  if (tzMode === "utc") {
    timeZone = "UTC";
  } else if (tzMode === "source" && sourceTzName && sourceTzName !== "Local") {
    timeZone = sourceTzName;
  }
  if (timeZone) {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  }
  return new Date(ms).toLocaleString();
}

/** Wall-clock fields of `ms` in `zone` (machine local when undefined). */
function zonedFields(ms: number, zone?: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const part = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: part("year"), mo: part("month"), d: part("day"), h: part("hour"), mi: part("minute"), s: part("second") };
}

/**
 * `ms` as a `datetime-local` value ("YYYY-MM-DDTHH:MM") on the clock of `zone`;
 * machine local when `zone` is undefined, as the field itself would be.
 */
export function toZonedInput(ms: number, zone?: string): string {
  const f = zonedFields(ms, zone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${f.y}-${pad(f.mo)}-${pad(f.d)}T${pad(f.h)}:${pad(f.mi)}`;
}

/**
 * A `datetime-local` value read on the clock of `zone` (machine local when
 * undefined), as epoch ms; null for an empty or partial value. Twice round the
 * zone's offset, so a value next to a clock change lands on the right side.
 */
export function fromZonedInput(value: string, zone?: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const offset = (t: number) => {
    const f = zonedFields(t, zone);
    return Date.UTC(f.y, f.mo - 1, f.d, f.h, f.mi, f.s) - Math.floor(t / 1000) * 1000;
  };
  const guess = wall - offset(wall);
  return wall - offset(guess);
}
