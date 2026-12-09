# Light-mode altitude colours: tar1090-style scale

## Context
The light-mode altitude scale (`ALTITUDE_SCALE_STOPS_LIGHT` / `altitudeToColorLight` in
`rust/adsb-pulsar-client-desktop/src/lib/colors.ts`) is a narrow navy → indigo → crimson → orange →
dark-red ramp. That causes three problems:
- Its hues all sit in the blue–purple–red range, so 8k, 20k and 30k look almost the same.
- It is linear over 0–50k ft, but the interesting detail (climb-out, approach, under ~11k ft)
  gets only a fifth of the ramp.
- It ends in dark red at 50k, which looks like the crimson at ~30k.
Also, the legend labels are white text, which is barely readable on the light OSM map.

Decision (user): use tar1090's scheme, **light mode only**. tar1090 is the de-facto standard for
ADS-B on OSM. Dark mode keeps Jet.

## The scale (tar1090 `ColorByAlt`, HSL)
- Hue by altitude, piecewise linear: 0 ft → 20° (orange), 2000 → 32.5°, 4000 → 43°, 6000 → 54°,
  8000 → 72°, 9000 → 85°, 11000 → 140° (green), 40000 → 300° (magenta). Clamp beyond.
- Saturation 88 %.
- Lightness depends on hue. tar1090 has a table of hue → lightness, which darkens yellows and greens
  (~40–43 %) and keeps blues and magentas at ~47–58 %. That makes every hue readable on a light
  basemap.
- First step: fetch tar1090's `html/defaults.js` / `config.js` to confirm the exact stops before
  coding them. The numbers above are from memory. Credit tar1090 in the doc comment.

## Changes
1. **`src/lib/colors.ts`**
   - Replace `altitudeToColorLight` with an HSL computation: `interp(altStops)` for the hue, then
     `interp(lightnessByHue)` for the lightness, then `hsl → rgb`, returning `rgb(r,g,b)`. Callers
     (`cssToRgb`, `parseRgb`) expect that format, so it stays.
   - Replace `ALTITUDE_SCALE_STOPS_LIGHT` with stops **at the tar1090 breakpoints**. Their colours
     come from the same function, so the legend and the map cannot drift apart.
   - Leave unchanged: the dark scale, `cachedAltitudeToColor`, `ALTITUDE_SCALE_STOPS` (still the
     dark scale) and the null colour `#888888`.
2. **`src/components/AltitudeLegend.tsx`**
   - Place gradient stops by `altitude / maxAltitude` instead of by index, because the light stops
     are uneven. The dark stops are even, so their gradient comes out the same.
   - Labels: in light theme, use dark text with a light halo instead of white text. Put labels at
     real altitudes taken from the stops (e.g. 40k / 10k / 0 for light), so the packed low band is
     visible.
3. **Separate, second commit:** `aircraft-table/columns.tsx:120` calls `altitudeToColor(t.altitude)`
   without a theme, so the table always uses the dark scale. Pass the current map theme into the
   altitude cell instead. First trace where the table gets its context, or thread `theme` into the
   column definitions. TDD: a column test showing that the altitude cell renders the light-scale
   colour when the theme is `light`.

## Tests (TDD, red first)
`src/lib/__tests__/colors.test.ts`. The light theme has no direct tests yet.
- Hue order: 0 ft orange, ~10k yellow-green, ~11k green, ~25k blue, ≥40k magenta. Assert on hue
  ranges, not exact rgb.
- Adjacent bands can be told apart: there is a minimum RGB distance between 2k and 4k, 6k and 9k,
  and 20k and 30k. The old scale fails this test.
- Contrast: every altitude from 0 to 45k (step 500) has `contrastRatio(color, "#f2efe9")` ≥ 2.5
  against the OSM land colour. Both `contrastRatio` and `readableOn` already exist.
- `altitudeScaleStops("light")` agrees with `altitudeToColor(stop.altitude, "light")` at every stop.
- Clamping: the colour above 40k equals the colour at 40k, and a negative altitude gives the colour
  at 0.
- `components/__tests__/AltitudeLegend.test.tsx`: in light theme, the labels do not use `text-white`
  and the gradient positions are uneven.
- Check that `density.test.ts:46` (which uses the light theme) still passes. It compares against
  `altitudeToColor`, so it should.

## Verification
- `npm test && npm run lint` from `rust/adsb-pulsar-client-desktop/`.
- `make up-desktop` (or the running dev app). Switch to light mode and compare with the screenshot:
  low traffic around the receiver should now be orange/yellow, cruise blue/magenta, and the legend
  readable.
- Then `graphify update .`. Commit on `feature/light-altitude-colors`, without pushing.
