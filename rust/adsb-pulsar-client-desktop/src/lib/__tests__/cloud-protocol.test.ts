import { describe, expect, it, vi } from "vitest";
import { cloudTileUrl } from "../clouds";
import { CLOUD_TILE_MARGIN, CLOUD_TILE_SIZE, createCloudTileHandler, registerCloudProtocol, type DecodedImage } from "../cloud-protocol";

const T_CLM = "2026-12-10T20:15:00Z";
const T_IR = "2026-12-10T20:20:00Z";
const BBOX = "0,5000000,400000,5400000";
const maskUrl = cloudTileUrl("mask", "dark", { clm: T_CLM, ir: T_IR }).replace("{bbox-epsg-3857}", BBOX);
const topUrl = cloudTileUrl("top", "light", { cth: T_CLM }).replace("{bbox-epsg-3857}", BBOX);
const FULL = CLOUD_TILE_SIZE + 2 * CLOUD_TILE_MARGIN;

/** Stand-ins: the "PNG" is the layer name; decoding paints a uniform image of the layer's colour. */
const COLOURS: Record<string, number[]> = {
  "msg_fes:clm": [255, 255, 255, 255],
  "mtg_fd:ir105_hrfi": [230, 230, 230, 255],
  "msg_fes:cth": [0, 146, 255, 255],
};
const layerOf = (url: string) => new URL(url).searchParams.get("layers")!;

function deps() {
  const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
    async (url) => new Response(layerOf(url), { headers: { "content-type": "image/png" } }),
  );
  const decode = vi.fn(async (png: ArrayBuffer): Promise<DecodedImage> => {
    const c = COLOURS[new TextDecoder().decode(png)];
    return { width: FULL, height: FULL, rgba: new Uint8ClampedArray(FULL * FULL * 4).map((_, i) => c[i % 4]) };
  });
  const encode = vi.fn(async (rgba: Uint8ClampedArray, size: number) => {
    void size;
    return rgba.buffer as ArrayBuffer;
  });
  return { fetch, decode, encode };
}

describe("createCloudTileHandler", () => {
  it("cloud cover: fetches the mask and the infrared, each at its frame, with a margin", async () => {
    const d = deps();
    const res = await createCloudTileHandler(d)({ url: maskUrl }, new AbortController());
    const urls = d.fetch.mock.calls.map(([u]) => new URL(u).searchParams);
    expect(urls.map((p) => [p.get("layers"), p.get("time")])).toEqual([
      ["msg_fes:clm", T_CLM],
      ["mtg_fd:ir105_hrfi", T_IR],
    ]);
    for (const p of urls) {
      expect(p.get("width")).toBe(String(FULL));
      const [minx, , maxx] = p.get("bbox")!.split(",").map(Number);
      expect(minx).toBeLessThan(0);
      expect(maxx).toBeGreaterThan(400_000);
    }
    // Encoded at the tile's own size: white, fully dense (cold infrared).
    expect(d.encode.mock.calls[0][1]).toBe(CLOUD_TILE_SIZE);
    const out = new Uint8ClampedArray(res.data);
    expect(out.length).toBe(CLOUD_TILE_SIZE * CLOUD_TILE_SIZE * 4);
    expect([out[0], out[3]]).toEqual([255, 255]);
  });

  it("cloud tops: one request, recoloured in the theme's altitude colours", async () => {
    const d = deps();
    await createCloudTileHandler(d)({ url: topUrl }, new AbortController());
    expect(d.fetch).toHaveBeenCalledOnce();
    expect(layerOf(d.fetch.mock.calls[0][0])).toBe("msg_fes:cth");
    const rgba = d.encode.mock.calls[0][0];
    expect(rgba[3]).toBe(255);
  });

  it("passes MapLibre's abort on to every download", async () => {
    const d = deps();
    const abort = new AbortController();
    await createCloudTileHandler(d)({ url: maskUrl }, abort);
    for (const [, init] of d.fetch.mock.calls) expect(init?.signal).toBe(abort.signal);
  });

  it("fails on an HTTP error rather than drawing an error page", async () => {
    const d = deps();
    const handler = createCloudTileHandler({ ...d, fetch: async () => new Response("no", { status: 503 }) });
    await expect(handler({ url: topUrl }, new AbortController())).rejects.toThrow(/503/);
    expect(d.decode).not.toHaveBeenCalled();
  });

  it("fails when the server answers a WMS exception (XML) with HTTP 200", async () => {
    const handler = createCloudTileHandler({
      ...deps(),
      fetch: async () => new Response("<ServiceExceptionReport/>", { headers: { "content-type": "text/xml" } }),
    });
    await expect(handler({ url: topUrl }, new AbortController())).rejects.toThrow(/text\/xml/);
  });

  it("fails on an image of the wrong size rather than misplacing it", async () => {
    const handler = createCloudTileHandler({ ...deps(), decode: async () => ({ width: 10, height: 10, rgba: new Uint8ClampedArray(400) }) });
    await expect(handler({ url: topUrl }, new AbortController())).rejects.toThrow(/size|×/);
  });
});

describe("registerCloudProtocol", () => {
  it("registers once per page, then only swaps the handler (Fast Refresh)", async () => {
    const addProtocol = vi.fn();
    const scope: Record<string, unknown> = {};
    const first = vi.fn(async () => ({ data: new ArrayBuffer(1) }));
    const second = vi.fn(async () => ({ data: new ArrayBuffer(2) }));
    registerCloudProtocol({ addProtocol }, first, scope);
    registerCloudProtocol({ addProtocol }, second, scope);
    expect(addProtocol).toHaveBeenCalledTimes(1);
    expect(addProtocol.mock.calls[0][0]).toBe("clouds");
    await addProtocol.mock.calls[0][1]({ url: topUrl }, new AbortController());
    expect(second).toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
  });
});
