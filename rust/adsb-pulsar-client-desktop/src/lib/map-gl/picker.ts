/**
 * The map picker (agent and OpenSky "pick on the map"): a point on one click,
 * an area on two corner clicks with a rubber band between them. Pure; the
 * map's click and move listeners feed it ground positions (MapLibre's
 * `lngLat`, so a tilted map picks where the ground is under the pointer).
 */
import type { Layer } from "@deck.gl/core";
import { PolygonLayer } from "@deck.gl/layers";
import { PathStyleExtension, type PathStyleExtensionProps } from "@deck.gl/extensions";
import { cornersToBox, type MapPickResult } from "@/lib/types";

type LatLng = { lat: number; lng: number };
export type Ring = [number, number][];

export class MapPicker {
  private corner: LatLng | null = null;

  constructor(readonly mode: "point" | "area") {}

  /** A click: the result when the pick is complete, else null. */
  click(at: LatLng): MapPickResult | null {
    if (this.mode === "point") return { type: "point", lat: at.lat, lng: at.lng };
    if (!this.corner) {
      this.corner = at;
      return null;
    }
    const box = cornersToBox(this.corner.lat, this.corner.lng, at.lat, at.lng);
    this.corner = null;
    return { type: "area", ...box };
  }

  /** The rectangle from the first corner to the pointer, or null. */
  band(at: LatLng): Ring | null {
    if (!this.corner) return null;
    const { north, south, east, west } = cornersToBox(this.corner.lat, this.corner.lng, at.lat, at.lng);
    return [[west, south], [east, south], [east, north], [west, north], [west, south]];
  }
}

export const PICKER_LAYER_ID = "picker";
const AMBER = [0xf5, 0x9e, 0x0b] as const;
const dashes = [new PathStyleExtension({ dash: true })];

/** Leaflet's rubber band: amber, dashed "6 4" at weight 2, filled at 0.15. */
export function pickerLayer(ring: Ring): Layer {
  return new PolygonLayer<{ polygon: Ring }, PathStyleExtensionProps<{ polygon: Ring }>>({
    id: PICKER_LAYER_ID,
    data: [{ polygon: ring }],
    getPolygon: (d) => d.polygon,
    getFillColor: [...AMBER, Math.round(0.15 * 255)],
    getLineColor: [...AMBER, 255],
    getLineWidth: 2,
    lineWidthUnits: "pixels",
    extensions: dashes,
    getDashArray: [3, 2],
    dashJustified: true,
    pickable: false,
    parameters: { depthCompare: "always", depthWriteEnabled: false },
  });
}
