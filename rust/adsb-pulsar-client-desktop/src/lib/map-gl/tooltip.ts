/**
 * Where the map's single hover tooltip goes, in container pixels. Leaflet's
 * "auto" direction: right of the point in the left half of the map, left of
 * it in the right half, so the box never runs off the near edge.
 */
export const TOOLTIP_OFFSET_PX = 12;

export function tooltipSide(x: number, width: number): "left" | "right" {
  return x > width / 2 ? "left" : "right";
}

export function tooltipStyle(point: { x: number; y: number }, width: number) {
  return tooltipSide(point.x, width) === "right"
    ? { left: point.x + TOOLTIP_OFFSET_PX, top: point.y, transform: "translateY(-50%)" }
    : { left: point.x - TOOLTIP_OFFSET_PX, top: point.y, transform: "translate(-100%, -50%)" };
}
