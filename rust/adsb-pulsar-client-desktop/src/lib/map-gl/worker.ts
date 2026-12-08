import { setWorkerUrl } from "maplibre-gl";

/**
 * MapLibre 6 resolves its worker relative to its own script, which webpack
 * rewrites into the page's URL, so the default points nowhere. `new URL(..,
 * import.meta.url)` makes webpack emit the worker file as an asset and hand
 * back its URL: the same in `next dev` (npm script or a named stack's
 * `npx next dev`) and in the static export, with no copy step. The worker is
 * self-contained (no imports), and same-origin, so `default-src 'self'`
 * covers it in the CSP.
 */
let configured = false;

export function configureMaplibreWorker(): void {
  if (configured) return;
  configured = true;
  setWorkerUrl(new URL("maplibre-gl/dist/maplibre-gl-worker.mjs", import.meta.url).href);
}
