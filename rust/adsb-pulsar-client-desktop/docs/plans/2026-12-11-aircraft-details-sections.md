# Aircraft Details: foldable sections + live Messages table

## Context
`AircraftDetailsPanel.tsx` (602 lines) is one long column, and nothing in it folds. The goal is to group it into foldable subsections (Flight infos, OpenSky, Location & movement with the altitude graph, Squawk) and to add a **Messages** subsection. That subsection lists every SBS-1 message received for the selected aircraft in the shared `DataGrid`, streamed live while the selection is Live.

Today the webview never sees raw lines. The ingest pipeline (`adsb-data-engine/src/ingest.rs`) only hands merged positions to `BatchSink::on_positions` every 500 ms; raw lines go only to DuckDB (`raw_messages`), and only while REC raw is on. Decisions made with the user:
- **Live source**: a new filtered event, `adsb:raw-messages`, carrying only the watched aircraft's lines on each flush. It works whether REC raw is on or off. When the section opens it is backfilled from `raw_messages`.
- **Columns**: parsed fields, plus the raw line in a column hidden by default.

Branch: `feature/aircraft-details-sections`. Commit only (no push). Save this plan to `adsb-pulsar-client-desktop/docs/plans/2026-12-11-aircraft-details-sections.md` first.

## 1. Rust: raw-line tap for the watched aircraft (TDD)
**`adsb-data-engine/src/ingest.rs`**
- `BatchSink` gets a default method `fn on_raw(&self, _batch: &[RawSbsRecord]) {}`, so `NoopSink` and the daemon are unchanged.
- `IngestPipeline` gets `raw_watch: Arc<std::sync::RwLock<Option<String>>>` plus `with_raw_watch(..)`, following the `with_record_raw` pattern.
- In `flush()`, **before** the `record_raw` take/clear, filter `raw_buffer` to the watched hex (no-op when `None`). Fill `timestamp_ms` with `crate::storage::parse_timestamp_to_ms(&r.timestamp, tz)`, the conversion the writer uses, and call `sink.on_raw(&filtered)` when the result is non-empty. With nothing watched it costs one read lock per flush.
- Tests (inline `mod tests`, with a recording sink):
  1. only the watched hex reaches `on_raw`
  2. nothing reaches it when unwatched
  3. it is delivered with `record_raw = false`
  4. `timestamp_ms` is filled in
  5. MSG 8 / non-state lines are included, because the raw buffer takes every line
- Check that `RawSbsRecord` (`types.rs:80`) derives `Serialize`; add it if not.

**`adsb-pulsar-client-desktop/src-tauri/`**
- `state.rs`: `AppState.raw_watch: Arc<RwLock<Option<String>>>`, default `None`, plus a state test.
- `bridge.rs`: pass it to the pipeline next to `record_raw` (`relay_messages`, ~line 449/467). `EmitSink::on_raw` emits `adsb:raw-messages` with the slice.
- `commands.rs`: `set_raw_watch(hex: Option<String>)`, registered in `lib.rs` and added to the capabilities if needed.

## 2. TypeScript pure modules (TDD, `src/lib/`)
- **`sbs-line.ts`**: `parseSbsLine(raw) → SbsMessageRow` (msg/transmission type, generated time, callsign, alt, gs, track, lat, lon, vrate, squawk, alert/emergency/spi/ground), on the 22-field layout. Grep `src/lib` for an existing SBS split first and reuse it if there is one.
- **`aircraft-messages.ts`**: `mergeMessages(existing, incoming, cap = 5000)` dedupes on `timestamp_ms + raw_message`, keeps time order and drops the oldest past the cap (backfill and live overlap at the seam). Also `messageKey(row)`.
- Type labels and colours: reuse `messageTypeKey` and the transmission-type table in `src/lib/db-history-analytics.ts:347-380`; do not add a second table.
- Types: `RawSbsRecord` TS interface in `src/lib/types.ts`, next to `RawMessageQuery`. Wrappers `setRawWatch` and `getRawMessagesArrow` (already present, `commands.ts:348`) in `commands.ts`, with a test in `commands.test.ts`. The Arrow decode is already in `arrow-utils.ts:~358`.

## 3. Hook: `src/hooks/useAircraftMessages.ts` (TDD)
`useAircraftMessages({ hex, enabled, live, startMs, endMs })` returns `{ rows, status, error }`.
- Runs only while `enabled`, which is true only while the Messages section is open: a folded section neither subscribes nor queries.
- Backfill: `getRawMessagesArrow({hex_ident, start_ms, end_ms})`. For Live, `end_ms = now`; otherwise it is the track's `first_seen..last_seen`. If storage is unavailable, show "No recorded messages" and keep streaming.
- Live only: `setRawWatch(hex)` on enable/hex change, `setRawWatch(null)` on disable/unmount, and `useTauriEvent("adsb:raw-messages")`. The handler reads `hex` through a ref (memory: useTauriEvent stale closure) and drops lines for other hexes, in case an event was in flight during a switch.
- Reset rows when the hex changes.
- Tests use `src/test/mocks/tauri.ts`, cover backfill+live merge, hex switch, unwatch on unmount and the non-live path with no event, and render under StrictMode: the watch/unwatch effect must survive double mount.

## 4. Components
- **`src/components/DetailsSection.tsx`**: a header button (chevron, title, optional `summary` node shown when folded, e.g. the squawk badge or message count) and `aria-expanded`. Its body renders only when open. Fold state is one `useLocalStorage<Record<string, boolean>>("adsb-details-sections", {})` map, read by the panel. Defaults: all open except **Messages (closed)**, so the per-flush stream starts only on request.
- **`src/components/AircraftMessagesTable.tsx`**: `DataGrid<SbsMessageRow>`, one group, `showGroupHeaders={false}`, `storageKey="adsb-aircraft-messages"`, `defaultSort={{id:"time", desc:true}}` so the newest is on top, `columnWidths="scroll"` (the panel is narrow), `getRowKey=messageKey`, fixed `rowHeight` and a bounded height, as in `ReceiverHistoryTable.tsx:24-26,152`. The column defs live in `src/components/aircraft-messages/columns.tsx`, following `receiver-history/periodColumns.tsx`: Time (display TZ via `useDisplayTz`), Type (MSG n + label), Alt, GS, Trk, Lat, Lon, VR, Sqk, Callsign, Gnd, and Raw (hidden by default). The column defs must not depend on data (CLAUDE.md DataGrid rule). A header line shows the row count, "Live" or "Recorded", and the cap note.
- **`AircraftDetailsPanel.tsx`** restructure. Header and identity always stay visible; then:
  1. **Flight infos**: `FlightInfoSection` (when `flightInfo`)
  2. **OpenSky**: `OpenSkyGapSection` + `OpenSkyHistorySection` (when either)
  3. **Location & movement**: Altitude/MSL/AGL, Speed, Heading, Airspaces, Distance/Azimuth/Elevation, Wind, vertical tendency + sparkline. Move the existing JSX unchanged.
  4. **Squawk**: code + special label. When folded, the summary still shows the EMERGENCY/HIJACK/RADIO FAILURE badge.
  5. **Messages**: count + last seen, then `AircraftMessagesTable`, fed by `useAircraftMessages` with `live = !isImported && !isDbHistory && !isSimulated`. This needs a new `isLive` prop from `page.tsx` (`isLiveSelection`, page.tsx:1276). Simulated and imported tracks get a short "no messages for this aircraft" note.
- Optional, small: raise `MAX_PANEL_WIDTH` 480 → 720 so the table has room. **Ask before doing this.**
- `page.tsx`: pass `isLive={isLiveSelection}`. Run `npx tsc --noEmit` afterwards; page.tsx has no tests.

## 5. Tests to keep green / add
- The existing `AircraftDetailsPanel*.test.tsx` files (agl, airspace, flightInfo, qnh, wind) should pass unchanged because the sections default to open. Add `AircraftDetailsPanel.sections.test.tsx`: fold/unfold, persistence across remount, squawk badge visible while folded, Messages closed by default, and no `set_raw_watch` call until it is opened.
- `DetailsSection.test.tsx`, `AircraftMessagesTable.test.tsx` (rows render, newest first, Raw hidden by default).

## 6. Docs
- `docs/DESIGN.md`: the Aircraft Details section, plus the raw tap in the ingest/bridge section.
- Desktop `CLAUDE.md` → AircraftDetailsPanel bullets: sections, the fold-state key, and the Messages stream that runs only while open.
- Then `graphify update .`

## Verification
- From `adsb-feed/rust/`: `cargo test -p adsb-data-engine ingest`, `cargo test -p adsb-pulsar-client-desktop`, `cargo clippy --workspace -- -D warnings`, `cargo fmt --all --check`.
- From the desktop: `npm test`, `npm run lint`, `npx tsc --noEmit` (compare the error count with the pre-existing ~55 in test files).
- End to end: `make up-desktop` (run-adsb-stack skill). Select a live aircraft, open Messages, and check that rows arrive about twice a second with the newest on top. Turn REC raw off: the stream continues. Select another aircraft: the rows reset. Fold Messages, and `set_raw_watch(null)` shows in the debug log. Select a DB-history track: the table holds recorded rows only, with no stream. Fold and unfold sections, then restart the app: the fold state persists.
