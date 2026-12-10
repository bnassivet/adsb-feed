"use client";
import { CLOUD_PRODUCT_LABELS, type CloudProduct } from "@/lib/clouds";
import { DENSITY_COLOURS, DENSITY_FLOOR } from "@/lib/cloud-raster";
import { altitudeScaleStops, altitudeToColor, type MapTheme } from "@/lib/colors";
import { formatValidTime } from "@/lib/radar";

export interface CloudControlsProps {
  show: boolean;
  onToggle: () => void;
  product: CloudProduct;
  onProductChange: (product: CloudProduct) => void;
  /** The time the frame shows. */
  validTimeMs: number | null;
  /** Minute-resolution clock for the frame's age. */
  nowMs: number;
  loading: boolean;
  /** The last check failed; the frame, if any, is the previous one. */
  error: string | null;
  onReload: () => void;
  opacity: number;
  onOpacityChange: (opacity: number) => void;
  /** The map's theme: the keys show the colours the map draws. */
  theme: MapTheme;
}

const PRODUCTS: CloudProduct[] = ["mask", "top"];

/** Sampled every 1,000 ft: CSS blends stops in sRGB, which between distant hues runs through grey. */
function altitudeGradient(theme: MapTheme): { css: string; max: number } {
  const max = altitudeScaleStops(theme).at(-1)!.altitude;
  const stops: string[] = [];
  for (let ft = 0; ft <= max; ft += 1000) stops.push(`${altitudeToColor(ft, theme)} ${((ft / max) * 100).toFixed(1)}%`);
  return { css: `linear-gradient(to right, ${stops.join(", ")})`, max };
}

const TOP_LABELS = [0, 10_000, 25_000, 40_000];
const kft = (ft: number) => (ft === 0 ? "0" : `${ft / 1000}k`);

/** Cloud tops in the aircraft's altitude colours: a cloud and an aircraft of the same colour are at the same height. */
function CloudTopKey({ theme }: { theme: MapTheme }) {
  const { css, max } = altitudeGradient(theme);
  return (
    <div className="flex flex-col gap-0.5">
      <span>Cloud tops, ft (aircraft colours)</span>
      <div data-testid="cloud-top-legend" className="h-2.5 rounded-sm" style={{ backgroundImage: css }} />
      <div className="relative h-3">
        {TOP_LABELS.filter((ft) => ft <= max).map((ft) => (
          <span key={ft} className="absolute -translate-x-1/2 tabular-nums first:translate-x-0" style={{ left: `${(ft / max) * 100}%` }}>
            {kft(ft)}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Cloud cover: from a warm, low or thin cloud (the floor) to a cold, high or thick one. */
function DensityKey({ theme }: { theme: MapTheme }) {
  const { thin, dense } = DENSITY_COLOURS[theme];
  const css = `linear-gradient(to right, rgba(${thin.join(", ")}, ${DENSITY_FLOOR}), rgb(${dense.join(", ")}))`;
  return (
    <div className="flex flex-col gap-0.5">
      <div data-testid="cloud-density-legend" className="h-2.5 rounded-sm border border-slate-700" style={{ backgroundImage: css }} />
      <div className="flex justify-between">
        <span>thin, low</span>
        <span>dense, high</span>
      </div>
    </div>
  );
}

/** The Filters panel's satellite clouds section, laid out like the rain radar's. */
export function CloudControls(p: CloudControlsProps) {
  const percent = Math.round(p.opacity * 100);
  const when = p.validTimeMs != null ? formatValidTime(p.validTimeMs, p.nowMs) : null;
  return (
    <div className="flex flex-col gap-1">
      <label className="flex items-center gap-2 text-xs text-slate-400 cursor-pointer select-none">
        <input type="checkbox" checked={p.show} onChange={p.onToggle} className="accent-sky-500" />
        <span>Clouds (Meteosat)</span>
      </label>
      {p.show && (
        <div className="ml-5 flex flex-col gap-1 text-[11px] text-slate-500">
          <div role="radiogroup" aria-label="Cloud product" className="flex gap-3">
            {PRODUCTS.map((product) => (
              <label key={product} className="flex items-center gap-1 cursor-pointer select-none">
                <input
                  type="radio"
                  name="cloud-product"
                  checked={p.product === product}
                  onChange={() => p.onProductChange(product)}
                  className="accent-sky-500"
                />
                <span>{CLOUD_PRODUCT_LABELS[product]}</span>
              </label>
            ))}
          </div>
          <label className="flex items-center gap-2">
            <span>Opacity</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={percent}
              onChange={(e) => p.onOpacityChange(Number(e.target.value) / 100)}
              aria-label="Clouds opacity"
              className="flex-1 accent-sky-500"
            />
            <span className="w-8 text-right tabular-nums">{percent}%</span>
          </label>
          <div className="flex items-center justify-between gap-2">
            {p.loading ? <span>Loading…</span> : <span>{when ? `Image ${when}` : "No image"}</span>}
            {!p.loading && (
              <button type="button" onClick={p.onReload} className="text-sky-400 hover:underline">
                Refresh
              </button>
            )}
          </div>
          {p.error && (
            <p role="alert" className="text-red-400 break-words">
              {p.error}
            </p>
          )}
          {p.product === "top" ? <CloudTopKey theme={p.theme} /> : <DensityKey theme={p.theme} />}
          <span className="text-[10px] text-slate-600">
            Satellite:{" "}
            <a href="https://www.eumetsat.int" target="_blank" rel="noreferrer" className="hover:underline">
              EUMETSAT
            </a>{" "}
            (Meteosat MSG and MTG, every 10-15 min)
          </span>
        </div>
      )}
    </div>
  );
}
