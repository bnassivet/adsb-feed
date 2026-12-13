"use client";
import type { TrackIntensity } from "@/lib/track-intensity";

export interface TrackIntensityControlsProps {
  value: TrackIntensity;
  /** Called with the one field that changed. */
  onChange: (change: Partial<TrackIntensity>) => void;
}

const ROWS: { key: keyof TrackIntensity; label: string; title: string }[] = [
  { key: "selected", label: "Selected", title: "The selected tracks, when Focus is not running" },
  { key: "unselected", label: "Not selected", title: "The rest of the traffic while something is selected (Focus not running)" },
  { key: "focused", label: "On focus", title: "The focused aircraft and those added to the focus" },
  { key: "unfocused", label: "Out of focus", title: "The rest of the traffic while Focus runs (history fades further)" },
];

/**
 * Display Layers → Track intensity: how strongly the tracks of interest and the
 * rest are drawn, for the current mode. Fade only: 100% is the unfaded look.
 * The fold around it (Filters) carries the title.
 */
export function TrackIntensityControls({ value, onChange }: TrackIntensityControlsProps) {
  return (
    <div className="flex flex-col gap-0.5" title="Contrast between the tracks of interest and the rest; kept per mode">
      {ROWS.map(({ key, label, title }) => {
        const pct = Math.round(value[key] * 100);
        return (
          <label key={key} className="flex items-center gap-2 text-[11px] text-slate-500" title={title}>
            <span className="w-20 shrink-0">{label}</span>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={pct}
              onChange={(e) => onChange({ [key]: Number(e.target.value) / 100 })}
              aria-label={`${label} tracks intensity`}
              className="flex-1 min-w-0 accent-cyan-500"
            />
            <span className="w-9 text-right tabular-nums">{pct}%</span>
          </label>
        );
      })}
    </div>
  );
}
