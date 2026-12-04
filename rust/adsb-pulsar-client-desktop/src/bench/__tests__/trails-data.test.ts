import { describe, it, expect } from "vitest";
import { trailFleet, advance } from "../trails-data";

type Trail = [number, number, number | null][];

describe("trails bench fleet", () => {
  it("builds N aircraft with P trail points each, around the centre", () => {
    const fleet = trailFleet(200, 50, [45.5, -73.6], 1);
    expect(fleet).toHaveLength(200);
    expect(new Set(fleet.map((t) => t.hex_ident)).size).toBe(200);
    for (const t of fleet) {
      expect(t.positions).toHaveLength(50);
      expect(Math.abs((t.latitude ?? 0) - 45.5)).toBeLessThan(4);
      expect((t.positions as Trail).at(-1)).toEqual([t.latitude, t.longitude, t.altitude]);
    }
  });

  it("is deterministic per seed", () => {
    expect(trailFleet(10, 5, [45.5, -73.6], 7)).toEqual(trailFleet(10, 5, [45.5, -73.6], 7));
  });

  it("advances in place, like the tracking context: same objects and trail arrays, a new list", () => {
    const fleet = trailFleet(20, 10, [45.5, -73.6], 1);
    const trail = fleet[0].positions as Trail;
    const next = advance(fleet, 1_000);
    expect(next).not.toBe(fleet);
    expect(next[0]).toBe(fleet[0]);
    expect(next[0].positions).toBe(trail);
    expect(trail).toHaveLength(11);
    expect(next[0].last_seen).toBe(1_000);
    expect(trail.at(-1)).toEqual([next[0].latitude, next[0].longitude, next[0].altitude]);
  });
});
