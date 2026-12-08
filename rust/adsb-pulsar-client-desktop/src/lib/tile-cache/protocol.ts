import type { TileConfig } from "../basemap";
import type { CacheContext } from "./context";
import type { TileCoord } from "./geometry";
import { fillTileUrl, tileKey, type TileProvider } from "./keys";
import { loadTile } from "./loadTile";
import { findCachedAncestor, renderCrop as drawCrop } from "./overzoom";

/**
 * The tile cache as a MapLibre protocol: a raster source whose tiles are
 * `cached://<provider>/{z}/{x}/{y}` is served from IndexedDB, filled from the
 * network on a miss (MAP_ENGINES.md -> Cache policy). In order: read-through
 * cache, then the nearest cached ancestor cropped and scaled up (offline, past
 * the downloaded zoom), then the plain URL, which the HTTP cache may still hold.
 *
 * The URL carries the provider, never the real URL: the cache keys tiles by
 * provider (`tileKey`), and the CARTO URL carries an API key.
 */
export const CACHED_PROTOCOL = "cached";

export function cachedTileUrl(provider: TileProvider): string {
  return `${CACHED_PROTOCOL}://${provider}/{z}/{x}/{y}`;
}

const PATTERN = /^cached:\/\/([a-z0-9-]+)\/(\d+)\/(\d+)\/(\d+)$/;

export function parseCachedTileUrl(url: string): { provider: TileProvider; coord: TileCoord } | null {
  const m = PATTERN.exec(url);
  if (!m) return null;
  return { provider: m[1] as TileProvider, coord: { z: Number(m[2]), x: Number(m[3]), y: Number(m[4]) } };
}

/** The subset of MapLibre's `RequestParameters` and response the handler uses. */
export interface TileRequest {
  url: string;
}
export interface TileResponse {
  data: ArrayBuffer;
}
export type TileHandler = (request: TileRequest, abort: AbortController) => Promise<TileResponse>;

export interface CachedTileHandlerDeps {
  /** The provider's current config, asked per tile so a theme or key change applies at once. */
  tile: (provider: TileProvider) => TileConfig | undefined;
  context: () => CacheContext;
  retina: () => boolean;
  /** Draws an ancestor crop as a full tile; canvas in the browser, a stand-in in tests. */
  renderCrop?: typeof drawCrop;
}

export function createCachedTileHandler({ tile, context, retina, renderCrop = drawCrop }: CachedTileHandlerDeps): TileHandler {
  return async (request) => {
    const parsed = parseCachedTileUrl(request.url);
    if (!parsed) throw new Error(`not a cached:// tile URL: ${request.url}`);
    const { provider, coord } = parsed;
    const config = tile(provider);
    if (!config) throw new Error(`no tile source for provider "${provider}"`);

    const hiDpi = retina() && config.url.includes("{r}");
    const url = fillTileUrl(config, coord, hiDpi);
    const ctx = context();
    const store = await ctx.store;
    try {
      const blob = await loadTile({
        key: tileKey(provider, coord.z, coord.x, coord.y, hiDpi),
        provider,
        coord,
        url,
        store,
        enabled: ctx.enabled,
        footprint: ctx.footprint,
        onStored: ctx.onStored,
        onStoreError: ctx.onStoreError,
      });
      return { data: await blob.arrayBuffer() };
    } catch {
      // Network down (or a bad response): try the cached ancestor below.
    }
    try {
      const found = store && (await findCachedAncestor(store, provider, coord, hiDpi));
      if (found) {
        const blob = await renderCrop(found.blob, found.crop, hiDpi ? 512 : 256);
        return { data: await blob.arrayBuffer() };
      }
    } catch {
      // No canvas, or an undecodable image: fall through.
    }
    const res = await fetch(url, { mode: "cors" });
    if (!res.ok) throw new Error(`tile ${provider}/${coord.z}/${coord.x}/${coord.y}: HTTP ${res.status}`);
    return { data: await res.arrayBuffer() };
  };
}

const SLOT = "__adsbCachedTileProtocol";

/**
 * `addProtocol` is global to MapLibre, not per map. Register a forwarder
 * once, kept on `globalThis` (a module variable would be reset by Fast
 * Refresh and register twice), and let every later call only swap the
 * handler it forwards to.
 */
export function registerCachedProtocol(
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
  maplibre.addProtocol(CACHED_PROTOCOL, (request, abort) => fresh.handler(request, abort));
}
