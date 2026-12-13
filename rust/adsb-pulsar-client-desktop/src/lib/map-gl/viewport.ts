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

const EARTH_RADIUS_M = 6_371_008.8;

/**
 * The ground point to centre the camera on so that a point drawn at height
 * `drawnZ` (metres, exaggeration applied) lands in the middle of the screen.
 * On a tilted map an aircraft is drawn above its ground position, so centring
 * on that position leaves it high on the screen.
 *
 * The screen centre is the optical axis. A point at height h on it lies
 * h·tan(pitch) before the axis meets the ground, in the bearing's direction,
 * so the centre goes that far beyond the aircraft. A few Newton rounds then
 * remove the residual (Mercator scale, perspective); starting from the raw
 * ground position instead diverges near the horizon.
 *
 * Done with the projection deck.gl draws with, not MapLibre's camera
 * `elevation`, which `centerClampedToGround` resets to the ground.
 *
 * `target` puts the point on another screen pixel instead of the centre
 * (Follow keeps the aircraft a little low, to show more ahead of it).
 */
export function groundCenterFor(
  camera: Camera,
  lng: number,
  lat: number,
  drawnZ: number,
  rounds = 4,
  target?: readonly [number, number],
): [number, number] {
  const cx = target ? target[0] : camera.width / 2;
  const cy = target ? target[1] : camera.height / 2;
  const centred = cx === camera.width / 2 && cy === camera.height / 2;
  if (centred && (camera.pitch === 0 || drawnZ === 0)) return [lng, lat];
  const d = drawnZ * Math.tan((camera.pitch * Math.PI) / 180);
  const b = (camera.bearing * Math.PI) / 180;
  const latR = (lat * Math.PI) / 180;
  let center: [number, number] = [
    lng + ((d * Math.sin(b)) / (EARTH_RADIUS_M * Math.cos(latR))) * (180 / Math.PI),
    lat + ((d * Math.cos(b)) / EARTH_RADIUS_M) * (180 / Math.PI),
  ];
  // Where the drawn point lands, minus the target, for a camera centre c.
  const residual = (c: [number, number]): [number, number] => {
    const [x, y] = projector({ ...camera, longitude: c[0], latitude: c[1] })(lng, lat, drawnZ);
    return [x - cx, y - cy];
  };
  // Newton steps with a numerical Jacobian. A raised point moves the "wrong"
  // way as the camera advances (it is nearer than the ground), so the ground
  // offset under the residual is not a usable correction.
  const h = 1e-4;
  for (let i = 0; i < rounds; i++) {
    const [rx, ry] = residual(center);
    if (Math.abs(rx) < 0.1 && Math.abs(ry) < 0.1) break;
    const [ax, ay] = residual([center[0] + h, center[1]]);
    const [bx, by] = residual([center[0], center[1] + h]);
    const j11 = (ax - rx) / h;
    const j21 = (ay - ry) / h;
    const j12 = (bx - rx) / h;
    const j22 = (by - ry) / h;
    const det = j11 * j22 - j12 * j21;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) break;
    center = [center[0] - (j22 * rx - j12 * ry) / det, center[1] - (-j21 * rx + j11 * ry) / det];
  }
  return center;
}
