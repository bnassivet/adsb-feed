import { describe, it, expect } from "vitest";
import { exposeTransform } from "../maplibre-compat";

describe("exposeTransform (deck.gl 9.4 on MapLibre 6)", () => {
  it("re-exposes the camera's transform where deck.gl reads map.transform", () => {
    const transform = { elevation: 42, height: 800 };
    const map = { _camera: { transform } };
    exposeTransform(map);
    expect((map as unknown as { transform: typeof transform }).transform.elevation).toBe(42);
  });

  it("follows the camera's current transform, not a snapshot", () => {
    const map = { _camera: { transform: { elevation: 1 } } };
    exposeTransform(map);
    map._camera.transform = { elevation: 2 };
    expect((map as unknown as { transform: { elevation: number } }).transform.elevation).toBe(2);
  });

  it("leaves a map that already has a transform alone", () => {
    const own = { elevation: 7 };
    const map = { transform: own, _camera: { transform: { elevation: 0 } } };
    exposeTransform(map);
    expect(map.transform).toBe(own);
  });
});
