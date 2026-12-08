# Map engines, phase 2: port the map to MapLibre + deck.gl (interleaved)

Phase 2 of the plan in [MAP_ENGINES.md](../MAP_ENGINES.md) → *Recommendation*,
after the phase 1 go (*Phase 1 results*). Branch `feature/map-engine-phase2`.

**Status: done (2026-12-07 → 2026-12-08).** MapLibre is the only map; Leaflet is deleted. One parity item stays unchecked: the radar, because Météo-France's API was failing during the pass (the code path is unchanged from step 5).

## Decisions

- **Replacement, ported layer by layer.** The new engine (`src/components/map-gl/`)
  lives beside `MapInner.tsx` behind a **dev flag**, `NEXT_PUBLIC_MAP_ENGINE=maplibre`,
  read in `Map.tsx`, which stays the only seam. It is not a user setting. The
  last commit deletes Leaflet, so the branch merges with one engine.
- **Scope:** parity with today's flat map, **plus** camera pitch and rotation,
  with data drawn at its real altitude (z). Terrain, buildings and QNH stay in
  phase 3, PMTiles in phase 4.
- **The phase 1 mitigations are built in:**
  - the tile cache plugs in through `addProtocol` from the start;
  - hardware WebGL2 is required, and a software renderer is reported in the status bar;
  - `exposeTransform` (now in `src/lib/map-gl/`) and its canary test stay until deck.gl stops reading `map.transform`.

## Architecture: MapLibre owns the ground, deck.gl owns the data, both declarative

| | MapLibre (style) | deck.gl (layers) |
|---|---|---|
| Owns | the **ground**: base map, `hillshade` relief from Terrarium elevation, EMODnet depth, OpenSeaMap seamarks, radar frames. Everything that drapes over terrain in phase 3 | **everything that comes from React state**: dots, tracks, aircraft, labels, H3 density, airspaces, METARs, events, rejected positions, receivers, range lines and their chip, flight path, simulated routes, OpenSky, wind barbs, wind particles, the picker rectangle |
| Described by | `buildStyle(settings)` (pure), applied with `map.setStyle(style, { diff: true })` | `buildDeckLayers(state)` (pure, one builder per feature in `src/lib/map-gl/layers/`), applied with `overlay.setProps({ layers })` |
| Picking | none: the ground is not interactive, as today | one `deck.pickObject`, ordered by draw order |

- **Glue.** `MapGlInner.tsx` creates the map (`maxPitch: 85`; the default 60 silently clamps camera placement), calls `exposeTransform`, creates one `MapboxOverlay({ interleaved: true })` and relays pointer events. The DOM controls, legends and info panels are reused unchanged.
- **Depth test, per layer:**
  - on for anything at altitude (dots, tracks, aircraft, labels, particles);
  - off for anything flat on the ground (density, areas), so ground surfaces do not z-fight with terrain in phase 3.
- **Aircraft.** `IconLayer` facing the camera (`billboard: true`), turned to the heading *as seen on screen* (`screenHeading`: bearing subtracted, the along-view component shortened by cos(pitch)). Laid flat (`billboard: false`) the heading needed no correction, but a tilted map squashed icons, lines and dots by cos(pitch), which read as tiny. Lines and dots face the camera for the same reason.
- **Labels.** `layoutLabels` is unchanged: it is pure and works in pixels.
  - Points are projected with deck.gl's `WebMercatorViewport`, including z.
  - The heading is measured on screen, from a point projected 1 km ahead of the aircraft.
  - Drawing: a `TextLayer` with a background box, anchored on the aircraft and shifted by the slot's pixel offset. Leader lines are one sprite per slot.
  - The result is drawn in the same frame as the map, with no lag while it moves, and will be hidden by terrain in phase 3.
- **Wind particles.** A binary `LineLayer` rewritten every animation frame, at the altitude of the chosen pressure level. `wind-particles.ts` keeps the simulation unchanged; it needed no projector after all. Each particle keeps its last 16 positions, drawn as segments fading by 0.92 a frame, in map coordinates, so trails move with the map instead of being cleared on every pan as Leaflet's pixel canvas was. Each frame hands deck.gl new exact-length views: it applies props when it next renders and skips uploading an array it already holds, so reused (or merely alternating) arrays were drawn with another frame's length over stale GPU data, flashing stray lines whenever a pan dropped frames. Particles are seeded at random screen pixels unprojected onto the level's plane at its drawn height (`screenSpawner`, `unprojector`), because spread evenly over the visible ground they were sparse on a tilted map.
- **Zoom units.** MapLibre's zoom (512 px tiles) is Leaflet's minus 1. `src/lib/map-gl/zoom.ts` keeps every zoom the map hands to the app in Leaflet units: H3 resolution, seamark cells, the agent's `panMapTo`, *Center on antenna* at 8. No threshold changes.
- **Tooltips.** One DOM `MapTooltip` under the pointer. Content comes from the existing formatters. It replaces `L.tooltip`, `tooltip-arbiter.ts` and `map-hover-target.ts`.
- **Worker.** The MapLibre worker is emitted by webpack from `new URL("maplibre-gl/dist/maplibre-gl-worker.mjs", import.meta.url)`. That works for `npm run dev`, for the named stacks' `npx next dev` and for `next build`, with no copy step and no `public/` directory.

## Steps

| # | What | State |
|---|---|---|
| 0 | Merge phase 1; move `exposeTransform` and its canary to `src/lib/map-gl/`; runtime dependencies (`maplibre-gl`, `@deck.gl/mapbox`, plus `@deck.gl/extensions` and `@deck.gl/geo-layers`); CSP (`connect-src` for the sea hosts and the Terrarium DEM) | done |
| 1 | Shell behind the dev flag: resize, fly-to, navigation control, attributions; the `cached://` tile protocol (`loadTile` → cached ancestor → plain fetch, registered once on `globalThis`); `buildStyle` v1 with the base map and theme; GPU check | done |
| 2 | Dots (four sets) with z, the `-selected` layers, the dot tooltip; on a tilted map: altitude exaggeration (×5, Map Layers → 3D view), camera-facing dots, drop lines under live aircraft and selected tracks | done |
| 3 | Tracks (`PathLayer`, dashes), aircraft (`IconLayer`), selection, click and context menu through `pointer.ts` | done |
| 4 | Labels in a pitched view | done |
| 5 | Ground: Terrarium hillshade, EMODnet depth (WMS `{bbox-epsg-3857}`), seamarks (+ hover, cells), radar frames. The elevation tiles are not cached, like Leaflet's relief today; caching them would need a `terrarium` tile provider. Radar frames are `data:` URLs, which MapLibre fetches, so `connect-src` gains `data:` | done |
| 6 | App data on deck.gl: density (a `PolygonLayer` of `computeH3Density`'s hexagons: no `H3HexagonLayer` needed), airspaces (+ hover), METARs (+ hover), events, rejected positions, receivers, range lines, flight path, simulated routes. Credits for deck.gl data ride on empty style sources | done |
| 7 | Weather: barbs (`IconLayer`, auto-packed SVG glyphs per 5 kt, turned by `screenHeading`), particles (`LineLayer`), both at the level's ISA altitude | done |
| 8 | OpenSky: one builder (`layers/opensky.ts`); lines and dots at their altitudes, areas on the ground with a canvas-drawn 📌 badge, hollow aircraft from a dashed atlas cell; any line, dot or aircraft selects its flight (`trackKeyOfPick`) | done |
| 9 | Picker (`picker.ts`: point on one click, area on two corners with an amber rubber band, on the ground under a tilted view; Escape cancels; no selection and no map menu while picking), map and track context menus, *What's here?* (the map menu was wired in step 3: a right press released in place, container coordinates) | done |
| 10 | Parity checked against the list below; load stack on both engines; flip; delete Leaflet; docs | done: parity (radar untested), load (MAP_ENGINES.md → Phase 2 results), flip and delete (`9bd1013`), docs. The bench keeps Leaflet as a devDependency for its `deckgl`/`canvas` variants; `deckgl` is the new ratio baseline |

## Parity list (from `MapInner.tsx`)

- [x] Base map, cache, theme, attributions
- [x] Relief
- [x] EMODnet depth
- [x] Seamarks, their tooltip and viewport cells
- [ ] Radar and its animation — not checked: the Météo-France API was failing
- [x] Airspaces and their hover stack
- [x] METARs and their hover
- [x] H3 density and its tooltip
- [x] Wind barbs
- [x] Wind particles
- [x] Dots (four sets), selection, tooltip
- [x] History, DB History, imported and live tracks, with tooltips
- [x] Aircraft icons and tooltip
- [x] Collision-free labels
- [x] Range lines and chip
- [x] Flight path and airports
- [x] Simulated routes
- [x] Receiver and other receivers
- [x] Events of interest
- [x] Rejected positions
- [x] OpenSky: areas, backfills, history, connectors, tracks, dots, aircraft
- [x] OpenSky area drawing / map picker
- [x] Map context menu and *What's here?*
- [x] Track context menu
- [x] Agent fly-to and *Center on antenna*
- [x] Resize
- [x] Deselect on empty click
- [x] DOM controls and legends

## Verification

- CI gate on every commit. New pure modules are written test first: `buildStyle`, each `layers/*` builder, `zoom`, `pointer`, `gpu`, `screen-heading`, `viewport`, the tile protocol, `buildDotBuffers` with z, the particle projector. `MapGlInner` is glue and is not unit-tested, like `MapInner` today.
- Visual: `make up-desktop` with `NEXT_PUBLIC_MAP_ENGINE=maplibre`, compared with Leaflet item by item. Restart the app after a layer swap, because stale hot-reload state looks like a regression.
- Load: `make up-load` and `load-report` on both engines; `npm run bench:checks`. Results go into MAP_ENGINES.md → *Phase 2 results*.
