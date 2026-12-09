# Controllable 3D track legs

## Context
On a tilted map, the "legs" (vertical drop lines to the ground) are drawn with the dot colours at near-full alpha:
- selected tracks at `SELECTED_ALPHA` 0.9
- live heads at 0.6

Nothing can turn them off or fade them, so they cover the picture behind. They also exist only in the `dots` trajectory style (`DotLayerBuilder`, `src/lib/deck-dot-layers.ts:128-181`). The default `line` style has none.

Goal: add three user controls in Map Layers → 3D view:
- **legs on/off**
- **opacity**
- **strategy**: either a *line to the ground*, or a *small flat marker on the ground* (a ground shadow of the track)

They apply in **both** trajectory styles, under the same points as today:
- each live aircraft's current position
- every point of the selected tracks

All paths are relative to `rust/adsb-pulsar-client-desktop/src/`.

## Refactor this implies (flagged per "ask before refactoring")
Leg drawing moves **out of `DotLayerBuilder`** into its own builder, so line style can have legs too.
- `DotBuildOptions.dropLines`, `addDrop`, `headsOf`, `groundOf` and the `heads`/`grounds` caches leave `deck-dot-layers.ts`.
- Their tests in `lib/__tests__/deck-dot-layers.test.ts:139-192` move with them.

## Design

### 1. Settings: `lib/map-gl/track-legs.ts` (pure, new)
```ts
export type TrackLegStyle = "lines" | "markers";
export interface TrackLegSettings { enabled: boolean; opacity: number; style: TrackLegStyle }
export const DEFAULT_TRACK_LEGS: TrackLegSettings = { enabled: true, opacity: 0.3, style: "lines" };
export const MIN_LEG_OPACITY = 0.05;
export function normalizeTrackLegs(stored: unknown): TrackLegSettings
```
`normalizeTrackLegs` fills missing fields from defaults, clamps opacity to [0.05, 1] and rejects unknown styles. The stored value comes from localStorage and may be partial or corrupt.

The default opacity of 0.3 fixes the complaint without the user having to do anything.

### 2. Hook: `hooks/useTrackLegs.ts` (new)
Built on the same pattern as `hooks/useAltitudeExaggeration.ts`:
- `useLocalStorage` under the key `"adsb-map-track-legs"`, normalised on read
- returns `[settings, update(partial)]`

The control and `MapGlInner` each call it, so no prop is threaded through `page.tsx`, `Filters` or `MapProps`.

### 3. Layer builder: `lib/map-gl/layers/legs.ts` (new; it absorbs the moved code)
`class LegLayerBuilder { build(sets, selected, theme, { modelMatrix, style, opacity }): Layer[] }`

**Inputs**
- `sets` is the same `DotSet[]` shape, from a new `legSets(i: DotSetInputs)` in `deck-dot-layers.ts`. It is `dotSets` without the `trajectoryStyle` gate, so line style gets the same history / dbHistory / imported / live sets.
- `dotSets` becomes `i.trajectoryStyle === "dots" ? legSets(i) : []`, so dot behaviour is unchanged.

**Buffers**
These are the moved `headsOf` and selected-buffer logic. They reuse `buildDotBuffers` (`lib/deck-dots.ts`) with:
- `alpha: 1`
- `withAltitude: true`
- `only: selected` for the curtain
- `from: last` for the heads

They are cached on `[tracks, colorMode, theme, selected]`, as today, and stale sets are evicted.

**Opacity** goes through the deck.gl layer `opacity` prop. It is not baked into the colours, so moving the slider rebuilds no buffer and uploads nothing.

**`style: "lines"`**
- The `LineLayer` from `addDrop`: source = positions, target = `groundOf(buf)`.
- 1 px, not pickable, `modelMatrix`.
- Ids are `${type}-leg-selected` and `live-leg-heads`.

**`style: "markers"`**
- A `ScatterplotLayer` at `groundOf(buf)`, `radiusUnits: "pixels"`, radius 2.
- `billboard: false`, so the disc lies flat on the ground.
- Not pickable, `stroked: false`.
- `parameters` uses the ground depth settings that `layers/opensky.ts` already uses (`GROUND`). Export it, don't copy it. This stops the markers z-fighting with the ground.
- Ids are `${type}-leg-marker-selected` and `live-leg-marker-heads`.

Skipped when a buffer is empty or `size !== 3`.

### 4. Wiring: `components/map-gl/MapGlInner.tsx`
- `const [legs] = useTrackLegs();`
- one `LegLayerBuilder` per map (`useMemo`/ref), like `dots`
- a `legSetList` memo from `legSets(...)` with the same inputs as `dotSetList`
- in the layer list, before the track paths and dots so legs sit underneath them:
  `...(tilted && legs.enabled ? legBuilder.build(legSetList, selectedHexIdents, mapTheme, { modelMatrix, style: legs.style, opacity: legs.opacity }) : [])`
- remove `dropLines: tilted` from `dots.build`
- add `legs` and `legSetList` to the deps array

### 5. UI: `components/TrackLegsControl.tsx` (new)
Mounted under `<AltitudeExaggerationControl />` in `components/Filters.tsx:577-579`, with the same styling:
- checkbox "Ground legs"
- an opacity range from 5 to 100 %, shown as a % value, with `aria-label="Leg opacity"`
- radios "Lines to ground" / "Ground markers"

The opacity and style inputs are disabled while legs are off. A hint line says legs show only on a tilted map.

## Tests (TDD: red first, one cycle per commit)
- **`lib/map-gl/__tests__/track-legs.test.ts`**: normalisation covers defaults, a partial object, out-of-range opacity, a bad style and non-object input.
- **`lib/map-gl/layers/__tests__/legs.test.ts`**: the moved drop tests (ground positions, curtain, model matrix, not pickable), plus:
  - opacity reaches the `opacity` prop
  - a change of opacity alone reuses the same `data`/attribute arrays
  - markers style gives a `ScatterplotLayer` with z = 0, `billboard: false`, the ground parameters and no `LineLayer`
  - no layers for a 2D buffer or an empty selection
  - heads only for `live`
  - stale sets are evicted
- **`lib/__tests__/deck-dot-layers.test.ts`**:
  - `legSets` returns sets in line style
  - `dotSets` is still `[]` in line style
  - `DotLayerBuilder` no longer emits drop layers
- **`hooks/__tests__/useTrackLegs.test.ts`**: persists and normalises a corrupt stored value.
- **`components/__tests__/TrackLegsControl.test.tsx`**, following `AltitudeExaggerationControl.test.tsx`:
  - toggle, slider and radio write the setting
  - the sub-controls are disabled when legs are off

## Docs
- Save this plan to `docs/plans/2026-12-09-track-legs-controls.md` before coding (rust/CLAUDE.md rule).
- Update `docs/DESIGN.md` in the MapGlInner / 3D section: legs builder, the setting key, the strategies, and opacity as a layer prop.
- Fix the stale comment "lighter than the dots" (it moves with the code).
- Check the desktop README for any mention of drop lines.

## Verification
1. `npm test`, `npm run lint` and `npx tsc --noEmit` (compare the error count to the ~55 pre-existing errors) in `adsb-pulsar-client-desktop/`.
2. `graphify update .`
3. Run the app with `make up-desktop` (or `npm run tauri dev`) and tilt the map. Check:
   - legs appear in both line and dots styles
   - the opacity slider fades them live
   - "Ground markers" replaces the lines with flat dots on the ground
   - unchecking the toggle removes them
   - the settings survive a restart
4. Commit on `feature/tracks-legs-control`, without pushing.
