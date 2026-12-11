/**
 * Analysis AIS: recorded ship tracks as lines, with a dot at each report so
 * the reporting rate shows (a ship at anchor reports every 3 minutes).
 * Layer ids share the ships prefix, so a click selects the vessel.
 */
import type { Layer } from "@deck.gl/core";
import { PathLayer, ScatterplotLayer } from "@deck.gl/layers";
import { cssToRgb } from "@/lib/deck-dots";
import { escapeHtml } from "@/lib/html";
import { shipCategoryLabel, shipColor } from "@/lib/ais";
import type { AisTrack } from "@/lib/ais-analysis";
import type { MapTheme } from "@/lib/colors";
import { SHIP_LAYER_PREFIX } from "./ships";
import type { Rgba } from "./tracks";

export interface ShipTrackDatum {
  mmsi: number;
  path: [number, number][];
  color: Rgba;
  width: number;
  tooltip: string;
}

export interface ShipTrackPoint {
  mmsi: number;
  position: [number, number];
  color: Rgba;
  tooltip: string;
}

const when = (ms: number) => new Date(ms).toLocaleString();

export function shipTrackTooltipHtml(t: AisTrack): string {
  const name = escapeHtml(t.name ?? `MMSI ${t.mmsi}`);
  const sog = t.maxSogKn != null ? `<div>Max speed: <span style="color:#fff">${t.maxSogKn.toFixed(1)} kn</span></div>` : "";
  return (
    `<div style="font-weight:600;color:${shipColor(t.shipType)}">${name}</div>` +
    `<div>MMSI: <span style="color:#fff">${t.mmsi} · Class ${escapeHtml(t.vesselClass)}</span></div>` +
    `<div>Type: <span style="color:#fff">${escapeHtml(shipCategoryLabel(t.shipType))}</span></div>` +
    `<div>${t.path.length} reports, ${escapeHtml(when(t.firstMs))} → ${escapeHtml(when(t.lastMs))}</div>` +
    sog
  );
}

/** One line per track with two or more reports; the selected one wider. */
export function shipTrackData(
  tracks: readonly AisTrack[],
  selected: number | null,
  theme: MapTheme = "dark",
): ShipTrackDatum[] {
  return tracks
    .filter((t) => t.path.length >= 2)
    .map((t) => {
      const [r, g, b] = cssToRgb(shipColor(t.shipType, theme));
      return {
        mmsi: t.mmsi,
        path: t.path,
        color: [r, g, b, 220] as Rgba,
        width: t.mmsi === selected ? 4 : 2,
        tooltip: shipTrackTooltipHtml(t),
      };
    });
}

/** Every report as a dot (a single-report track shows only this). */
export function shipTrackPoints(tracks: readonly AisTrack[], theme: MapTheme = "dark"): ShipTrackPoint[] {
  const out: ShipTrackPoint[] = [];
  for (const t of tracks) {
    const [r, g, b] = cssToRgb(shipColor(t.shipType, theme));
    const tooltip = shipTrackTooltipHtml(t);
    for (const p of t.path) out.push({ mmsi: t.mmsi, position: p, color: [r, g, b, 255], tooltip });
  }
  return out;
}

export function shipTrackLayers(
  tracks: readonly AisTrack[],
  selected: number | null,
  theme: MapTheme = "dark",
): Layer[] {
  if (tracks.length === 0) return [];
  return [
    new PathLayer<ShipTrackDatum>({
      id: `${SHIP_LAYER_PREFIX}-tracks`,
      data: shipTrackData(tracks, selected, theme),
      getPath: (d) => d.path,
      getColor: (d) => d.color,
      getWidth: (d) => d.width,
      widthUnits: "pixels",
      capRounded: true,
      jointRounded: true,
      pickable: true,
    }),
    new ScatterplotLayer<ShipTrackPoint>({
      id: `${SHIP_LAYER_PREFIX}-track-points`,
      data: shipTrackPoints(tracks, theme),
      getPosition: (d) => d.position,
      getFillColor: (d) => d.color,
      getRadius: 2.5,
      radiusUnits: "pixels",
      pickable: true,
    }),
  ];
}
