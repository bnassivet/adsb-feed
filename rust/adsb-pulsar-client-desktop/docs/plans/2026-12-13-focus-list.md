# Focus bar: the list of focused aircraft

## Need
While Focus runs, the user needs to see which aircraft it holds (the focused
one plus those added with "Add to focus") and to reach any of them quickly.

## Design
- The Focus band keeps its look. Its text becomes a toggle with a ▾ that opens a
  dropdown under the band. Follow has a single aircraft and gets no dropdown.
- Each row is one aircraft, the focused one first and marked "focused":
  - **checkbox**: whether it is in the map selection. Ticking several selects
    several, which is the app's own multi-selection (Ctrl+click), not a new state.
  - **name** (callsign or hex, with altitude): a click selects that aircraft
    alone, which is how you go to it (details panel, highlight). No camera
    move: Focus already keeps every member in frame, and moving the camera would
    fight its re-framing.
  - **×** on added aircraft: remove it from the focus.
- Header: "Select all", which selects every member.
- The list closes on Esc (before Esc stops the focus), on a click outside it, or
  when Focus ends.

## Code
- `lib/camera-mode.ts`: pure `focusMembers(mode, tracks, selected)` returns
  `{ key, name, altitude, focused, selected }[]`.
- `CameraModeControls.tsx`: `CameraModePill` takes an optional `list`
  (`members`, `onSelect(key, additive)`, `onSelectAll`, `onRemove`) and renders
  the dropdown.
- Plumbing: `focusList` prop from `page.tsx` through `Map.tsx` to `MapGlInner`.

## Tests
- `focusMembers`: order, names, selected flag, missing tracks, none outside Focus.
- Pill: toggle opens and closes; checkbox, name and × call the right handler;
  Select all; no toggle without a list; Esc closes the list.
