/**
 * The selected flight's scheduled route: dashed great-circle legs on the
 * ground (a schedule, not a flown track) and its airports, with a tooltip.
 */
import type { Layer } from "@deck.gl/core";
import { PathLayer, ScatterplotLayer } from "@deck.gl/layers";
import { PathStyleExtension, type PathStyleExtensionProps } from "@deck.gl/extensions";
import { cssToRgb } from "@/lib/deck-dots";
import { airportTitle, type FlightPath } from "@/lib/flight-info";
import { escapeHtml } from "@/lib/html";
import { FLIGHT_PATH_COLOR } from "@/lib/map-colors";

const WIDTH = 1.5;
const AMBER = cssToRgb(FLIGHT_PATH_COLOR);
const dashes = [new PathStyleExtension({ dash: true })];

interface AirportDatum {
  position: [number, number];
  radius: number;
  tooltip: string;
}

export function flightPathLayers(path: FlightPath): Layer[] {
  const last = path.airports.length - 1;
  const airports: AirportDatum[] = path.airports.map(({ airport, position }, i) => {
    const role = i === 0 ? " · origin" : i === last ? " · destination" : " · stop";
    const code = `${airport.icao}${airport.iata ? ` / ${airport.iata}` : ""}${role}`;
    return {
      position: [position[1], position[0]],
      radius: i === 0 || i === last ? 5 : 4,
      tooltip: `<div style="font-weight:600">${escapeHtml(code)}</div><div>${escapeHtml(airportTitle(airport))}</div>`,
    };
  });
  return [
    new PathLayer<{ path: [number, number][] }, PathStyleExtensionProps<{ path: [number, number][] }>>({
      id: "flight-path-legs",
      data: path.legs.map((leg) => ({ path: leg.map(([lat, lng]) => [lng, lat] as [number, number]) })),
      getPath: (d) => d.path,
      getColor: [AMBER[0], AMBER[1], AMBER[2], Math.round(0.8 * 255)],
      getWidth: WIDTH,
      widthUnits: "pixels",
      billboard: true,
      extensions: dashes,
      // Leaflet's "6 6", in line widths.
      getDashArray: [6 / WIDTH, 6 / WIDTH],
      dashJustified: true,
      pickable: false,
    }),
    new ScatterplotLayer<AirportDatum>({
      id: "flight-path-airports",
      data: airports,
      getPosition: (d) => d.position,
      getRadius: (d) => d.radius,
      radiusUnits: "pixels",
      stroked: true,
      getLineColor: [AMBER[0], AMBER[1], AMBER[2], 255],
      getLineWidth: 2,
      lineWidthUnits: "pixels",
      getFillColor: [0x0f, 0x17, 0x2a, 255],
      billboard: true,
      pickable: true,
    }),
  ];
}
