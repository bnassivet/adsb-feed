import { describe, it, expect } from "vitest";
import { updateDotChunks, type ChunkOptions, type DotChunks } from "../deck-dot-chunks";
import { buildDotBuffers, locateDot } from "../deck-dots";
import type { AircraftTrack } from "../types";

type Trail = [number, number, number | null][];
const OPTS: ChunkOptions = { colorMode: "plot", theme: "dark", alpha: 0.6 };

function track(hex: string, n: number): AircraftTrack {
  const positions: Trail = Array.from({ length: n }, (_, i) => [45 + i * 0.01, -73, 10_000 + i]);
  return {
    hex_ident: hex, callsign: null, altitude: 10_000, ground_speed: null, track: null,
    latitude: null, longitude: null, vertical_rate: null, squawk: null, is_on_ground: null,
    timestamp: "", positions, first_seen: 0, last_seen: 0, message_count: 0,
  } as AircraftTrack;
}
const grow = (t: AircraftTrack, k = 1) => {
  const p = t.positions as Trail;
  for (let i = 0; i < k; i++) p.push([46 + p.length * 0.01, -73, 20_000]);
};
const drawn = (c: DotChunks) => c.frozen.reduce((n, b) => n + b.length, 0) + c.hot.length;
const total = (ts: AircraftTrack[]) => ts.reduce((n, t) => n + (t.positions.length >= 2 ? t.positions.length : 0), 0);

describe("updateDotChunks", () => {
  it("draws everything as one hot chunk while small", () => {
    const ts = [track("A", 4), track("B", 3)];
    const c = updateDotChunks(null, ts, OPTS, 100);
    expect(c.frozen).toHaveLength(0);
    expect(c.hot.length).toBe(7);
    expect(Array.from(c.hot.positions)).toEqual(Array.from(buildDotBuffers(ts, OPTS).positions));
  });

  it("freezes the hot chunk once it reaches the threshold", () => {
    const ts = [track("A", 6), track("B", 6)];
    const c = updateDotChunks(null, ts, OPTS, 10);
    expect(c.frozen).toHaveLength(1);
    expect(c.frozen[0].length).toBe(12);
    expect(c.hot.length).toBe(0);
  });

  it("after a freeze, an update packs only the new points and leaves frozen chunks untouched", () => {
    const ts = [track("A", 6), track("B", 6)];
    const first = updateDotChunks(null, ts, OPTS, 10);
    grow(ts[0]);
    grow(ts[1], 2);
    const next = updateDotChunks(first, ts.slice(), OPTS, 10);
    expect(next.reset).toBe(false);
    expect(next.frozen[0]).toBe(first.frozen[0]);
    expect(next.hot.length).toBe(3);
    expect(drawn(next)).toBe(total(ts));
  });

  it("returns the same chunks for the same list, so nothing is rebuilt", () => {
    const ts = [track("A", 4)];
    const c = updateDotChunks(null, ts, OPTS, 100);
    // Options compared by value: the overlay builds a new object each render.
    expect(updateDotChunks(c, ts, { ...OPTS }, 100)).toBe(c);
  });

  it("a hot point still locates to its track's own position index", () => {
    const ts = [track("A", 6), track("B", 6)];
    const first = updateDotChunks(null, ts, OPTS, 10);
    grow(ts[1], 2);
    const next = updateDotChunks(first, ts.slice(), OPTS, 10);
    const dot = locateDot(next.hot, 1)!;
    expect(dot.track.hex_ident).toBe("B");
    expect(dot.index).toBe(7);
    expect(dot.isLast).toBe(true);
  });

  it("starts over when a track leaves the set: its frozen points must not stay drawn", () => {
    const ts = [track("A", 6), track("B", 6)];
    const first = updateDotChunks(null, ts, OPTS, 10);
    const next = updateDotChunks(first, [ts[0]], OPTS, 10);
    expect(next.reset).toBe(true);
    expect(drawn(next)).toBe(6);
    expect(next.frozen.every((b) => b.tracks.every((t) => t === ts[0]))).toBe(true);
  });

  it("starts over when a trail is trimmed at its start (the position cap)", () => {
    const ts = [track("A", 6), track("B", 6)];
    const first = updateDotChunks(null, ts, OPTS, 10);
    (ts[0].positions as Trail).shift();
    grow(ts[0]);
    const next = updateDotChunks(first, ts.slice(), OPTS, 10);
    expect(next.reset).toBe(true);
    expect(drawn(next)).toBe(12);
  });

  it("starts over when the colours change", () => {
    const ts = [track("A", 6), track("B", 6)];
    const first = updateDotChunks(null, ts, OPTS, 10);
    const next = updateDotChunks(first, ts.slice(), { ...OPTS, theme: "light" }, 10);
    expect(next.reset).toBe(true);
  });

  it("starts over when altitude is added: frozen chunks have two floats a point", () => {
    const ts = [track("A", 12)];
    const first = updateDotChunks(null, ts, OPTS, 10);
    const next = updateDotChunks(first, ts.slice(), { ...OPTS, withAltitude: true }, 10);
    expect(next.reset).toBe(true);
    for (const buf of [...next.frozen, next.hot]) expect(buf.size).toBe(3);
  });

  it("a new aircraft joins without a reset", () => {
    const ts = [track("A", 6), track("B", 6)];
    const first = updateDotChunks(null, ts, OPTS, 10);
    const next = updateDotChunks(first, [...ts, track("C", 3)], OPTS, 10);
    expect(next.reset).toBe(false);
    expect(next.hot.length).toBe(3);
  });

  it("over a long run, frozen + hot always hold exactly the trails' points", () => {
    const ts = Array.from({ length: 50 }, (_, i) => track(`T${i}`, 2 + (i % 5)));
    let c: DotChunks | null = null;
    for (let flush = 0; flush < 40; flush++) {
      for (const t of ts) grow(t);
      c = updateDotChunks(c, ts.slice(), OPTS, 300);
      expect(drawn(c)).toBe(total(ts));
    }
    expect(c!.frozen.length).toBeGreaterThan(3);
  });
});
