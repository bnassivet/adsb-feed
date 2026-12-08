"use client";
import { tooltipStyle } from "@/lib/map-gl/tooltip";

/**
 * The MapLibre map's one hover tooltip: a DOM box under the pointer, filled
 * from the same HTML formatters as Leaflet's tooltips (which escape what comes
 * off the air). Transient, so DOM is right here; what is drawn on the map is
 * drawn by deck.gl, in the map's own frame.
 */
export function MapTooltip({ html, point, width }: { html: string; point: { x: number; y: number }; width: number }) {
  return (
    <div
      className="map-tooltip pointer-events-none absolute z-[1000] whitespace-nowrap"
      style={tooltipStyle(point, width)}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
