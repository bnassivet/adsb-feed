/**
 * Clouds from Meteosat, as EUMETSAT's EUMETView WMS serves them
 * (`view.eumetsat.int`, no key, no fees). Two products:
 *
 * - `mask` (cloud cover): *where* from the MSG Cloud Mask (`clm`, every 15
 *   min), *how dense* from MTG's 1 km infrared (`ir`, IR 10.5 µm, every 10 min).
 * - `top` (cloud-top height): MSG `cth`, decoded and smoothed, in the
 *   aircraft's altitude colours.
 *
 * Neither is shown as served: tiles go through the `clouds://` protocol
 * (`cloud-protocol.ts`), which fetches the real images and redraws them
 * (`cloud-raster.ts`). Three kinds of URL, all built here:
 *
 * - capabilities (`capabilitiesUrl`): the latest frame of one layer, polled;
 * - tile (`cloudTileUrl`): what the map style names; it carries the product,
 *   the theme and each layer's frame, so a new frame or a theme switch is a
 *   new URL and no cache shows a stale tile;
 * - GetMap (`wmsGetMapUrl`): the real request the protocol makes from it.
 */
import type { MapTheme } from "./colors";
import type { Bbox } from "./cloud-raster";

export type CloudProduct = "mask" | "top";
export type CloudLayer = "clm" | "ir" | "cth";
export type CloudTimes = Partial<Record<CloudLayer, string>>;

export const CLOUDS_HOST = "https://view.eumetsat.int";
export const CLOUDS_WMS_URL = `${CLOUDS_HOST}/geoserver/wms`;
export const CLOUDS_ATTRIBUTION = 'Clouds © <a href="https://www.eumetsat.int">EUMETSAT</a>';
export const DEFAULT_CLOUDS_OPACITY = 0.6;
export const DEFAULT_CLOUD_PRODUCT: CloudProduct = "mask";
/** Frames come every 10-15 min; checking every 5 picks each up within a third of that. */
export const CLOUDS_REFRESH_MS = 5 * 60_000;
/** MapLibre zoom. Meteosat pixels are 1-5 km here: past this, overzoom rather than ask again. */
export const CLOUDS_MAX_ZOOM = 7;

const LAYERS: Record<CloudLayer, { workspace: string; name: string }> = {
  clm: { workspace: "msg_fes", name: "clm" },
  ir: { workspace: "mtg_fd", name: "ir105_hrfi" },
  cth: { workspace: "msg_fes", name: "cth" },
};

export const PRODUCT_LAYERS: Record<CloudProduct, readonly CloudLayer[]> = {
  mask: ["clm", "ir"],
  top: ["cth"],
};

export const CLOUD_PRODUCT_LABELS: Record<CloudProduct, string> = {
  mask: "Cloud cover",
  top: "Cloud-top height",
};

export const layerName = (l: CloudLayer) => `${LAYERS[l].workspace}:${LAYERS[l].name}`;

/** The layer-scoped service: ~6 KB, where the whole server's is ~280 KB. */
export function capabilitiesUrl(layer: CloudLayer): string {
  const { workspace, name } = LAYERS[layer];
  return `${CLOUDS_HOST}/geoserver/${workspace}/${name}/ows?service=WMS&version=1.3.0&request=GetCapabilities`;
}

/** The latest frame: the `time` dimension's default. */
export function parseLatestTime(xml: string): { timeIso: string; validTimeMs: number } | null {
  for (const m of xml.matchAll(/<Dimension\b([^>]*)>/g)) {
    const attrs = m[1];
    if (!/\bname="time"/.test(attrs)) continue;
    const d = /\bdefault="([^"]+)"/.exec(attrs);
    if (!d) return null;
    const ms = Date.parse(d[1]);
    return Number.isFinite(ms) ? { timeIso: d[1], validTimeMs: ms } : null;
  }
  return null;
}

export const CLOUD_PROTOCOL = "clouds";

export function cloudTileUrl(product: CloudProduct, theme: MapTheme, times: CloudTimes): string {
  const q = new URLSearchParams();
  for (const layer of PRODUCT_LAYERS[product]) q.set(layer, times[layer] ?? "");
  // MapLibre substitutes the token; URLSearchParams would escape its braces.
  return `${CLOUD_PROTOCOL}://${product}/${theme}?${q}&bbox={bbox-epsg-3857}`;
}

export interface CloudTileRequest {
  product: CloudProduct;
  theme: MapTheme;
  times: CloudTimes;
  bbox: Bbox;
}

const TILE_URL = new RegExp(`^${CLOUD_PROTOCOL}://(mask|top)/(dark|light)\\?(.*)$`);

/** A tile URL MapLibre has filled in, back to what it asks for. */
export function parseCloudTileUrl(url: string): CloudTileRequest {
  const m = TILE_URL.exec(url);
  if (!m) throw new Error(`not a ${CLOUD_PROTOCOL}:// tile URL: ${url}`);
  const product = m[1] as CloudProduct;
  const q = new URLSearchParams(m[3]);
  const times: CloudTimes = {};
  for (const layer of PRODUCT_LAYERS[product]) {
    const t = q.get(layer);
    if (!t) throw new Error(`cloud tile: no frame for ${layer}`);
    times[layer] = t;
  }
  const bbox = (q.get("bbox") ?? "").split(",").map(Number);
  if (bbox.length !== 4 || bbox.some((v) => !Number.isFinite(v))) throw new Error(`cloud tile: bad bbox in ${url}`);
  return { product, theme: m[2] as MapTheme, times, bbox: bbox as Bbox };
}

/** The real GetMap for one layer: square, Web Mercator, at that layer's frame. */
export function wmsGetMapUrl(layer: CloudLayer, time: string, bbox: Bbox, size: number): string {
  const q = new URLSearchParams({
    service: "WMS",
    request: "GetMap",
    version: "1.3.0",
    layers: layerName(layer),
    styles: "",
    format: "image/png",
    transparent: "true",
    crs: "EPSG:3857",
    width: String(size),
    height: String(size),
    time,
    bbox: bbox.join(","),
  });
  return `${CLOUDS_WMS_URL}?${q}`;
}
