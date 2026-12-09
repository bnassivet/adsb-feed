/**
 * Track legs on a tilted map: what ties a point in the air to the ground
 * under it. User settings (Map Layers → 3D view), stored in local storage.
 */

/** A vertical line to the ground, or a flat marker on the ground (the track's shadow). */
export type TrackLegStyle = "lines" | "markers";

/** Each point's altitude colour, or one grey that suits the map theme. */
export type TrackLegColor = "altitude" | "shade";

export interface TrackLegSettings {
  enabled: boolean;
  /** 0–1, applied to the whole leg layer. */
  opacity: number;
  style: TrackLegStyle;
  /** A line on the ground linking each selected track's ground points. */
  groundTrack: boolean;
  /** Also hang legs (and the ground track) from OpenSky's positions. */
  includeOpenSky: boolean;
  color: TrackLegColor;
}

/** Faint by default: at full colour the legs hide the map behind them. */
export const DEFAULT_TRACK_LEGS: TrackLegSettings = { enabled: true, opacity: 0.3, style: "lines", groundTrack: false, includeOpenSky: false, color: "altitude" };
/** Below this a leg that is "on" would be invisible; turning legs off is the switch's job. */
export const MIN_LEG_OPACITY = 0.05;

const STYLES: readonly TrackLegStyle[] = ["lines", "markers"];
const COLORS: readonly TrackLegColor[] = ["altitude", "shade"];

/** A stored value as settings: partial or corrupt values fall back field by field. */
export function normalizeTrackLegs(stored: unknown): TrackLegSettings {
  const s = stored !== null && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  const opacity = typeof s.opacity === "number" && Number.isFinite(s.opacity)
    ? Math.min(1, Math.max(MIN_LEG_OPACITY, s.opacity))
    : DEFAULT_TRACK_LEGS.opacity;
  return {
    enabled: typeof s.enabled === "boolean" ? s.enabled : DEFAULT_TRACK_LEGS.enabled,
    opacity,
    style: STYLES.includes(s.style as TrackLegStyle) ? (s.style as TrackLegStyle) : DEFAULT_TRACK_LEGS.style,
    groundTrack: typeof s.groundTrack === "boolean" ? s.groundTrack : DEFAULT_TRACK_LEGS.groundTrack,
    includeOpenSky: typeof s.includeOpenSky === "boolean" ? s.includeOpenSky : DEFAULT_TRACK_LEGS.includeOpenSky,
    color: COLORS.includes(s.color as TrackLegColor) ? (s.color as TrackLegColor) : DEFAULT_TRACK_LEGS.color,
  };
}
