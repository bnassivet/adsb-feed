/**
 * `clouds://` tiles. EUMETSAT serves rendered PNGs only, and ignores
 * GeoServer's `interpolations`, so each tile is fetched here, with a margin,
 * redrawn by `renderCloudTile` (density for cloud cover, smoothed heights in
 * altitude colours for cloud tops) and handed back as PNG bytes.
 *
 * These tiles skip the tile cache: a frame lives 10-15 minutes, and the
 * cache is for offline base maps. The work runs on the main thread, where
 * MapLibre calls protocol handlers: ~15-30 ms a tile, when a frame arrives.
 */
import { renderCloudTile, expandBbox } from "./cloud-raster";
import { parseCloudTileUrl, PRODUCT_LAYERS, wmsGetMapUrl, CLOUD_PROTOCOL, type CloudLayer } from "./clouds";
import type { TileHandler } from "./tile-cache/protocol";

/** The tile MapLibre gets, and the margin fetched around it so the blur leaves no seams. */
export const CLOUD_TILE_SIZE = 512;
export const CLOUD_TILE_MARGIN = 48;

export interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

export interface CloudTileHandlerDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** PNG bytes to RGBA; canvas in the browser, a stand-in in tests. */
  decode: (png: ArrayBuffer) => Promise<DecodedImage>;
  /** RGBA (`size`²) to PNG bytes. */
  encode: (rgba: Uint8ClampedArray, size: number) => Promise<ArrayBuffer>;
}

export function createCloudTileHandler({ fetch, decode, encode }: CloudTileHandlerDeps): TileHandler {
  return async (request, abort) => {
    const tile = parseCloudTileUrl(request.url);
    const { bbox, size: full } = expandBbox(tile.bbox, CLOUD_TILE_MARGIN, CLOUD_TILE_SIZE);

    const load = async (layer: CloudLayer): Promise<[CloudLayer, Uint8ClampedArray]> => {
      const res = await fetch(wmsGetMapUrl(layer, tile.times[layer]!, bbox, full), { mode: "cors", signal: abort.signal });
      if (!res.ok) throw new Error(`cloud tile ${layer}: HTTP ${res.status}`);
      // GeoServer reports a bad request as an XML exception with HTTP 200.
      const type = res.headers.get("content-type") ?? "";
      if (type && !type.startsWith("image/")) throw new Error(`cloud tile ${layer}: ${type}, not an image`);
      const img = await decode(await res.arrayBuffer());
      if (img.width !== full || img.height !== full) {
        throw new Error(`cloud tile ${layer}: image is ${img.width}×${img.height}, not the ${full}×${full} size asked`);
      }
      return [layer, img.rgba];
    };
    const images = Object.fromEntries(await Promise.all(PRODUCT_LAYERS[tile.product].map(load)));

    const rgba = renderCloudTile(
      { product: tile.product, theme: tile.theme, bbox, full, margin: CLOUD_TILE_MARGIN, size: CLOUD_TILE_SIZE },
      images,
    );
    return { data: await encode(rgba, CLOUD_TILE_SIZE) };
  };
}

/** The browser's decoding. Needs OffscreenCanvas (WebKit 16.4+). */
export async function decodePngInCanvas(png: ArrayBuffer): Promise<DecodedImage> {
  const bitmap = await createImageBitmap(new Blob([png], { type: "image/png" }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("cloud tile: no 2D canvas");
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { width: canvas.width, height: canvas.height, rgba: data };
}

/** The browser's encoding. */
export async function encodePngInCanvas(rgba: Uint8ClampedArray, size: number): Promise<ArrayBuffer> {
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("cloud tile: no 2D canvas");
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), size, size), 0, 0);
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return blob.arrayBuffer();
}

const SLOT = "__adsbCloudProtocol";

/**
 * `addProtocol` is global to MapLibre: register a forwarder once, kept on
 * `globalThis` so Fast Refresh does not register twice, and let later calls
 * swap the handler it forwards to (as `registerCachedProtocol` does).
 */
export function registerCloudProtocol(
  maplibre: { addProtocol: (name: string, handler: TileHandler) => void },
  handler: TileHandler,
  scope: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): void {
  const slot = scope[SLOT] as { handler: TileHandler } | undefined;
  if (slot) {
    slot.handler = handler;
    return;
  }
  const fresh = { handler };
  scope[SLOT] = fresh;
  maplibre.addProtocol(CLOUD_PROTOCOL, (request, abort) => fresh.handler(request, abort));
}
