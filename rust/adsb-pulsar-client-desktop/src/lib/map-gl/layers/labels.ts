/**
 * Track labels on the MapLibre map, drawn by deck.gl in the map's own frame.
 *
 * - **Layout is Leaflet's** (`layoutLabels`, pure, in pixels). Aircraft are
 *   projected with the deck.gl camera at their drawn (scaled) altitude, and
 *   each label's preferred side uses the heading as seen on screen.
 * - **Anchored on the aircraft, shifted in pixels**: the chip (TextLayer with
 *   a background), its altitude-coloured left bar and, on the outer ring, the
 *   leader line all hang from the aircraft's position by the slot's pixel
 *   offset. While the camera moves they follow their aircraft exactly; the
 *   slots are recomputed on each feed update and when the move ends, as on
 *   Leaflet.
 * - **On top**: no depth test, never picked.
 */
import type { Layer, LayerProps } from "@deck.gl/core";
import { IconLayer, TextLayer } from "@deck.gl/layers";
import { cachedAltitudeToColor, readableOn, type MapTheme } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import { formatTrackLabel, layoutLabels, LABEL_HEIGHT, LABEL_PADDING_X, type LabelItem, type LabelPlacement } from "@/lib/label-layout";
import { trackKey, type AircraftTrack } from "@/lib/types";
import { screenHeading } from "../screen-heading";
import { projector, type Camera } from "../viewport";
import { AIRCRAFT_SELECTED_SIZE, AIRCRAFT_SIZE } from "./aircraft";
import type { Rgba } from "./tracks";

export const LABEL_LAYER_PREFIX = "labels-";
const FT_TO_M = 0.3048;
const BAR_WIDTH = 2;
/** Matches `.leaflet` labels: the dark chip is slate-900. */
const DARK_CHIP_BG = "#0f172a";
const LIGHT_TEXT: Rgba = [0x0f, 0x17, 0x2a, 255];
const DARK_BG: Rgba = [15, 23, 42, Math.round(0.78 * 255)];
const LIGHT_BG: Rgba = [255, 255, 255, Math.round(0.88 * 255)];
const LEADER_ALPHA = Math.round(0.7 * 255);

/** Leader sprites exist for every whole length up to this, in pixels. */
const MAX_LEADER = 96;
/** A leader sprite is 3 px tall with its 1 px line in the middle row. */
const LEADER_SPRITE_H = 3;
const LEADER_ROWS_TOP = LABEL_HEIGHT + 2;

type Mapping = { x: number; y: number; width: number; height: number; anchorX: number; anchorY: number; mask: boolean };

export const LABEL_ATLAS_MAPPING: Record<string, Mapping> = (() => {
  const m: Record<string, Mapping> = {
    bar: { x: 0, y: 0, width: BAR_WIDTH, height: LABEL_HEIGHT, anchorX: BAR_WIDTH / 2, anchorY: LABEL_HEIGHT / 2, mask: true },
  };
  for (let len = 1; len <= MAX_LEADER; len++) {
    m[`leader-${len}`] = {
      x: 0,
      y: LEADER_ROWS_TOP + (len - 1) * (LEADER_SPRITE_H + 1),
      width: len,
      height: LEADER_SPRITE_H,
      anchorX: len / 2,
      anchorY: LEADER_SPRITE_H / 2,
      mask: true,
    };
  }
  return m;
})();

/** Draws the bar and the leader sprites; browser only (jsdom has no canvas). */
export function drawLabelAtlas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = MAX_LEADER;
  canvas.height = LEADER_ROWS_TOP + MAX_LEADER * (LEADER_SPRITE_H + 1);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, BAR_WIDTH, LABEL_HEIGHT);
  for (let len = 1; len <= MAX_LEADER; len++) {
    const { y } = LABEL_ATLAS_MAPPING[`leader-${len}`];
    ctx.fillRect(0, y + 1, len, 1);
  }
  return canvas;
}

/** The layout's input: each located aircraft, projected at its drawn altitude. */
export function labelItems(tracks: AircraftTrack[], selected: ReadonlySet<string>, camera: Camera, altitudeFactor: number): LabelItem[] {
  const project = projector(camera);
  const items: LabelItem[] = [];
  for (const t of tracks) {
    if (t.latitude === null || t.longitude === null) continue;
    const key = trackKey(t);
    const [x, y] = project(t.longitude, t.latitude, (t.altitude ?? 0) * FT_TO_M * altitudeFactor);
    items.push({
      key,
      x,
      y,
      heading: t.track === null ? null : screenHeading(t.track, camera.bearing, camera.pitch),
      text: formatTrackLabel(t),
      selected: selected.has(key),
      priority: t.last_seen,
    });
  }
  return items;
}

export interface LeaderSprite {
  /** Midpoint, pixels from the aircraft. */
  offset: [number, number];
  /** deck.gl degrees, counter-clockwise. */
  angle: number;
  length: number;
}

/** The leader from the icon's edge to the chip's nearest point, or null on the inner ring. */
export function leaderSprite(p: LabelPlacement, selected: boolean): LeaderSprite | null {
  if (!p.leader) return null;
  const half = (selected ? AIRCRAFT_SELECTED_SIZE : AIRCRAFT_SIZE) / 2;
  const m = Math.max(Math.abs(p.lx), Math.abs(p.ly)) || 1;
  const x1 = (p.lx * half) / m;
  const y1 = (p.ly * half) / m;
  const length = Math.round(Math.hypot(p.lx - x1, p.ly - y1));
  if (length < 1) return null;
  return {
    offset: [(x1 + p.lx) / 2, (y1 + p.ly) / 2],
    // Screen y grows down; deck.gl turns counter-clockwise.
    angle: (-Math.atan2(p.ly - y1, p.lx - x1) * 180) / Math.PI,
    length: Math.min(MAX_LEADER, length),
  };
}

export interface LabelDatum {
  key: string;
  /** The aircraft: lng, lat, altitude m (the model matrix scales it). */
  position: [number, number, number];
  text: string;
  selected: boolean;
  placement: LabelPlacement;
  textOffset: [number, number];
  barOffset: [number, number];
  leader: LeaderSprite | null;
  textColor: Rgba;
  background: Rgba;
  /** The altitude colour: bar and leader. */
  color: Rgba;
}

/** Lays labels out, remembering each aircraft's slot from the previous layout. */
export class LabelLayouter {
  private previous = new Map<string, LabelPlacement | null>();

  layout(tracks: AircraftTrack[], selected: ReadonlySet<string>, camera: Camera, altitudeFactor: number, theme: MapTheme): LabelDatum[] {
    const items = labelItems(tracks, selected, camera, altitudeFactor);
    const placed = layoutLabels(items, { width: camera.width, height: camera.height }, this.previous);
    this.previous = placed;
    const byKey = new Map<string, AircraftTrack>();
    for (const t of tracks) byKey.set(trackKey(t), t);
    const out: LabelDatum[] = [];
    for (const item of items) {
      const p = placed.get(item.key);
      if (!p) continue;
      const t = byKey.get(item.key)!;
      const css = cachedAltitudeToColor(t.altitude, theme);
      const rgb = cssToRgb(css);
      const dark = theme === "dark";
      const text = dark ? cssToRgb(readableOn(css, DARK_CHIP_BG, 4.5)) : null;
      out.push({
        key: item.key,
        position: [t.longitude!, t.latitude!, (t.altitude ?? 0) * FT_TO_M],
        text: item.text,
        selected: item.selected,
        placement: p,
        textOffset: [p.dx + BAR_WIDTH + LABEL_PADDING_X, p.dy + LABEL_HEIGHT / 2],
        barOffset: [p.dx + BAR_WIDTH / 2, p.dy + LABEL_HEIGHT / 2],
        leader: leaderSprite(p, item.selected),
        textColor: text ? [text[0], text[1], text[2], 255] : LIGHT_TEXT,
        background: dark ? DARK_BG : LIGHT_BG,
        color: [rgb[0], rgb[1], rgb[2], 255],
      });
    }
    return out;
  }
}

/** Drawn over everything: the layout already keeps labels clear of each other and of icons. */
const ON_TOP = { depthCompare: "always" as const, depthWriteEnabled: false };
const FONT = "ui-monospace, SFMono-Regular, Menlo, monospace";

export function labelLayers(
  data: LabelDatum[],
  atlas: HTMLCanvasElement,
  opts: { modelMatrix?: NonNullable<LayerProps["modelMatrix"]> } = {},
): Layer[] {
  const common = {
    getPosition: (d: LabelDatum) => d.position,
    pickable: false,
    billboard: true,
    parameters: ON_TOP,
    ...(opts.modelMatrix && { modelMatrix: opts.modelMatrix }),
  };
  const text = (id: string, rows: LabelDatum[], weight: number) =>
    new TextLayer<LabelDatum>({
      ...common,
      id,
      data: rows,
      getText: (d) => d.text,
      getPixelOffset: (d) => d.textOffset,
      getColor: (d) => d.textColor,
      getSize: 10,
      sizeUnits: "pixels",
      fontFamily: FONT,
      fontWeight: weight,
      getTextAnchor: "start",
      getAlignmentBaseline: "center",
      background: true,
      getBackgroundColor: (d) => d.background,
      // The chip starts under the bar: [left, top, right, bottom].
      backgroundPadding: [BAR_WIDTH + LABEL_PADDING_X, 2, BAR_WIDTH, 2],
    });
  // deck.gl types iconAtlas as a URL or a Texture; its image prop takes a canvas.
  const iconAtlas = atlas as unknown as string;
  return [
    new IconLayer<LabelDatum>({
      ...common,
      id: `${LABEL_LAYER_PREFIX}leaders`,
      data: data.filter((d) => d.leader),
      iconAtlas,
      iconMapping: LABEL_ATLAS_MAPPING,
      getIcon: (d) => `leader-${d.leader!.length}`,
      getPixelOffset: (d) => d.leader!.offset,
      getAngle: (d) => d.leader!.angle,
      getColor: (d) => [d.color[0], d.color[1], d.color[2], LEADER_ALPHA],
      // Icon height: the sprite is LEADER_SPRITE_H tall, so its width is the length.
      getSize: LEADER_SPRITE_H,
      sizeUnits: "pixels",
    }),
    text(`${LABEL_LAYER_PREFIX}text`, data.filter((d) => !d.selected), 500),
    text(`${LABEL_LAYER_PREFIX}text-selected`, data.filter((d) => d.selected), 700),
    new IconLayer<LabelDatum>({
      ...common,
      id: `${LABEL_LAYER_PREFIX}bars`,
      data,
      iconAtlas,
      iconMapping: LABEL_ATLAS_MAPPING,
      getIcon: () => "bar",
      getPixelOffset: (d) => d.barOffset,
      getColor: (d) => d.color,
      getSize: LABEL_HEIGHT,
      sizeUnits: "pixels",
    }),
  ];
}
