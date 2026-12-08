/**
 * The direction a heading points on screen, in degrees clockwise from screen
 * up, for a camera with this bearing and pitch.
 *
 * Rotating the map turns every heading by the bearing; tilting it shortens
 * the component along the view (screen up/down) by cos(pitch), while the
 * across-view component is unchanged. Perspective varies that a little across
 * the screen; the approximation holds at the centre and is close elsewhere,
 * which an icon's orientation does not distinguish.
 */
const RAD = Math.PI / 180;

export function screenHeading(heading: number, bearing: number, pitch: number): number {
  const a = (heading - bearing) * RAD;
  return Math.atan2(Math.sin(a), Math.cos(a) * Math.cos(pitch * RAD)) / RAD;
}
