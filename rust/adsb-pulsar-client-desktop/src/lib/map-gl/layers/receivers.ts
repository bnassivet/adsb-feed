/**
 * The receiver (magenta) and the database's other receivers (grey, dimmer):
 * an antenna standing on its foot, facing the camera.
 */
import type { Layer } from "@deck.gl/core";
import { IconLayer } from "@deck.gl/layers";
import { cssToRgb } from "@/lib/deck-dots";
import { escapeHtml } from "@/lib/html";
import { RANGE_LINE_COLOR } from "@/lib/map-colors";
import type { Rgba } from "./tracks";

export const RECEIVER_LAYER_ID = "receivers";
const CELL = 96;
const SCALE = CELL / 24;

export const RECEIVER_ICON_MAPPING = {
  antenna: { x: 0, y: 0, width: CELL, height: CELL, anchorX: CELL / 2, anchorY: CELL, mask: true },
};

/** The Leaflet icon's strokes, in its 24 px viewBox. */
export function antennaShape(): [number, number][][] {
  return [
    [[12, 2], [12, 22]],
    [[5, 5], [12, 10]],
    [[19, 5], [12, 10]],
    [[8, 3], [12, 7]],
    [[16, 3], [12, 7]],
  ];
}

/** Browser only (jsdom has no canvas). */
export function drawReceiverAtlas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = CELL;
  canvas.height = CELL;
  const ctx = canvas.getContext("2d")!;
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 2.5 * SCALE;
  ctx.lineCap = "round";
  for (const [[x1, y1], [x2, y2]] of antennaShape()) {
    ctx.beginPath();
    ctx.moveTo(x1 * SCALE, y1 * SCALE);
    ctx.lineTo(x2 * SCALE, y2 * SCALE);
    ctx.stroke();
  }
  return canvas;
}

export interface ReceiverDatum {
  position: [number, number, number];
  color: Rgba;
  size: number;
  tooltip: string;
}

const OURS = cssToRgb(RANGE_LINE_COLOR);
const OTHERS = cssToRgb("#94a3b8");

/** Other receivers first, ours last (on top). On the ground until terrain arrives (phase 3). */
export function receiverData(
  receiver: { lat: number; lng: number; alt: number | null } | null | undefined,
  others: readonly { id: string; lat: number; lng: number }[],
): ReceiverDatum[] {
  const out: ReceiverDatum[] = others.map((r) => ({
    position: [r.lng, r.lat, 0],
    color: [OTHERS[0], OTHERS[1], OTHERS[2], Math.round(0.55 * 255)],
    size: 14,
    tooltip: `<div style="font-weight:600;color:#94a3b8">Receiver ${escapeHtml(r.id)}</div>`,
  }));
  if (receiver) {
    const alt = receiver.alt != null ? `<div>Alt: <span style="color:#fff">${receiver.alt.toLocaleString()} ft</span></div>` : "";
    out.push({
      position: [receiver.lng, receiver.lat, 0],
      color: [OURS[0], OURS[1], OURS[2], 255],
      size: 16,
      tooltip: `<div style="font-weight:600;color:${RANGE_LINE_COLOR}">Receiver</div>${alt}`,
    });
  }
  return out;
}

export function receiverLayer(data: ReceiverDatum[], atlas: HTMLCanvasElement): Layer {
  return new IconLayer<ReceiverDatum>({
    id: RECEIVER_LAYER_ID,
    data,
    // deck.gl types iconAtlas as a URL or a Texture; its image prop takes a canvas.
    iconAtlas: atlas as unknown as string,
    iconMapping: RECEIVER_ICON_MAPPING,
    getIcon: () => "antenna",
    getPosition: (d) => d.position,
    getColor: (d) => d.color,
    getSize: (d) => d.size,
    sizeUnits: "pixels",
    billboard: true,
    pickable: true,
  });
}
