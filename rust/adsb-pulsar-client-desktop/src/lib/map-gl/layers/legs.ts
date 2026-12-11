/**
 * Track legs on a tilted map: what ties a point in the air to the ground
 * under it, in either trajectory style (lines or dots).
 *
 * - **Where**: under each live aircraft's current position, and under every
 *   point of the selected tracks, in every set. Never under the whole 24 h
 *   history: 200k legs is clutter.
 * - **How** (`TrackLegStyle`): a 1 px vertical line to the ground, or a small
 *   flat disc on the ground (the track's shadow).
 * - **Ground track** (optional): a line on the ground linking each selected
 *   track's ground points. Not for the live heads: those are one point each
 *   of different aircraft.
 * - **Opacity** is the layer's `opacity` prop, never baked into the colours:
 *   dragging the slider rebuilds no buffer and uploads nothing.
 * - **Sources**: the receiver's dot sets (`legSetsOf`) and, as an option,
 *   OpenSky's aircraft, backfills and history flights (`openSkyLegSets`).
 */
import type { Layer, LayerProps } from "@deck.gl/core";
import { LineLayer, PathLayer, ScatterplotLayer } from "@deck.gl/layers";
import type { MapTheme } from "@/lib/colors";
import { buildDotBuffers, type DotBuffers } from "@/lib/deck-dots";
import type { DotSet } from "@/lib/deck-dot-layers";
import { OPENSKY_KEY_PREFIX, type OpenSkyMapData, type OpenSkyPoint } from "@/lib/opensky";
import { trackKey, type AircraftTrack, type AltitudeColorMode } from "@/lib/types";
import type { TrackLegColor, TrackLegStyle } from "../track-legs";
import type { Rgba } from "./tracks";
import { GROUND_PARAMETERS } from "./ground";

/** What one source hangs legs from. The arrays' identity keys the buffer caches. */
export interface LegSet {
  /** Layer id prefix, and cache slot. */
  type: string;
  colorMode: AltitudeColorMode;
  /** Tracks with a leg under every point: the selected ones. */
  curtain: AircraftTrack[];
  /** Tracks with a leg under their current (last) position only. */
  heads: AircraftTrack[];
}

/**
 * The receiver's dot sets as leg sets: the selected tracks of each, and the
 * live aircraft's heads. Memoize it: a new `curtain` array rebuilds its buffer.
 */
export function legSetsOf(sets: readonly DotSet[], selected: ReadonlySet<string>): LegSet[] {
  return sets.map(({ type, tracks, colorMode }) => ({
    type,
    colorMode,
    curtain: selected.size === 0 ? [] : tracks.filter((t) => selected.has(trackKey(t))),
    heads: type === "live" ? tracks : [],
  }));
}

/** Waypoints as a track the dot buffers can pack, under its own key. */
function waypointTrack(id: string, hex: string, points: OpenSkyPoint[]): AircraftTrack {
  const last = points.at(-1);
  return {
    hex_ident: hex, track_id: id, callsign: null, altitude: last?.altitude ?? null, ground_speed: null, track: null,
    latitude: last?.lat ?? null, longitude: last?.lng ?? null, vertical_rate: null, squawk: null, is_on_ground: null,
    timestamp: "", first_seen: 0, last_seen: 0,
    positions: points.map((p) => [p.lat, p.lng, p.altitude] as [number, number, number | null]),
  } as AircraftTrack;
}

/**
 * OpenSky's positions as one leg set: heads under every OpenSky aircraft, and
 * a curtain under the selected OpenSky flights (its live tracks, selected by
 * key or by HEX as the OpenSky layers do, its backfills and history flights).
 */
export function openSkyLegSets(data: OpenSkyMapData | null, selected: ReadonlySet<string>): LegSet[] {
  if (!data) return [];
  const heads = data.tracks.filter((t) => t.positions.length > 0);
  const curtain: AircraftTrack[] = data.tracks.filter((t) => selected.has(trackKey(t)) || selected.has(t.hex_ident));
  for (const b of data.backfills) {
    if (selected.has(b.selectKey)) curtain.push(waypointTrack(`${OPENSKY_KEY_PREFIX}backfill:${b.hex}`, b.hex, b.points));
  }
  for (const h of data.history) {
    if (selected.has(h.selectKey)) curtain.push(waypointTrack(`${OPENSKY_KEY_PREFIX}history:${h.key}`, h.hex, h.waypoints));
  }
  // A flight may come as several gap runs under one key: one id per run.
  for (const [i, r] of (data.recorded ?? []).entries()) {
    if (!selected.has(r.key)) continue;
    const points = r.dot ? r.points.filter((_, j) => r.dot![j]) : r.points;
    if (points.length > 0) curtain.push(waypointTrack(`${OPENSKY_KEY_PREFIX}recorded:${r.key}:${i}`, r.hex, points));
  }
  return heads.length > 0 || curtain.length > 0 ? [{ type: "opensky", colorMode: "plot", curtain, heads }] : [];
}

export interface LegBuildOptions {
  style: TrackLegStyle;
  /** 0–1, the whole layer's. */
  opacity: number;
  /** Also link each selected track's ground points with a line. */
  groundTrack?: boolean;
  /** Default "altitude": each point's own colour. */
  color?: TrackLegColor;
  /** The map's pitch-dependent altitude scale, as for the dots. */
  modelMatrix?: NonNullable<LayerProps["modelMatrix"]>;
}

const LINE_WIDTH_PX = 1;
const MARKER_RADIUS_PX = 3;
const GROUND_TRACK_WIDTH_PX = 1.5;

/** The "shade" colour: light grey on the dark map, dark grey on the light one (Tailwind slate 300 / 600). */
export const LEG_SHADE: Record<MapTheme, Rgba> = { dark: [203, 213, 225, 255], light: [71, 85, 105, 255] };

type DataKind = "lines" | "markers" | "path";
/** Each kind's colour accessor: a per-point attribute, or one constant. */
const COLOR_PROP: Record<DataKind, "getColor" | "getFillColor"> = { lines: "getColor", markers: "getFillColor", path: "getColor" };

type Attr = { value: Float32Array | Uint8Array; size: number; normalized?: boolean };
type DeckData = { length: number; startIndices?: Uint32Array; attributes: Record<string, Attr> };
type Cached = { key: readonly unknown[]; buf: DotBuffers };

const sameKey = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

export class LegLayerBuilder {
  private readonly selectedCache = new Map<string, Cached>();
  private readonly headsCache = new Map<string, Cached>();
  /** The ground end of each leg: a buffer's positions with z = 0. */
  private readonly grounds = new WeakMap<DotBuffers, Float32Array>();
  /** Stable `data` per buffer, kind and colour: deck.gl re-uploads only when it changes. */
  private readonly data = new WeakMap<DotBuffers, Map<string, DeckData>>();

  build(sets: readonly LegSet[], theme: MapTheme, opts: LegBuildOptions): Layer[] {
    const layers: Layer[] = [];
    const shown = new Set<string>();
    for (const { type, curtain, heads, colorMode } of sets) {
      shown.add(type);
      const sel = this.cached(this.selectedCache, type, [curtain, colorMode, theme], () =>
        buildDotBuffers(curtain, { colorMode, theme, alpha: 1, withAltitude: true, minPoints: 1 }),
      );
      if (opts.groundTrack) this.addGroundTrack(layers, `${type}-leg-ground-track`, sel, theme, opts);
      this.add(layers, `${type}-leg`, "selected", sel, theme, opts);
      if (heads.length > 0) {
        const head = this.cached(this.headsCache, type, [heads, colorMode, theme], () =>
          buildDotBuffers(heads, { colorMode, theme, alpha: 1, withAltitude: true, minPoints: 1, from: (t) => t.positions.length - 1 }),
        );
        this.add(layers, `${type}-leg`, "heads", head, theme, opts);
      }
    }
    // Drop the buffers of sets no longer shown, so their memory can go.
    for (const cache of [this.selectedCache, this.headsCache]) {
      for (const type of cache.keys()) if (!shown.has(type)) cache.delete(type);
    }
    return layers;
  }

  private add(layers: Layer[], prefix: string, what: string, buf: DotBuffers, theme: MapTheme, opts: LegBuildOptions) {
    if (buf.length === 0 || buf.size !== 3) return;
    const kind: DataKind = opts.style === "markers" ? "markers" : "lines";
    const common = {
      data: this.dataOf(kind, buf, opts.color === "shade"),
      ...this.shadeOf(kind, theme, opts),
      opacity: opts.opacity,
      // Not pickable: hovering a leg must not read as its dot's.
      pickable: false,
      ...(opts.modelMatrix && { modelMatrix: opts.modelMatrix }),
    };
    if (opts.style === "markers") {
      layers.push(
        new ScatterplotLayer({
          id: `${prefix}-marker-${what}`,
          radiusUnits: "pixels",
          getRadius: MARKER_RADIUS_PX,
          stroked: false,
          // Lying on the ground, not facing the camera: a shadow, not a dot.
          billboard: false,
          parameters: GROUND_PARAMETERS,
          ...common,
        }),
      );
    } else {
      layers.push(
        new LineLayer({
          id: `${prefix}-${what}`,
          getWidth: LINE_WIDTH_PX,
          widthUnits: "pixels",
          ...common,
        }),
      );
    }
  }

  /** Under the legs: a line through each track's ground points. */
  private addGroundTrack(layers: Layer[], id: string, buf: DotBuffers, theme: MapTheme, opts: LegBuildOptions) {
    if (buf.length === 0 || buf.size !== 3) return;
    layers.push(
      new PathLayer({
        id,
        data: this.dataOf("path", buf, opts.color === "shade"),
        ...this.shadeOf("path", theme, opts),
        _pathType: "open",
        positionFormat: "XYZ",
        getWidth: GROUND_TRACK_WIDTH_PX,
        widthUnits: "pixels",
        jointRounded: true,
        capRounded: true,
        parameters: GROUND_PARAMETERS,
        opacity: opts.opacity,
        pickable: false,
        ...(opts.modelMatrix && { modelMatrix: opts.modelMatrix }),
      }),
    );
  }

  private cached(cache: Map<string, Cached>, type: string, key: readonly unknown[], make: () => DotBuffers): DotBuffers {
    const hit = cache.get(type);
    if (hit && sameKey(hit.key, key)) return hit.buf;
    const buf = make();
    cache.set(type, { key, buf });
    return buf;
  }

  private groundOf(buf: DotBuffers): Float32Array {
    let g = this.grounds.get(buf);
    if (!g) {
      g = buf.positions.slice();
      for (let i = 2; i < g.length; i += 3) g[i] = 0;
      this.grounds.set(buf, g);
    }
    return g;
  }

  /** Shade mode: one constant colour for the whole layer. */
  private shadeOf(kind: DataKind, theme: MapTheme, opts: LegBuildOptions) {
    return opts.color === "shade" ? { [COLOR_PROP[kind]]: LEG_SHADE[theme] } : {};
  }

  /**
   * The layer's binary data. Shade mode leaves the colour attribute out, so
   * the constant accessor applies; the positions are shared, so switching
   * colour repacks nothing. A path is one per track, and `starts` is already
   * deck.gl's `startIndices`.
   */
  private dataOf(kind: DataKind, buf: DotBuffers, shade: boolean): DeckData {
    let byKind = this.data.get(buf);
    if (!byKind) this.data.set(buf, (byKind = new Map()));
    const slot = `${kind}:${shade}`;
    let d = byKind.get(slot);
    if (!d) {
      const ground = { value: this.groundOf(buf), size: 3 };
      const attributes: Record<string, Attr> =
        kind === "lines"
          ? { getSourcePosition: { value: buf.positions, size: 3 }, getTargetPosition: ground }
          : kind === "markers"
            ? { getPosition: ground }
            : { getPath: ground };
      if (!shade) attributes[COLOR_PROP[kind]] = { value: buf.colors, size: 4, normalized: true };
      d = kind === "path" ? { length: buf.tracks.length, startIndices: buf.starts, attributes } : { length: buf.length, attributes };
      byKind.set(slot, d);
    }
    return d;
  }
}
