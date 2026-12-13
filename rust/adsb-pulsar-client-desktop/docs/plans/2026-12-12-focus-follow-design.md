# Focus on track / Follow track: camera modes for one aircraft

## Context
"Center on" (already on this branch) moves the map once. Someone studying one aircraft wants
more than that:
1. keep it in view,
2. see enough of what is around it (its trajectory, nearby traffic, the antenna),
3. on a tilted map, look from behind and above it, so the view feels like the aircraft's own
   (and it's fun).

Both are **camera modes** that stay on until the user stops them. Each applies to one aircraft:
the selected track (`selectedTrack` in `page.tsx`, the last selected one).

Decisions the user made:
- **Focus on track** frames the aircraft, its recent trail, nearby traffic and the antenna. After
  that it moves the map only when the aircraft gets near the edge of the screen. When the map is
  tilted, the framing looks along the aircraft's heading.
- **Follow track** is a chase view. The aircraft stays mid-screen on every position update. When
  the map is tilted, the camera sits behind and above it and turns with its heading.
- **Moving the map by hand:** zooming, tilting and rotating are kept and the mode carries on.
  **Dragging the map stops the mode.**
- **Shortcuts:** `F` focus, `Shift+F` follow (pressing the same key again stops that mode), `Esc`
  stop. None of them work while typing, during map picking, or while the context menu is open.
- **Agent:** one client tool, `setCameraMode` (focus / follow / stop).
- **Focus dims everything else:** other aircraft, their trails and position dots, labels and
  OpenSky items become more transparent, so the focused aircraft stands out. Follow does not dim.
- **Keep it simple:** the user will adjust the view by hand. No smoothing between position updates
  (the feed sends about one every 0.5 s), and no automatic tilt changes except when Follow starts.

**Naming:** "Follow on OpenSky" already exists, so menu entries and tooltips say
**"Follow with camera"** and **"Focus on track"**. In code the terms are `cameraMode` and
`"focus" | "follow"`.

## Design

### 1. Pure core: `src/lib/camera-mode.ts` (new, fully unit-tested)
```ts
type CameraMode = { kind: "focus" | "follow"; key: string } | null;
cameraModeReducer(state, action)
  // start {kind,key} | toggle {kind,key} (same kind+key → null) | stop | userDrag → null
  // trackGone (the key is no longer in allMapTracksMap) → null
focusPoints(track, tracks, receiver, opts): { points: GeoPoint[]; antenna: boolean }
  // the aircraft, its trail (positions from the last FOCUS_TRAIL_MIN = 10 min when position_times
  // exist, otherwise the last 30 positions), and up to FOCUS_NEIGHBOURS = 8 nearest other tracks
  // within FOCUS_RADIUS_NM = 25. The antenna is included only when it is within
  // ANTENNA_MAX_NM = 60 of the aircraft. Further away, framing it would shrink the aircraft and
  // its surroundings: that is the "unless it contradicts" rule.
nearEdge(x, y, width, height, marginFrac = 0.15): boolean   // Focus re-frames only past this
chaseBearing(heading|null, offset, current): number          // heading + offset; current bearing if no heading
bearingOffset(mapBearing, heading): number                   // normalised to [-180, 180), kept when the user rotates
chaseStart(camera): { pitch, zoom }                          // pitch = max(current, CHASE_PITCH = 60),
                                                             // zoom = max(current, CHASE_ZOOM = app 11)
```
Reuse `trackPoint` and `GeoPoint` from `lib/center-on.ts`, and the haversine helper that
`lib/range-line.ts` already uses (if there isn't one there, a small one goes in camera-mode.ts).

### 2. `groundCenterFor`: an optional target screen point (additive, no refactor)
`lib/map-gl/viewport.ts`: `groundCenterFor(camera, lng, lat, drawnZ, rounds, target?)`. The
residual becomes the projected point minus `target`, which defaults to the screen centre. Existing
callers do not change. Follow uses `target = (w/2, h·0.62)`: the aircraft sits a little below the
centre, so more of the sky ahead of it is visible in the chase view.

### 3. Map side: `MapGlInner.tsx` (glue only)
New props, passed through `Map.tsx`:
- `cameraTarget?: { kind; key; point: GeoPoint; heading: number | null; frame?: GeoPoint[] } | null`
- `onCameraUserDrag?: () => void`

Effects:
- **On start of focus:**
  - Compute `cameraForBounds(bbox(frame), { padding: 60, pitch, bearing })`. On a tilted map,
    pass bearing = heading, so the camera looks along the track and its trail is in the
    foreground.
  - Clamp the result between app zoom 7 and 13, then `easeTo`.
- **On each update during focus:**
  - Project the drawn point.
  - If `nearEdge`, `easeTo` the centre from `groundCenterFor`, keeping the current zoom, pitch
    and bearing.
- **On start of follow:**
  - Get `chaseStart` from the map's current camera.
  - Set the bearing with `chaseBearing(heading, 0)` when tilted, and keep it when flat.
  - Then `easeTo`.
- **On each update during follow:**
  - Call `easeTo({ center: groundCenterFor(...target), bearing, duration: 500, easing: linear })`.
    Zoom and pitch are read from the map every time, so the user's adjustments persist.
  - Skip the step while a user gesture is in progress (zoom, rotate or pitch events carrying an
    `originalEvent`), so the camera never fights the hand.
  - `rotateend` with an `originalEvent` stores `bearingOffset`.
- **Stopping:** `map.on("dragstart")` calls `onCameraUserDrag`. That event only fires for a
  user's drag-pan, never for `easeTo`.
- **Buttons:** two new buttons beside "Center on selection", `FocusTrackButton` and
  `FollowTrackButton` (or a single component with a `kind` prop). Each shows when it is active,
  and clicking it while active stops the mode.
- **Status pill:** while a mode is on, the map shows a pill at the top centre, for example
  "Following AFR123 · Esc", with a × button. This makes the Stop action visible.

### 3b. Focus dimming: `src/lib/map-gl/focus-dim.ts` (new, pure, tested)
This avoids threading a "focused" flag through every layer builder. Instead:
- `dimTrafficLayers(layers, dim = FOCUS_DIM = 0.3)` returns the layers with every **traffic**
  layer replaced by `layer.clone({ opacity: layer.props.opacity * dim })`.
  - Traffic layers are recognised by id prefix: the dot sets, the track paths
    (live/history/db/imported), aircraft, labels and OpenSky.
  - Ground, weather, airspaces, receivers, ships, range lines and events are untouched.
  - Applying `opacity` to a layer re-uploads no buffers.
- `focusOverlay(track, ...)` rebuilds the focused aircraft alone on top, at full opacity.
  - It calls the existing builders on a one-track list: `trackPaths` (selected style),
    `aircraftData` + `aircraftLayers`, and its label.
  - Its ids carry a `focus-` prefix, and it is `pickable: false`, so clicks and hovers still go
    to the dimmed layer underneath, which has the same geometry. `trackKeyOfPick` stays unchanged.
- In `MapGlInner`'s `deckLayers` memo: when `cameraTarget?.kind === "focus"`, the result is
  `[...dimTrafficLayers(layers), ...focusOverlay(...)]`.
- Tests:
  - which ids are dimmed and which are not;
  - opacity multiplies an existing opacity instead of replacing it;
  - the overlay holds exactly the focused key and is not pickable;
  - with no focus, the layers are returned unchanged (same array).

### 4. Page wiring: `src/app/page.tsx`
- `const [cameraMode, dispatchCamera] = useReducer(cameraModeReducer, null)`.
- Derive the target from `allMapTracksMap.get(cameraMode.key)`, with `trackPoint`, the heading
  `track.track`, and `focusPoints` for focus. When the key is gone from the map, dispatch
  `trackGone`. Changing the selection does **not** stop the mode, which stays bound to the
  aircraft it started on.
- `centerOn(...)` and the antenna button dispatch `stop` first: they are deliberate moves
  elsewhere.
- **Context menu** (`actions`, after "Center on"): "Focus on track" and "Follow with camera".
  On the aircraft whose mode is active they read "Stop focus" or "Stop following". Shown only
  when the track has a position.
- **Details panel header:** two icon buttons beside the crosshair, with new optional props
  `cameraMode` and `onCameraMode(kind | null)`.
- **Keyboard:** a new hook `useCameraModeShortcuts(enabled, { onFocus, onFollow, onStop, active })`.
  `enabled` is `!mapPickingMode && !menuTrack`. The hook reuses `isTypingTarget`. A separate hook
  keeps `useCenterOnShortcut` untouched.

### 5. Agent: `setCameraMode` in `hooks/useCopilotTools.ts`
- Parameters: `mode: "focus" | "follow" | "stop"`, and an optional `id`. `id` is a hex, a
  callsign or a track key, resolved by `trackRefById`; without it, the tool uses the selected
  track.
- Returns `{ mode, callsign }`, or `{ changed: false, reason }`.
- The description claims "follow / chase / track it with the camera / keep X in view / stop
  following". It says it is **not** OpenSky following (that tool family keeps its own verbs), and
  not a one-off recentre, which stays with `centerMapOn`. Prose tests pin who owns which words.
- Mirrored in `adsb-agent/src/adsb_agent/tools.py`, with a line in `prompt_sections.yaml` and a
  pytest pinning it. Not added to the fast path.

### 6. Docs
- `docs/plans/2026-12-12-focus-follow-design.md`: this plan, saved before implementation.
- A DESIGN.md section "Focus and Follow (camera modes)", next to "Center on".
- A README feature line.

## TDD order (one red-green-refactor per commit, `feature/track_focus_mechanisms`)
1. `lib/__tests__/camera-mode.test.ts`:
   - the reducer: toggle, stop, drag, gone;
   - `focusPoints`: trail by time and by count; the neighbour radius and cap; antenna in or out at
     60 NM; a track with no position;
   - `nearEdge`;
   - `chaseBearing` and `bearingOffset` wrap at 0/360 and handle a null heading;
   - `chaseStart` never lowers pitch or zoom.
2. `viewport.test.ts`: `groundCenterFor` with a target lands the drawn point on that target within
   1 px, at pitches 30 to 85.
3. `map-gl/__tests__/focus-dim.test.ts` (see 3b).
4. Camera buttons: active state, disabled, title, and clicking while active stops.
5. `TrackContextMenu` and the details panel: the labels flip to Stop for the active aircraft.
6. `useCameraModeShortcuts`: F, Shift+F, Esc; ignored when typing, with Cmd/Ctrl/Alt, on key
   repeat, or when disabled. Esc does nothing when no mode is on.
7. `useCopilotTools` `setCameraMode`: resolution, stop, the no-track reply, and description
   ownership. Plus the Python mirror test.

## Verification
- `npm test && npm run lint && npx tsc --noEmit`: the tsc count should stay at 68.
- `uv run pytest` in `rust/adsb-agent`.
- Live, with demo flights:
  1. On a flat map, `F` on a selected aircraft frames it with its trail, its neighbours and the
     antenna (if it is near). Everything else is dimmed, the focused aircraft, its trail and its
     label are at full strength, and hovering or clicking a dimmed aircraft still works. Stopping
     restores full opacity.
  2. Let it fly to the edge: the map re-centres, and the zoom you set is kept.
  3. Tilt to 60° and press `F`: the view looks along the track.
  4. `Shift+F`: the camera tilts to at least 60° and stays behind the aircraft, turning with it.
     Scroll-zoom and rotation are kept.
  5. A drag stops the mode, and the pill disappears.
  6. `Esc` and the pill's × stop it. `C` while following stops following and recentres.
  7. When the followed track leaves the map, the mode ends.
  8. In chat, "follow AFR123 with the camera" calls `setCameraMode`, and "follow AFR123 on
     OpenSky" does not.

## As built (deviations)
- **Follow's start view is wider** (after the user's first live try): `CHASE_PITCH` 50
  (was 60) and `CHASE_ZOOM` app 9, applied as "no closer than" (`min`), where the plan had
  "at least app 11" (`max`). App 11 put the camera so close to the aircraft that the traffic
  around it was out of view.
