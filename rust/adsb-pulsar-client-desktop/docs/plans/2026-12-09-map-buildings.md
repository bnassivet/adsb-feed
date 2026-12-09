# Buildings on the map (desktop, MapLibre)

## Context
The desktop map is now MapLibre GL + deck.gl, interleaved (commit 7ade235). That makes 3D buildings almost free. Interleaving also means roofs hide aircraft behind them, because deck.gl shares MapLibre's depth buffer.

Production has no vector source yet. The bench already proves a `fill-extrusion` buildings layer works (`src/bench/maplibre-style.ts` L58–78). MAP_ENGINES.md measured its cost on an M4 Max: almost nothing, about 8–19 MB.

**Decisions (user):**
- **Source:** OpenFreeMap online vector tiles. Keyless; OSM data in the OpenMapTiles schema.
- **Tile cache:** not used. Tiles come straight from the network, like relief, sea depth and seamarks. `tile-cache/` stays untouched.
- **Offline:** offline PMTiles stays phase 4.

The outcome is a "Buildings" toggle with an opacity slider under Map Layers. When it is on, OSM buildings are drawn as extrusions from about app zoom 14. At pitch 0 they look like flat footprints; tilted, they show their height.

## Approach: copy the Relief pattern end to end

Like relief, this is a MapLibre style layer, not a deck.gl layer. It follows the same path: toggle → page state → map props → `buildStyle`.

### 1. Constants: `src/lib/buildings.ts` (new)
- `BUILDINGS_HOST = "https://tiles.openfreemap.org"`.
- `BUILDINGS_TILEJSON = \`${BUILDINGS_HOST}/planet\``. This is a TileJSON URL. The tile paths are versioned by date, so take them from the TileJSON instead of hard-coding them.
- `BUILDINGS_SOURCE_LAYER = "building"`, using the OpenMapTiles fields `render_height` and `render_min_height`.
- `BUILDINGS_MIN_ZOOM = 14`, in app zoom; the style converts it with `fromAppZoom`.
- `DEFAULT_BUILDINGS_OPACITY = 0.8`.
- `BUILDINGS_ATTRIBUTION`: OpenFreeMap © OpenMapTiles, data © OpenStreetMap contributors (ODbL requires this credit).
- `BUILDINGS_COLOR: Record<MapTheme, string>`: a warm grey on light, a dark slate on dark.
- **Check before writing:** fetch the TileJSON once and confirm the layer name, the field names and the tile maxzoom (14 expected). Use `vector_layers` in the TileJSON.

### 2. Style: `src/lib/map-gl/style.ts`
- Add `buildings?: { show: boolean; opacity: number }` to `GroundSettings`.
- In `buildStyle`, when `buildings?.show` is set:
  - Add the source `buildings`: `{ type: "vector", url: BUILDINGS_TILEJSON, attribution }`.
  - Add the layer `id "buildings"` with `type "fill-extrusion"`, `"source-layer": "building"` and `minzoom: fromAppZoom(BUILDINGS_MIN_ZOOM)`.
  - Paint:
    - `fill-extrusion-color`: the theme colour.
    - `fill-extrusion-height`: `["coalesce", ["get","render_height"], 6]`.
    - `fill-extrusion-base`: `["coalesce", ["get","render_min_height"], 0]`.
    - `fill-extrusion-opacity`: `opacity * night`.
- **Position:** after seamarks, before the `credit-*` layers. The extrusions then sit above every 2D ground overlay.
- Ids stay stable, so the opacity slider and theme changes only patch paint (diff, no rebuild).
- Update the header comment's stacking list.

### 3. Map glue
- `src/components/Map.tsx`: add a `buildings?: {show; opacity}` prop next to `relief` (L49).
- `src/components/map-gl/MapGlInner.tsx`:
  - Add a `NO_BUILDINGS` default (next to `NO_RELIEF`, L99).
  - Destructure it into primitives as relief is (L175).
  - Pass it to `buildStyle` and add it to the memo dependencies (L180–196).
  - No other change: `maxPitch` 85 and interleaving are already in place.

### 4. UI + persistence
- `src/components/BuildingsControls.tsx` (new): a checkbox "Buildings (3D)" and an opacity slider, on the model of `ReliefControls.tsx`. Hint text: "From zoom 14; tilt the map (right-drag / Ctrl+drag) to see heights. Data: OpenStreetMap via OpenFreeMap".
- `src/components/Filters.tsx`: a `<Section title="Buildings" nested>` right after Relief (L564–568), with prop types at L93–94. Mirror the change in `LeftPanel.tsx` L85–86.
- `src/app/page.tsx`:
  - `useLocalStorage("adsb-show-buildings", false)` and `useLocalStorage("adsb-buildings-opacity", DEFAULT_BUILDINGS_OPACITY)` next to relief (L188–190).
  - Memoise `buildings` and pass it to the Filters (~L2141) and to `<AircraftMap>` (~L2228).

### 5. CSP: both files
Add `https://tiles.openfreemap.org` to `connect-src` in:
- `src-tauri/tauri.conf.json` L24
- `../../scripts/tauri-dev-config.py` `csp()` (repo `adsb-feed/scripts/`)

MapLibre's worker fetches both the TileJSON and the PBF tiles. No glyphs or sprites are needed, so `img-src` needs nothing.

### 6. Tests first (TDD), in this order
1. `src/lib/map-gl/__tests__/style.test.ts`:
   - The order test includes `"buildings"` last (after seamarks) when it is on.
   - "Leaves out what is switched off" still yields `["background","basemap"]`.
   - New test for the source: vector, TileJSON url, attribution.
   - New test for the layer: `fill-extrusion`, `source-layer "building"`, `minzoom === fromAppZoom(14)`, `render_height` with a fallback of 6, opacity × night factor in the dark theme, and a colour per theme.
2. `src/lib/__tests__/buildings.test.ts`: the constants, and that the host is the prefix of the TileJSON URL.
3. `src/lib/__tests__/csp.test.ts`: `BUILDINGS_HOST` appears in `connect-src` of both files. The existing parity test covers the rest.
4. `src/components/__tests__/BuildingsControls.test.tsx`: the toggle calls `onToggle`; the slider is hidden when off and calls `onOpacityChange(0.5)`; the percentage label is shown. Copy `ReliefControls.test.tsx`.
5. Filters test: the Buildings section renders and is wired. Extend the existing Filters test that covers Relief.

## Docs
- Copy this plan to `docs/plans/2026-12-09-map-buildings.md` before starting (rust/CLAUDE.md rule).
- `docs/DESIGN.md`:
  - Map Layers overview table (L6361–6390): a Buildings row with its keys.
  - MapGlInner section: the stacking order.
  - Note the phase-3 caveats: no `style.terrain` yet, so extrusions stand at sea level; heights are above ground while ADS-B altitude is pressure altitude (QNH).
- `MAP_ENGINES.md` suggested path: mark buildings (online) done.
- The desktop README map feature list, if it lists layers.

## Branch / commits
- New branch `feature/map-buildings` from the current `feature/map-engine-phase2` HEAD, which it depends on.
- One red→green commit per step group, with no Co-Authored-By. Never push.

## Verification
- `npm test`, `npm run lint`, and `npx tsc --noEmit`. `page.tsx` is touched; compare the type-error count with the pre-existing baseline (about 55) as a delta.
- `make up-desktop` (or `npm run tauri dev`):
  - Enable Buildings, zoom to app 14+ over a city and tilt the map. Expect extrusions in both themes, the opacity slider working live, and the OpenFreeMap/OSM credit in the attribution.
  - Check the webview console for CSP violations.
- Visual checks:
  - A low aircraft at an airport is occluded by a hangar when the map is tilted behind it.
  - Deck.gl ground layers (H3 density, airspaces) use `depthCompare: "always"` and will paint over roofs. Note it if objectionable; it is not in scope to change.
- `graphify update .` after the code changes.
