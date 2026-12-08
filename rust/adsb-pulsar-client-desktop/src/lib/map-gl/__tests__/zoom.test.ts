import { describe, it, expect } from "vitest";
import { fromAppZoom, toAppZoom } from "../zoom";

// MapLibre's zoom counts 512 px tiles, Leaflet's (the app's unit) 256 px ones:
// the same view is one level lower in MapLibre.
describe("app zoom <-> MapLibre zoom", () => {
  it("maps the app's zoom 8 (Center on antenna) to MapLibre 7", () => {
    expect(fromAppZoom(8)).toBe(7);
  });

  it("maps MapLibre's zoom back to the app's unit", () => {
    expect(toAppZoom(7)).toBe(8);
    expect(toAppZoom(6.5)).toBe(7.5);
  });

  it("round-trips", () => {
    for (const z of [0, 3.25, 10, 18]) expect(toAppZoom(fromAppZoom(z))).toBe(z);
  });
});
