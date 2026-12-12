/**
 * AIS base stations (a square) and aids to navigation (a diamond, hollow for a
 * virtual aid), from type 4 and type 21 reports. An aid is coloured by what it
 * marks (IALA family) and red when it reports itself off position.
 * Design: docs/DESIGN.md → AIS Ships → Stations and aids to navigation.
 */
import type { Layer } from "@deck.gl/core";
import { IconLayer, TextLayer } from "@deck.gl/layers";
import { escapeHtml } from "@/lib/html";
import { aidTypeFamily, aidTypeLabel, epfdLabel, type AidFamily, type Station } from "@/lib/ais";
import type { Rgba } from "./tracks";

export const STATION_LAYER_PREFIX = "ais-stations";
const CELL = 48;

export const STATION_ICON_MAPPING = {
  base: { x: 0, y: 0, width: CELL, height: CELL, anchorX: CELL / 2, anchorY: CELL / 2, mask: true },
  aton: { x: CELL, y: 0, width: CELL, height: CELL, anchorX: CELL / 2, anchorY: CELL / 2, mask: true },
  "aton-virtual": { x: CELL * 2, y: 0, width: CELL, height: CELL, anchorX: CELL / 2, anchorY: CELL / 2, mask: true },
};

/** Browser only (jsdom has no canvas). */
export function drawStationAtlas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = CELL * 3;
  canvas.height = CELL;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 6;
  // Base station: a square with a mast dot cut out.
  ctx.fillRect(10, 10, CELL - 20, CELL - 20);
  const diamond = (x0: number) => {
    ctx.beginPath();
    ctx.moveTo(x0 + CELL / 2, 5);
    ctx.lineTo(x0 + CELL - 5, CELL / 2);
    ctx.lineTo(x0 + CELL / 2, CELL - 5);
    ctx.lineTo(x0 + 5, CELL / 2);
    ctx.closePath();
  };
  diamond(CELL);
  ctx.fill();
  diamond(CELL * 2);
  ctx.stroke();
  return canvas;
}

/** IALA colours, legible on both map themes. */
const FAMILY_COLOR: Record<AidFamily, Rgba> = {
  cardinal: [250, 204, 21, 255],
  port: [239, 68, 68, 255],
  starboard: [34, 197, 94, 255],
  danger: [244, 114, 182, 255],
  safe: [248, 250, 252, 255],
  special: [234, 179, 8, 255],
  light: [253, 224, 71, 255],
  other: [148, 163, 184, 255],
};
const BASE_COLOR: Rgba = [56, 189, 248, 255];
/** An aid that reports itself away from its charted position. */
export const OFF_POSITION_COLOR: Rgba = [220, 38, 38, 255];

const SIZE = { base: 14, aton: 13 } as const;

export interface StationDatum {
  mmsi: number;
  position: [number, number, number];
  icon: keyof typeof STATION_ICON_MAPPING;
  color: Rgba;
  size: number;
  label: string;
  tooltip: string;
}

export function stationTooltipHtml(st: Station): string {
  const row = (k: string, v: string) => `<div>${k}: <span style="color:#fff">${escapeHtml(v)}</span></div>`;
  const title = st.kind === "base" ? "AIS base station" : aidTypeLabel(st.aid_type);
  const parts = [`<div style="font-weight:600">${escapeHtml(st.name ?? title)}</div>`, row("MMSI", String(st.mmsi))];
  if (st.kind === "aton") {
    parts.push(row("Aid", title));
    if (st.virtual_aid) parts.push(row("Virtual", "no physical AIS on the mark"));
    if (st.off_position) parts.push(`<div style="color:#f87171">Off position</div>`);
    if (st.length_m != null && st.beam_m != null) parts.push(row("Size", `${st.length_m} × ${st.beam_m} m`));
  } else if (st.utc_ms != null) {
    parts.push(row("Station clock", new Date(st.utc_ms).toISOString().replace("T", " ").slice(0, 19) + " UTC"));
  }
  if (st.epfd != null) parts.push(row("Fix", epfdLabel(st.epfd)));
  return parts.join("");
}

/** Positioned stations of the kinds switched on, by MMSI. */
export function stationData(
  stations: Iterable<Station>,
  show: { bases: boolean; atons: boolean },
): StationDatum[] {
  const out: StationDatum[] = [];
  for (const st of stations) {
    if (st.latitude == null || st.longitude == null) continue;
    if (st.kind === "base" ? !show.bases : !show.atons) continue;
    const base = st.kind === "base";
    out.push({
      mmsi: st.mmsi,
      position: [st.longitude, st.latitude, 0],
      icon: base ? "base" : st.virtual_aid ? "aton-virtual" : "aton",
      color: base ? BASE_COLOR : st.off_position ? OFF_POSITION_COLOR : FAMILY_COLOR[aidTypeFamily(st.aid_type)],
      size: base ? SIZE.base : SIZE.aton,
      label: st.name ?? (base ? `Base ${st.mmsi}` : `AtoN ${st.mmsi}`),
      tooltip: stationTooltipHtml(st),
    });
  }
  return out.sort((a, b) => a.mmsi - b.mmsi);
}

const ON_TOP = { depthCompare: "always" as const, depthWriteEnabled: false };

export function stationLayers(
  data: StationDatum[],
  atlas: HTMLCanvasElement,
  opts: { labels?: boolean } = {},
): Layer[] {
  if (data.length === 0) return [];
  const layers: Layer[] = [
    new IconLayer<StationDatum>({
      id: `${STATION_LAYER_PREFIX}-icons`,
      data,
      iconAtlas: atlas as unknown as string,
      iconMapping: STATION_ICON_MAPPING,
      getIcon: (d) => d.icon,
      getPosition: (d) => d.position,
      getColor: (d) => d.color,
      getSize: (d) => d.size,
      sizeUnits: "pixels",
      billboard: true,
      pickable: true,
    }),
  ];
  if (opts.labels) {
    layers.push(
      new TextLayer<StationDatum>({
        id: `${STATION_LAYER_PREFIX}-labels`,
        data,
        getPosition: (d) => d.position,
        getText: (d) => d.label,
        getSize: 9,
        sizeUnits: "pixels",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        getTextAnchor: "middle",
        getAlignmentBaseline: "top",
        getPixelOffset: (d) => [0, d.size / 2 + 2],
        getColor: [226, 232, 240, 255],
        background: true,
        getBackgroundColor: [15, 23, 42, 190],
        backgroundPadding: [2, 1],
        billboard: true,
        parameters: ON_TOP,
        pickable: false,
      }),
    );
  }
  return layers;
}

/** The MMSI of a picked station, else null. */
export function stationMmsiOfPick(layerId: string | undefined, object: unknown): number | null {
  if (!layerId?.startsWith(STATION_LAYER_PREFIX)) return null;
  const m = (object as { mmsi?: unknown } | null | undefined)?.mmsi;
  return typeof m === "number" ? m : null;
}
