import { describe, it, expect, beforeEach } from "vitest";
import { OSM_LAND, altitudeToColor, altitudeScaleStops, densityColor, ALTITUDE_SCALE_STOPS, cachedAltitudeToColor, clearColorCache, contrastRatio, readableOn } from "../colors";

describe("altitudeToColor", () => {
  it("returns gray for null", () => {
    expect(altitudeToColor(null)).toBe("#888888");
  });

  it("returns gray for undefined (legacy 2-element positions)", () => {
    // pos[2] on a [lat, lng] array is undefined, not null
    expect(altitudeToColor(undefined as unknown as number | null)).toBe("#888888");
  });

  it("never returns NaN in rgb values", () => {
    // Regression: undefined input previously produced rgb(NaN,NaN,NaN)
    for (const val of [null, undefined, 0, 25000, 50000]) {
      const color = altitudeToColor(val as unknown as number | null);
      expect(color).not.toContain("NaN");
    }
  });

  it("returns blue-ish for 0ft", () => {
    const color = altitudeToColor(0);
    expect(color).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
    // At 0ft ratio=0, t=0 → interpolate [0,0,255] to [0,255,255] at t=0 → rgb(0,0,255)
    expect(color).toBe("rgb(0,0,255)");
  });

  it("returns red-ish for 50000ft", () => {
    const color = altitudeToColor(50000);
    expect(color).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
    // At 50000ft ratio=1, t=1 in last bracket → rgb(255,0,0)
    expect(color).toBe("rgb(255,0,0)");
  });

  it("returns valid rgb string for 25000ft", () => {
    const color = altitudeToColor(25000);
    expect(color).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
  });

  it("clamps negative altitude to 0", () => {
    expect(altitudeToColor(-100)).toBe(altitudeToColor(0));
  });

  it("clamps altitude above 50000 to 50000", () => {
    expect(altitudeToColor(60000)).toBe(altitudeToColor(50000));
  });
});

describe("ALTITUDE_SCALE_STOPS", () => {
  it("covers range from 0 to 50000 ft", () => {
    expect(ALTITUDE_SCALE_STOPS[0].altitude).toBe(0);
    expect(ALTITUDE_SCALE_STOPS[ALTITUDE_SCALE_STOPS.length - 1].altitude).toBe(50000);
  });

  it("has valid RGB colors for all stops", () => {
    for (const stop of ALTITUDE_SCALE_STOPS) {
      expect(stop.color).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
    }
  });

  it("has at least 5 stops for a smooth gradient", () => {
    expect(ALTITUDE_SCALE_STOPS.length).toBeGreaterThanOrEqual(5);
  });

  it("has altitudes in ascending order", () => {
    for (let i = 1; i < ALTITUDE_SCALE_STOPS.length; i++) {
      expect(ALTITUDE_SCALE_STOPS[i].altitude).toBeGreaterThan(ALTITUDE_SCALE_STOPS[i - 1].altitude);
    }
  });
});

describe("densityColor", () => {
  it("returns low opacity for 0", () => {
    const { fillOpacity } = densityColor(0);
    expect(fillOpacity).toBeCloseTo(0.12, 2);
  });

  it("returns high opacity for 1", () => {
    const { fillOpacity } = densityColor(1);
    expect(fillOpacity).toBeCloseTo(0.34, 2);
  });

  it("returns mid-range values for 0.5", () => {
    const { color, fillOpacity } = densityColor(0.5);
    expect(color).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
    expect(fillOpacity).toBeGreaterThan(0.12);
    expect(fillOpacity).toBeLessThan(0.34);
  });

  it("returns rgb string format", () => {
    const { color } = densityColor(0.3);
    expect(color).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
  });
});

describe("cachedAltitudeToColor", () => {
  beforeEach(() => {
    clearColorCache();
  });

  it("returns same result as altitudeToColor for all test values", () => {
    const testValues = [null, 0, 100, 6250, 12500, 18750, 25000, 31250, 37500, 43750, 50000];
    for (const val of testValues) {
      expect(cachedAltitudeToColor(val)).toBe(altitudeToColor(val));
    }
  });

  it("handles undefined the same as altitudeToColor (legacy 2-element positions)", () => {
    expect(cachedAltitudeToColor(undefined as unknown as number | null)).toBe(
      altitudeToColor(undefined as unknown as number | null),
    );
  });

  it("returns cached result on second call (same reference)", () => {
    const first = cachedAltitudeToColor(35000);
    const second = cachedAltitudeToColor(35000);
    expect(first).toBe(second);
    expect(first).toBe(altitudeToColor(35000));
  });

  it("does not grow beyond 512 entries", () => {
    // Fill cache with 600 unique altitude values
    for (let i = 0; i < 600; i++) {
      cachedAltitudeToColor(i);
    }
    // Should still return correct results after eviction
    expect(cachedAltitudeToColor(0)).toBe(altitudeToColor(0));
    expect(cachedAltitudeToColor(50000)).toBe(altitudeToColor(50000));
  });

  it("clearColorCache resets the cache", () => {
    cachedAltitudeToColor(10000);
    clearColorCache();
    // After clearing, should still return correct result (recomputed)
    expect(cachedAltitudeToColor(10000)).toBe(altitudeToColor(10000));
  });
});

describe("contrastRatio", () => {
  it("is 21 for black on white and 1 for a colour on itself", () => {
    expect(contrastRatio("rgb(0,0,0)", "#ffffff")).toBeCloseTo(21, 1);
    expect(contrastRatio("#0f172a", "#0f172a")).toBeCloseTo(1, 6);
  });

  it("reads shorthand hex", () => {
    expect(contrastRatio("#fff", "#000")).toBeCloseTo(21, 1);
  });

  it("confirms pure blue is unreadable on the dark label background", () => {
    expect(contrastRatio("rgb(0,0,255)", "#0f172a")).toBeLessThan(3);
  });
});

describe("readableOn", () => {
  const BG = "#0f172a";

  it("lightens a too-dark colour just enough to reach the target contrast", () => {
    const fixed = readableOn("rgb(0,0,255)", BG, 4.5);
    expect(contrastRatio(fixed, BG)).toBeGreaterThanOrEqual(4.5);
    // Just enough: well short of white, and still recognisably blue.
    expect(contrastRatio(fixed, BG)).toBeLessThan(5.5);
    const [r, g, b] = fixed.match(/\d+/g)!.map(Number);
    expect(b).toBeGreaterThan(r);
    expect(b).toBeGreaterThan(g);
  });

  it("leaves colours that already pass untouched", () => {
    expect(readableOn("rgb(255,255,0)", BG, 4.5)).toBe("rgb(255,255,0)");
    expect(readableOn("rgb(0,255,255)", BG, 4.5)).toBe("rgb(0,255,255)");
    expect(readableOn("#888888", BG, 4.5)).toBe("#888888");
  });

  it("makes the whole dark altitude scale readable on the label background", () => {
    for (let alt = 0; alt <= 50000; alt += 1000) {
      const c = readableOn(altitudeToColor(alt, "dark"), BG, 4.5);
      expect(contrastRatio(c, BG)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("light-theme altitude scale (tar1090 ColorByAlt)", () => {
  const rgbOf = (c: string) => c.match(/\d+/g)!.slice(0, 3).map(Number) as [number, number, number];
  /** Hue in degrees, 0..360. */
  const hueOf = (c: string) => {
    const [r, g, b] = rgbOf(c).map(v => v / 255);
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    if (d === 0) return 0;
    const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return (h * 60 + 360) % 360;
  };
  const distance = (a: string, b: string) => {
    const [x, y] = [rgbOf(a), rgbOf(b)];
    return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
  };
  const light = (alt: number) => altitudeToColor(alt, "light");

  it("returns an rgb() string", () => {
    expect(light(12_000)).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
  });

  it("runs orange → yellow → green → blue → magenta as altitude rises", () => {
    expect(hueOf(light(0))).toBeCloseTo(20, -1);
    expect(hueOf(light(6_000))).toBeCloseTo(54, -1);
    expect(hueOf(light(11_000))).toBeCloseTo(140, -1);
    expect(hueOf(light(25_000))).toBeGreaterThan(200);
    expect(hueOf(light(25_000))).toBeLessThan(240);
    expect(hueOf(light(40_000))).toBeCloseTo(300, -1);
  });

  it("tells neighbouring altitude bands apart", () => {
    // RGB distances of the old navy→crimson ramp: 16, 25 and 70. Each bound is
    // 1.5x that, so the old scale fails all three.
    expect(distance(light(2_000), light(4_000))).toBeGreaterThan(24);
    expect(distance(light(6_000), light(9_000))).toBeGreaterThan(37);
    expect(distance(light(20_000), light(30_000))).toBeGreaterThan(105);
  });

  it("stays visible on the OSM land colour at every altitude", () => {
    for (let alt = 0; alt <= 51_000; alt += 500) {
      expect(contrastRatio(light(alt), OSM_LAND), `${alt} ft`).toBeGreaterThanOrEqual(3);
    }
  });

  it("clamps below the first and above the last stop", () => {
    expect(light(-500)).toBe(light(0));
    expect(light(60_000)).toBe(light(51_000));
  });

  it("legend stops are the scale itself", () => {
    const stops = altitudeScaleStops("light");
    expect(stops.length).toBeGreaterThanOrEqual(8);
    for (const s of stops) expect(s.color).toBe(light(s.altitude));
  });

  it("leaves the dark scale and the unknown colour alone", () => {
    expect(altitudeToColor(0, "dark")).toBe("rgb(0,0,255)");
    expect(altitudeToColor(null, "light")).toBe("#888888");
  });
});
