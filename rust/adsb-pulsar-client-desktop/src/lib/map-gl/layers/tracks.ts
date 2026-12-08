/**
 * Tracks drawn as lines (trajectory style "line"), at altitude: one deck.gl
 * PathLayer per kind, styled as Leaflet's polylines were.
 *
 * Split in two so the caller can memoize the costly half: `trackPaths` packs
 * the geometry (keyed on the tracks, the selection and the theme), and
 * `trackPathLayer` wraps it in a layer, which is cheap to recreate when only
 * the pitch scale changes.
 */
import type { Layer, LayerProps } from "@deck.gl/core";
import { PathLayer } from "@deck.gl/layers";
import { PathStyleExtension } from "@deck.gl/extensions";
import { cachedAltitudeToColor, type MapTheme } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import type { DotSetType } from "@/lib/dot-tooltip";
import { orderTracksWithSelectedLast } from "@/lib/track-ordering";
import { isColumnar, trackKey, type AircraftTrack } from "@/lib/types";

export const TRACK_LAYER_PREFIX = "tracks-";
const FT_TO_M = 0.3048;

export type Rgba = [number, number, number, number];

export interface TrackPath {
  key: string;
  kind: DotSetType;
  track: AircraftTrack;
  /** Flat lng, lat, altitude m. */
  path: Float64Array;
  color: Rgba;
  /** Pixels. */
  width: number;
  /** Dash and gap, in line widths; [0, 0] is solid. */
  dash: [number, number];
}

const DB_HISTORY_RGB = cssToRgb("#06b6d4");
const IMPORTED_RGB = cssToRgb("#818cf8");
const SOLID: [number, number] = [0, 0];
/** Leaflet's "6 4" at the 2 px weight. */
const IMPORTED_DASH: [number, number] = [3, 2];

const rgba = (rgb: readonly number[], alpha: number): Rgba => [rgb[0], rgb[1], rgb[2], Math.round(alpha * 255)];

function style(kind: DotSetType, t: AircraftTrack, selected: boolean, theme: MapTheme): Pick<TrackPath, "color" | "width" | "dash"> {
  const own = () => cssToRgb(cachedAltitudeToColor(t.altitude, theme));
  switch (kind) {
    case "history":
      return { color: rgba(own(), selected ? 0.7 : 0.25), width: selected ? 3 : 1, dash: SOLID };
    case "dbHistory":
      return { color: rgba(DB_HISTORY_RGB, selected ? 0.8 : 0.5), width: selected ? 3 : 2, dash: SOLID };
    case "imported":
      return { color: rgba(IMPORTED_RGB, selected ? 0.8 : 0.5), width: selected ? 3 : 2, dash: selected ? SOLID : IMPORTED_DASH };
    case "live":
      return { color: rgba(own(), selected ? 0.9 : 0.6), width: selected ? 4 : 2, dash: SOLID };
  }
}

function packPath(t: AircraftTrack): Float64Array {
  const p = t.positions;
  const n = p.length;
  const out = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const [lat, lng, alt] = isColumnar(p) ? [p.lat[i], p.lng[i], p.alt[i]] : p[i];
    out[3 * i] = lng;
    out[3 * i + 1] = lat;
    out[3 * i + 2] = alt == null || Number.isNaN(alt) ? 0 : alt * FT_TO_M;
  }
  return out;
}

/** The drawable tracks of one kind (two positions or more), styled. */
export function trackPaths(kind: DotSetType, tracks: AircraftTrack[], selected: ReadonlySet<string>, theme: MapTheme): TrackPath[] {
  // Selected on top, as Leaflet drew them, for history and live.
  const ordered = kind === "history" || kind === "live" ? orderTracksWithSelectedLast(tracks, selected) : tracks;
  const out: TrackPath[] = [];
  for (const t of ordered) {
    if (t.positions.length < 2) continue;
    const key = trackKey(t);
    out.push({ key, kind, track: t, path: packPath(t), ...style(kind, t, selected.has(key), theme) });
  }
  return out;
}

const dashes = [new PathStyleExtension({ dash: true })];

export function trackPathLayer(
  kind: DotSetType,
  paths: TrackPath[],
  opts: { modelMatrix?: NonNullable<LayerProps["modelMatrix"]> } = {},
): Layer {
  const dashed = kind === "imported";
  return new PathLayer<TrackPath>({
    id: `${TRACK_LAYER_PREFIX}${kind}`,
    data: paths,
    positionFormat: "XYZ",
    getPath: (d) => d.path as unknown as number[],
    getColor: (d) => d.color,
    getWidth: (d) => d.width,
    widthUnits: "pixels",
    // Extruded facing the camera: flat on the ground, a tilted map would thin it.
    billboard: true,
    capRounded: true,
    jointRounded: true,
    pickable: true,
    extensions: dashed ? dashes : [],
    ...(dashed && { getDashArray: (d: TrackPath) => d.dash, dashJustified: true }),
    ...(opts.modelMatrix && { modelMatrix: opts.modelMatrix }),
  });
}
