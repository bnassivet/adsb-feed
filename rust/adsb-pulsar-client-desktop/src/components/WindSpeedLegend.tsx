"use client";
import type { MapTheme } from "@/lib/colors";
import { PARTICLE_COLORS, speedBucketLabel } from "@/lib/wind-particles";
import { WIND_SPEED_RAMP } from "@/lib/wind-field-raster";

const LABEL_CLASS = "text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]";
const BOX_CLASS =
  "absolute top-[21.5rem] right-2.5 z-[1000] flex flex-col items-start gap-0.5 pointer-events-none text-[10px] leading-none";

/** The field's ramp as CSS, slowest at the bottom: stops placed by speed. */
function rampGradient(): string {
  const top = WIND_SPEED_RAMP[WIND_SPEED_RAMP.length - 1].kt;
  const stops = WIND_SPEED_RAMP.map((s) => `rgb(${s.rgb.join(", ")}) ${(s.kt / top) * 100}%`);
  return `linear-gradient(to top, ${stops.join(", ")})`;
}

/** The speed field's key: one continuous bar with the ramp's stops beside it. */
function FieldLegend() {
  const labels = WIND_SPEED_RAMP.map((s, i) => (i === WIND_SPEED_RAMP.length - 1 ? `≥${s.kt}` : `${s.kt}`)).reverse();
  return (
    <div className="flex items-stretch gap-1">
      <span
        data-testid="wind-speed-gradient"
        className="w-2 h-24 rounded-sm"
        style={{ backgroundImage: rampGradient() }}
      />
      <div className="flex flex-col justify-between h-24 -my-[0.3em]">
        {labels.map((label) => (
          <span key={label} data-testid="wind-speed-label" className={LABEL_CLASS}>
            {label}
          </span>
        ))}
      </div>
    </div>
  );
}

/**
 * Colour key for the wind layer, fastest at the top like the altitude legend
 * above it. Particle buckets while only particles carry the speed; the field's
 * continuous ramp once the field does (the particles then go neutral).
 */
export function WindSpeedLegend({ theme, field = false }: { theme: MapTheme; field?: boolean }) {
  const colors = PARTICLE_COLORS[theme];
  const buckets = colors.map((_, bucket) => bucket).reverse();

  return (
    <div className={BOX_CLASS}>
      <span className={`text-[9px] text-white/70 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)] mb-0.5`}>kt</span>
      {field ? (
        <FieldLegend />
      ) : (
        buckets.map((bucket) => (
          <div key={bucket} className="flex items-center gap-1">
            <span
              data-testid="wind-speed-swatch"
              className="w-3 h-1.5 rounded-sm"
              style={{ backgroundColor: colors[bucket] }}
            />
            <span data-testid="wind-speed-label" className={LABEL_CLASS}>
              {speedBucketLabel(bucket)}
            </span>
          </div>
        ))
      )}
    </div>
  );
}
