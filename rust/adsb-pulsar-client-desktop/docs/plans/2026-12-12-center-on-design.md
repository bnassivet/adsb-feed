# "Center on" — bring the object of interest back into view

## Context
While panning and zooming, the user loses sight of the aircraft they care about. Selecting a new
track, from the table, chat or a filter, can also select one that is off-screen. "Center on" moves
the map back to the selection:
- one track → its current position;
- several tracks → their **barycentre at the moment of the action** (a snapshot, not a follow mode).

Decisions already made:
- **Camera policy:** keep the zoom, pitch and bearing. If the targets do not all fit around the
  barycentre, zoom **out** just enough to show them. It never zooms in.
- **Entry points:** the track context menu, a map button, the details panel header, a keyboard
  shortcut (`C`), and the AI agent.
- **Design guideline:** one mechanism that works for any entity: tracks, AIS vessels, antennas
  (own receiver and other receivers), and later events or stations.

Today, `CenterOnAntennaButton` + `MapGlInner.flyTo` (fixed zoom) and `page.tsx::handleSelectVessel`
(zoom ≥ 11) are two separate one-off versions. The agent's `panMapTo` takes raw coordinates only.

## Design

### 1. Pure core: `src/lib/center-on.ts` (new, fully unit-tested)
```ts
export interface GeoPoint { lat: number; lng: number; altM?: number | null }
export type EntityRef =
  | { kind: "track"; key: string }        // trackKey(), any section (live/history/db/imported/OpenSky)
  | { kind: "vessel"; mmsi: number }
  | { kind: "receiver"; id: string };      // own receiver = its source_id
export type Locator = (ref: EntityRef) => GeoPoint | null;

geoBarycenter(points: GeoPoint[]): GeoPoint | null
  // mean of 3-D unit vectors → back to lat/lng: safe across the antimeridian and at high latitude;
  // altM = mean of the known altitudes, null if none
symmetricBounds(center, points): [[w,s],[e,n]]
  // the smallest box centred ON the barycentre that contains every point. Fitting it keeps the
  // barycentre at the screen centre. cameraForBounds on the plain bbox would centre the box's middle.
resolveTargets(refs, locate): GeoPoint[]      // drops refs with no position
centerPlan(points, currentZoom, fitZoom|null): { center, zoom }  // zoom = min(current, fit): out only
```
Locators also live here as pure functions: `trackPoint(t)` (`latitude`/`longitude`, altitude ft→m,
the same rule as `rangeLineTargets` in `lib/range-line.ts`), `vesselPoint(v, tracks)` (the rule
`handleSelectVessel` uses now: live position, else the end of the loaded track), and
`receiverPoint(r)`.

### 2. Map side: `MapGlInner.tsx` (glue only, as the rule says)
- Add `centerOn(points: GeoPoint[], opts?: { zoom?: number })`, exposed through a new
  `onCenterOnReady` prop that mirrors `onFlyToReady`. `onFlyToReady` is left alone: no refactor.
- Implementation:
  1. `geoBarycenter`.
  2. Single point → `easeTo({ center })`, keeping the zoom.
  3. Several points → `map.cameraForBounds(symmetricBounds(...), { padding: 60, bearing, pitch })`
     gives the fit zoom; `centerPlan` takes the min with the current zoom; then `easeTo`.
  4. With an explicit `opts.zoom` (the antenna), `flyTo` at that zoom.
- **Altitude:** aircraft are drawn at their altitude, so with pitch, centring on the ground point
  leaves the aircraft above the centre of the screen. Pass MapLibre 6's camera `elevation` =
  barycentre `altM` × `altitudeFactor(pitch, exaggeration)` (`lib/map-gl/altitude.ts`), so the
  *drawn* aircraft lands at the centre. Check it live; if `elevation` misbehaves with deck.gl
  interleaving, fall back to ground centring (with no pitch the two are the same).
- `CenterOnAntennaButton` → `centerOn([receiver], { zoom: DEFAULT_ZOOM })`: same behaviour, now on
  the shared path.
- New `CenterOnSelectionButton` (crosshair/target icon), placed under the antenna button, same
  style. Disabled with the tooltip "No selected track on the map" when there is no target.

### 3. Page wiring: `src/app/page.tsx`
- `centerOnRef` + `centerOn(refs: EntityRef[])`, built with a locator over `allMapTracksMap`
  (falling back to the full lists, as `menuTrack` does), `aisVessels`/`aisTracks` and
  `receivers`/`receiverLocation`.
- `centerOnSelection()` = tracks from `selectedHexIdents` that are on the map (the
  `rangeLineTargets` rule, so hidden tracks do not count) + `selectedMmsi` if set.
- Context menu: add a **"Center on"** item at the top of `TrackContextMenu`, above the OpenSky
  block. If the right-clicked track is in the selection, it centres on the whole selection
  ("Center on selection (n)"), otherwise on that track only. `TrackContextMenu` gets an optional
  `actions: MenuItem[]` section rendered before the OpenSky header. `MenuItem` from
  `lib/opensky-menu.ts` is reused as is, with no new type. Shown only when the track has a position.
- Details panel: a target-icon button in `ExpandedPanel`'s header (`AircraftDetailsPanel.tsx`),
  new prop `onCenterOn?: () => void`, which centres on that track.
- Keyboard: `C` (no modifier) → `centerOnSelection()`. Ignored when focus is in an
  input/textarea/select/contenteditable, and in map-picking mode. The listener lives in a small
  hook, `useCenterOnShortcut(enabled, onCenter)`, so it can be tested. The predicate
  `isTypingTarget(el)` goes in `lib/center-on.ts`. No existing global shortcut uses `C`.
- `handleSelectVessel` keeps its current behaviour (zoom ≥ 11 when chosen from an AIS table), but
  uses `vesselPoint`, so one position rule exists.

### 4. Agent: client tool `centerMapOn` in `hooks/useCopilotTools.ts`
- Parameters: `target: "selection" | "track" | "vessel" | "receiver"`, `id?: string`
  (hex/track key, MMSI or receiver id; omitted for `selection` or the own receiver).
- Returns `{ centered, count, latitude, longitude, zoom }`, or `{ centered: false, reason }` when
  nothing has a position. A missing target is not an error.
- Description: it claims "center on / recenter / bring back into view / where is the selected
  aircraft on the map". **`panMapTo` is narrowed to "explicit coordinates"** and drops
  "an aircraft position", so that one tool owns each verb (the toggleDemoFlights lesson).
  Prose assertions in `useCopilotTools.test.ts` pin this.
- Mirror it in `adsb-agent/src/adsb_agent/tools.py` for frontend-less runs. **Not** added to the
  fast path's `DIRECT_TOOLS`: that would move the fitted gate threshold, so it waits for a refit.

### 5. Docs
- `docs/DESIGN.md`: new section "Center on (entity navigation)" covering the EntityRef/locator
  model, the camera policy, symmetric bounds and altitude elevation.
- Plan saved to `docs/plans/2026-12-12-center-on-design.md` before implementation (rust/CLAUDE.md).
- The desktop README feature list.

## TDD order (one red-green-refactor per commit, on `feature/track_focus_mechanisms`)
1. `lib/__tests__/center-on.test.ts`:
   - barycentre of 1 point / 2 points / points either side of ±180° (the result is near 180, not 0);
   - altitude mean ignoring nulls;
   - `symmetricBounds` contains every point and is centred on the barycentre;
   - `centerPlan` never zooms in;
   - the locators (track without position → null; vessel falls back to the end of its track);
   - `resolveTargets` drops refs with no position;
   - `isTypingTarget`.
2. `components/__tests__/CenterOnSelectionButton.test.tsx` (click, disabled, title).
3. `TrackContextMenu.test.tsx`: the actions section is rendered first, picking an item fires it
   and closes the menu, and the OpenSky items are unchanged.
4. `AircraftDetailsPanel` test: the button appears only with `onCenterOn`, and a click calls it.
5. `hooks/__tests__/useCenterOnShortcut.test.ts`: `C` fires; it does not fire inside an input,
   with a modifier, or when disabled.
6. `useCopilotTools.test.ts`: `centerMapOn` calls the `centerOn` config callback with the right
   refs; the no-position reply; the description-ownership assertions against `panMapTo`. Python:
   the `tools.py` mirror test.

## Verification
- `npm test && npm run lint && npx tsc --noEmit`: read the tsc count as a delta. `page.tsx` has
  no tests, so tsc is its only check.
- Python: `uv run pytest` in `rust/adsb-agent` for the tools mirror.
- Live (`make up-desktop`, or `npm run tauri dev` with demo flights):
  1. Pan away, select one aircraft and press `C`, then the map button, then the context menu
     item, then the details-panel icon. Each centres the aircraft at the current zoom.
  2. Select two aircraft far apart and zoomed in, then centre: the view zooms out just enough and
     the barycentre is the centre. Close together, the zoom does not change.
  3. Tilt the map (pitch ~60°, exaggeration 5) on a high aircraft: the drawn aircraft, not its
     ground shadow, is centred.
  4. The antenna button behaves as before.
  5. In chat: "center on the selected aircraft" → `centerMapOn`; "go to 47.2, -1.5" → `panMapTo`.
  6. Press `C` while typing in a filter box: nothing happens.

## As built (deviations from this plan)
- **Altitude:** not MapLibre's camera `elevation` (`centerClampedToGround` resets it).
  `groundCenterFor` in `lib/map-gl/viewport.ts` solves for the ground centre that puts the drawn
  point mid-screen: a closed-form start (h·tan(pitch) along the bearing), then Newton steps. A plain
  fixed-point iteration diverged. See DESIGN.md → Center on.
- **Map button:** placed beside *Center on antenna* (`top-11 right-12`), not under it. Under it
  would have shifted the whole right-hand column of controls.
