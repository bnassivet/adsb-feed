"use client";
import { altitudeScaleStops, altitudeToColor, type MapTheme } from "@/lib/colors";

/** Labels per theme. The light scale spends most of its hues below 11,000 ft, so it labels that band. */
const LABELS: Record<MapTheme, { altitude: number; text: string }[]> = {
  dark: [
    { altitude: 50000, text: "50k" },
    { altitude: 25000, text: "25k" },
    { altitude: 0, text: "0" },
  ],
  light: [
    { altitude: 40000, text: "40k" },
    { altitude: 20000, text: "20k" },
    { altitude: 10000, text: "10k" },
    { altitude: 0, text: "0" },
  ],
};

/** Sampling step of the gradient. CSS blends stops in sRGB, which between two distant hues runs through grey. */
const SAMPLE_FT = 1000;

const pct = (n: number) => `${Math.round(n * 1000) / 10}%`;

/** Vertical gradient bar showing the altitude-to-color mapping, top = highest. */
export function AltitudeLegend({ theme = "dark" }: { theme?: MapTheme }) {
  const stops = altitudeScaleStops(theme);
  const max = stops[stops.length - 1].altitude;
  const fromTop = (altitude: number) => 1 - altitude / max;

  const samples: string[] = [];
  for (let alt = max; alt > 0; alt -= SAMPLE_FT) samples.push(`${altitudeToColor(alt, theme)} ${pct(fromTop(alt))}`);
  samples.push(`${altitudeToColor(0, theme)} 100%`);

  const light = theme === "light";
  const text = light
    ? "text-slate-900 drop-shadow-[0_0_2px_rgba(255,255,255,0.95)]"
    : "text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]";

  return (
    <div className="absolute top-[12.5rem] right-2.5 z-[1000] flex items-start gap-1 pointer-events-none">
      <div
        data-testid="altitude-gradient"
        className={`w-3 h-[120px] rounded-sm border ${light ? "border-black/30" : "border-white/30"}`}
        style={{ background: `linear-gradient(to bottom, ${samples.join(", ")})` }}
      />
      <div className="relative w-6 h-[120px] text-[10px] leading-none">
        {LABELS[theme].map(l => (
          <span
            key={l.text}
            className={`absolute left-0 -translate-y-1/2 ${text}`}
            style={{ top: pct(fromTop(l.altitude)) }}
          >
            {l.text}
          </span>
        ))}
      </div>
      <span className={`text-[9px] mt-0.5 ${light ? "text-slate-700 drop-shadow-[0_0_2px_rgba(255,255,255,0.95)]" : "text-white/70 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]"}`}>
        ft
      </span>
    </div>
  );
}
