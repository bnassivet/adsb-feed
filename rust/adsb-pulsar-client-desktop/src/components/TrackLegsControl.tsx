"use client";
import { useTrackLegs } from "@/hooks/useTrackLegs";
import { MIN_LEG_OPACITY, type TrackLegColor, type TrackLegStyle } from "@/lib/map-gl/track-legs";

const STYLES: { value: TrackLegStyle; label: string }[] = [
  { value: "lines", label: "Lines to ground" },
  { value: "markers", label: "Ground markers" },
];

const COLORS: { value: TrackLegColor; label: string }[] = [
  { value: "altitude", label: "By altitude" },
  { value: "shade", label: "Grey" },
];

/** Map Layers → 3D view: what ties a track in the air to the ground under it. */
export function TrackLegsControl() {
  const [legs, setLegs] = useTrackLegs();
  const pct = Math.round(legs.opacity * 100);
  return (
    <div className="flex flex-col gap-1 text-[11px] text-slate-500">
      <label className="flex items-center gap-2 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={legs.enabled}
          onChange={(e) => setLegs({ enabled: e.target.checked })}
          className="accent-sky-500"
        />
        <span>Ground legs</span>
      </label>
      <div className={`ml-5 flex flex-col gap-1 ${legs.enabled ? "" : "opacity-50"}`}>
        <label className="flex items-center gap-2">
          <span>Opacity</span>
          <input
            type="range"
            min={Math.round(MIN_LEG_OPACITY * 100)}
            max={100}
            step={5}
            value={pct}
            disabled={!legs.enabled}
            onChange={(e) => setLegs({ opacity: Number(e.target.value) / 100 })}
            aria-label="Leg opacity"
            className="flex-1 accent-sky-500"
          />
          <span className="w-8 text-right tabular-nums">{pct}%</span>
        </label>
        <div className="flex items-center gap-3">
          {STYLES.map(({ value, label }) => (
            <label key={value} className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="radio"
                name="track-leg-style"
                checked={legs.style === value}
                disabled={!legs.enabled}
                onChange={() => setLegs({ style: value })}
                className="accent-sky-500"
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
        <div className="flex items-center gap-3">
          <span>Color</span>
          {COLORS.map(({ value, label }) => (
            <label key={value} className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="radio"
                name="track-leg-color"
                checked={legs.color === value}
                disabled={!legs.enabled}
                onChange={() => setLegs({ color: value })}
                className="accent-sky-500"
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={legs.groundTrack}
            disabled={!legs.enabled}
            onChange={(e) => setLegs({ groundTrack: e.target.checked })}
            className="accent-sky-500"
          />
          <span>Ground track (link selected points)</span>
        </label>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={legs.includeOpenSky}
            disabled={!legs.enabled}
            onChange={(e) => setLegs({ includeOpenSky: e.target.checked })}
            className="accent-sky-500"
          />
          <span>Legs for OpenSky positions</span>
        </label>
      </div>
      <span className="text-[10px] text-slate-600">
        Under live aircraft and selected tracks, on a tilted map only.
      </span>
    </div>
  );
}
