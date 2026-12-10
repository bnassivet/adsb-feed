import { describe, expect, it } from "vitest";
import { altitudeToColor } from "../colors";
import {
  altitudeLut,
  blurNormalized,
  cloudPresence,
  cropCentre,
  CTH_LEGEND_RAMP,
  cthPixels,
  decodeCth,
  DENSITY_FLOOR,
  densityPixels,
  expandBbox,
  irColdness,
  maskWhiteness,
  sigmaPixels,
  MAX_SIGMA_PX,
  renderCloudTile,
} from "../cloud-raster";

const px = (...rgba: number[][]) => new Uint8ClampedArray(rgba.flat());
const rgbOf = (css: string) => css.match(/\d+/g)!.slice(0, 3).map(Number);

describe("blurNormalized: a blur that ignores unknown pixels", () => {
  it("leaves a constant field constant, edges included", () => {
    const w = 9;
    const h = 7;
    const v = new Float32Array(w * h).fill(5);
    const wt = new Float32Array(w * h).fill(1);
    const out = blurNormalized(v, wt, w, h, 2);
    for (let i = 0; i < w * h; i++) {
      expect(out.value[i]).toBeCloseTo(5, 4);
      expect(out.weight[i]).toBeGreaterThan(0.99);
    }
  });

  it("fills a gap from its neighbours instead of pulling toward zero", () => {
    const w = 11;
    const v = new Float32Array(w).fill(1000);
    const wt = new Float32Array(w).fill(1);
    v[5] = 0;
    wt[5] = 0;
    const out = blurNormalized(v, wt, w, 1, 1.5);
    expect(out.value[5]).toBeCloseTo(1000, 1);
    expect(out.weight[5]).toBeLessThan(1);
  });

  it("blends a step between two cells instead of keeping it sharp", () => {
    const w = 20;
    const v = new Float32Array(w).map((_, i) => (i < 10 ? 0 : 100));
    const out = blurNormalized(v, new Float32Array(w).fill(1), w, 1, 2);
    expect(out.value[9]).toBeGreaterThan(10);
    expect(out.value[10]).toBeLessThan(90);
    for (let i = 1; i < w; i++) expect(out.value[i]).toBeGreaterThanOrEqual(out.value[i - 1] - 1e-4);
  });

  it("fades the weight at the edge of what is known", () => {
    const w = 20;
    const wt = new Float32Array(w).map((_, i) => (i < 10 ? 1 : 0));
    const out = blurNormalized(new Float32Array(w).fill(1), wt, w, 1, 2);
    expect(out.weight[2]).toBeCloseTo(1, 2);
    expect(out.weight[9]).toBeGreaterThan(0.3);
    expect(out.weight[9]).toBeLessThan(0.8);
    expect(out.weight[17]).toBeCloseTo(0, 2);
  });

  it("does nothing for a sigma under half a pixel", () => {
    const v = new Float32Array([1, 2, 3]);
    const out = blurNormalized(v, new Float32Array([1, 1, 1]), 3, 1, 0.2);
    expect([...out.value]).toEqual([1, 2, 3]);
  });
});

describe("decodeCth: EUMETSAT colours back to heights", () => {
  it("reads every legend stop as its height", () => {
    const stops = CTH_LEGEND_RAMP.filter((_, i) => i % 5 === 0);
    const { heightsM, weights } = decodeCth(px(...stops.map(([, r, g, b]) => [r, g, b, 255])));
    stops.forEach(([m], i) => {
      expect(weights[i]).toBe(1);
      expect(Math.abs(heightsM[i] - m)).toBeLessThan(200);
    });
  });

  it("refuses a colour the server blended across the ramp (orange next to blue)", () => {
    const { weights } = decodeCth(px([127, 64, 127, 255]));
    expect(weights[0]).toBe(0);
  });

  it("gives no value to a transparent pixel", () => {
    expect(decodeCth(px([0, 146, 255, 0])).weights[0]).toBe(0);
  });

  it("is monotone along the ramp's colours", () => {
    const mids = CTH_LEGEND_RAMP.slice(0, -1).map(([m, r, g, b], i) => {
      const [m2, r2, g2, b2] = CTH_LEGEND_RAMP[i + 1];
      return { m: (m + m2) / 2, rgb: [(r + r2) >> 1, (g + g2) >> 1, (b + b2) >> 1, 255] };
    });
    const { heightsM } = decodeCth(px(...mids.map((x) => x.rgb)));
    for (let i = 1; i < mids.length; i++) expect(heightsM[i]).toBeGreaterThan(heightsM[i - 1]);
  });
});

describe("cloudPresence", () => {
  it("is the alpha channel, 0 to 1", () => {
    expect([...cloudPresence(px([1, 2, 3, 255], [1, 2, 3, 0], [1, 2, 3, 51]))].map((x) => +x.toFixed(2))).toEqual([1, 0, 0.2]);
  });
});

describe("altitudeLut / cthPixels: cloud tops in the aircraft's colours", () => {
  it("colours as altitudeToColor does, per theme", () => {
    for (const theme of ["dark", "light"] as const) {
      const lut = altitudeLut(theme);
      for (const ft of [0, 5000, 18000, 34000, 50000]) {
        const i = (ft / 100) * 3;
        expect([lut[i], lut[i + 1], lut[i + 2]]).toEqual(rgbOf(altitudeToColor(ft, theme)));
      }
    }
  });

  it("converts metres to feet before colouring", () => {
    const out = cthPixels(new Float32Array([3048]), new Float32Array([1]), new Float32Array([1]), "dark");
    expect([out[0], out[1], out[2]]).toEqual(rgbOf(altitudeToColor(10000, "dark")));
    expect(out[3]).toBe(255);
  });

  it("is transparent where there is no cloud, and fades at a cloud's edge", () => {
    const out = cthPixels(new Float32Array([3000, 3000, 3000]), new Float32Array([1, 1, 1]), new Float32Array([0, 0.4, 1]), "dark");
    expect(out[3]).toBe(0);
    expect(out[7]).toBeGreaterThan(0);
    expect(out[7]).toBeLessThan(255);
    expect(out[11]).toBe(255);
  });

  it("is transparent where no height could be read", () => {
    const out = cthPixels(new Float32Array([0]), new Float32Array([0]), new Float32Array([1]), "dark");
    expect(out[3]).toBe(0);
  });
});

describe("density: the mask says where, the infrared how much", () => {
  it("reads the mask's whiteness and the infrared's coldness", () => {
    expect([...maskWhiteness(px([255, 255, 255, 255], [0, 192, 0, 255], [155, 230, 155, 255]))].map((x) => +x.toFixed(2))).toEqual([1, 0, 0.61]);
    const c = irColdness(px([60, 60, 60, 255], [150, 150, 150, 255], [230, 230, 230, 255]));
    expect(c[0]).toBe(0);
    expect(c[1]).toBeGreaterThan(0);
    expect(c[1]).toBeLessThan(1);
    expect(c[2]).toBe(1);
  });

  it("is clear where the mask says clear, whatever the infrared", () => {
    expect(densityPixels(new Float32Array([0]), new Float32Array([1]), "dark")[3]).toBe(0);
  });

  it("keeps low, warm cloud visible at the floor, and thick cold cloud dense and whiter", () => {
    const out = densityPixels(new Float32Array([1, 1]), new Float32Array([0, 1]), "dark");
    expect(out[3]).toBe(Math.round(DENSITY_FLOOR * 255));
    expect(out[7]).toBe(255);
    expect(out[4]).toBeGreaterThan(out[0]);
  });

  it("scales with the mask's edge, so cloud borders fade", () => {
    const out = densityPixels(new Float32Array([0.5, 1]), new Float32Array([1, 1]), "dark");
    expect(out[3]).toBeCloseTo(out[7] / 2, -1);
  });
});

describe("padding: tiles see their neighbours, so the blur leaves no seams", () => {
  it("widens the bbox by the margin, at the tile's own scale", () => {
    const { bbox, size } = expandBbox([0, 0, 512, 1024], 48, 512);
    expect(size).toBe(608);
    expect(bbox).toEqual([-48, -96, 560, 1120]);
  });

  it("crops the centre back to the tile", () => {
    const full = 4;
    const rgba = new Uint8ClampedArray(full * full * 4).map((_, i) => Math.floor(i / 4));
    const out = cropCentre(rgba, full, 1, 2);
    expect(out.length).toBe(16);
    expect([out[0], out[4], out[8], out[12]]).toEqual([5, 6, 9, 10]);
  });

  it("turns a ground distance into tile pixels, Mercator-stretched, capped", () => {
    // At the equator, 1 Mercator metre is a ground metre.
    expect(sigmaPixels(5000, [0, -1000, 512_000, 1000], 512)).toBeCloseTo(5, 5);
    // At ~47°N the same ground distance spans more Mercator metres.
    const y47 = 6_000_000;
    expect(sigmaPixels(5000, [0, y47 - 1000, 512_000, y47 + 1000], 512)).toBeGreaterThan(7);
    expect(sigmaPixels(5000, [0, -1000, 5120, 1000], 512)).toBe(MAX_SIGMA_PX);
  });
});

describe("renderCloudTile: one tile, from its padded images", () => {
  const full = 40;
  const margin = 8;
  const size = 24;
  const bbox: [number, number, number, number] = [0, 5_000_000, 400_000, 5_400_000];
  const fill = (rgba: number[]) => new Uint8ClampedArray(full * full * 4).map((_, i) => rgba[i % 4]);

  it("cloud cover: dense where the mask is cloud and the infrared cold, edges included", () => {
    const out = renderCloudTile({ product: "mask", theme: "dark", bbox, full, margin, size }, { clm: fill([255, 255, 255, 255]), ir: fill([230, 230, 230, 255]) });
    expect(out.length).toBe(size * size * 4);
    // The margin means the blur saw cloud beyond the tile's own edge: no fade there, so no seam.
    for (const i of [0, size - 1, size * size - 1]) expect(out[i * 4 + 3]).toBe(255);
  });

  it("cloud cover: nothing where the mask is clear", () => {
    const out = renderCloudTile({ product: "mask", theme: "dark", bbox, full, margin, size }, { clm: fill([0, 192, 0, 255]), ir: fill([230, 230, 230, 255]) });
    expect(out.every((v, i) => i % 4 !== 3 || v === 0)).toBe(true);
  });

  it("cloud tops: one height everywhere is one altitude colour everywhere", () => {
    const [m, r, g, b] = CTH_LEGEND_RAMP[20];
    const out = renderCloudTile({ product: "top", theme: "dark", bbox, full, margin, size }, { cth: fill([r, g, b, 255]) });
    const expected = rgbOf(altitudeToColor(Math.round((m * 3.28084) / 100) * 100, "dark"));
    for (const i of [0, 300, size * size - 1]) {
      expect([out[i * 4], out[i * 4 + 1], out[i * 4 + 2], out[i * 4 + 3]]).toEqual([...expected, 255]);
    }
  });

  it("refuses a tile whose image is missing", () => {
    expect(() => renderCloudTile({ product: "mask", theme: "dark", bbox, full, margin, size }, { clm: fill([255, 255, 255, 255]) })).toThrow(/ir/);
  });
});
