/**
 * Receiver → selected aircraft: a dashed great circle in receiver magenta,
 * rising from the ground at the receiver to the aircraft's altitude, and a
 * distance/bearing/elevation chip at its midpoint. Never picked.
 */
import type { Layer, LayerProps } from "@deck.gl/core";
import { IconLayer, PathLayer, TextLayer } from "@deck.gl/layers";
import { PathStyleExtension, type PathStyleExtensionProps } from "@deck.gl/extensions";
import type { MapTheme } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import { LABEL_CHAR_WIDTH, LABEL_HEIGHT } from "@/lib/label-layout";
import { RANGE_LINE_COLOR } from "@/lib/map-colors";
import { greatCirclePoints, rangeLineLabel } from "@/lib/range-line";
import type { AircraftTrack } from "@/lib/types";
import { LABEL_ATLAS_MAPPING } from "./labels";

const FT_TO_M = 0.3048;
const WIDTH = 1.5;
/** Leaflet's "6 4", in line widths. */
export const RANGE_DASH: [number, number] = [6 / WIDTH, 4 / WIDTH];
const MAGENTA = cssToRgb(RANGE_LINE_COLOR);
const PAD_X = 4;
const BAR = 2;

export interface RangeLineDatum {
  path: [number, number, number][];
  chip: [number, number, number];
  text: string;
}

export function rangeLineData(origin: { lat: number; lng: number; alt?: number | null }, targets: readonly AircraftTrack[]): RangeLineDatum[] {
  const out: RangeLineDatum[] = [];
  for (const t of targets) {
    const text = rangeLineLabel(t, origin);
    if (text === null || t.latitude === null || t.longitude === null) continue;
    const gc = greatCirclePoints([origin.lat, origin.lng], [t.latitude, t.longitude]);
    const top = (t.altitude ?? 0) * FT_TO_M;
    const last = gc.length - 1 || 1;
    const path = gc.map(([lat, lng], i) => [lng, lat, (top * i) / last] as [number, number, number]);
    out.push({ path, chip: path[Math.floor(path.length / 2)], text });
  }
  return out;
}

const dashes = [new PathStyleExtension({ dash: true })];
const ON_TOP = { depthCompare: "always" as const, depthWriteEnabled: false };

export function rangeLineLayers(
  data: RangeLineDatum[],
  labelAtlas: HTMLCanvasElement,
  theme: MapTheme,
  opts: { modelMatrix?: NonNullable<LayerProps["modelMatrix"]> } = {},
): Layer[] {
  const dark = theme === "dark";
  const mm = opts.modelMatrix && { modelMatrix: opts.modelMatrix };
  // Monospace: the chip's width is known without measuring.
  const half = (d: RangeLineDatum) => (d.text.length * LABEL_CHAR_WIDTH) / 2 + PAD_X + BAR;
  return [
    new PathLayer<RangeLineDatum, PathStyleExtensionProps<RangeLineDatum>>({
      id: "range-lines",
      data,
      getPath: (d) => d.path,
      getColor: [MAGENTA[0], MAGENTA[1], MAGENTA[2], Math.round(0.9 * 255)],
      getWidth: WIDTH,
      widthUnits: "pixels",
      billboard: true,
      extensions: dashes,
      getDashArray: RANGE_DASH,
      dashJustified: true,
      pickable: false,
      ...mm,
    }),
    new TextLayer<RangeLineDatum>({
      id: "range-line-chips",
      data,
      getPosition: (d) => d.chip,
      getText: (d) => d.text,
      getSize: 10,
      sizeUnits: "pixels",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      getTextAnchor: "middle",
      getAlignmentBaseline: "center",
      getColor: dark ? [0xf9, 0xa8, 0xd4, 255] : [0x0f, 0x17, 0x2a, 255],
      background: true,
      getBackgroundColor: dark ? [15, 23, 42, Math.round(0.45 * 255)] : [255, 255, 255, Math.round(0.5 * 255)],
      backgroundPadding: [PAD_X + BAR, 2, PAD_X, 2],
      billboard: true,
      pickable: false,
      parameters: ON_TOP,
      ...mm,
    }),
    // The chip's magenta left edge, as on the Leaflet chip.
    new IconLayer<RangeLineDatum>({
      id: "range-line-bars",
      data,
      iconAtlas: labelAtlas as unknown as string,
      iconMapping: LABEL_ATLAS_MAPPING,
      getIcon: () => "bar",
      getPosition: (d) => d.chip,
      getPixelOffset: (d) => [-half(d) + BAR / 2, 0],
      getColor: [MAGENTA[0], MAGENTA[1], MAGENTA[2], 255],
      getSize: LABEL_HEIGHT,
      sizeUnits: "pixels",
      billboard: true,
      pickable: false,
      parameters: ON_TOP,
      ...mm,
    }),
  ];
}
