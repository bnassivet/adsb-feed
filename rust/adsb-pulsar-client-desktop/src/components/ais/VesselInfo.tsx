"use client";
import { timeAgo } from "@/lib/format";
import {
  navStatusLabel,
  shipCategoryLabel,
  shipColor,
  vesselLabel,
  type Vessel,
} from "@/lib/ais";

/** The selected ship's identity, voyage and movement, over the map. */
export function VesselInfo({ vessel: v, nowMs, onClose }: { vessel: Vessel | null; nowMs: number; onClose: () => void }) {
  if (!v) return null;
  const dims =
    v.length_m != null ? `${v.length_m} × ${v.beam_m ?? "?"} m${v.draught_m != null ? `, draught ${v.draught_m.toFixed(1)} m` : ""}` : null;
  const rows: [string, string | null][] = [
    ["MMSI", `${v.mmsi}${v.class ? ` · Class ${v.class}` : ""}`],
    ["IMO", v.imo != null ? String(v.imo) : null],
    ["Call sign", v.callsign],
    ["Type", `${shipCategoryLabel(v.ship_type)}${v.ship_type != null ? ` (${v.ship_type})` : ""}`],
    ["Size", dims],
    ["Status", v.nav_status != null && v.nav_status !== 15 ? navStatusLabel(v.nav_status) : null],
    ["Destination", v.destination],
    ["ETA (UTC)", v.eta],
    ["Speed", v.sog_kn != null ? `${v.sog_kn.toFixed(1)} kn` : null],
    ["Course", v.cog_deg != null ? `${Math.round(v.cog_deg)}°` : null],
    ["Heading", v.heading_deg != null ? `${v.heading_deg}°` : null],
    ["Turn rate", v.rot_deg_min != null ? `${v.rot_deg_min.toFixed(1)}°/min` : null],
    ["Position", v.latitude != null && v.longitude != null ? `${v.latitude.toFixed(5)}, ${v.longitude.toFixed(5)}` : null],
    ["Position age", v.last_position_ms != null ? timeAgo(v.last_position_ms, nowMs) : null],
    ["Receiver", v.receiver],
    ["Messages", String(v.message_count)],
  ];
  return (
    <div
      className="w-64 rounded bg-slate-900/90 px-3 py-2 text-[11px] leading-snug text-slate-200 shadow-lg"
      data-testid="vessel-info"
    >
      <div className="flex items-center gap-2">
        <span className="h-2.5 w-2.5 rounded-full" style={{ background: shipColor(v.ship_type) }} />
        <span className="font-semibold">{vesselLabel(v)}</span>
        <button onClick={onClose} aria-label="Close ship details" className="ml-auto text-slate-500 hover:text-slate-200">
          ×
        </button>
      </div>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2">
        {rows
          .filter(([, val]) => val != null)
          .map(([k, val]) => (
            <div key={k} className="contents">
              <dt className="text-slate-400">{k}</dt>
              <dd className="tabular-nums">{val}</dd>
            </div>
          ))}
      </dl>
    </div>
  );
}
