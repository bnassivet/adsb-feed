# OpenSky areas: description, show/hide, activation

## Context
OpenSky areas (drawn with the map picker, kept in localStorage `adsb-opensky-areas`)
can only be drawn, pinned and removed today. Every stored area is always drawn **and**
polled (spending credits). The user wants:
- a **description** per area (edited in the Areas list, shown in the map tooltip);
- an **eye** (show/hide) per area and globally: hides the rectangle and the aircraft
  found *only* in that area — polling continues;
- an **active** switch per area and globally: an inactive area is not sent to the
  service (no credits), but stays stored;
- the service's 4-area cap applies to **active** areas only; any number can be stored.

## Data model (`src/lib/opensky.ts`)
Extend `OpenSkyArea` with desktop-only, *absent = on* fields so existing localStorage
entries keep working unchanged:
```ts
description?: string;
hidden?: boolean;    // eye off
inactive?: boolean;  // not polled
```
`serviceAreas` already strips everything but geometry + id — keep it so, and pin it
with a test that the three new fields never reach the service.

New pure helpers (tested in `src/lib/__tests__/opensky.test.ts`):
- `polledAreas(areas, allActive: boolean)` → `[]` when the global switch is off, else
  areas without `inactive`. Fed to `useOpenSkyWatch` instead of all areas.
- `shownAreas(areas, allShown: boolean)` → `[]` when global eye off, else areas
  without `hidden`. Fed to `openSkyMapData` for the rectangles.
- `canActivateArea(areas)` → `activeCount < MAX_AREAS`.
- `hiddenOnlyByAreas(track, hiddenIds: Set<string>)` → true when the track is not
  followed (`isFollowedMatch` false) and **every** area that named it is hidden.
  Used to drop those aircraft from the *drawn* set (map only; the table keeps them,
  like trace hiding).
- `areaSymbology` gains the description as its `detail`/extra line and an
  "inactive — not polled" marker (inactive but shown areas are drawn greyed/dotted,
  so a visible area that costs nothing reads as such).

## Page wiring (`src/app/page.tsx`)
- Two new localStorage flags: `adsb-opensky-areas-shown` (default true),
  `adsb-opensky-areas-active` (default true). Master switches: they never rewrite
  the per-area flags, so turning a global back on restores each area's own state.
- `useOpenSkyWatch({ areas: polledAreas(openSkyAreas, areasActive) })`.
- `drawnOpenSkyMap`: pass `shownAreas(...)` to `openSkyMapData`, and filter
  `drawableExternal(...)` with `!hiddenOnlyByAreas(t, hiddenAreaIds)`
  (hidden ids = per-area hidden, or all ids when the global eye is off).
- `pinningArea` keeps using `openSkyAreas`: an inactive area names nothing, so it
  pins nothing naturally.
- New handlers beside `handleToggleOpenSkyAreaPin` (same `setOpenSkyAreas(prev => map)`
  pattern): `handleToggleOpenSkyAreaShown`, `handleToggleOpenSkyAreaActive`
  (no-op if activating would exceed `MAX_AREAS`), `handleSetOpenSkyAreaDescription`.
- New areas from `handleMapPickComplete` arrive **inactive** if 4 are already active
  (instead of Draw being disabled).

## Controls (`src/components/OpenSkyControls.tsx`)
New optional props: `areasShown`, `onToggleAreasShown`, `areasActive`,
`onToggleAreasActive`, `onToggleAreaShown`, `onToggleAreaActive`,
`onSetAreaDescription`.
- **Areas header**: `EyeIcon` (reuse `components/EyeIcon.tsx`) for the global eye,
  a small "Active" checkbox for the global switch, "Draw area" (no longer disabled
  at 4), and a "N/4 active" count.
- **Each row**: eye · active checkbox (disabled with a tooltip when 4 are active and
  this one is not) · id + size/cost (cost greyed when inactive: "not polled") · 📌 · ×.
- **Description line** under the row: click to edit inline (`<input>`, Enter/blur
  saves, Escape cancels), placeholder "Add a description". Empty string clears it.
- Rows reflect the global switches (dimmed when the global eye/active is off), but
  their own controls stay usable.

## Map (`src/components/OpenSkyLayer.tsx`)
Tooltip shows label + description + pin detail from `areaSymbology`. No permanent
map label.

## Docs
- Plan saved to `docs/plans/2026-12-03-opensky-area-management.md` before coding
  (rust/CLAUDE.md rule).
- `docs/DESIGN.md` → OpenSky Gap Filling: an "Area management" paragraph (fields,
  absent = on, master switches, cap on active only, hidden aircraft are map-only) and
  update the "Per client: 4 areas" row to "4 active areas".

## TDD order (one commit per cycle on `feature/opensky_areas_display`, no push)
1. lib helpers + `serviceAreas` stripping + `areaSymbology` description/inactive.
2. `OpenSkyControls`: per-area eye/active/description; global eye/active; cap on
   active (update the existing "up to four" test, which asserted Draw disabled).
3. page wiring + `OpenSkyLayer` tooltip (verified by `tsc`, page.tsx has no tests).
4. Docs.

## Verification
- `npx vitest run src/lib/__tests__/opensky.test.ts src/components/__tests__/OpenSkyControls.test.tsx`
- `npm test && npm run lint`
- `npx tsc --noEmit` — compare the error count with the pre-existing baseline
  (page.tsx wiring is only checked this way).
- Manual, `npm run tauri dev` with `[opensky] enabled`: draw 5 areas (5th arrives
  inactive); deactivate one → `make opensky-status` / the status line's credits per
  poll drop; hide one → rectangle and its area-only aircraft leave the map, the
  table keeps them; global eye/active off then on restores per-area states; edit a
  description → shows in the tooltip and survives a restart.
