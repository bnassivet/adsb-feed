/**
 * Positions the quarantine sweep set aside: each one's H3 cell at the density
 * layer's resolution (dashed, on the ground, so it lines up with the cell the
 * glitch used to inflate) and its dot at its altitude, with a tooltip.
 */
import type { Layer, LayerProps } from "@deck.gl/core";
import { PolygonLayer, ScatterplotLayer } from "@deck.gl/layers";
import { PathStyleExtension, type PathStyleExtensionProps } from "@deck.gl/extensions";
import { cssToRgb } from "@/lib/deck-dots";
import { rejectedTooltipHtml } from "@/lib/dot-tooltip";
import { REASON_COLORS, rejectedCell } from "@/lib/rejected-positions";
import type { RejectedPosition } from "@/lib/types";
import type { Rgba } from "./tracks";

const FT_TO_M = 0.3048;
const GROUND = { depthCompare: "always" as const, depthWriteEnabled: false };
const dashes = [new PathStyleExtension({ dash: true })];

interface RejectedCellDatum {
  polygon: [number, number][];
  fill: Rgba;
  line: Rgba;
}
interface RejectedDot {
  position: [number, number, number];
  fill: Rgba;
  tooltip: string;
}

export function rejectedLayers(rows: readonly RejectedPosition[], resolution: number, opts: { modelMatrix?: NonNullable<LayerProps["modelMatrix"]> } = {}): Layer[] {
  const cells: RejectedCellDatum[] = [];
  const dots: RejectedDot[] = [];
  for (const r of rows) {
    if (r.latitude === null || r.longitude === null) continue;
    const rgb = cssToRgb(REASON_COLORS[r.reason]);
    const cell = rejectedCell(r, resolution);
    if (cell) {
      cells.push({
        polygon: cell.boundary.map(([lat, lng]) => [lng, lat] as [number, number]),
        fill: [rgb[0], rgb[1], rgb[2], Math.round(0.12 * 255)],
        line: [rgb[0], rgb[1], rgb[2], 255],
      });
    }
    dots.push({
      position: [r.longitude, r.latitude, (r.altitude ?? 0) * FT_TO_M],
      fill: [rgb[0], rgb[1], rgb[2], Math.round(0.95 * 255)],
      tooltip: rejectedTooltipHtml(r),
    });
  }
  return [
    new PolygonLayer<RejectedCellDatum, PathStyleExtensionProps<RejectedCellDatum>>({
      id: "rejected-cells",
      data: cells,
      getPolygon: (d) => d.polygon,
      getFillColor: (d) => d.fill,
      getLineColor: (d) => d.line,
      getLineWidth: 1.5,
      lineWidthUnits: "pixels",
      extensions: dashes,
      // Leaflet's "3 3", in line widths.
      getDashArray: [2, 2],
      dashJustified: true,
      pickable: false,
      parameters: GROUND,
    }),
    new ScatterplotLayer<RejectedDot>({
      id: "rejected",
      data: dots,
      getPosition: (d) => d.position,
      getRadius: 5,
      radiusUnits: "pixels",
      getFillColor: (d) => d.fill,
      getLineColor: [0x0f, 0x17, 0x2a, 255],
      getLineWidth: 1.5,
      lineWidthUnits: "pixels",
      stroked: true,
      billboard: true,
      pickable: true,
      ...(opts.modelMatrix && { modelMatrix: opts.modelMatrix }),
    }),
  ];
}
