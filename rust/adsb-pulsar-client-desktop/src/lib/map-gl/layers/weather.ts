/**
 * Weather on the MapLibre map: wind barbs at the grid points and particles
 * drifting with the wind, both at the chosen level's ISA altitude, so on a
 * tilted map the 250 hPa wind sits among the aircraft flying in it.
 *
 * The particle simulation (`wind-particles.ts`) is unchanged and geographic.
 * Leaflet faded the trails on a pixel canvas, which smeared when the map
 * moved; here each particle keeps its last few positions and they are drawn
 * as fading segments in map coordinates, so trails move with the map.
 */
import type { Layer, LayerProps } from "@deck.gl/core";
import { BitmapLayer, IconLayer, LineLayer } from "@deck.gl/layers";
import type { MapTheme } from "@/lib/colors";
import {
  fieldsAt,
  gridPoints,
  hpaToPressureAltitudeFt,
  levelLabel,
  windAtPoint,
  type WeatherLevel,
  type WeatherSnapshot,
} from "@/lib/weather";
import { windBarbSvg } from "@/lib/wind-barb";
import { formatWind } from "@/lib/wind-format";
import { lifeAlpha, PARTICLE_COLORS, PARTICLE_NEUTRAL, speedBucket, type GeoBounds, type Particles, type Spawn } from "@/lib/wind-particles";
import type { WindFieldRaster } from "@/lib/wind-field-raster";
import { screenHeading } from "../screen-heading";

type ModelMatrix = NonNullable<LayerProps["modelMatrix"]>;

const FT_TO_M = 0.3048;
export const BARB_SIZE = 32;
const BARB_COLOR: Record<MapTheme, string> = { dark: "#e2e8f0", light: "#1e293b" };

/** Height of a level: the surface on the ground, a pressure level at its ISA pressure altitude. */
export function levelAltitudeM(level: WeatherLevel): number {
  return level === "surface" ? 0 : hpaToPressureAltitudeFt(level) * FT_TO_M;
}

export interface BarbIcon {
  id: string;
  url: string;
  width: number;
  height: number;
  anchorX: number;
  anchorY: number;
}

export interface BarbDatum {
  position: [number, number, number];
  /** Where the wind blows from: the glyph is drawn north and turned by this. */
  dirDeg: number;
  icon: BarbIcon;
  tooltip: string;
}

const iconCache = new Map<string, BarbIcon>();

/** A north-pointing glyph per theme and speed to the nearest 5 kt: deck.gl packs each once. */
function barbIcon(speedKt: number, theme: MapTheme): BarbIcon {
  const rounded = Math.round(speedKt / 5) * 5;
  const id = `barb-${theme}-${rounded}`;
  let icon = iconCache.get(id);
  if (!icon) {
    const svg = windBarbSvg({ dirDeg: 0, speedKt: rounded }, BARB_COLOR[theme], BARB_SIZE);
    icon = {
      id,
      url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
      width: BARB_SIZE,
      height: BARB_SIZE,
      anchorX: BARB_SIZE / 2,
      anchorY: BARB_SIZE / 2,
    };
    iconCache.set(id, icon);
  }
  return icon;
}

const white = (text: string) => `<span style="color:#fff">${text}</span>`;

export function windBarbData(snapshot: WeatherSnapshot, level: WeatherLevel, theme: MapTheme): BarbDatum[] {
  const fields = fieldsAt(snapshot, level);
  if (!fields) return [];
  const z = levelAltitudeM(level);
  const head = `<div style="font-weight:600;color:#fff">${levelLabel(level)}</div>`;
  return gridPoints(snapshot).flatMap(({ lat, lon, index }) => {
    const wind = windAtPoint(fields, index);
    if (!wind) return [];
    const mslp = snapshot.surface.mslp_hpa[index];
    const pressure = mslp != null ? `${mslp.toFixed(1)} hPa` : "N/A";
    return [
      {
        position: [lon, lat, z] as [number, number, number],
        dirDeg: wind.dirDeg,
        icon: barbIcon(wind.speedKt, theme),
        tooltip:
          `<div style="font-size:11px">${head}<div>Wind: ${white(formatWind(wind))}</div>` +
          `<div>MSL pressure: ${white(pressure)}</div></div>`,
      },
    ];
  });
}

export function windBarbLayer(
  data: BarbDatum[],
  { camera, modelMatrix }: { camera: { bearing: number; pitch: number }; modelMatrix?: ModelMatrix },
): Layer {
  return new IconLayer<BarbDatum>({
    id: "wind-barbs",
    data,
    getPosition: (d) => d.position,
    getIcon: (d) => d.icon,
    getSize: BARB_SIZE,
    sizeUnits: "pixels",
    billboard: true,
    // deck.gl turns counter-clockwise; the barb turns into the wind as the screen shows it.
    getAngle: (d) => -screenHeading(d.dirDeg, camera.bearing, camera.pitch),
    updateTriggers: { getAngle: [camera.bearing, camera.pitch] },
    pickable: true,
    ...(modelMatrix && { modelMatrix }),
  });
}

/** Opacity a trail segment keeps per frame of age, as Leaflet's canvas fade did. */
export const TRAIL_KEEP = 0.92;
/** Shortest segment drawn, CSS pixels: shorter ones flicker as they cross pixel centres. */
export const MIN_SEGMENT_PX = 1;
const DEG = Math.PI / 180;
/** Segments kept a particle: 16 frames fade to about a third. */
export const TRAIL_LENGTH = 16;

export interface TrailBuffers {
  length: number;
  /** lng, lat, z per segment start. */
  source: Float32Array;
  target: Float32Array;
  /** r, g, b, a per segment. */
  color: Uint8Array;
}

function parseRgba(css: string): [number, number, number, number] {
  const [r, g, b, a] = (css.match(/[\d.]+/g) ?? ["0", "0", "0", "1"]).map(Number);
  return [r, g, b, a ?? 1];
}
const PARSED: Record<MapTheme, [number, number, number, number][]> = {
  dark: PARTICLE_COLORS.dark.map(parseRgba),
  light: PARTICLE_COLORS.light.map(parseRgba),
};
/** The neutral trail colour per theme, parsed. */
export const PARTICLE_NEUTRAL_RGBA: Record<MapTheme, [number, number, number, number]> = {
  dark: parseRgba(PARTICLE_NEUTRAL.dark),
  light: parseRgba(PARTICLE_NEUTRAL.light),
};

/**
 * How trails are coloured: by speed bucket, or one neutral colour when the
 * speed field under them already carries the speed (Windy's contrast).
 */
export type TrailPalette = "speed" | "neutral";

/**
 * Seeds particles at random screen pixels, unprojected (onto the level's
 * plane, by the caller's `unproject`), so they are as dense near the eye as
 * at the horizon on a tilted map. Pixels in the sky or off the grid are
 * retried a few times.
 */
export function screenSpawner(
  unproject: (x: number, y: number) => [number, number] | null,
  width: number,
  height: number,
  bounds: GeoBounds,
  tries = 8,
): Spawn {
  return (random, out) => {
    for (let t = 0; t < tries; t++) {
      const hit = unproject(random() * width, random() * height);
      if (!hit) continue;
      const [lng, lat] = hit;
      if (lat >= bounds.south && lat <= bounds.north && lng >= bounds.west && lng <= bounds.east) {
        out[0] = lat;
        out[1] = lng;
        return true;
      }
    }
    return false;
  };
}

/**
 * Each particle's last `trailLength + 1` positions, written out every frame as
 * fading segments. Each frame gets new views of exactly its segments: deck.gl
 * applies props when it next renders and skips uploading an array it already
 * holds, so arrays reused across frames could be drawn with another frame's
 * length over stale GPU data (stray lines flashing during a pan).
 */
export class WindTrails {
  private count = -1;
  private lon = new Float32Array(0);
  private lat = new Float32Array(0);
  private filled = new Uint8Array(0);
  private out: TrailBuffers | null = null;
  /** The particle set the history belongs to: a new set starts with none. */
  private owner: Particles | null = null;

  constructor(private readonly trailLength: number = TRAIL_LENGTH) {}

  private resize(count: number) {
    const n = this.trailLength + 1;
    this.count = count;
    this.lon = new Float32Array(count * n);
    this.lat = new Float32Array(count * n);
    this.filled = new Uint8Array(count);
    this.out = {
      length: 0,
      source: new Float32Array(count * this.trailLength * 3),
      target: new Float32Array(count * this.trailLength * 3),
      color: new Uint8Array(count * this.trailLength * 4),
    };
  }

  /**
   * Adds the particles' current positions and returns this frame's segments at
   * height `z` (m).
   *
   * With `degPerPx`, steps shorter than a pixel are joined until they span at
   * least `MIN_SEGMENT_PX`: in a light wind a frame moves a particle a tenth of
   * a pixel, and segments that short light a different set of pixels every
   * frame, so the particle flickers. A trail shorter than that in all is drawn
   * as one segment of that length ending at the particle.
   */
  record(
    p: Particles,
    z: number,
    theme: MapTheme,
    { palette = "speed", degPerPx }: { palette?: TrailPalette; degPerPx?: number } = {},
  ): TrailBuffers {
    if (p.count !== this.count) this.resize(p.count);
    // A new set (re-seeded after a move) shares slot numbers, not particles:
    // its reborn flags are already cleared by the step, so forget here.
    const fresh = p !== this.owner;
    this.owner = p;
    const n = this.trailLength + 1;
    const { lon, lat, filled } = this;
    const out = this.out!;
    const colors = PARSED[theme];
    const neutral = palette === "neutral" ? PARTICLE_NEUTRAL_RGBA[theme] : null;
    const minPx = degPerPx && degPerPx > 0 ? MIN_SEGMENT_PX : 0;
    let s = 0;
    const emit = (sx: number, sy: number, tx: number, ty: number, r: number, g: number, b: number, alpha: number) => {
      out.source[3 * s] = sx;
      out.source[3 * s + 1] = sy;
      out.source[3 * s + 2] = z;
      out.target[3 * s] = tx;
      out.target[3 * s + 1] = ty;
      out.target[3 * s + 2] = z;
      out.color[4 * s] = r;
      out.color[4 * s + 1] = g;
      out.color[4 * s + 2] = b;
      out.color[4 * s + 3] = Math.round(alpha * 255);
      s++;
    };
    for (let i = 0; i < p.count; i++) {
      const base = i * n;
      if (fresh || p.reborn[i]) {
        filled[i] = 1;
      } else {
        // Newest at base: shift the history back by one.
        lon.copyWithin(base + 1, base, base + n - 1);
        lat.copyWithin(base + 1, base, base + n - 1);
        if (filled[i] < n) filled[i]++;
      }
      lon[base] = p.lon[i];
      lat[base] = p.lat[i];

      const life = lifeAlpha(p.age[i], p.maxAge[i]);
      if (life <= 0 || filled[i] < 2) continue;
      const [r, g, b, a] = neutral ?? colors[speedBucket(p.speedKt[i])];
      // Pixels per degree, east and north (Mercator stretches latitude by 1/cos).
      const kx = minPx ? 1 / degPerPx! : 0;
      const ky = minPx ? 1 / (degPerPx! * Math.cos(lat[base] * DEG)) : 0;

      // Walk from the newest point back; a segment ends once it is long enough.
      let tx = lon[base];
      let ty = lat[base];
      let chunk = 0;
      let last = -1;
      for (let k = 1; k < filled[i]; k++) {
        const sx = lon[base + k];
        const sy = lat[base + k];
        const long = minPx ? Math.hypot((tx - sx) * kx, (ty - sy) * ky) >= minPx : sx !== tx || sy !== ty;
        if (!long) continue;
        emit(sx, sy, tx, ty, r, g, b, a * life * TRAIL_KEEP ** chunk);
        last = s - 1;
        tx = sx;
        ty = sy;
        chunk = k;
      }
      // The oldest steps, too short for a segment of their own.
      const ox = lon[base + filled[i] - 1];
      const oy = lat[base + filled[i] - 1];
      if (ox === tx && oy === ty) continue;
      if (last >= 0) {
        // Join them to the oldest segment.
        out.source[3 * last] = ox;
        out.source[3 * last + 1] = oy;
      } else if (minPx) {
        // The whole trail is under a pixel: draw a pixel of it, along it.
        const dx = (ox - tx) * kx;
        const dy = (oy - ty) * ky;
        const len = Math.hypot(dx, dy);
        emit(tx + ((dx / len) * minPx) / kx, ty + ((dy / len) * minPx) / ky, tx, ty, r, g, b, a * life);
      }
    }
    return {
      length: s,
      source: out.source.subarray(0, 3 * s),
      target: out.target.subarray(0, 3 * s),
      color: out.color.subarray(0, 4 * s),
    };
  }
}

/** Particles at full strength: each segment's own alpha already carries the fade. */
export const DEFAULT_WIND_PARTICLE_OPACITY = 1;

/**
 * The trails as a line layer. `opacity` scales the whole layer on top of each
 * segment's alpha, so the fade along a trail keeps its shape when dimmed.
 */
export function windParticleLayer(
  trails: TrailBuffers,
  opts: { modelMatrix?: ModelMatrix; opacity?: number } = {},
): Layer {
  return new LineLayer({
    id: "wind-particles",
    data: {
      length: trails.length,
      attributes: {
        getSourcePosition: { value: trails.source, size: 3 },
        getTargetPosition: { value: trails.target, size: 3 },
        getColor: { value: trails.color, size: 4, normalized: true },
      },
    },
    getWidth: 1.25,
    widthUnits: "pixels",
    opacity: opts.opacity ?? DEFAULT_WIND_PARTICLE_OPACITY,
    pickable: false,
    ...(opts.modelMatrix && { modelMatrix: opts.modelMatrix }),
  });
}

/** Opacity of the speed field: the base map, coastlines and tracks show through. */
export const WIND_FIELD_OPACITY = 0.55;

type RasterImage = ImageData | { width: number; height: number; data: Uint8ClampedArray };
const images = new WeakMap<WindFieldRaster, RasterImage>();

/**
 * The raster as deck.gl takes it: an `ImageData` where the browser has one.
 * One per raster: the layers are rebuilt on every camera change, and a new
 * image object would make deck.gl upload the texture again each time.
 */
function rasterImage(raster: WindFieldRaster): RasterImage {
  let image = images.get(raster);
  if (!image) {
    const { width, height, data } = raster;
    image =
      typeof ImageData !== "undefined"
        ? new ImageData(data as Uint8ClampedArray<ArrayBuffer>, width, height)
        : { width, height, data };
    images.set(raster, image);
  }
  return image;
}

/**
 * The wind speed field (`wind-field-raster.ts`), stretched over its grid at
 * the level's ISA altitude so on a tilted map it lines up with the barbs and
 * particles. The image's rows are already spaced for Mercator.
 */
export function windFieldLayer(
  raster: WindFieldRaster,
  { level, opacity = WIND_FIELD_OPACITY, modelMatrix }: { level: WeatherLevel; opacity?: number; modelMatrix?: ModelMatrix },
): Layer {
  const z = levelAltitudeM(level);
  const { south, west, north, east } = raster.bounds;
  return new BitmapLayer({
    id: "wind-field",
    image: rasterImage(raster) as unknown as ImageData,
    bounds: [
      [west, south, z],
      [west, north, z],
      [east, north, z],
      [east, south, z],
    ],
    opacity,
    pickable: false,
    ...(modelMatrix && { modelMatrix }),
  });
}
