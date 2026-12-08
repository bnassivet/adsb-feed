"use client";
import { useAltitudeExaggeration } from "@/hooks/useAltitudeExaggeration";
import { MAX_EXAGGERATION } from "@/lib/map-gl/altitude";

/** Map Layers → 3D view: how much a tilted map stretches altitude. */
export function AltitudeExaggerationControl() {
  const [x, setX] = useAltitudeExaggeration();
  return (
    <div className="flex flex-col gap-1 text-[11px] text-slate-500">
      <label className="flex items-center gap-2">
        <span>Altitude</span>
        <input
          type="range"
          min={1}
          max={MAX_EXAGGERATION}
          step={1}
          value={x}
          onChange={(e) => setX(Number(e.target.value))}
          aria-label="Altitude exaggeration"
          className="flex-1 accent-sky-500"
        />
        <span className="w-8 text-right tabular-nums">×{x}</span>
      </label>
      <span className="text-[10px] text-slate-600">
        Tilt the map (right-drag or Ctrl-drag) to see aircraft at their altitude. ×1 is true scale.
      </span>
    </div>
  );
}
