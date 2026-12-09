# Windy-style wind display — evaluation and plan

## Context
Goal: check whether the desktop map can show wind the way Windy does, with a smooth colour field for speed and flowing particles drawn over it.

**Verdict: yes, mostly.** Half of it already exists:
- **Particles exist.** `lib/wind-particles.ts` runs a CPU simulation and `lib/map-gl/layers/weather.ts` (`WindTrails`, `windParticleLayer`) draws fading trails as a deck.gl `LineLayer`. A `requestAnimationFrame` loop in `MapGlInner.tsx:552-630` drives them. They are coloured in 6 speed buckets (`PARTICLE_COLORS`).
- **The coloured speed field is missing.** There is no `BitmapLayer`, raster or heatmap.
- **The data is the limit.** The Open-Meteo grid is 1° (~11×17 points within 300 NM). Windy draws ~9 km model output. At regional scale the field will look like Windy, with smooth gradients, but it cannot show finer structure such as valley or coastal effects. A denser grid would exceed the free call budget (~6,700 of 10,000 calls/day now). The user chose to **stay on current data**: no change to the server, the budget or the schema.

## Approach
Add a speed-field layer under the existing particles. It is computed once per snapshot, level and theme, never per frame.

### 1. Pure raster module — new `src/lib/wind-field-raster.ts`
- `windSpeedRamp(theme)`: continuous colour stops for 0–120+ kt, using the hues of the existing `PARTICLE_COLORS` (blue → cyan → yellow → orange → red), with `windSpeedColor(kt, theme) → [r,g,b,a]`.
- `rasterizeWindField(field: WindField, theme, opts) → { image: ImageData-like {width,height,data}, bounds }`:
  - Start from the `createWindField` u/v arrays (`wind-particles.ts:108`), so the field matches what the particles sample.
  - Upsample ×8 (configurable): interpolate u/v bicubically (Catmull-Rom), take the magnitude, then colour it. Bicubic removes the visible cell diamonds that bilinear leaves on an 11×17 grid. Clamp to the min and max of the neighbouring samples to avoid overshoot.
  - **Space the rows evenly in Web Mercator y, not in latitude.** `BitmapLayer` maps a texture linearly in Mercator, so rows spaced evenly in latitude would drift by several percent across 10° of latitude.
  - A cell with a NaN corner becomes transparent, like `sampleWind`, which returns false there.
  - Bounds run from the first to the last grid sample, the same extent the particles use.

### 2. Layer — `src/lib/map-gl/layers/weather.ts`
- `windFieldLayer({ raster, level, opacity, modelMatrix? })`: a deck.gl `BitmapLayer`. Its 4 corners carry `z = levelAltitudeM(level)` (`weather.ts:35`), so on a tilted map the field lines up with the barbs and particles. Opacity defaults to ~0.55 and `pickable` is false.
- Layer order is field, then particles, then barbs, all below the aircraft layers.
- **When the field is on, draw the particles in a neutral colour** (white-ish on dark, slate on light). This is Windy's contrast trick: colour comes from the field and the particles show flow. Add a `neutral` palette option to `windParticleLayer` rather than a second layer.

### 3. Glue and controls
- `components/WeatherControls.tsx`: add a **Field** toggle beside Barbs and Particles, stored the same way.
- `components/map-gl/MapGlInner.tsx`: `useMemo` the raster on (snapshot, level, theme), and `pushLayers()` the field layer next to the existing weather layers. Not unit-tested, per CLAUDE.md (WebGL glue).
- `components/WindSpeedLegend.tsx`: when the field is on, show a continuous gradient bar built from `windSpeedRamp`, so the legend and layer share one source.
- Historical weather (`useHistoricalWeather`) yields the same `WeatherSnapshot`, so it works with no extra code.

## TDD — tests first (Vitest)
- `src/lib/__tests__/wind-field-raster.test.ts`:
  - output size is `(n-1)·k+1` per axis
  - every pixel at an original sample takes that sample's colour
  - the row latitudes are spaced evenly in Mercator y, with the middle row's latitude ≠ the mean of the bounds
  - a NaN corner gives alpha 0 across that cell
  - interpolation never overshoots the neighbouring min and max
  - the ramp hits the stops at the bucket edges and is clamped above 120 kt
- `layers/weather` tests:
  - `windFieldLayer` puts the corners at the right bounds and altitude, for surface (z=0) and for 250 hPa
  - the neutral particle colours are used when requested
- `WeatherControls` test: the Field toggle flips state and persists.
- `WindSpeedLegend` test: the gradient appears only while the field is on.

## Files
- New: `src/lib/wind-field-raster.ts` and its test.
- Edit: `src/lib/map-gl/layers/weather.ts`, `src/lib/wind-particles.ts` (export the neutral palette), `components/WeatherControls.tsx`, `components/WindSpeedLegend.tsx`, `components/map-gl/MapGlInner.tsx`.
- Docs: `docs/DESIGN.md` → Weather Layer → Frontend gets a "Speed field" subsection covering why Mercator rows, why bicubic on u/v, and the 1° data limit. Check the README for the weather feature list.

## Verification
1. From `adsb-feed/rust/adsb-pulsar-client-desktop`: `npm test && npm run lint`. From `rust/`: `cargo test --workspace && cargo clippy --workspace -- -D warnings && cargo fmt --all --check` (no Rust change expected).
2. Run `make up-weather` and `make up-desktop` (`source_kind = mqtt`). Turn on Field and Particles, then check:
   - the field covers exactly the area where particles flow
   - there are no cell diamonds
   - neutral particles show up clearly on both themes
   - switching level (surface ↔ 250 hPa) recolours the field
   - on a tilted map the field sits at the level's altitude, under the barbs
   - panning and zooming costs no frame time, because the raster is not rebuilt (check the perf overlay)
3. Compare with Windy at the same hour and level: the broad pattern should match, e.g. the jet stream position at 250 hPa.

## Out of scope (noted)
- A denser grid or full-resolution bulk model data.
- A chat-tool `field` flag.
- Moving the particles to the GPU.
