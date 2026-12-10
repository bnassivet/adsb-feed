# Cloud cover (nebulosity) map layer — EUMETSAT Meteosat satellite

## Context
The desktop map has wind barbs, wind particles, a wind speed field, Météo-France rain radar and METARs, but no clouds. The user wants a cloud cover layer from an open data source, and picked **observed satellite data from EUMETSAT** over Open-Meteo forecast cover.

Source, checked live on 2026-12-10:
- WMS at `https://view.eumetsat.int/geoserver/wms`. Its capabilities say `AccessConstraints none` and `Fees none`, and no key is needed. It serves EPSG:3857, so MapLibre can use it directly.
- `msg_fes:clm`, the **Cloud Mask** from MSG 0°, every 15 min. The PNG is opaque RGB: white is cloud, blue is clear sea, green is clear land. It must be recoloured, keeping only the cloud as translucent white. This is the literal "nebulosity".
- `msg_fes:cth`, **Cloud-Top Height**, every 15 min. The PNG has an alpha channel and is transparent where there is no cloud, so it overlays as it is. Its colour ramp runs from 320 to 16,000 m, and `GetLegendGraphic` serves the legend image.
- Latest frame: the layer-scoped capabilities document (`/geoserver/msg_fes/clm/ows?...&request=GetCapabilities`, 6.5 KB) holds it in `<Dimension name="time" default="…">`. The frame was about 20 min behind real time.
- Credit "© EUMETSAT". The images remain EUMETSAT copyright.

This is desktop only, a MapLibre ground layer like radar and sea depth. Nothing changes in the weather server, MQTT or DuckDB, and clouds are not recorded for history.

## Approach

### 1. Pure module `src/lib/clouds.ts` (new) and its tests
- `CloudProduct = "mask" | "top"`, mapped to the layers `msg_fes:clm` and `msg_fes:cth`.
- Constants:
  - `CLOUDS_WMS_URL`
  - `CLOUDS_ATTRIBUTION` (a link to eumetsat.int)
  - `DEFAULT_CLOUDS_OPACITY` (0.6)
  - `CLOUDS_REFRESH_MS` (5 min)
  - `CLOUDS_MAX_ZOOM`: MapLibre zoom about 7. Meteosat pixels are about 3–5 km here, so beyond that MapLibre overzooms and stops re-requesting tiles.
- `capabilitiesUrl(product)` builds the layer-scoped GetCapabilities URL.
- `parseLatestTime(xml)` reads the `time` Dimension `default` and returns ms or null. Tested on a trimmed copy of the real response, saved as a fixture.
- `cloudTileUrl(product, timeIso)` returns a WMS GetMap URL with an explicit `time=`, 512 px, `crs=EPSG:3857` and `&bbox={bbox-epsg-3857}`. It uses the same pattern as `wmsTileUrl` in `style.ts`, so generalise that helper to take a base URL and extra params; don't copy it.
  - The explicit time makes the URL change with each new frame, so MapLibre and the HTTP cache never show a stale frame.
  - The mask product goes through a protocol URL (`clouds-mask://…`, see §2).
- `recolourMask(rgba: Uint8ClampedArray)` works in place. A cloud pixel (near white) becomes `255,255,255,255`; every other pixel gets alpha 0. Opacity is left to `raster-opacity`.
- `legendUrl()` returns the GetLegendGraphic URL for CTH.
- Reuse `formatUtcTime` and `formatValidTime` from `src/lib/radar.ts` for the "20:15 UTC · 21 min ago" label.

### 2. Mask recolouring as a MapLibre protocol
- Register a `clouds-mask` protocol beside `registerCachedProtocol`, in the `addProtocol` setup in `MapGlInner.tsx` near line 388. The registration must happen once, global and HMR-safe, using the same forwarder pattern as `tile-cache/protocol.ts`.
- The handler fetches the real WMS URL, decodes it with `createImageBitmap` and `OffscreenCanvas`, runs `recolourMask`, and returns PNG bytes.
- Factor it as `createCloudMaskHandler({ fetch, decode, encode })` so a test can inject stand-ins and check abort propagation, the same way `createCachedTileHandler` takes `renderCrop`.
- These tiles skip the IndexedDB tile cache. They change every 15 min, and the cache is meant for offline basemaps.

### 3. Style: `src/lib/map-gl/style.ts` and its tests
- Add `clouds?: { product: CloudProduct; timeIso: string; opacity: number } | null` to `GroundSettings`.
- When set, add a raster source `clouds` (`tileSize: 512`, `maxzoom: CLOUDS_MAX_ZOOM`, attribution) and a layer `clouds` with `raster-opacity: opacity * night`.
- Stack it **below the radar** and above sea depth: base map → relief → sea depth → **clouds** → radar → seamarks → buildings. Rain must stay readable through the cloud.
- Update the stacking comment and add tests for:
  - the source and layer are absent when the setting is null;
  - the layer order;
  - the time is in the tile URL;
  - the mask product uses the protocol URL;
  - the night factor is applied.

### 4. Hook: `src/hooks/useCloudLayer.ts` (new) and its tests
- While `show` is on, it fetches the capabilities on mount, then every `CLOUDS_REFRESH_MS`, and also when the product changes.
- It returns `{ validTimeMs, timeIso, error, loading }`.
- On failure it keeps the last good time and reports the error. It does not blank the layer.
- Aborts are not errors. Duck-type them on `.name === "AbortError"`, per the DOMException memory note.
- Tests mock `fetch` and use fake timers.

### 5. UI
- New `src/components/CloudControls.tsx`:
  - a show switch;
  - a product choice, "Cloud cover" (mask) or "Cloud-top height";
  - an opacity slider;
  - the valid time and age;
  - the error text;
  - for "top", the legend as an `<img>` of `legendUrl()`.
  - Follow `RadarControls.tsx` (115 lines) for structure and styling. Component test in `src/components/__tests__/CloudControls.test.tsx`.
- `Filters.tsx`: add an optional `clouds?: CloudControlsProps` prop and a nested `<Section title="Clouds (satellite)">` beside "Rain radar", near line 563. Pass it through `LeftPanel.tsx`.
- `app/page.tsx`:
  - New `useLocalStorage` keys `adsb-show-clouds`, `adsb-clouds-product` and `adsb-clouds-opacity`, beside the relief and radar keys (about line 193).
  - Call `useCloudLayer`.
  - Pass `clouds` into `Map.tsx`, then `MapGlInner`, then `buildStyle`. Add it to the `buildStyle` memo dependencies (about line 207).
  - Run `npx tsc --noEmit`: `page.tsx` has no tests.

### 6. CSP
Add `https://view.eumetsat.int` to **both** `img-src` and `connect-src`:
- `src-tauri/tauri.conf.json`
- `scripts/tauri-dev-config.py` (at the repo level, `adsb-feed/scripts/`)

`connect-src` is needed because the hook and the mask protocol use `fetch`. Extend `src/lib/__tests__/csp.test.ts` to pin the host in both files.

### 7. Docs (before proposing the commit)
- A plan doc first: `rust/adsb-pulsar-client-desktop/docs/plans/2026-12-10-cloud-layer-eumetsat.md`.
- `docs/DESIGN.md`:
  - a new "## Clouds (EUMETSAT satellite)" section after "Rain radar" (line 6749), with the source, products, time strategy, recolouring and stacking;
  - rows in the "Map Layers (overview)" tables at lines 6503 and 6539, for the layer and settings keys and for the source, host, key (none) and cache (none).
- Check the desktop `README.md` layer list. Keep receiver-location screenshots out.

### Out of scope (follow-ups, ask first)
- Chat control: a `setCloudLayer` tool, or adding clouds to `setLayerVisibility`. It touches `useCopilotTools.ts`, mirrors in `adsb-agent/tools.py`, and would force a fast-path threshold refit (CLAUDE.md, fast path).
- Open-Meteo forecast cover in the weather snapshot.
- Frame animation like the radar's.
- MTG/FCI 10-minute products (`mtg_fd:*`) once EUMETSAT publishes an MTG cloud mask on the WMS.

## Workflow
- Branch `feature/cloud-layer`. Commit only; don't push. No Co-Authored-By trailer (user memory).
- TDD, one red-green cycle per commit: clouds.ts → protocol handler → style → hook → controls → wiring and CSP → docs.

## Verification
- From `rust/adsb-pulsar-client-desktop/`, run `npm test`, `npm run lint` and `npx tsc --noEmit` (compare the error count against the ~55 pre-existing ones).
- Rust is untouched apart from `tauri.conf.json`. Running `cargo test -p adsb-pulsar-client-desktop` is still worth it to catch config-parse breakage.
- In the real app (`npm run tauri dev`, or `make up-desktop`):
  - switch Clouds on and check that the mask draws translucent white over France and matches the satellite image;
  - switch to Cloud-top height and check the legend shows;
  - check the age label updates after 5 min;
  - check radar draws above the clouds;
  - check the attribution shows "© EUMETSAT";
  - go offline and check the last frame stays with an error shown;
  - check there are no CSP violations in the webview console.


---

# v2 (same day): density and smoothing


## Context
The first version of the EUMETSAT Clouds layer (branch `feature/cloud-layer`, commits 343ed50 and 3b60820) has two shortcomings the user found in the running app:

1. **Cloud cover has no density.** The MSG Cloud Mask is binary: at noon on 2026-12-10 the whole Nantes area was 100% "cloud", so recolouring it can only ever give a flat white.
2. **Cloud-top height is a mosaic of coloured rectangles.** The product's native cells are ~10 km, the server serves them nearest-neighbour, and its `interpolations=bicubic` parameter is ignored (tested: byte-identical output). The user wants "plus de fondu", meaning smoother blends between cells.

Facts established by probing the server (2026-12-10):
- **No raw values.** WCS offers only `mtg_fd__h40b`, not CTH or IR. Values must be recovered from rendered PNGs.
- **MTG IR 10.5 µm** (`mtg_fd:ir105_hrfi`, 1 km, every 10 min). Its SLD is a fixed linear ColorMap: quantity 1 → `#fefefe`, 255 → `#010101`, with no per-image stretch. So the grey level is a fixed, monotone function of brightness temperature: whiter means colder, meaning a higher or thicker cloud top. Observed greys: 57–154 at night with a partly clear sky, 103–192 at noon under solid cloud. The PNG is palette-coded (colour type 3) and opaque.
- **CTH** (`msg_fes:cth`) is a pre-coloured RGB image with no ColorMap. Its legend gradient (GetLegendGraphic, 640×80) runs linearly from x=148 to x=634, for 320 to 16,000 m (about 32.1 m per legend pixel).
  - At detailed views, 94% of image pixels lie within RGB distance 15 of that ramp, so they can be decoded back to heights.
  - At wide views, only 55% do: the server blends colours as it downsamples. Pixels far from the ramp must count as unknown, not be trusted.

The user chose:
- **Density:** mask × infrared.
- **Cloud-top colours:** the app's aircraft altitude colours (`altitudeToColor`).

## Approach

### 1. Pure pixel module `src/lib/cloud-raster.ts` (new) and its tests
Every function works on `Uint8ClampedArray` / `Float32Array` and is tested without a canvas.

- **`blurNormalized(values, weights, w, h, sigmaPx)`:** normalised convolution, with three separable box passes approximating a Gaussian.
  - It returns `{ value: V/W, weight: W }`.
  - Unknown pixels (weight 0) are filled from their neighbours, and the edges of a cloud fade through `W`.
  - One routine serves both products.
- **`decodeCth(rgba)` → `{ heightsM, weights }`:**
  - Look each colour up against `CTH_LEGEND_RAMP`, a constant extracted once from the legend, with about 20 sampled stops and their heights in metres, interpolated to one entry per legend pixel.
  - Memoise the lookup in a `Map` keyed by RGB value.
  - A pixel that is transparent, or further than ~20 from the ramp, gets weight 0.
- **`cthPixels(heights, weights, theme)`:**
  - Convert metres to feet (×3.28084), then colour through a per-theme LUT built once from `altitudeToColor` (`src/lib/colors.ts`), sampled every 100 ft from 0 to 50,000 ft.
  - Alpha = `smoothstep(W)`, giving soft edges.
- **`densityPixels(maskRgba, irRgba, theme)`:**
  - `cloud` = the blurred mask, where a mask pixel's whiteness is `min(r,g,b)/255` (the existing `recolourMask` idea, as a weight).
  - `coldness` = `clamp((grey − G_WARM)/(G_COLD − G_WARM))`, with starting values G_WARM 100 and G_COLD 200.
  - Alpha = `cloud × (FLOOR + (1 − FLOOR) × coldness)`, with FLOOR 0.3. Low, warm cloud and fog stay visible as translucent grey; thick, cold cloud becomes dense white.
  - Colour: a grey that brightens toward white with coldness, with per-theme constants (a slightly darker base on the light map).
  - The constants are named, so they can be tuned in the app.
- **Padding:**
  - `expandBbox(bbox, marginPx, sizePx)` widens the tile's request on every side, and `cropCentre(rgba, …)` cuts the result back to 512 px.
  - The blur then sees the neighbours across tile edges, so there are no seams.
  - The margin is 48 px.
  - Sigma in pixels comes from the tile's metres per pixel (the bbox width / 512), capped at 16 px. CTH uses a ground sigma of ~5 km; the mask uses ~2 km.

Tests cover:
- the normalised blur: a constant field stays constant, a single cell spreads, and a gap fills;
- the CTH decode: ramp colours return their heights, and an orange/blue blend gets weight 0;
- the altitude LUT matches `altitudeToColor`;
- the density alpha: zero for clear sky, the floor for warm cloud, near 1 for the coldest;
- the bbox expansion and crop.

### 2. One protocol for both products: `src/lib/cloud-protocol.ts`
This replaces `cloud-mask-protocol.ts`; its tests move with it.

- **URL:** `clouds://<product>/<theme>?<times>&bbox={bbox-epsg-3857}`, built by `cloudTileUrl(product, theme, times)` in `clouds.ts`.
  - The theme is in the URL, so switching theme reloads the tiles in the right colours.
  - The times are in the URL, so a new frame is a new URL, as before.
- **Handler:** parse the URL, expand the bbox, fetch with MapLibre's abort signal, decode, compute (§1), crop and encode.
  - `top`: one GetMap (`msg_fes:cth`).
  - `mask`: two GetMaps, `msg_fes:clm` and `mtg_fd:ir105_hrfi`, each at its own time, fetched in parallel.
- **Reused as they are:** the HTTP and XML-exception checks, and the `globalThis` single registration (`registerCloudProtocol`).
- **Injection:** decode and encode are injected; the browser implementation uses `createImageBitmap` and `OffscreenCanvas`, as now.
- **Wiring:** registered in `MapGlInner.tsx` in place of the mask protocol.
- **Main thread:** the work runs there. Measure it in the app before considering a worker; at a few ms per tile it is only noticeable when a new frame arrives.

### 3. `src/lib/clouds.ts`: the three kinds of URL
Products now name the layers they need: `mask` needs `msg_fes:clm` (MSG, every 15 min) and `mtg_fd:ir105_hrfi` (MTG, every 10 min); `top` needs `msg_fes:cth`.

| URL | Example | Who uses it, and why | Change |
|---|---|---|---|
| Capabilities (`capabilitiesUrl(layer)`) | `https://view.eumetsat.int/geoserver/msg_fes/cth/ows?…request=GetCapabilities` | The hook, every 5 min: about 6 KB of XML giving the latest image time | Per **layer**, not per product: cloud cover needs two times |
| Tile (`cloudTileUrl(product, theme, times)`) | `clouds://top/dark?cth=2026-12-10T20:15:00Z&bbox={bbox-epsg-3857}` | The map style. MapLibre fills in the bbox for each tile; the `clouds://` scheme sends the request to our protocol code instead of the network | Both products, not only the mask. The theme is in the URL so a theme switch recolours; the times make a new frame a new URL |
| Real GetMap (`parseCloudTileUrl` → `wmsRequests`) | `https://view.eumetsat.int/geoserver/wms?request=GetMap&layers=msg_fes:cth&time=…&bbox=<expanded>&width=608&height=608` | The protocol handler: rebuilds the EUMETSAT requests from the tile URL, with the bbox widened by the 48 px margin. One request for `top`, two for `mask` | Replaces `maskWmsUrl` |

Remove `legendUrl` (the app's `AltitudeLegend` replaces the server's image) and `recolourMask` (its idea moves into `densityPixels`).

### 4. `src/hooks/useCloudLayer.ts`
- Poll each layer the product needs, in parallel, at the same `CLOUDS_REFRESH_MS`.
- Return `frame: { times: Record<layer, string>, validTimeMs }`. `validTimeMs` is the **oldest** of the layers, which is the one shown as the image's age.
- A frame is complete only when every layer has answered.
- Keep everything else: the product tag on answers, no abort in the cleanup, an error that keeps the last frame. Update the tests for two layers, including one layer failing.

### 5. Style and controls
- **`style.ts`:** `CloudsView` becomes `{ product, times, opacity }`, and the tile URL uses `theme` from `buildStyle`.
  - Set `raster-resampling: "linear"` on the clouds layer, so MapLibre's own scaling, past maxzoom and between zooms, is smooth too.
  - Update the tests for the URL (theme and both times) and for the resampling.
- **`MapGlInner.tsx`:** key the memo on the times as a value (a joined string), not on the object.
- **`CloudControls.tsx`:**
  - For `top`, replace the server's legend image with the app's `AltitudeLegend` (`src/components/AltitudeLegend.tsx`, with the theme), titled "Cloud tops (ft)".
  - For `mask`, add a one-line key: "thin / low → dense / high", drawn as a small grey-to-white gradient.
  - The time line shows the oldest layer's time.
  - Update the tests.
- **`page.tsx`:** pass `mapTheme` through the controls if `AltitudeLegend` needs it, and the frame's `times` to the map. Run `npx tsc --noEmit`.

### 6. Docs
- DESIGN.md → Clouds:
  - replace the products table and the recolouring paragraph with density (mask × IR, with the formula and constants) and cloud-top smoothing (decoding from the legend ramp, normalised blur, padding, altitude colours, heights MSL vs aircraft barometric altitude);
  - note that the server ignores `interpolations`, which is why smoothing happens client-side.
- Update the README row, and append a "v2" section to `docs/plans/2026-12-10-cloud-layer-eumetsat.md`.
- The CSP is unchanged (same host).

## Workflow
- Same branch, `feature/cloud-layer`. TDD, with commits per cycle: cloud-raster → protocol → clouds.ts and hook → style and controls → docs.
- No Co-Authored-By trailer. Don't push. Leave `rust-toolchain.toml` and `graphify-out/` alone.

## Verification
- `npm test`, `npm run lint` and `npx tsc --noEmit`, with no new errors beyond the four pre-existing test files.
- An offline sanity script in the scratchpad: run `decodeCth`, the blur and `cthPixels` on the saved real tile `eumet/cth_nn.png` and view the output PNG, to confirm smooth blends with no off-ramp artefacts before testing in the app.
- In the app (`npm run tauri dev`):
  - Cloud cover shows texture: thin areas translucent, thick ones white, at night and by day.
  - Cloud-top height has no rectangles, its colours match the aircraft at similar altitudes, and the legend is in feet.
  - No seams at tile edges.
  - A theme switch recolours the tiles.
  - Scrolling and zooming stay fluid when a new frame arrives.

## As built (v2): where it differs from the plan above

- **Mask blur:** σ = 3 km, not 2. At 2 km the mask's pixel steps still showed
  around clear holes on the real night image.
- **Cloud-top key:** the panel draws its own horizontal bar from
  `altitudeToColor`. It does not reuse `AltitudeLegend`, which is an absolutely
  positioned map overlay; changing that would have been an unrequested refactor.
- **CTH edges:** two blurs (heights, and presence from alpha) instead of one, so
  the unknown, blended pixels at wide zoom do not fade every cloud.
- **Box blur at borders:** averages only the pixels inside the image.
- **Hook:** times are kept by layer, not by product.
- The exact colour and alpha formulas are in DESIGN.md → Clouds.
