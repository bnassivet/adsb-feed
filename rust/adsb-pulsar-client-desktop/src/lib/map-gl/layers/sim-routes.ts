/**
 * Planned routes of agent-generated trajectories: dashed and faint, one path
 * per leg in cycling colours, at the planned altitudes, so the route lines up
 * with the aircraft flying it on a tilted map. Each leg starts where the
 * previous one ended, as `routeLegs` does for the Leaflet map.
 */
import type { Layer, LayerProps } from "@deck.gl/core";
import { PathLayer } from "@deck.gl/layers";
import { PathStyleExtension, type PathStyleExtensionProps } from "@deck.gl/extensions";
import { cssToRgb } from "@/lib/deck-dots";
import { escapeHtml } from "@/lib/html";
import type { AgentTrajectory } from "@/lib/simulation-data";
import type { Rgba } from "./tracks";

export const SIM_LEG_COLORS = ["#38bdf8", "#a78bfa", "#fbbf24", "#34d399", "#f472b6", "#fb7185"];
const FT_TO_M = 0.3048;
const WIDTH = 1.5;
const dashes = [new PathStyleExtension({ dash: true })];

export interface SimRouteLeg {
  path: [number, number, number][];
  color: Rgba;
  tooltip: string;
}

export function simRoutePaths(trajectories: readonly AgentTrajectory[]): SimRouteLeg[] {
  const out: SimRouteLeg[] = [];
  for (const r of trajectories) {
    const legs: { legIndex: number; path: [number, number, number][] }[] = [];
    for (const w of r.waypoints) {
      const p: [number, number, number] = [w.lng, w.lat, w.alt_ft * FT_TO_M];
      const legIndex = w.leg_index ?? 0;
      const cur = legs.at(-1);
      if (!cur || cur.legIndex !== legIndex) legs.push({ legIndex, path: cur ? [cur.path.at(-1)!, p] : [p] });
      else cur.path.push(p);
    }
    const total = legs.length;
    for (const leg of legs) {
      if (leg.path.length < 2) continue;
      const rgb = cssToRgb(SIM_LEG_COLORS[leg.legIndex % SIM_LEG_COLORS.length]);
      const parts = [
        `<div style="font-weight:600;color:#38bdf8">${escapeHtml(r.callsign || r.hex_ident)}</div>`,
        `<div>Simulated route (${escapeHtml(r.category)})</div>`,
        total > 1 ? `<div>Leg ${leg.legIndex + 1} of ${total}</div>` : "",
        `<div>${r.waypoints.length} waypoints</div>`,
      ];
      out.push({ path: leg.path, color: [rgb[0], rgb[1], rgb[2], Math.round(0.45 * 255)], tooltip: parts.join("") });
    }
  }
  return out;
}

export function simRouteLayer(legs: SimRouteLeg[], opts: { modelMatrix?: NonNullable<LayerProps["modelMatrix"]> } = {}): Layer {
  return new PathLayer<SimRouteLeg, PathStyleExtensionProps<SimRouteLeg>>({
    id: "sim-routes",
    data: legs,
    getPath: (d) => d.path,
    getColor: (d) => d.color,
    getWidth: WIDTH,
    widthUnits: "pixels",
    billboard: true,
    extensions: dashes,
    // Leaflet's "4 6", in line widths.
    getDashArray: [4 / WIDTH, 6 / WIDTH],
    dashJustified: true,
    pickable: true,
    ...(opts.modelMatrix && { modelMatrix: opts.modelMatrix }),
  });
}
