/**
 * WMS GetMap tiles in Web Mercator, as MapLibre raster tile URLs. 512 px:
 * WMS servers are slow per request (EMODnet ~0.8 s a tile), so fewer, bigger
 * tiles. MapLibre fills `{bbox-epsg-3857}` per tile.
 */
export const WMS_TILE_SIZE = 512;

function wmsTileQuery(layers: string, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams({
    service: "WMS",
    request: "GetMap",
    version: "1.3.0",
    layers,
    styles: "",
    format: "image/png",
    transparent: "true",
    crs: "EPSG:3857",
    width: String(WMS_TILE_SIZE),
    height: String(WMS_TILE_SIZE),
    ...extra,
  });
  // MapLibre substitutes the token; URLSearchParams would escape its braces.
  return `${q}&bbox={bbox-epsg-3857}`;
}

export function wmsTileUrl(base: string, layers: string, extra: Record<string, string> = {}): string {
  return `${base}?${wmsTileQuery(layers, extra)}`;
}
