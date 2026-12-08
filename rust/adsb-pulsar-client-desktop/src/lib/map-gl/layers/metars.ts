/**
 * METAR stations as dots coloured by flight category (`metarMarkerStyle`),
 * faint when old. Never picked: the hover finds the nearest station, so a
 * dot takes no click from the map or hover from a track.
 */
import type { Layer } from "@deck.gl/core";
import { ScatterplotLayer } from "@deck.gl/layers";
import type { MapTheme } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import { metarMarkerStyle, type Metar } from "@/lib/metar";
import type { Rgba } from "./tracks";

export interface MetarDatum {
  position: [number, number];
  radius: number;
  fill: Rgba;
  line: Rgba;
  width: number;
}

export function metarData(metars: readonly Metar[], opacity: number, theme: MapTheme, nowMs: number): MetarDatum[] {
  return metars.map((m) => {
    const st = metarMarkerStyle(m, { opacity, theme, nowMs });
    const line = cssToRgb(st.color);
    const fill = cssToRgb(st.fillColor);
    return {
      position: [m.lng, m.lat],
      radius: st.radius,
      fill: [fill[0], fill[1], fill[2], Math.round(st.fillOpacity * 255)],
      line: [line[0], line[1], line[2], Math.round(st.opacity * 255)],
      width: st.weight,
    };
  });
}

const GROUND = { depthCompare: "always" as const, depthWriteEnabled: false };

export function metarLayer(data: MetarDatum[]): Layer {
  return new ScatterplotLayer<MetarDatum>({
    id: "metars",
    data,
    getPosition: (d) => d.position,
    getRadius: (d) => d.radius,
    radiusUnits: "pixels",
    getFillColor: (d) => d.fill,
    getLineColor: (d) => d.line,
    getLineWidth: (d) => d.width,
    lineWidthUnits: "pixels",
    stroked: true,
    billboard: true,
    pickable: false,
    parameters: GROUND,
  });
}
