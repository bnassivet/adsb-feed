/**
 * Live aircraft as deck.gl icons, at their altitude.
 *
 * - **Facing the camera** (`billboard: true`), so tilting does not flatten
 *   them; each arrow is turned to its heading as seen on screen
 *   (`screenHeading`), which follows the map's bearing and pitch.
 * - **Two masks from one atlas**, tinted per aircraft: the arrow's fill in its
 *   altitude colour and, under it, its outline (black, white when selected),
 *   which is Leaflet's divIcon stroke. A ring marks the selection, as
 *   `.selected-ring` did.
 */
import type { Layer, LayerProps } from "@deck.gl/core";
import { IconLayer, ScatterplotLayer } from "@deck.gl/layers";
import { cachedAltitudeToColor, type MapTheme } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import { orderTracksWithSelectedLast } from "@/lib/track-ordering";
import { trackKey, type AircraftTrack } from "@/lib/types";
import type { Rgba } from "./tracks";
import { screenHeading } from "../screen-heading";

export const AIRCRAFT_LAYER_ID = "aircraft";
const FT_TO_M = 0.3048;
export const AIRCRAFT_SIZE = 24;
export const AIRCRAFT_SELECTED_SIZE = 36;
const RING_RADIUS_PX = 22;

/** The atlas cell, in pixels: icons are drawn at 4× for a crisp mask. */
const CELL = 96;

export const AIRCRAFT_ICON_MAPPING = {
  fill: { x: 0, y: 0, width: CELL, height: CELL, anchorX: CELL / 2, anchorY: CELL / 2, mask: true },
  outline: { x: CELL, y: 0, width: CELL, height: CELL, anchorX: CELL / 2, anchorY: CELL / 2, mask: true },
  /** OpenSky's aircraft: a dashed outline, coloured by altitude, so it reads as "not ours". */
  hollow: { x: 2 * CELL, y: 0, width: CELL, height: CELL, anchorX: CELL / 2, anchorY: CELL / 2, mask: true },
};

/** The aircraft arrow, nose up, in a `size` square (24 px design units). */
export function aircraftAtlasShape(size: number): [number, number][] {
  const s = size / 24;
  return [
    [12 * s, 2 * s],
    [6 * s, 20 * s],
    [12 * s, 16 * s],
    [18 * s, 20 * s],
  ];
}

/** Draws the three icons; browser only (jsdom has no canvas). */
export function drawAircraftAtlas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 3 * CELL;
  canvas.height = CELL;
  const ctx = canvas.getContext("2d")!;
  const trace = (dx: number) => {
    ctx.beginPath();
    aircraftAtlasShape(CELL).forEach(([x, y], i) => (i ? ctx.lineTo(dx + x, y) : ctx.moveTo(dx + x, y)));
    ctx.closePath();
  };
  ctx.fillStyle = "#fff";
  ctx.strokeStyle = "#fff";
  trace(0);
  ctx.fill();
  // The 1 px stroke of a 24 px icon, at 4×; slightly wider so it survives the downscale.
  ctx.lineWidth = 6;
  ctx.lineJoin = "round";
  trace(CELL);
  ctx.stroke();
  // Leaflet's hollow icon: a 2 px stroke dashed "3 2", at 4×.
  ctx.lineWidth = 8;
  ctx.setLineDash([12, 8]);
  trace(2 * CELL);
  ctx.stroke();
  return canvas;
}

export interface AircraftDatum {
  key: string;
  track: AircraftTrack;
  position: [number, number, number];
  /** True heading, degrees clockwise from north (unknown: north). */
  heading: number;
  color: Rgba;
  size: number;
  selected: boolean;
}

/** Aircraft with a position, selected ones last (on top). */
export function aircraftData(tracks: AircraftTrack[], selected: ReadonlySet<string>, theme: MapTheme): AircraftDatum[] {
  const out: AircraftDatum[] = [];
  for (const t of orderTracksWithSelectedLast(tracks, selected)) {
    if (t.latitude === null || t.longitude === null) continue;
    const key = trackKey(t);
    const isSel = selected.has(key);
    const rgb = cssToRgb(cachedAltitudeToColor(t.altitude, theme));
    out.push({
      key,
      track: t,
      position: [t.longitude, t.latitude, (t.altitude ?? 0) * FT_TO_M],
      heading: t.track ?? 0,
      color: [rgb[0], rgb[1], rgb[2], Math.round(0.9 * 255)],
      size: isSel ? AIRCRAFT_SELECTED_SIZE : AIRCRAFT_SIZE,
      selected: isSel,
    });
  }
  return out;
}

const BLACK: Rgba = [0, 0, 0, 230];
const WHITE: Rgba = [255, 255, 255, 255];
const RING: Rgba = [255, 255, 255, 204];

export function aircraftLayers(
  data: AircraftDatum[],
  atlas: HTMLCanvasElement,
  opts: { modelMatrix?: NonNullable<LayerProps["modelMatrix"]>; camera?: { bearing: number; pitch: number } } = {},
): Layer[] {
  const { bearing, pitch } = opts.camera ?? { bearing: 0, pitch: 0 };
  const common = {
    data,
    // deck.gl types iconAtlas as a URL or a Texture, but its image prop takes
    // any image source (canvas included) and uploads it once.
    iconAtlas: atlas as unknown as string,
    iconMapping: AIRCRAFT_ICON_MAPPING,
    getPosition: (d: AircraftDatum) => d.position,
    // deck.gl angles turn counter-clockwise.
    getAngle: (d: AircraftDatum) => -screenHeading(d.heading, bearing, pitch),
    getSize: (d: AircraftDatum) => d.size,
    sizeUnits: "pixels" as const,
    billboard: true,
    updateTriggers: { getAngle: [bearing, pitch] },
    ...(opts.modelMatrix && { modelMatrix: opts.modelMatrix }),
  };
  const layers: Layer[] = [
    new IconLayer<AircraftDatum>({
      ...common,
      id: `${AIRCRAFT_LAYER_ID}-outline`,
      getIcon: () => "outline",
      getColor: (d) => (d.selected ? WHITE : BLACK),
      pickable: false,
    }),
    new IconLayer<AircraftDatum>({
      ...common,
      id: AIRCRAFT_LAYER_ID,
      getIcon: () => "fill",
      getColor: (d) => d.color,
      pickable: true,
    }),
  ];
  const selected = data.filter((d) => d.selected);
  if (selected.length > 0) {
    layers.push(
      new ScatterplotLayer<AircraftDatum>({
        id: `${AIRCRAFT_LAYER_ID}-ring`,
        data: selected,
        getPosition: (d) => d.position,
        getRadius: RING_RADIUS_PX,
        radiusUnits: "pixels",
        filled: false,
        stroked: true,
        getLineColor: RING,
        lineWidthUnits: "pixels",
        getLineWidth: 2,
        billboard: true,
        pickable: false,
        ...(opts.modelMatrix && { modelMatrix: opts.modelMatrix }),
      }),
    );
  }
  return layers;
}
