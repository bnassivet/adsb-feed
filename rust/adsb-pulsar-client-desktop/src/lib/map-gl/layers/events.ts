/**
 * Events of interest: point events as amber dots, area events as dashed
 * amber rectangles on the ground under them, both with tooltips.
 */
import type { Layer } from "@deck.gl/core";
import { PolygonLayer, ScatterplotLayer } from "@deck.gl/layers";
import { PathStyleExtension, type PathStyleExtensionProps } from "@deck.gl/extensions";
import { escapeHtml } from "@/lib/html";
import type { EventOfInterest } from "@/lib/types";

const AMBER: [number, number, number] = [0xf5, 0x9e, 0x0b];
const a = (alpha: number): [number, number, number, number] => [...AMBER, Math.round(alpha * 255)];
const GROUND = { depthCompare: "always" as const, depthWriteEnabled: false };
const dashes = [new PathStyleExtension({ dash: true })];

interface EventPoint {
  position: [number, number];
  tooltip: string;
}
interface EventArea {
  polygon: [number, number][];
  tooltip: string;
}

const head = (e: EventOfInterest) => `<div style="font-weight:600;color:#f59e0b">${escapeHtml(e.title)}</div>`;
const tag = (text: string) => `<div style="color:#94a3b8;margin-top:2px;font-style:italic">${text}</div>`;

export function eventLayers(events: readonly EventOfInterest[]): Layer[] {
  const points: EventPoint[] = [];
  const areas: EventArea[] = [];
  for (const e of events) {
    const time = `<div>${new Date(e.timestamp_ms).toLocaleString()}</div>`;
    if (e.latitude != null && e.longitude != null) {
      const cat = e.category ? `<div>Category: <span style="color:#fff">${escapeHtml(e.category)}</span></div>` : "";
      points.push({ position: [e.longitude, e.latitude], tooltip: head(e) + cat + time + tag("Event of Interest") });
    }
    if (e.bbox_north != null && e.bbox_south != null && e.bbox_east != null && e.bbox_west != null) {
      const [s, w, n, east] = [e.bbox_south, e.bbox_west, e.bbox_north, e.bbox_east];
      areas.push({
        polygon: [[w, s], [east, s], [east, n], [w, n], [w, s]],
        tooltip: head(e) + time + tag("Event Area"),
      });
    }
  }
  const layers: Layer[] = [];
  if (areas.length > 0) {
    layers.push(
      new PolygonLayer<EventArea, PathStyleExtensionProps<EventArea>>({
        id: "event-areas",
        data: areas,
        getPolygon: (d) => d.polygon,
        getFillColor: a(0.1),
        getLineColor: a(1),
        getLineWidth: 1.5,
        lineWidthUnits: "pixels",
        extensions: dashes,
        // Leaflet's "4 4", in line widths.
        getDashArray: [4 / 1.5, 4 / 1.5],
        dashJustified: true,
        pickable: true,
        parameters: GROUND,
      }),
    );
  }
  if (points.length > 0) {
    layers.push(
      new ScatterplotLayer<EventPoint>({
        id: "events",
        data: points,
        getPosition: (d) => d.position,
        getRadius: 7,
        radiusUnits: "pixels",
        getFillColor: a(0.6),
        getLineColor: a(1),
        getLineWidth: 2,
        lineWidthUnits: "pixels",
        stroked: true,
        billboard: true,
        pickable: true,
      }),
    );
  }
  return layers;
}
