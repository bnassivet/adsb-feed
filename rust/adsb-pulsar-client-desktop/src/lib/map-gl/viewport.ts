/**
 * The MapLibre camera as deck.gl sees it, for work done in screen pixels
 * (label layout). Built the way `MapboxOverlay` builds its own view state
 * (longitude, latitude, zoom, pitch, bearing; MapLibre's default field of view
 * is deck.gl's default altitude, 1.5), so a projected point lands where
 * deck.gl draws it, altitude included.
 */
import { WebMercatorViewport } from "@deck.gl/core";

export interface Camera {
  /** Map container, CSS pixels. */
  width: number;
  height: number;
  longitude: number;
  latitude: number;
  /** MapLibre zoom (not the app's Leaflet unit). */
  zoom: number;
  pitch: number;
  bearing: number;
}

/** Container pixel → lng, lat of the point under it at height z (metres, as drawn). */
export function unprojector(camera: Camera): (x: number, y: number, z: number) => [number, number] {
  const vp = new WebMercatorViewport(camera);
  return (x, y, z) => {
    const [lng, lat] = vp.unproject([x, y], { targetZ: z });
    return [lng, lat];
  };
}

/** lng, lat, z (metres, as drawn) → container pixels. */
export function projector(camera: Camera): (lng: number, lat: number, z: number) => [number, number] {
  const vp = new WebMercatorViewport(camera);
  return (lng, lat, z) => {
    const [x, y] = vp.project([lng, lat, z]);
    return [x, y];
  };
}
