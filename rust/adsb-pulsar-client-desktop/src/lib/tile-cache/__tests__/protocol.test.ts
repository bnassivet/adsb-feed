import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lonLatToTile } from "../geometry";
import type { CacheContext } from "../context";
import {
  cachedTileUrl,
  createCachedTileHandler,
  parseCachedTileUrl,
  registerCachedProtocol,
  CACHED_PROTOCOL,
} from "../protocol";
import { TileStore } from "../store";
import type { TileConfig } from "../../basemap";

const RX = { lat: 45.5, lon: -73.6 };
const ESRI: TileConfig = { provider: "esri-dark", url: "https://h/tile/{z}/{y}/{x}", attribution: "", maxZoom: 16 };
const CARTO: TileConfig = {
  provider: "carto-dark",
  url: "https://{s}.c/{z}/{x}/{y}{r}.png?key=k",
  subdomains: "abcd",
  attribution: "",
  maxZoom: 20,
};

let store: TileStore;
let seq = 0;
let fetchFn: ReturnType<typeof vi.fn>;
const png = () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "image/png" } });

beforeEach(async () => {
  store = await TileStore.open(`protocol-${seq++}`);
  fetchFn = vi.fn(async () => png());
  vi.stubGlobal("fetch", fetchFn);
});

afterEach(() => {
  store.close();
  vi.unstubAllGlobals();
});

function ctx(overrides: Partial<CacheContext> = {}): () => CacheContext {
  return () => ({
    store: Promise.resolve(store),
    enabled: true,
    footprint: { lat: RX.lat, lon: RX.lon, radiusNm: 500 },
    ...overrides,
  });
}

const near = () => ({ z: 8, ...lonLatToTile(RX.lat, RX.lon, 8) });
const request = (provider: string, c: { z: number; x: number; y: number }) => ({
  url: `cached://${provider}/${c.z}/${c.x}/${c.y}`,
});

describe("cached:// URLs", () => {
  it("is the template a MapLibre raster source uses", () => {
    expect(cachedTileUrl("esri-dark")).toBe("cached://esri-dark/{z}/{x}/{y}");
    expect(CACHED_PROTOCOL).toBe("cached");
  });

  it("parses back to provider and tile", () => {
    expect(parseCachedTileUrl("cached://carto-dark/7/64/43")).toEqual({
      provider: "carto-dark",
      coord: { z: 7, x: 64, y: 43 },
    });
  });

  it("rejects anything else", () => {
    expect(parseCachedTileUrl("https://h/7/64/43")).toBeNull();
    expect(parseCachedTileUrl("cached://esri-dark/7/64")).toBeNull();
    expect(parseCachedTileUrl("cached://esri-dark/a/b/c")).toBeNull();
  });
});

describe("createCachedTileHandler", () => {
  it("loads through the cache and returns the bytes", async () => {
    const handler = createCachedTileHandler({ tile: () => ESRI, context: ctx(), retina: () => false });
    const c = near();
    const res = await handler(request("esri-dark", c), new AbortController());
    expect(new Uint8Array(res.data)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(fetchFn).toHaveBeenCalledWith(`https://h/tile/8/${c.y}/${c.x}`, { mode: "cors" });
    expect(await store.has(`esri-dark/8/${c.x}/${c.y}`)).toBe(true);
  });

  it("serves a stored tile without the network", async () => {
    const handler = createCachedTileHandler({ tile: () => ESRI, context: ctx(), retina: () => false });
    const c = near();
    await handler(request("esri-dark", c), new AbortController());
    fetchFn.mockClear();
    await handler(request("esri-dark", c), new AbortController());
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("fills retina and subdomains the way prefetch does, and keys @2x separately", async () => {
    const handler = createCachedTileHandler({ tile: () => CARTO, context: ctx(), retina: () => true });
    const c = near();
    await handler(request("carto-dark", c), new AbortController());
    const url = fetchFn.mock.calls[0][0] as string;
    expect(url).toMatch(new RegExp(`^https://[abcd]\\.c/8/${c.x}/${c.y}@2x\\.png\\?key=k$`));
    expect(await store.has(`carto-dark/8/${c.x}/${c.y}@2x`)).toBe(true);
  });

  it("asks for the provider's current config on every tile (theme or key change)", async () => {
    let tile = ESRI;
    const handler = createCachedTileHandler({ tile: () => tile, context: ctx(), retina: () => false });
    tile = { ...ESRI, url: "https://other/{z}/{x}/{y}" };
    const c = near();
    await handler(request("esri-dark", c), new AbortController());
    expect(fetchFn.mock.calls[0][0]).toBe(`https://other/8/${c.x}/${c.y}`);
  });

  it("falls back to a cropped cached ancestor when the network is down", async () => {
    const parent = { z: 7, ...lonLatToTile(RX.lat, RX.lon, 7) };
    const child = near();
    const renderCrop = vi.fn(async () => new Blob([new Uint8Array([9, 9])], { type: "image/png" }));
    const handler = createCachedTileHandler({ tile: () => ESRI, context: ctx(), retina: () => false, renderCrop });
    await handler(request("esri-dark", parent), new AbortController());
    fetchFn.mockRejectedValue(new TypeError("offline"));
    const res = await handler(request("esri-dark", child), new AbortController());
    expect(new Uint8Array(res.data)).toEqual(new Uint8Array([9, 9]));
    expect(renderCrop).toHaveBeenCalledWith(expect.any(Blob), expect.objectContaining({ fsize: 0.5 }), 256);
  });

  it("rejects when nothing can serve the tile, so MapLibre shows no tile", async () => {
    fetchFn.mockRejectedValue(new TypeError("offline"));
    const handler = createCachedTileHandler({ tile: () => ESRI, context: ctx(), retina: () => false });
    await expect(handler(request("esri-dark", near()), new AbortController())).rejects.toThrow();
  });

  it("rejects an unknown provider", async () => {
    const handler = createCachedTileHandler({ tile: () => undefined, context: ctx(), retina: () => false });
    await expect(handler(request("nope", near()), new AbortController())).rejects.toThrow(/nope/);
  });
});

describe("registerCachedProtocol", () => {
  it("registers once, globally, and later calls only swap the handler", async () => {
    const addProtocol = vi.fn();
    const first = vi.fn(async () => ({ data: new ArrayBuffer(1) }));
    const second = vi.fn(async () => ({ data: new ArrayBuffer(2) }));
    const scope = {} as Record<string, unknown>;
    registerCachedProtocol({ addProtocol }, first, scope);
    registerCachedProtocol({ addProtocol }, second, scope);
    expect(addProtocol).toHaveBeenCalledTimes(1);
    expect(addProtocol.mock.calls[0][0]).toBe("cached");
    const registered = addProtocol.mock.calls[0][1];
    const res = await registered({ url: "cached://x/1/2/3" }, new AbortController());
    expect(res.data.byteLength).toBe(2);
    expect(first).not.toHaveBeenCalled();
  });
});
