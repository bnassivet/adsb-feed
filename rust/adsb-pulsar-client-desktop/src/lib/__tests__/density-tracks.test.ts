import { describe, expect, it } from "vitest";
import { selectDensityTracks, type DensityTrackInputs } from "../density-tracks";
import type { AircraftTrack } from "../types";

const track = (id: string, source?: "opensky"): AircraftTrack => ({
  hex_ident: id, callsign: null, altitude: null, ground_speed: null, track: null,
  latitude: null, longitude: null, vertical_rate: null, squawk: null, is_on_ground: null,
  timestamp: "", positions: [], first_seen: 0, last_seen: 0, message_count: 0,
  track_id: source ? `osky:${id}` : `${id}_0`,
  ...(source ? { source } : {}),
});

const live = track("LIVE");
const hist = track("HIST");
const oskyHist = track("OHIST", "opensky");
const imported = track("IMP");
const analysisRx = track("ARX");
const analysisOsky = track("AOSKY", "opensky");
const oskyLive = track("OLIVE", "opensky");

function inputs(over: Partial<DensityTrackInputs> = {}): DensityTrackInputs {
  return {
    show: true,
    isLive: true,
    live: [live],
    history: [hist, oskyHist],
    imported: [imported],
    analysis: [analysisRx, analysisOsky],
    openSkyLive: [oskyLive],
    includeImported: false,
    includeOpenSky: false,
    ...over,
  };
}

const ids = (ts: AircraftTrack[]) => ts.map((t) => t.hex_ident);

describe("selectDensityTracks", () => {
  it("is empty when the density layer is hidden", () => {
    expect(selectDensityTracks(inputs({ show: false, includeOpenSky: true }))).toEqual([]);
  });

  it("leaves OpenSky history out of the Live density by default", () => {
    expect(ids(selectDensityTracks(inputs()))).toEqual(["LIVE", "HIST"]);
  });

  it("leaves OpenSky tracks out of the Analysis density by default", () => {
    expect(ids(selectDensityTracks(inputs({ isLive: false })))).toEqual(["ARX"]);
  });

  it("counts OpenSky history and live OpenSky tracks in Live when asked", () => {
    expect(ids(selectDensityTracks(inputs({ includeOpenSky: true })))).toEqual([
      "LIVE", "HIST", "OHIST", "OLIVE",
    ]);
  });

  it("counts OpenSky analysis tracks when asked, without the live OpenSky ones", () => {
    expect(ids(selectDensityTracks(inputs({ isLive: false, includeOpenSky: true })))).toEqual([
      "ARX", "AOSKY",
    ]);
  });

  it("keeps the imported option independent", () => {
    expect(ids(selectDensityTracks(inputs({ includeImported: true })))).toEqual(["LIVE", "HIST", "IMP"]);
  });
});
