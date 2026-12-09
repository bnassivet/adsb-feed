/**
 * H3 density on the MapLibre map: `computeH3Density`'s hexagons as one
 * PolygonLayer, on the ground under the data, styled as Leaflet's GeoJSON
 * layer was. Its polygons are already computed, so no H3 layer is needed.
 */
import type { Layer } from "@deck.gl/core";
import { PolygonLayer } from "@deck.gl/layers";
import type { FeatureCollection, Polygon } from "geojson";
import { altitudeToColor, densityColor, type MapTheme } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import { buildDensityTooltip } from "@/lib/density-tooltip";
import type { DensityAltitudeRange, DensityProperties } from "@/lib/h3-density";
import type { DensityMetric, DensityTooltipMode } from "@/lib/types";
import { DEFAULT_RESOLUTION_TABLE, resolutionForZoom } from "@/lib/h3-zoom-resolution";
import { DEFAULT_DENSITY_INTENSITY } from "@/lib/density-intensity";
import { toAppZoom } from "../zoom";
import type { Rgba } from "./tracks";

/** The altitude filter, or none at the full default range. */
export function densityAltitudeRange(min: number, max: number): DensityAltitudeRange | undefined {
  return min > 0 || max < 50_000 ? { altitudeMin: min, altitudeMax: max } : undefined;
}

/**
 * The H3 resolution for a MapLibre zoom, read from the per-zoom table (the
 * user's, or the built-in rule) at the app's zoom.
 */
export function densityResolution(maplibreZoom: number, table: readonly number[] = DEFAULT_RESOLUTION_TABLE): number {
  return resolutionForZoom(table, toAppZoom(maplibreZoom));
}

/**
 * Opacity ceilings for any intensity: the cells sit over the base map and the
 * traffic, and must never hide either.
 */
export const DENSITY_MAX_FILL_ALPHA = 0.6;
export const DENSITY_MAX_LINE_ALPHA = 0.9;


const isAltitude = (m: DensityMetric) => m === "altitude" || m === "altitude_min" || m === "altitude_max";

class DensityCell {
  constructor(
    readonly polygon: number[][],
    readonly fill: Rgba,
    readonly line: Rgba,
    private readonly props: DensityProperties,
    private readonly describe: (p: DensityProperties) => string | null,
  ) {}

  /** Built when hovered: there can be thousands of cells. */
  get tooltip(): string | null {
    return this.describe(this.props);
  }
}

export function densityCells(
  fc: FeatureCollection<Polygon, DensityProperties>,
  metric: DensityMetric,
  theme: MapTheme,
  tooltipMode: DensityTooltipMode,
  receiver?: { lat: number; lng: number; alt: number | null },
  /** Multiplies fill and outline opacity, up to the ceilings above. */
  intensity: number = DEFAULT_DENSITY_INTENSITY,
): DensityCell[] {
  const k = intensity > 0 ? intensity : DEFAULT_DENSITY_INTENSITY;
  const describe = (p: DensityProperties) => buildDensityTooltip(tooltipMode, p, metric, receiver);
  return fc.features.map((f) => {
    const p = f.properties;
    let rgb: number[];
    let fillA: number;
    let lineA: number;
    if (isAltitude(metric)) {
      rgb = cssToRgb(altitudeToColor(p.value, theme));
      fillA = 0.08;
      lineA = 0.2;
    } else {
      const { color, fillOpacity } = densityColor(p.normalized, theme);
      rgb = cssToRgb(color);
      fillA = fillOpacity;
      lineA = 0.4;
    }
    const a = (x: number, max: number): Rgba => [rgb[0], rgb[1], rgb[2], Math.round(Math.min(max, x * k) * 255)];
    return new DensityCell(f.geometry.coordinates[0], a(fillA, DENSITY_MAX_FILL_ALPHA), a(lineA, DENSITY_MAX_LINE_ALPHA), p, describe);
  });
}

/** On the ground: drawn under the data without writing depth, so nothing above it is hidden. */
const GROUND = { depthCompare: "always" as const, depthWriteEnabled: false };

export function densityLayer(cells: DensityCell[]): Layer {
  return new PolygonLayer<DensityCell>({
    id: "density",
    data: cells,
    getPolygon: (d) => d.polygon,
    getFillColor: (d) => d.fill,
    getLineColor: (d) => d.line,
    getLineWidth: 1,
    lineWidthUnits: "pixels",
    stroked: true,
    filled: true,
    pickable: true,
    parameters: GROUND,
  });
}
