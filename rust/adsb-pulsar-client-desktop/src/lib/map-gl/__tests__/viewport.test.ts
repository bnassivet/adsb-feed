import { describe, it, expect } from "vitest";
import { groundCenterFor, projector, type Camera, unprojector } from "../viewport";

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

describe("groundCenterFor", () => {
  const tilted: Camera = { ...flat, zoom: 9, pitch: 60, bearing: 30 };

  it("is the point itself on a flat map or at ground level", () => {
    expect(groundCenterFor(flat, -72.5, 45.2, 10_000)).toEqual([-72.5, 45.2]);
    const [lng, lat] = groundCenterFor(tilted, -72.5, 45.2, 0);
    expect(lng).toBeCloseTo(-72.5, 9);
    expect(lat).toBeCloseTo(45.2, 9);
  });

  it("puts a raised point in the middle of a tilted map", () => {
    const z = 11_000 * 5; // 36,000 ft at 5x exaggeration, as drawn
    const [lng, lat] = groundCenterFor(tilted, -72.5, 45.2, z);
    expect(Math.hypot(lng + 72.5, lat - 45.2)).toBeGreaterThan(0.01); // it did move
    const [x, y] = projector({ ...tilted, longitude: lng, latitude: lat })(-72.5, 45.2, z);
    expect(Math.abs(x - 400)).toBeLessThan(1);
    expect(Math.abs(y - 300)).toBeLessThan(1);
  });

  it.each([
    [30, 0, 9, 1_000],
    [45, 135, 11, 3_000 * 5],
    [70, 200, 8, 12_000 * 5],
    [85, 290, 10, 12_000 * 10],
  ])("converges at pitch %i, bearing %i, zoom %i, drawn %i m", (pitch, bearing, zoom, z) => {
    const cam: Camera = { ...flat, pitch, bearing, zoom };
    const [lng, lat] = groundCenterFor(cam, 2.3, 48.8, z);
    const [x, y] = projector({ ...cam, longitude: lng, latitude: lat })(2.3, 48.8, z);
    expect(Math.hypot(x - 400, y - 300)).toBeLessThan(1);
  });

  it.each([
    [0, 0, 9, 0],
    [0, 40, 9, 10_000],
    [30, 0, 9, 1_000],
    [60, 135, 11, 3_000 * 5],
    [85, 290, 10, 12_000 * 10],
  ])("lands the drawn point on a target below the centre at pitch %i, bearing %i, zoom %i, drawn %i m", (pitch, bearing, zoom, z) => {
    const cam: Camera = { ...flat, pitch, bearing, zoom };
    const target: [number, number] = [400, 372];
    const [lng, lat] = groundCenterFor(cam, 2.3, 48.8, z, 6, target);
    const [x, y] = projector({ ...cam, longitude: lng, latitude: lat })(2.3, 48.8, z);
    expect(Math.hypot(x - target[0], y - target[1])).toBeLessThan(1);
  });
});
