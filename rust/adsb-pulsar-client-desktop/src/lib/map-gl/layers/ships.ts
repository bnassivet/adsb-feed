/**
 * Live AIS ships: a hull pointing along the heading (else the course), or a
 * round marker for a ship at anchor, moored or stopped. Coloured by ship type;
 * a ship whose last position is old fades. Design: docs/DESIGN.md → AIS Ships.
 */
import type { Layer } from "@deck.gl/core";
import { IconLayer, ScatterplotLayer, SolidPolygonLayer, TextLayer } from "@deck.gl/layers";
import { SimpleMeshLayer } from "@deck.gl/mesh-layers";
import { cssToRgb } from "@/lib/deck-dots";
import { escapeHtml } from "@/lib/html";
import {
  isAtRest,
  isSar,
  navStatusLabel,
  shipCategory,
  shipCategoryLabel,
  shipColor,
  vesselHeading,
  vesselLabel,
  type ShipCategory,
  type Vessel,
} from "@/lib/ais";
import { SAIL_COLOR, SAIL_MESH, shipModelParts, shipSailData, type ShipModelPart, type ShipSailDatum } from "./ship-models";
import type { MapTheme } from "@/lib/colors";
import { screenHeading } from "../screen-heading";
import type { Rgba } from "./tracks";

export const SHIP_LAYER_PREFIX = "ais-ships";
const CELL = 64;
const SCALE = CELL / 24;

export const SHIP_ICON_MAPPING = {
  hull: { x: 0, y: 0, width: CELL, height: CELL, anchorX: CELL / 2, anchorY: CELL / 2, mask: true },
  rest: { x: CELL, y: 0, width: CELL, height: CELL, anchorX: CELL / 2, anchorY: CELL / 2, mask: true },
  /** A SAR aircraft (type 9), nose up. */
  sar: { x: CELL * 2, y: 0, width: CELL, height: CELL, anchorX: CELL / 2, anchorY: CELL / 2, mask: true },
};

/** A small aircraft seen from above, nose up, in a 24 px box. */
export function sarShape(): [number, number][] {
  return [
    [12, 1], [13.5, 4], [13.5, 9], [22, 13], [22, 15], [13.5, 13], [13, 19], [16, 21], [16, 23],
    [12, 22], [8, 23], [8, 21], [11, 19], [10.5, 13], [2, 15], [2, 13], [10.5, 9], [10.5, 4],
  ];
}

/** SAR aircraft: helicopter-or-plane yellow, the same on both themes. */
const SAR_COLOR = "#facc15";

/** A hull seen from above, bow up, in a 24 px box. */
export function hullShape(): [number, number][] {
  return [[12, 2], [17, 9], [17, 21], [12, 19], [7, 21], [7, 9]];
}

/** Browser only (jsdom has no canvas). */
export function drawShipAtlas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = CELL * 3;
  canvas.height = CELL;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.beginPath();
  hullShape().forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x * SCALE, y * SCALE) : ctx.lineTo(x * SCALE, y * SCALE)));
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.arc(CELL + CELL / 2, CELL / 2, 6 * SCALE, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  sarShape().forEach(([x, y], i) =>
    i === 0 ? ctx.moveTo(CELL * 2 + x * SCALE, y * SCALE) : ctx.lineTo(CELL * 2 + x * SCALE, y * SCALE),
  );
  ctx.closePath();
  ctx.fill();
  return canvas;
}

/**
 * Icon size in pixels by AIS class, which every position report carries, so it
 * holds before the ship's type is known. Class A: SOLAS ships, 300 GT and up;
 * Class B: small craft.
 */
export const SHIP_SIZE = { A: 26, B: 16 } as const;
/**
 * How much the size floor grows with the map's zoom (MapLibre zoom): 1 up to
 * zoom 10, then x1.41 a level, capped at 3. A fixed pixel size made ships
 * shrink against a coast that doubles at every zoom level; past the cap the
 * real hull (3D) takes over.
 */
export function shipZoomScale(zoom: number): number {
  return Math.min(3, Math.max(1, 2 ** (0.5 * (zoom - 10))));
}

/** Added to the selected ship's size. */
const SELECTED_GROWTH = 6;

/** A position older than this is drawn faded: the ship may have moved on. */
export const SHIP_STALE_MS = 10 * 60 * 1000;

export interface ShipDatum {
  mmsi: number;
  position: [number, number, number];
  icon: "hull" | "rest" | "sar";
  heading: number;
  color: Rgba;
  size: number;
  selected: boolean;
  tooltip: string;
  /** The name, or the MMSI until a static report names the ship. */
  label: string;
  /** For the 3D model on a tilted map. */
  cls: "A" | "B";
  lengthM: number | null;
  beamM: number | null;
  category: ShipCategory;
  /** A heading or a course is known: the model can point somewhere. */
  hasHeading: boolean;
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s}s ago` : `${Math.round(s / 60)} min ago`;
}

/** A SAR aircraft's label: name or MMSI, and its altitude. */
function sarLabel(v: Vessel): string {
  const name = v.name ?? `SAR ${v.mmsi}`;
  return v.altitude_m != null ? `${name} · ${v.altitude_m} m` : name;
}

export function shipTooltipHtml(v: Vessel, nowMs: number): string {
  const row = (k: string, val: string) => `<div>${k}: <span style="color:#fff">${escapeHtml(val)}</span></div>`;
  if (isSar(v)) {
    const sar = [
      `<div style="font-weight:600;color:${SAR_COLOR}">${escapeHtml(v.name ?? `SAR ${v.mmsi}`)}</div>`,
      row("MMSI", `${v.mmsi} · SAR aircraft`),
    ];
    if (v.altitude_m != null) sar.push(row("Altitude", `${v.altitude_m} m`));
    if (v.sog_kn != null) sar.push(row("Speed", `${Math.round(v.sog_kn)} kn`));
    if (v.cog_deg != null) sar.push(row("Course", `${Math.round(v.cog_deg)}°`));
    if (v.last_position_ms != null) sar.push(row("Position", ago(nowMs - v.last_position_ms)));
    return sar.join("");
  }
  const parts = [
    `<div style="font-weight:600;color:${shipColor(v.ship_type)}">${escapeHtml(vesselLabel(v))}</div>`,
    row("MMSI", `${v.mmsi}${v.class ? ` · Class ${v.class}` : ""}`),
    row("Type", shipCategoryLabel(v.ship_type)),
  ];
  if (v.nav_status != null && v.nav_status !== 15) parts.push(row("Status", navStatusLabel(v.nav_status)));
  if (v.sog_kn != null) parts.push(row("Speed", `${v.sog_kn.toFixed(1)} kn`));
  const hdg = vesselHeading(v);
  if (hdg != null) parts.push(row(v.heading_deg != null ? "Heading" : "Course", `${Math.round(hdg)}°`));
  if (v.destination) parts.push(row("Destination", v.destination));
  if (v.last_position_ms != null) parts.push(row("Position", ago(nowMs - v.last_position_ms)));
  return parts.join("");
}

/** Positioned vessels as icons; the selected one last, on top. */
export function shipData(
  vessels: readonly Vessel[],
  selected: number | null,
  nowMs: number,
  theme: MapTheme = "dark",
): ShipDatum[] {
  const out: ShipDatum[] = [];
  for (const v of vessels) {
    if (v.latitude == null || v.longitude == null) continue;
    const heading = vesselHeading(v);
    const sar = isSar(v);
    const rest = !sar && (isAtRest(v) || heading == null);
    const [r, g, b] = cssToRgb(sar ? SAR_COLOR : shipColor(v.ship_type, theme));
    const stale = v.last_position_ms == null || nowMs - v.last_position_ms > SHIP_STALE_MS;
    const isSel = v.mmsi === selected;
    out.push({
      mmsi: v.mmsi,
      position: [v.longitude, v.latitude, 0],
      icon: sar ? "sar" : rest ? "rest" : "hull",
      heading: heading ?? 0,
      color: [r, g, b, stale ? 110 : 255],
      size: (v.class === "B" ? SHIP_SIZE.B : SHIP_SIZE.A) + (isSel ? SELECTED_GROWTH : 0),
      selected: isSel,
      tooltip: shipTooltipHtml(v, nowMs),
      label: sar ? sarLabel(v) : vesselLabel(v),
      cls: v.class === "B" ? "B" : "A",
      lengthM: v.length_m,
      beamM: v.beam_m,
      category: shipCategory(v.ship_type),
      hasHeading: heading != null,
    });
  }
  return out.sort((a, b) => Number(a.selected) - Number(b.selected));
}

const RING: Rgba = [255, 255, 255, 230];

export function shipLayers(
  data: ShipDatum[],
  atlas: HTMLCanvasElement,
  camera: { bearing: number; pitch: number },
  /** The map's zoom, and metres per pixel at the equator: sizes icons and 3D models. */
  view: { mppEquator: number; zoom: number } | null = null,
  /**
   * Name labels (off unless asked) and the map theme they are drawn for;
   * sailing ships' mast and sails on a tilted map (on unless switched off).
   */
  opts: { labels?: boolean; theme?: MapTheme; sails?: boolean } = {},
): Layer[] {
  if (data.length === 0) return [];
  // Tilted (the map's 3D view): ships as lit 3D models lying on the water.
  const tilted = camera.pitch > 0 && view != null;
  const scale = view ? shipZoomScale(view.zoom) : 1;
  // SAR aircraft are never hulls: on a tilted map they keep their icon.
  const sar = tilted ? data.filter((d) => d.icon === "sar") : [];
  if (sar.length > 0) data = data.filter((d) => d.icon !== "sar");
  const layers: Layer[] = tilted
    ? [
        shipModelLayer(shipModelParts(data, view.mppEquator, scale, opts.sails ?? true)),
        ...(opts.sails ?? true ? sailLayers(shipSailData(data, view.mppEquator, scale)) : []),
      ]
    : [
    new IconLayer<ShipDatum>({
      id: `${SHIP_LAYER_PREFIX}-icons`,
      data,
      iconAtlas: atlas as unknown as string,
      iconMapping: SHIP_ICON_MAPPING,
      getIcon: (d) => d.icon,
      getPosition: (d) => d.position,
      getColor: (d) => d.color,
      getSize: (d) => d.size * scale,
      sizeUnits: "pixels",
      billboard: true,
      // deck.gl turns counter-clockwise.
      getAngle: (d) => (d.icon === "rest" ? 0 : -screenHeading(d.heading, camera.bearing, camera.pitch)),
      updateTriggers: { getAngle: [camera.bearing, camera.pitch], getSize: scale },
      pickable: true,
    }),
  ];
  if (sar.length > 0) {
    layers.push(
      new IconLayer<ShipDatum>({
        id: `${SHIP_LAYER_PREFIX}-sar`,
        data: sar,
        iconAtlas: atlas as unknown as string,
        iconMapping: SHIP_ICON_MAPPING,
        getIcon: (d) => d.icon,
        getPosition: (d) => d.position,
        getColor: (d) => d.color,
        getSize: (d) => d.size * scale,
        sizeUnits: "pixels",
        billboard: true,
        getAngle: (d) => -screenHeading(d.heading, camera.bearing, camera.pitch),
        updateTriggers: { getAngle: [camera.bearing, camera.pitch], getSize: scale },
        pickable: true,
      }),
    );
    data = data.concat(sar);
  }
  const ringed = data.filter((d) => d.selected);
  if (ringed.length > 0) {
    layers.push(
      new ScatterplotLayer<ShipDatum>({
        id: `${SHIP_LAYER_PREFIX}-ring`,
        data: ringed,
        getPosition: (d) => d.position,
        getRadius: 20 * scale,
        radiusUnits: "pixels",
        filled: false,
        stroked: true,
        getLineColor: RING,
        getLineWidth: 2,
        lineWidthUnits: "pixels",
        billboard: true,
        pickable: false,
      }),
    );
  }
  if (opts.labels) layers.push(shipLabelLayer(data, scale, opts.theme ?? "dark"));
  return layers;
}

/** Labels sit over everything, as the aircraft labels do. */
const ON_TOP = { depthCompare: "always" as const, depthWriteEnabled: false };
const LABEL_GAP_PX = 3;

function shipLabelLayer(data: ShipDatum[], scale: number, theme: MapTheme): Layer {
  const light = theme === "light";
  const [tr, tg, tb]: Rgba = light ? [0x0f, 0x17, 0x2a, 255] : [0xe2, 0xe8, 0xf0, 255];
  const bg: Rgba = light ? [255, 255, 255, Math.round(0.85 * 255)] : [15, 23, 42, Math.round(0.78 * 255)];
  return new TextLayer<ShipDatum>({
    id: `${SHIP_LAYER_PREFIX}-labels`,
    data,
    getPosition: (d) => d.position,
    getText: (d) => d.label,
    getSize: 10,
    sizeUnits: "pixels",
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    getTextAnchor: "middle",
    getAlignmentBaseline: "top",
    // Under the ship, clear of its (zoom-scaled) icon.
    getPixelOffset: (d) => [0, (d.size * scale) / 2 + LABEL_GAP_PX],
    // A stale position fades its label with it.
    getColor: (d) => [tr, tg, tb, d.color[3]],
    background: true,
    getBackgroundColor: (d) => [bg[0], bg[1], bg[2], Math.round((bg[3] * d.color[3]) / 255)],
    backgroundPadding: [3, 1],
    billboard: true,
    parameters: ON_TOP,
    updateTriggers: { getPixelOffset: scale, getColor: theme, getBackgroundColor: theme },
    pickable: false,
  });
}

function sailLayers(sails: ShipSailDatum[]): Layer[] {
  if (sails.length === 0) return [];
  return [
    new SimpleMeshLayer<ShipSailDatum>({
      id: `${SHIP_LAYER_PREFIX}-sails`,
      data: sails,
      mesh: SAIL_MESH,
      getPosition: (d) => d.position,
      // [pitch, yaw, roll]: upright, turned to the heading.
      getOrientation: (d) => [0, d.yaw, 0],
      getScale: (d) => [d.size, d.size, d.size],
      getColor: SAIL_COLOR,
      material: { ambient: 0.6, diffuse: 0.5, shininess: 8, specularColor: [40, 40, 40] },
      pickable: true,
    }),
  ];
}

function shipModelLayer(parts: ShipModelPart[]): Layer {
  return new SolidPolygonLayer<ShipModelPart>({
    id: `${SHIP_LAYER_PREFIX}-3d`,
    data: parts,
    getPolygon: (d) => d.polygon,
    getElevation: (d) => d.elevation,
    getFillColor: (d) => d.color,
    extruded: true,
    // Lit walls are what give the hull its shape in perspective.
    material: { ambient: 0.45, diffuse: 0.65, shininess: 24, specularColor: [60, 60, 60] },
    pickable: true,
  });
}

/** The MMSI of a picked ship (live icon or analysis track), else null. */
export function shipMmsiOfPick(layerId: string | undefined, object: unknown): number | null {
  if (!layerId?.startsWith(SHIP_LAYER_PREFIX)) return null;
  const m = (object as { mmsi?: unknown } | null | undefined)?.mmsi;
  return typeof m === "number" ? m : null;
}
