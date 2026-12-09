/**
 * Which tracks feed the H3 density layer.
 *
 * The density shows what the receiver heard, so OpenSky's tracks (live, or
 * recorded ones joined into history and analysis) stay out unless asked for.
 * The DB History statistics are a separate, server-side query over
 * `positions`, which never holds OpenSky rows.
 */
import { isOpenSkyTrack } from "./opensky-history-tracks";
import type { AircraftTrack } from "./types";

export interface DensityTrackInputs {
  /** Whether the density layer is shown at all. */
  show: boolean;
  isLive: boolean;
  /** Live, simulated and agent-simulated tracks. */
  live: AircraftTrack[];
  history: AircraftTrack[];
  imported: AircraftTrack[];
  analysis: AircraftTrack[];
  /** OpenSky tracks currently on the map (Live mode only). */
  openSkyLive: AircraftTrack[];
  includeImported: boolean;
  includeOpenSky: boolean;
}

export function selectDensityTracks(i: DensityTrackInputs): AircraftTrack[] {
  if (!i.show) return [];
  const tracks = i.isLive
    ? [
        ...i.live,
        ...i.history,
        ...(i.includeImported ? i.imported : []),
        ...(i.includeOpenSky ? i.openSkyLive : []),
      ]
    : i.analysis;
  return i.includeOpenSky ? tracks : tracks.filter((t) => !isOpenSkyTrack(t));
}
