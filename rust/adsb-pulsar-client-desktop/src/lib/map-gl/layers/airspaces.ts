/**
 * OpenAIP airspaces as faint polygons on the ground, styled by airspaceStyle.
 * Never picked: they are large and overlap, and a pick reports only the top
 * one. The hover lists every airspace above the point (`airspacesAt`).
 */
import type { Layer } from "@deck.gl/core";
import { PolygonLayer } from "@deck.gl/layers";
import { PathStyleExtension, type PathStyleExtensionProps } from "@deck.gl/extensions";
import { airspaceStyle, type Airspace } from "@/lib/airspace";
import type { MapTheme } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import type { Rgba } from "./tracks";

export interface AirspaceDatum {
  polygon: [number, number][];
  fill: Rgba;
  line: Rgba;
  width: number;
  /** Dash and gap in line widths; [0, 0] is solid. */
  dash: [number, number];
}

/** Leaflet's dashArray ("6 4"), in line widths. */
function dashOf(dashArray: string | undefined, width: number): [number, number] {
  if (!dashArray) return [0, 0];
  const [on, off] = dashArray.split(/\s+/).map(Number);
  return [on / width, off / width];
}

export function airspaceData(airspaces: readonly Airspace[], opacity: number, theme: MapTheme): AirspaceDatum[] {
  const area = (a: Airspace) => (a.bbox[2] - a.bbox[0]) * (a.bbox[3] - a.bbox[1]);
  // Largest first, so a CTR stays visible over the TMA around it.
  return [...airspaces]
    .sort((x, y) => area(y) - area(x))
    .map((a) => {
      const st = airspaceStyle(a, { opacity, theme });
      const rgb = cssToRgb(st.color);
      return {
        polygon: a.ring,
        fill: [rgb[0], rgb[1], rgb[2], Math.round(st.fillOpacity * 255)],
        line: [rgb[0], rgb[1], rgb[2], Math.round(st.opacity * 255)],
        width: st.weight,
        dash: dashOf(st.dashArray, st.weight),
      };
    });
}

const GROUND = { depthCompare: "always" as const, depthWriteEnabled: false };
const dashes = [new PathStyleExtension({ dash: true })];

export function airspaceLayer(data: AirspaceDatum[]): Layer {
  return new PolygonLayer<AirspaceDatum, PathStyleExtensionProps<AirspaceDatum>>({
    id: "airspaces",
    data,
    getPolygon: (d) => d.polygon,
    getFillColor: (d) => d.fill,
    getLineColor: (d) => d.line,
    getLineWidth: (d) => d.width,
    lineWidthUnits: "pixels",
    stroked: true,
    filled: true,
    extensions: dashes,
    getDashArray: (d) => d.dash,
    dashJustified: true,
    pickable: false,
    parameters: GROUND,
  });
}
