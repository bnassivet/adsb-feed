# Track intensity: selected / not selected, on focus / out of focus

## Why
Depending on the situation, the tracks of interest (the selection, or the aircraft
held by *Focus on track*) need more or less contrast with the rest of the traffic.

## What
Four sliders under **Display Layers → Track intensity**, stored per mode (Live and
Analysis each keep their own), in localStorage `adsb-track-intensity-<mode>`:

| Slider | Applies to | Default |
|---|---|---|
| Selected | the selected tracks, when no Focus runs | 100% |
| Not selected | the other traffic, when something is selected and no Focus runs | 100% |
| On focus | the focused aircraft and those added to the focus | 100% |
| Out of focus | the rest of the traffic while Focus runs | 26% (today's `FOCUS_DIM` = 0.05) |

**Fade only** (the user's choice): 100% is today's look; nothing brightens beyond it.
Contrast comes from lowering the other group.

## How
- **Perceived, not raw, opacity.** deck.gl applies `opacity^(1/2.2)` before blending
  (`layer-uniforms.js`), so raw opacity 0.05 looks like 26%. A slider value `v` is
  turned into layer opacity `v^2.2`, so the slider reads linearly. Defaults
  reproduce today exactly: Out of focus 0.05^(1/2.2) ≈ 0.256.
- Out of focus keeps history fainter still: history opacity = live opacity ×
  `FOCUS_DIM_HISTORY / FOCUS_DIM`, as today.
- One mechanism for both (`lib/map-gl/focus-dim.ts`): the traffic layers are faded
  by layer opacity, and the tracks of interest are drawn again on top at their own
  opacity. Their paths, icons and labels leave the faded copy, so the "in" slider
  sets their look alone. Selection-only layers (selected dots `<type>-selected`,
  legs `-leg-*selected`, ground track) move to the overlay.
- Selection emphasis does nothing at 100% / 100% or with no selection: the layer list
  is returned untouched (no cost, today's picture).
- The faded traffic stays clickable under selection emphasis (that is how one
  selects another aircraft), unless faded to 0. Under Focus, `FOCUS_PICK_DIMMED`
  still decides.

## Pure pieces and tests
- `lib/track-intensity.ts`: `TrackIntensity`, defaults, `toLayerOpacity`,
  `sanitizeTrackIntensity`, `emphasisPlan(intensity, { focusing, selectedCount })`.
- `hooks/useTrackIntensity.ts`: per mode, sanitised.
- `focus-dim.ts`: `isSelectionLayer`, `asFocusOverlay({ opacity })`.
- `Filters`: the four sliders.
- `MapGlInner` (glue, untested) and `page.tsx` (wiring, tsc).
