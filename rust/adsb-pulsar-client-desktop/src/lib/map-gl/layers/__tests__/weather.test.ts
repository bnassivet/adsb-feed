import { describe, it, expect } from "vitest";
import type { BitmapLayer, IconLayer, LineLayer } from "@deck.gl/layers";
import { BARB_SIZE, levelAltitudeM, screenSpawner, windBarbData, windBarbLayer, WindTrails, windParticleLayer, TRAIL_KEEP, windFieldLayer, WIND_FIELD_OPACITY, PARTICLE_NEUTRAL_RGBA, DEFAULT_WIND_PARTICLE_OPACITY } from "../weather";
import { hpaToPressureAltitudeFt, pressureAltitudeToHpa, type WeatherSnapshot, type WindFields } from "@/lib/weather";
import { windBarbSvg } from "@/lib/wind-barb";
import { createParticles, PARTICLE_COLORS, PARTICLE_FADE_S, speedBucket } from "@/lib/wind-particles";
import { screenHeading } from "../../screen-heading";

const uniform = (dir: number, speed: number, n = 4): WindFields => ({ wind_dir_deg: Array(n).fill(dir), wind_speed_kt: Array(n).fill(speed) });
const snapshot: WeatherSnapshot = {
  version: 1,
  source: "open-meteo",
  attribution: "",
  model: "best_match",
  fetched_at_ms: 0,
  valid_time_ms: 0,
  grid: { lat0: 46, lon0: -3, dlat: 1, dlon: 1, nlat: 2, nlon: 2 },
  surface: { ...uniform(270, 10), mslp_hpa: [1013.2, 1013, 1013, null as unknown as number] },
  levels: { "250": { wind_dir_deg: [270, 90, 0, null as unknown as number], wind_speed_kt: [62, 3, 100, 10] } },
};

describe("hpaToPressureAltitudeFt", () => {
  it("inverts pressureAltitudeToHpa on both sides of the tropopause", () => {
    for (const ft of [0, 10_000, 34_000, 45_000]) expect(hpaToPressureAltitudeFt(pressureAltitudeToHpa(ft))).toBeCloseTo(ft, 3);
  });
});

describe("levelAltitudeM", () => {
  it("puts the surface on the ground and a pressure level at its ISA height", () => {
    expect(levelAltitudeM("surface")).toBe(0);
    expect(levelAltitudeM(250)).toBeCloseTo(hpaToPressureAltitudeFt(250) * 0.3048, 6);
  });
});

describe("windBarbData", () => {
  const data = windBarbData(snapshot, 250, "dark");

  it("one barb per grid point with a wind, at the level's altitude", () => {
    expect(data).toHaveLength(3);
    expect(data[0].position).toEqual([-3, 46, levelAltitudeM(250)]);
    expect(data[0].dirDeg).toBe(270);
  });

  it("draws the glyph pointing north (the layer turns it), shared by speed to the nearest 5 kt", () => {
    const [a, , c] = data;
    expect(a.icon.id).toBe("barb-dark-60");
    expect(decodeURIComponent(a.icon.url.split(",")[1])).toBe(windBarbSvg({ dirDeg: 0, speedKt: 60 }, "#e2e8f0", BARB_SIZE));
    expect(a.icon).toMatchObject({ width: BARB_SIZE, height: BARB_SIZE, anchorX: BARB_SIZE / 2, anchorY: BARB_SIZE / 2 });
    expect(c.icon.id).toBe("barb-dark-100");
    expect(windBarbData(snapshot, 250, "light")[0].icon.id).toBe("barb-light-60");
  });

  it("describes the level, the wind and the pressure", () => {
    expect(data[0].tooltip).toContain("FL340");
    expect(data[0].tooltip).toContain("270° / 62 kt");
    expect(data[0].tooltip).toContain("1013.2 hPa");
    expect(data[2].tooltip).toContain("MSL pressure: <span style=\"color:#fff\">1013.0 hPa");
  });

  it("is empty for a level the snapshot lacks", () => {
    expect(windBarbData(snapshot, 500, "dark")).toEqual([]);
  });
});

describe("windBarbLayer", () => {
  it("faces the camera and turns each barb into the wind as seen on screen", () => {
    const layer = windBarbLayer(windBarbData(snapshot, 250, "dark"), { camera: { bearing: 30, pitch: 40 } }) as IconLayer;
    expect(layer.props.billboard).toBe(true);
    expect(layer.props.pickable).toBe(true);
    const getAngle = layer.props.getAngle as (d: { dirDeg: number }) => number;
    expect(getAngle({ dirDeg: 270 })).toBeCloseTo(-screenHeading(270, 30, 40));
    expect(layer.props.updateTriggers).toMatchObject({ getAngle: [30, 40] });
  });
});

describe("WindTrails", () => {
  const bounds = { south: 46, west: -3, north: 47, east: -2 };
  const make = () => {
    const p = createParticles(2, bounds, () => 0.5);
    p.speedKt.fill(65);
    return p;
  };

  it("draws nothing for a particle just seeded: it has no past", () => {
    const p = make();
    const trails = new WindTrails(4);
    const out = trails.record(p, 1000, "dark");
    expect(out.length).toBe(0);
  });

  it("joins each particle's recent positions, newest brightest, fading by TRAIL_KEEP", () => {
    const p = make();
    const trails = new WindTrails(4);
    trails.record(p, 1000, "dark");
    p.reborn.fill(0);
    p.lon[0] += 0.1;
    let out = trails.record(p, 1000, "dark");
    // Particle 1 did not move: a zero-length segment is skipped.
    expect(out.length).toBe(1);
    expect(Array.from(out.source.slice(0, 3))).toEqual([Math.fround(p.lon[0] - 0.1), Math.fround(p.lat[0]), 1000]);
    expect(Array.from(out.target.slice(0, 3))).toEqual([Math.fround(p.lon[0]), Math.fround(p.lat[0]), 1000]);
    const bucket = speedBucket(65);
    const alpha = Number(PARTICLE_COLORS.dark[bucket].match(/[\d.]+\)$/)![0].slice(0, -1));
    expect(out.color[3]).toBe(Math.round(alpha * 255));

    p.lon[0] += 0.1;
    out = trails.record(p, 1000, "dark");
    expect(out.length).toBe(2);
    // Newest first, then the older one faded by one frame.
    expect(out.color[7]).toBe(Math.round(alpha * TRAIL_KEEP * 255));
  });

  it("keeps at most trailLength segments a particle", () => {
    const p = make();
    const trails = new WindTrails(3);
    trails.record(p, 0, "dark");
    p.reborn.fill(0);
    for (let i = 0; i < 6; i++) {
      p.lon[0] += 0.01;
      trails.record(p, 0, "dark");
    }
    expect(trails.record(p, 0, "dark").length).toBeLessThanOrEqual(3);
  });

  it("forgets a particle's past when it respawns, so no streak crosses the map", () => {
    const p = make();
    const trails = new WindTrails(4);
    trails.record(p, 0, "dark");
    p.reborn.fill(0);
    p.lon[0] += 0.1;
    trails.record(p, 0, "dark");
    p.reborn[0] = 1;
    p.lon[0] = -2.9;
    expect(trails.record(p, 0, "dark").length).toBe(0);
  });

  // After a move the map seeds a new set of particles, the same size. The
  // first simulation step clears their "reborn" flags before anything is
  // recorded, so the trails must notice the new set itself -- or new particle
  // i is drawn joined to old particle i: a long line per particle, flashing.
  it("forgets every trail when handed a new set of particles", () => {
    const old = make();
    const trails = new WindTrails(4);
    trails.record(old, 0, "dark");
    old.reborn.fill(0);
    old.lon[0] += 0.1;
    trails.record(old, 0, "dark");

    const fresh = createParticles(2, bounds, () => 0.9);
    fresh.reborn.fill(0);
    expect(trails.record(fresh, 0, "dark").length).toBe(0);
  });

  // deck.gl applies props when it renders and skips uploading a buffer it
  // already holds: an array reused across frames could be drawn with another
  // frame's length over stale GPU data -- lines flashing during a pan.
  it("hands out a new array of exactly this frame's segments, every frame", () => {
    const p = make();
    const trails = new WindTrails(4);
    trails.record(p, 0, "dark");
    p.reborn.fill(0);
    p.lon[0] += 0.1;
    const frames = [1, 2, 3].map(() => {
      p.lon[0] += 0.1;
      return trails.record(p, 0, "dark");
    });
    for (const f of frames) {
      expect(f.source.length).toBe(f.length * 3);
      expect(f.target.length).toBe(f.length * 3);
      expect(f.color.length).toBe(f.length * 4);
    }
    expect(new Set(frames.map((f) => f.source)).size).toBe(3);
  });
});

describe("windParticleLayer", () => {
  it("is a binary line layer, never picked", () => {
    const p = createParticles(1, { south: 46, west: -3, north: 47, east: -2 }, () => 0.5);
    const layer = windParticleLayer(new WindTrails(2).record(p, 0, "dark")) as LineLayer;
    expect(layer.id).toBe("wind-particles");
    expect(layer.props.pickable).toBe(false);
    expect(layer.props.widthUnits).toBe("pixels");
    expect((layer.props.data as { attributes: object }).attributes).toHaveProperty("getSourcePosition");
  });

  it("is drawn at full strength by default, as before the slider existed", () => {
    const p = createParticles(1, { south: 46, west: -3, north: 47, east: -2 }, () => 0.5);
    const layer = windParticleLayer(new WindTrails(2).record(p, 0, "dark")) as LineLayer;
    expect(DEFAULT_WIND_PARTICLE_OPACITY).toBe(1);
    expect(layer.props.opacity).toBe(1);
  });

  it("takes the opacity it is given, over the trails' own fade", () => {
    const p = createParticles(1, { south: 46, west: -3, north: 47, east: -2 }, () => 0.5);
    const layer = windParticleLayer(new WindTrails(2).record(p, 0, "dark"), { opacity: 0.3 }) as LineLayer;
    expect(layer.props.opacity).toBe(0.3);
  });
});

describe("screenSpawner", () => {
  const bounds = { south: 46, west: -3, north: 47, east: -2 };
  // A fake camera: x across the bounds' longitudes, y down its latitudes,
  // except the top tenth of the screen, which is sky.
  const unproject = (x: number, y: number): [number, number] | null =>
    y < 10 ? null : [-3 + x / 100, 47 - (y - 10) / 90];

  it("seeds at a random screen point, unprojected", () => {
    const spawn = screenSpawner(unproject, 100, 100, bounds);
    const out = [0, 0];
    const values = [0.5, 0.55];
    let i = 0;
    expect(spawn(() => values[i++], out)).toBe(true);
    expect(out[1]).toBeCloseTo(-2.5);
    expect(out[0]).toBeCloseTo(47 - 45 / 90);
  });

  it("retries points in the sky or off the grid, then gives up", () => {
    const spawn = screenSpawner(unproject, 100, 100, bounds);
    const out = [0, 0];
    const values = [0.5, 0.01, 0.5, 0.5];
    let i = 0;
    expect(spawn(() => values[i++], out)).toBe(true);
    expect(i).toBe(4);
    expect(screenSpawner(() => [10, 10], 100, 100, bounds)(() => 0.5, out)).toBe(false);
  });
});

describe("WindTrails neutral palette", () => {
  it("paints every segment the theme's neutral colour when the field carries the speed", () => {
    const p = createParticles(1, { south: 46, west: -3, north: 47, east: -2 }, () => 0.5);
    p.speedKt.fill(110); // the red bucket in the speed palette
    const trails = new WindTrails(4);
    trails.record(p, 0, "dark", { palette: "neutral" });
    p.reborn.fill(0);
    p.lon[0] += 0.1;
    const out = trails.record(p, 0, "dark", { palette: "neutral" });
    const [r, g, b] = PARTICLE_NEUTRAL_RGBA.dark;
    expect(Array.from(out.color.slice(0, 3))).toEqual([r, g, b]);
  });
});

describe("WindTrails in a light wind", () => {
  const bounds = { south: 46, west: -3, north: 47, east: -2 };
  const DEG_PER_PX = 0.01;
  /** One particle, mid-life, stepped east by `px` screen pixels per frame for `frames` frames. */
  function drift(px: number, frames: number, trails = new WindTrails(16)) {
    const p = createParticles(1, bounds, () => 0.5);
    p.speedKt.fill(5);
    p.lat[0] = 0; // on the equator a pixel is DEG_PER_PX both ways
    trails.record(p, 0, "dark", { degPerPx: DEG_PER_PX });
    p.reborn.fill(0);
    let out = trails.record(p, 0, "dark", { degPerPx: DEG_PER_PX });
    for (let f = 0; f < frames; f++) {
      p.lon[0] += px * DEG_PER_PX;
      out = trails.record(p, 0, "dark", { degPerPx: DEG_PER_PX });
    }
    return { p, out };
  }
  const lengthPx = (out: ReturnType<typeof drift>["out"], i: number) =>
    Math.hypot(out.target[3 * i] - out.source[3 * i], out.target[3 * i + 1] - out.source[3 * i + 1]) / DEG_PER_PX;

  // A segment shorter than a pixel only sometimes covers one: each frame the
  // trail lights a different set of pixels, and a slow particle flickers.
  it("joins sub-pixel steps into segments of at least a pixel", () => {
    const { out } = drift(0.1, 16);
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThan(16);
    for (let i = 0; i < out.length; i++) expect(lengthPx(out, i)).toBeGreaterThanOrEqual(1 - 1e-4);
  });

  it("still covers the whole trail, newest point first", () => {
    const { p, out } = drift(0.1, 16);
    expect(out.target[0]).toBeCloseTo(Math.fround(p.lon[0]), 6);
    let total = 0;
    for (let i = 0; i < out.length; i++) total += lengthPx(out, i);
    expect(total).toBeCloseTo(1.6, 3);
  });

  it("draws a trail shorter than a pixel as one pixel-long segment ending at the particle", () => {
    const { p, out } = drift(0.05, 6); // 0.3 px in all
    expect(out.length).toBe(1);
    expect(lengthPx(out, 0)).toBeCloseTo(1, 4);
    expect(out.target[0]).toBeCloseTo(Math.fround(p.lon[0]), 6);
  });

  it("leaves a fast particle's trail one segment per frame", () => {
    const { out } = drift(3, 8);
    expect(out.length).toBe(8);
  });

  it("draws nothing for a particle that has not moved at all", () => {
    expect(drift(0, 8).out.length).toBe(0);
  });

  it("dims a particle as it is born and as it dies", () => {
    const at = (age: number) => {
      const p = createParticles(1, bounds, () => 0.5);
      p.speedKt.fill(65);
      const trails = new WindTrails(4);
      trails.record(p, 0, "dark");
      p.reborn.fill(0);
      p.age[0] = age;
      p.lon[0] += 0.1;
      return trails.record(p, 0, "dark").color[3];
    };
    const maxAge = createParticles(1, bounds, () => 0.5).maxAge[0];
    const full = at(maxAge / 2);
    expect(at(PARTICLE_FADE_S / 4)).toBeLessThan(full / 2);
    expect(at(maxAge - PARTICLE_FADE_S / 4)).toBeLessThan(full / 2);
  });
});

describe("windFieldLayer", () => {
  const raster = {
    width: 3,
    height: 3,
    data: new Uint8ClampedArray(36),
    bounds: { south: 44, west: -4, north: 46, east: -2 },
  };

  it("is a bitmap over the raster's bounds, never picked", () => {
    const layer = windFieldLayer(raster, { level: "surface" }) as BitmapLayer;
    expect(layer.id).toBe("wind-field");
    expect(layer.props.pickable).toBe(false);
    expect(layer.props.bounds).toEqual([[-4, 44, 0], [-4, 46, 0], [-2, 46, 0], [-2, 44, 0]]);
    expect(layer.props.opacity).toBe(WIND_FIELD_OPACITY);
  });

  it("sits at the level's altitude, with the barbs and particles", () => {
    const layer = windFieldLayer(raster, { level: 250, opacity: 0.4 }) as BitmapLayer;
    const z = levelAltitudeM(250);
    expect((layer.props.bounds as unknown as number[][]).every((corner) => corner[2] === z)).toBe(true);
    expect(layer.props.opacity).toBe(0.4);
  });

  it("hands deck.gl the pixels and their size", () => {
    const layer = windFieldLayer(raster, { level: "surface" }) as BitmapLayer;
    const image = layer.props.image as unknown as { width: number; height: number; data: Uint8ClampedArray };
    expect(image.width).toBe(3);
    expect(image.height).toBe(3);
    expect(image.data).toBe(raster.data);
  });

  it("reuses the image for the same raster, so a camera move does not re-upload the texture", () => {
    const a = windFieldLayer(raster, { level: "surface" }) as BitmapLayer;
    const b = windFieldLayer(raster, { level: "surface", opacity: 0.3 }) as BitmapLayer;
    expect(b.props.image).toBe(a.props.image);
    const other = windFieldLayer({ ...raster }, { level: "surface" }) as BitmapLayer;
    expect(other.props.image).not.toBe(a.props.image);
  });
});
