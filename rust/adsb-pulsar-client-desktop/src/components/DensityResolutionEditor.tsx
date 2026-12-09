"use client";

import { useLocalStorage } from "@/hooks/useLocalStorage";
import {
  DEFAULT_RESOLUTION_TABLE,
  H3_APP_ZOOM_MIN,
  H3_RES_MAX,
  H3_RES_MIN,
  formatH3EdgeLength,
  isDefaultResolutionTable,
} from "@/lib/h3-zoom-resolution";

/** "7 · 1.4 km" for every resolution, built once: the sizes never change. */
const RES_OPTIONS = Array.from({ length: H3_RES_MAX - H3_RES_MIN + 1 }, (_, i) => {
  const res = i + H3_RES_MIN;
  return { res, label: `${res} · ${formatH3EdgeLength(res)}` };
});

interface Props {
  /** H3 resolution per app zoom level, index = zoom - H3_APP_ZOOM_MIN. */
  table: readonly number[];
  /** The map's current app zoom, highlighted. */
  currentZoom?: number | null;
  onChange: (appZoom: number, res: number) => void;
  onReset: () => void;
}

/**
 * The H3 density's cell size at each zoom level, editable while the map runs.
 * Folded by default; the size shown is H3's average edge length.
 */
export function DensityResolutionEditor({ table, currentZoom, onChange, onReset }: Props) {
  const [open, setOpen] = useLocalStorage<boolean>("adsb-density-resolution-editor-open", false);
  const isDefault = isDefaultResolutionTable(table);

  return (
    <details
      open={open}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      className="mt-1 pt-1 border-t border-slate-700/50 text-[11px] text-slate-500"
    >
      <summary className="cursor-pointer select-none" title="H3 resolution used at each map zoom level">
        Cell size per zoom{!isDefault && <span className="ml-1 text-purple-400">(custom)</span>}
      </summary>
      <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5">
        {table.map((res, i) => {
          const zoom = i + H3_APP_ZOOM_MIN;
          const current = zoom === currentZoom;
          const custom = res !== DEFAULT_RESOLUTION_TABLE[i];
          return (
            <label
              key={zoom}
              aria-current={current ? "true" : undefined}
              className={`flex items-center gap-1 rounded px-1 ${current ? "bg-purple-500/20 text-slate-300" : ""}`}
            >
              <span className="w-7 tabular-nums">z{zoom}</span>
              <select
                value={res}
                onChange={(e) => onChange(zoom, Number(e.target.value))}
                aria-label={`H3 resolution at zoom ${zoom}`}
                data-custom={custom ? "true" : undefined}
                className={`flex-1 min-w-0 bg-slate-700 border rounded px-0.5 py-0 text-[11px] ${
                  custom ? "border-purple-500 text-purple-200" : "border-slate-600 text-slate-200"
                }`}
              >
                {RES_OPTIONS.map((o) => (
                  <option key={o.res} value={o.res}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          );
        })}
      </div>
      <button
        type="button"
        onClick={onReset}
        disabled={isDefault}
        className="mt-1 px-2 py-0.5 rounded bg-slate-700 text-slate-300 hover:bg-slate-600 disabled:opacity-40 disabled:cursor-default"
      >
        Reset to defaults
      </button>
    </details>
  );
}
