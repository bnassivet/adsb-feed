import { describe, it, expect } from "vitest";
import { projector, type Camera, unprojector } from "../viewport";

const flat: Camera = { width: 800, height: 600, longitude: -73, latitude: 45, zoom: 7, pitch: 0, bearing: 0 };

describe("projector", () => {
  it("puts the camera's centre in the middle of the map", () => {
    const [x, y] = projector(flat)(-73, 45, 0);
    expect(x).toBeCloseTo(400);
    expect(y).toBeCloseTo(300);
  });

  it("puts east to the right and north up on a north-up map", () => {
    const p = projector(flat);
    expect(p(-72.9, 45, 0)[0]).toBeGreaterThan(400);
    expect(p(-73, 45.1, 0)[1]).toBeLessThan(300);
  });

  it("ignores altitude on a flat map and raises it when tilted", () => {
    expect(projector(flat)(-73, 45, 10_000)[1]).toBeCloseTo(300);
    expect(projector({ ...flat, pitch: 60 })(-73, 45, 10_000)[1]).toBeLessThan(300);
  });
});

describe("unprojector", () => {
  it("finds the point at a height under a pixel: the inverse of projector, tilted too", () => {
    const camera = { width: 800, height: 600, longitude: -1.5, latitude: 47, zoom: 7, pitch: 50, bearing: 20 };
    const [x, y] = projector(camera)(-1.2, 47.3, 9000);
    const [lng, lat] = unprojector(camera)(x, y, 9000);
    // Back where it was, to well under a pixel (here ~600 m): math.gl scales
    // height at the view's centre latitude, so a few tens of metres differ.
    const [x2, y2] = projector(camera)(lng, lat, 9000);
    expect(Math.hypot(x2 - x, y2 - y)).toBeLessThan(0.1);
    expect(lng).toBeCloseTo(-1.2, 2);
    expect(lat).toBeCloseTo(47.3, 2);
  });
});
