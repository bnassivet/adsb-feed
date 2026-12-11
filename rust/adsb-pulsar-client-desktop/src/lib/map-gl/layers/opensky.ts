/**
 * OpenSky on the MapLibre map: what OpenSky adds to the receiver's picture,
 * told apart at a glance as on Leaflet: violet areas and gap lines, dotted or
 * dashed tracks, every filled-in position as a violet-ringed dot, and a
 * hollow aircraft. Lines and dots sit at their altitudes; areas on the ground.
 *
 * A click on any line, dot or aircraft selects the flight it belongs to (its
 * datum's `key`): the recorded one for a flight history, the aircraft for a
 * backfill or a live trail. Gap connectors and areas select nothing.
 */
import type { Layer, LayerProps } from "@deck.gl/core";
import { IconLayer, PathLayer, PolygonLayer, ScatterplotLayer } from "@deck.gl/layers";
import { PathStyleExtension, type PathStyleExtensionProps } from "@deck.gl/extensions";
import { cachedAltitudeToColor, type MapTheme } from "@/lib/colors";
import { cssToRgb } from "@/lib/deck-dots";
import { openSkyWaypointTooltipHtml } from "@/lib/dot-tooltip";
import { escapeHtml } from "@/lib/html";
import { areaSymbology, externalTrackPoints, type ExternalTrack, type OpenSkyArea, type OpenSkyMapData, type OpenSkyPoint } from "@/lib/opensky";
import { trackKey } from "@/lib/types";
import { AIRCRAFT_ICON_MAPPING, AIRCRAFT_SELECTED_SIZE, AIRCRAFT_SIZE } from "./aircraft";
import type { Rgba } from "./tracks";
import { screenHeading } from "../screen-heading";
import { GROUND_PARAMETERS } from "./ground";

export const OPENSKY_LAYER_PREFIX = "opensky-";
/** The OpenSky layer's colour, for everything that is not an aircraft. */
const VIOLET_CSS = "#a78bfa";
const VIOLET = cssToRgb(VIOLET_CSS);
const FT_TO_M = 0.3048;
const z = (ft: number | null | undefined) => (ft ?? 0) * FT_TO_M;
const violet = (a: number): Rgba => [VIOLET[0], VIOLET[1], VIOLET[2], Math.round(a * 255)];
const byAltitude = (ft: number | null, theme: MapTheme, a: number): Rgba => {
  const rgb = cssToRgb(cachedAltitudeToColor(ft, theme));
  return [rgb[0], rgb[1], rgb[2], Math.round(a * 255)];
};
/** Leaflet dashes are pixels; deck.gl's are line widths. */
const dash = (on: number, off: number, width: number): [number, number] => [on / width, off / width];
const SOLID: [number, number] = [0, 0];

type ModelMatrix = NonNullable<LayerProps["modelMatrix"]>;

export interface OpenSkyLine {
  kind: "backfill" | "history" | "gap" | "trail" | "connector";
  /** The flight a click selects, or null. */
  key: string | null;
  path: [number, number, number][];
  color: Rgba;
  width: number;
  dash: [number, number];
}

/** The points' path, each at its altitude (unknown: the ground). */
const lifted = (points: OpenSkyPoint[]) => points.map((p) => [p.lng, p.lat, z(p.altitude)] as [number, number, number]);

export function openSkyLines(data: OpenSkyMapData, selected: ReadonlySet<string>, theme: MapTheme): OpenSkyLine[] {
  const out: OpenSkyLine[] = [];
  const dotted = (kind: OpenSkyLine["kind"], key: string, points: OpenSkyPoint[]) => {
    const width = selected.has(key) ? 3 : 2;
    out.push({ kind, key, path: lifted(points), color: violet(0.7), width, dash: dash(2, 6, width) });
  };
  for (const b of data.backfills) dotted("backfill", b.selectKey, b.points);
  for (const h of data.history) {
    dotted("history", h.selectKey, h.waypoints);
    // What OpenSky adds: stretches the receiver has nothing near. Lifted to
    // the waypoints they are cut from.
    const alt = new Map(h.waypoints.map((w) => [`${w.lat},${w.lng}`, w.altitude]));
    const width = selected.has(h.selectKey) ? 4 : 3;
    for (const g of h.gaps) {
      out.push({
        kind: "gap",
        key: h.selectKey,
        path: g.map(([lat, lng]) => [lng, lat, z(alt.get(`${lat},${lng}`))] as [number, number, number]),
        color: violet(0.9),
        width,
        dash: SOLID,
      });
    }
  }
  for (const t of data.tracks) {
    if (t.latitude == null || t.longitude == null || t.positions.length < 2) continue;
    const key = trackKey(t);
    const width = selected.has(key) || selected.has(t.hex_ident) ? 3 : 1.5;
    const p = t.positions as [number, number, number | null][];
    out.push({
      kind: "trail",
      key,
      path: p.map(([lat, lng, a]) => [lng, lat, z(a)] as [number, number, number]),
      color: byAltitude(t.altitude, theme, 0.75),
      width,
      dash: dash(5, 5, width),
    });
  }
  // Recorded OpenSky flights, as a live gap fill is drawn: polled stretches
  // as a trail, backfilled ones dotted violet. A segment touching a
  // backfilled point is backfill; runs share their joining point.
  for (const r of data.recorded ?? []) {
    const n = r.points.length;
    if (n < 2) continue;
    const sel = selected.has(r.key);
    const trailColor = byAltitude(r.points[n - 1].altitude, theme, 0.75);
    let start = 0;
    const isFill = (i: number) => r.backfilled[i] || r.backfilled[i + 1];
    for (let i = 1; i < n; i++) {
      if (i < n - 1 && isFill(i) === isFill(start)) continue;
      const path = lifted(r.points.slice(start, i + 1));
      if (isFill(start)) {
        const width = sel ? 3 : 2;
        out.push({ kind: "backfill", key: r.key, path, color: violet(0.7), width, dash: dash(2, 6, width) });
      } else {
        const width = sel ? 3 : 1.5;
        out.push({ kind: "trail", key: r.key, path, color: trailColor, width, dash: dash(5, 5, width) });
      }
      start = i;
    }
  }
  // From where the receiver lost the aircraft to where OpenSky has it: drawn
  // at the height OpenSky picks it up at (the receiver's end is not in the data).
  for (const c of data.connectors) {
    const t = data.tracks.find((x) => x.hex_ident === c.hex);
    const first = (t?.positions as [number, number, number | null][] | undefined)?.[0]?.[2];
    const h = z(first ?? t?.altitude);
    out.push({
      kind: "connector",
      key: null,
      path: [
        [c.from[1], c.from[0], h],
        [c.to[1], c.to[0], h],
      ],
      color: violet(0.8),
      width: 2,
      dash: dash(4, 6, 2),
    });
  }
  return out;
}

export interface OpenSkyAreaDatum {
  polygon: [number, number][];
  fill: Rgba;
  line: Rgba;
  width: number;
  dash: [number, number];
  tooltip: string;
  badge: { position: [number, number]; text: string } | null;
}

export function openSkyAreaData(areas: readonly OpenSkyArea[]): OpenSkyAreaDatum[] {
  return areas.map((a) => {
    const sym = areaSymbology(a, VIOLET_CSS);
    const o = sym.pathOptions;
    const [on, off] = o.dashArray ? o.dashArray.split(/\s+/).map(Number) : [0, 0];
    const tooltip =
      `<div style="font-size:11px"><div style="font-weight:600;color:${VIOLET_CSS}">${escapeHtml(sym.label)}</div>` +
      (sym.description ? `<div style="color:#e2e8f0;max-width:260px;white-space:normal">${escapeHtml(sym.description)}</div>` : "") +
      (sym.detail ? `<div style="color:#94a3b8">${escapeHtml(sym.detail)}</div>` : "") +
      `</div>`;
    return {
      polygon: [[a.west, a.south], [a.east, a.south], [a.east, a.north], [a.west, a.north], [a.west, a.south]],
      fill: violet(o.fillOpacity),
      line: violet(1),
      width: o.weight,
      dash: o.dashArray ? dash(on, off, o.weight) : SOLID,
      tooltip,
      badge: sym.badge ? { position: [sym.badge.at[1], sym.badge.at[0]], text: sym.badge.text } : null,
    };
  });
}

class OpenSkyDot {
  constructor(
    readonly key: string,
    readonly position: [number, number, number],
    readonly fill: Rgba,
    readonly radius: number,
    private readonly flight: { hex: string; callsign: string | null },
    private readonly point: OpenSkyPoint,
  ) {}

  /** Built when hovered: there can be hundreds of dots. */
  get tooltip(): string {
    return openSkyWaypointTooltipHtml(this.flight, this.point.altitude, this.point.time);
  }
}

export function openSkyPoints(data: OpenSkyMapData, selected: ReadonlySet<string>, theme: MapTheme): OpenSkyDot[] {
  const out: OpenSkyDot[] = [];
  const add = (key: string, isSel: boolean, flight: { hex: string; callsign: string | null }, points: OpenSkyPoint[]) => {
    for (const p of points) {
      out.push(new OpenSkyDot(key, [p.lng, p.lat, z(p.altitude)], byAltitude(p.altitude, theme, 0.9), isSel ? 4 : 3, flight, p));
    }
  };
  for (const b of data.backfills) add(b.selectKey, selected.has(b.selectKey), b, b.points);
  for (const h of data.history) add(h.selectKey, selected.has(h.selectKey), h, h.waypoints);
  for (const r of data.recorded ?? []) {
    add(r.key, selected.has(r.key), r, r.dot ? r.points.filter((_, i) => r.dot![i]) : r.points);
  }
  for (const t of data.tracks) {
    const key = trackKey(t);
    add(key, selected.has(key) || selected.has(t.hex_ident), { hex: t.hex_ident, callsign: t.callsign }, externalTrackPoints(t));
  }
  return out;
}

export interface OpenSkyAircraftDatum {
  key: string;
  position: [number, number, number];
  heading: number;
  color: Rgba;
  selected: boolean;
  tooltip: string;
}

export function openSkyAircraft(
  tracks: readonly ExternalTrack[],
  selected: ReadonlySet<string>,
  theme: MapTheme,
  nowMs: number,
): OpenSkyAircraftDatum[] {
  const out: OpenSkyAircraftDatum[] = [];
  for (const t of tracks) {
    if (t.latitude == null || t.longitude == null) continue;
    const key = trackKey(t);
    const ageS = Math.max(0, Math.round((nowMs - t.last_seen) / 1000));
    out.push({
      key,
      position: [t.longitude, t.latitude, z(t.altitude)],
      heading: t.track ?? 0,
      color: byAltitude(t.altitude, theme, 0.95),
      selected: selected.has(key) || selected.has(t.hex_ident),
      tooltip:
        `<div style="font-size:11px"><div style="font-weight:600;color:${VIOLET_CSS}">${escapeHtml(t.callsign ?? t.hex_ident)} · OpenSky</div>` +
        `<div>Hex: ${escapeHtml(t.hex_ident)}</div>` +
        (t.altitude !== null ? `<div>Alt: ${Math.round(t.altitude).toLocaleString()} ft</div>` : "") +
        (t.ground_speed !== null ? `<div>Spd: ${t.ground_speed.toFixed(0)} kts</div>` : "") +
        `<div style="color:#94a3b8">Position ${ageS} s old</div></div>`,
    });
  }
  // Selected last, so they draw on top.
  return out.sort((a, b) => Number(a.selected) - Number(b.selected));
}

/** The pin badge, drawn once into a canvas (in colour: emoji are not masks). */
export const BADGE_ICON_MAPPING = { "📌": { x: 0, y: 0, width: 64, height: 64, anchorX: 32, anchorY: 32, mask: false } };

/** Browser only (jsdom has no canvas). */
export function drawBadgeAtlas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext("2d")!;
  ctx.font = "52px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.shadowColor = "rgba(0,0,0,0.8)";
  ctx.shadowBlur = 4;
  ctx.fillText("📌", 32, 34);
  return canvas;
}

const dashes = [new PathStyleExtension({ dash: true })];
const RING: Rgba = [255, 255, 255, 204];

export interface OpenSkyLayerOptions {
  /** The aircraft atlas (`drawAircraftAtlas`), with its hollow cell; null in tests. */
  atlas: HTMLCanvasElement | null;
  badgeAtlas: HTMLCanvasElement | null;
  camera: { bearing: number; pitch: number };
  modelMatrix?: ModelMatrix;
}

export function openSkyLayers(
  data: OpenSkyMapData,
  selected: ReadonlySet<string>,
  theme: MapTheme,
  nowMs: number,
  { atlas, badgeAtlas, camera, modelMatrix }: OpenSkyLayerOptions,
): Layer[] {
  const layers: Layer[] = [];
  const mm = modelMatrix ? { modelMatrix } : {};
  const areas = openSkyAreaData(data.areas);
  if (areas.length > 0) {
    layers.push(
      new PolygonLayer<OpenSkyAreaDatum, PathStyleExtensionProps<OpenSkyAreaDatum>>({
        id: `${OPENSKY_LAYER_PREFIX}areas`,
        data: areas,
        getPolygon: (d) => d.polygon,
        getFillColor: (d) => d.fill,
        getLineColor: (d) => d.line,
        getLineWidth: (d) => d.width,
        lineWidthUnits: "pixels",
        extensions: dashes,
        getDashArray: (d) => d.dash,
        dashJustified: true,
        pickable: true,
        parameters: GROUND_PARAMETERS,
      }),
    );
    const badges = areas.filter((a) => a.badge);
    if (badges.length > 0 && badgeAtlas) {
      layers.push(
        new IconLayer<OpenSkyAreaDatum>({
          id: `${OPENSKY_LAYER_PREFIX}area-badges`,
          data: badges,
          iconAtlas: badgeAtlas as unknown as string,
          iconMapping: BADGE_ICON_MAPPING,
          getIcon: (d) => d.badge!.text,
          getPosition: (d) => d.badge!.position,
          getSize: 16,
          sizeUnits: "pixels",
          billboard: true,
          pickable: false,
          parameters: GROUND_PARAMETERS,
        }),
      );
    }
  }
  const lines = openSkyLines(data, selected, theme);
  if (lines.length > 0) {
    layers.push(
      new PathLayer<OpenSkyLine, PathStyleExtensionProps<OpenSkyLine>>({
        id: `${OPENSKY_LAYER_PREFIX}lines`,
        data: lines,
        getPath: (d) => d.path,
        getColor: (d) => d.color,
        getWidth: (d) => d.width,
        widthUnits: "pixels",
        billboard: true,
        capRounded: true,
        jointRounded: true,
        extensions: dashes,
        getDashArray: (d) => d.dash,
        dashJustified: true,
        pickable: true,
        ...mm,
      }),
    );
  }
  const points = openSkyPoints(data, selected, theme);
  if (points.length > 0) {
    layers.push(
      new ScatterplotLayer<OpenSkyDot>({
        id: `${OPENSKY_LAYER_PREFIX}points`,
        data: points,
        getPosition: (d) => d.position,
        getRadius: (d) => d.radius,
        radiusUnits: "pixels",
        getFillColor: (d) => d.fill,
        getLineColor: violet(1),
        getLineWidth: 1,
        lineWidthUnits: "pixels",
        stroked: true,
        billboard: true,
        pickable: true,
        ...mm,
      }),
    );
  }
  const aircraft = openSkyAircraft(data.tracks, selected, theme, nowMs);
  if (aircraft.length > 0) {
    layers.push(
      new IconLayer<OpenSkyAircraftDatum>({
        id: `${OPENSKY_LAYER_PREFIX}aircraft`,
        data: aircraft,
        iconAtlas: atlas as unknown as string,
        iconMapping: AIRCRAFT_ICON_MAPPING,
        getIcon: () => "hollow",
        getPosition: (d) => d.position,
        getColor: (d) => d.color,
        getSize: (d) => (d.selected ? AIRCRAFT_SELECTED_SIZE : AIRCRAFT_SIZE),
        sizeUnits: "pixels",
        billboard: true,
        // deck.gl turns counter-clockwise.
        getAngle: (d) => -screenHeading(d.heading, camera.bearing, camera.pitch),
        updateTriggers: { getAngle: [camera.bearing, camera.pitch] },
        pickable: true,
        ...mm,
      }),
    );
    const ringed = aircraft.filter((a) => a.selected);
    if (ringed.length > 0) {
      layers.push(
        new ScatterplotLayer<OpenSkyAircraftDatum>({
          id: `${OPENSKY_LAYER_PREFIX}aircraft-ring`,
          data: ringed,
          getPosition: (d) => d.position,
          getRadius: 22,
          radiusUnits: "pixels",
          filled: false,
          stroked: true,
          getLineColor: RING,
          getLineWidth: 2,
          lineWidthUnits: "pixels",
          billboard: true,
          pickable: false,
          ...mm,
        }),
      );
    }
  }
  return layers;
}
