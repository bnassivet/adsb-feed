import { describe, it, expect } from "vitest";
import type { PolygonLayer } from "@deck.gl/layers";
import { DENSITY_MAX_FILL_ALPHA, DENSITY_MAX_LINE_ALPHA, densityAltitudeRange, densityCells, densityLayer, densityResolution } from "../density";
import { computeH3Density } from "@/lib/h3-density";
import { altitudeToColor, densityColor } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import { buildDensityTooltip } from "@/lib/density-tooltip";
import { zoomToH3Resolution } from "@/lib/types";
import { DEFAULT_RESOLUTION_TABLE, withResolution } from "@/lib/h3-zoom-resolution";
import { track } from "./fixtures";

const tracks = [
  track("A", [[47, -1.5, 10_000], [47.001, -1.5, 11_000], [47.3, -1.2, 30_000]]),
  track("B", [[47, -1.5, 5_000]]),
];

describe("densityAltitudeRange", () => {
  it("filters only when narrower than the full 0-50,000 ft", () => {
    expect(densityAltitudeRange(0, 50_000)).toBeUndefined();
    expect(densityAltitudeRange(1_000, 50_000)).toEqual({ altitudeMin: 1_000, altitudeMax: 50_000 });
  });
});

describe("densityResolution", () => {
  it("uses the app's (Leaflet) zoom, rounded, as on the Leaflet map", () => {
    expect(densityResolution(6.6)).toBe(zoomToH3Resolution(8));
  });

  it("reads a user's table, keyed by app zoom", () => {
    const table = withResolution(DEFAULT_RESOLUTION_TABLE, 8, 11);
    expect(densityResolution(6.6, table)).toBe(11);
    expect(densityResolution(5.6, table)).toBe(zoomToH3Resolution(7));
  });
});

describe("densityCells", () => {
  const fc = computeH3Density(tracks, "positions", 7);

  it("one polygon per hexagon, lng/lat, coloured by the normalised count", () => {
    const cells = densityCells(fc, "positions", "dark", "compact");
    expect(cells.length).toBe(fc.features.length);
    const f = fc.features[0];
    expect(cells[0].polygon).toEqual(f.geometry.coordinates[0]);
    const { color, fillOpacity } = densityColor(f.properties.normalized, "dark");
    const rgb = cssToRgb(color);
    expect(cells[0].fill).toEqual([...rgb, Math.round(fillOpacity * 255)]);
    expect(cells[0].line).toEqual([...rgb, Math.round(0.4 * 255)]);
  });

  it("colours altitude metrics by the altitude scale, faintly", () => {
    const alt = computeH3Density(tracks, "altitude", 7);
    const [c] = densityCells(alt, "altitude", "light", "compact");
    const rgb = cssToRgb(altitudeToColor(alt.features[0].properties.value, "light"));
    expect(c.fill).toEqual([...rgb, Math.round(0.08 * 255)]);
    expect(c.line).toEqual([...rgb, Math.round(0.2 * 255)]);
  });

  it("builds the tooltip on demand, the same as Leaflet's", () => {
    const receiver = { lat: 47, lng: -1.5, alt: null };
    const [c] = densityCells(fc, "positions", "dark", "extended", receiver);
    expect(c.tooltip).toBe(buildDensityTooltip("extended", fc.features[0].properties, "positions", receiver));
    expect(densityCells(fc, "positions", "dark", "off")[0].tooltip).toBeNull();
  });
});

describe("densityCells intensity", () => {
  const fc = computeH3Density(tracks, "positions", 7);
  const alpha = (c: { fill: number[]; line: number[] }) => [c.fill[3], c.line[3]];

  it("defaults to the unscaled look", () => {
    expect(densityCells(fc, "positions", "dark", "off", undefined, 1).map(alpha))
      .toEqual(densityCells(fc, "positions", "dark", "off").map(alpha));
  });

  it("scales fill and outline opacity, colour unchanged", () => {
    const alt = computeH3Density(tracks, "altitude", 7);
    const [base] = densityCells(alt, "altitude", "light", "off");
    const [strong] = densityCells(alt, "altitude", "light", "off", undefined, 2);
    expect(strong.fill.slice(0, 3)).toEqual(base.fill.slice(0, 3));
    expect(strong.fill[3]).toBe(Math.round(0.16 * 255));
    expect(strong.line[3]).toBe(Math.round(0.4 * 255));
    const [faint] = densityCells(alt, "altitude", "light", "off", undefined, 0.5);
    expect(faint.fill[3]).toBe(Math.round(0.04 * 255));
  });

  it("stays transparent at any intensity", () => {
    for (const c of densityCells(fc, "positions", "light", "off", undefined, 100)) {
      expect(c.fill[3]).toBeLessThanOrEqual(Math.round(DENSITY_MAX_FILL_ALPHA * 255));
      expect(c.line[3]).toBeLessThanOrEqual(Math.round(DENSITY_MAX_LINE_ALPHA * 255));
    }
    expect(DENSITY_MAX_FILL_ALPHA).toBeLessThanOrEqual(0.6);
  });

  it("treats a non-positive or invalid intensity as the default", () => {
    const base = densityCells(fc, "positions", "dark", "off").map(alpha);
    expect(densityCells(fc, "positions", "dark", "off", undefined, NaN).map(alpha)).toEqual(base);
    expect(densityCells(fc, "positions", "dark", "off", undefined, -1).map(alpha)).toEqual(base);
  });
});

describe("densityLayer", () => {
  it("lies on the ground under the data: no depth test, pickable for its tooltip", () => {
    const layer = densityLayer(densityCells(computeH3Density(tracks, "positions", 7), "positions", "dark", "compact")) as PolygonLayer;
    expect(layer.id).toBe("density");
    expect(layer.props.pickable).toBe(true);
    expect(layer.props.lineWidthUnits).toBe("pixels");
    expect((layer.props.parameters as { depthCompare?: string }).depthCompare).toBe("always");
  });
});
