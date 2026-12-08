# Load testing the desktop: 2000 simulated aircraft

How the desktop UI behaves under heavy traffic, and where it stops keeping up.
The traffic goes through the **real path**, not into React state:

```
adsb-load-sim ──SBS-1 :40003──> feed ──MQTT──> recorder ──> DuckDB (.run/load/)
  (dump1090 stand-in)                     └──> desktop ──> DuckDB (<app-data>/load/)
                                                   └──> map, table, overlay ──> perf.jsonl
```

So ingest lag, the DuckDB write in the flush loop, the size of the
`adsb:message` payload and rendering all show up together, measured.

Plan and reasoning: `rust/adsb-pulsar-client-desktop/docs/plans/2026-12-03-load-scenario-2000-aircraft.md`.

## Quick start

```bash
make build                 # builds rust/adsb-load-sim with the rest
make load-config           # adsb-stack-load.toml: ports +10000, stage "load"
make doctor STACK=load     # no collision with dev
make up-load               # broker -> recorder -> generator -> feed -> desktop
make load-status           # processes + "aircraft=2000 lines/s=11602 blocked_ms=0"
# ... let it run, use the app ...
make load-report           # one row per aircraft count, with a verdict
make down-load
```

A load run is its own **named stack** (`STACK=load`): its own config, broker
port, database, logs (`.run/load/`), desktop data (`<app-data>/load/`) and
Cargo target. It never writes the dev database. The first `make up-load` builds
the desktop into `rust/target-desktop-load`: about ten minutes and several GB,
once.

**Press Start in the load window.** The desktop does not start its feed on its
own, so an unattended run records no frames: `load-report` then leaves the
windows out as "no batch reached the UI (feed stopped?)". For a ramp, start the
stack at a small count (`LOAD_AIRCRAFT=250`), press Start, then
`make restart-load LOAD_PROFILE=ramp LOAD_AIRCRAFT=4000`, so every step is
measured. (The 2026-12-08 engine comparison ran this way on both maps; Leaflet
is gone since, so there is no flag left to set.)

**At 4000 aircraft the feed's MQTT publisher fails** about 20 s into the step,
does not reconnect, and logs one warning per dropped line: unattended, the feed
log reached 50 GB in six hours. Watch `.run/load/logs/feed.log` for
"Retry queue" and stop the feed when it appears.

## What simulates what

`rust/adsb-load-sim` is a dump1090 stand-in: a TCP server on `[dump1090] port`
that serves a seeded fleet as SBS-1 lines. It replaces the 6-aircraft
`mock_dump1090.py` when `[dump1090] mock_kind = "load"`.

| | |
|---|---|
| Aircraft | `[load] aircraft` (2000). Hex `F0xxxx`, callsign `LDnnnn` |
| Rates | MSG3 and MSG4 at 2 Hz, MSG5 at 1 Hz, MSG7 at 0.5 Hz, MSG1 every 5 s, MSG6 every 10 s: about 5.8 lines/s per aircraft, **~11.6k lines/s at 2000**. Phases are staggered per aircraft, so no bursts |
| Motion | Dead reckoning inside a `radius_nm` disc around `[receiver]`, gentle random turns, turning home at the rim, so the count stays constant |
| Mix | 60% airliners at FL280 to FL410; 20% climbing or descending between 3,000 and 38,000 ft; GA; 5% taxiing near the receiver |
| Quirks (5%) | No callsign, Mode S only (no position, ever), squawk 7700, FL470: the paths tidy traffic never reaches |
| Seed | Same seed, same traffic. Runs are comparable |

Profiles (`[load] profile`, or `LOAD_PROFILE=` for one run):

| Profile | Effect |
|---|---|
| `steady` | `aircraft` all the time |
| `ramp` | 250, 500, 1000, 2000, ... doubling every `step_secs` up to `aircraft`, which finds the knee |
| `churn` | `churn_pct` of the fleet replaced each minute. The old hexes go silent, expire after the 5 min TTL and move to history |
| `cluster` | 30% of the fleet in a 10 NM hotspot: the worst case for label layout |

One run without editing the file: `make up-load LOAD_AIRCRAFT=4000 LOAD_PROFILE=ramp`.
After editing `[load]`, `make restart-load` restarts just the generator.

## What is measured

**Generator** (`.run/load/logs/mock.log`, once a second): aircraft, lines/s
actually written, and `blocked_ms`, the time spent waiting on the socket. When
`blocked_ms` climbs toward 1000, the **feed** cannot keep up, not the desktop.

**Backend** (on the existing 1 s `adsb:metrics` event; the recorder's pipeline
counts the same, see `IngestStats` in `adsb-data-engine/src/ingest.rs`):

| Field | Meaning |
|---|---|
| `lines_lagged_total` | Lines lost because the ingest pipeline fell behind its 4096-line channel. Before this it was only a log line |
| `last_persist_ms` / `last_raw_persist_ms` | DuckDB write of the last flush's positions / raw lines |
| `last_sink_ms` | Emitting the batch to the webview |
| `max_flush_ms` | Longest whole flush in the last second |
| `last_batch_size`, `last_emit_payload_bytes` | Aircraft in the last batch, and its JSON size (encoded once, so measuring it is free) |

**Frontend** (`PerfOverlay`, bottom left; `Ctrl+Alt+P` toggles it; a load stack
opens with it on). Every 5 s it shows and appends one line to
`.run/load/logs/perf.jsonl`:

| Readout | Meaning |
|---|---|
| fps, frame p95 / max, long | Gaps between animation frames; "long" is over 50 ms. WKWebView has no `longtask` observer, so the frame gaps are the long-task signal |
| paint p95 | **Event-to-paint**: batch arrival to the first frame after React committed it. The latency a user actually sees |
| merge p95 | `AircraftTrackingContext.handleBatch`, merging a batch into the track Maps |
| map commit p95 | React `<Profiler>` around the map (also `table`). Development and profiling builds only, which is what `tauri dev` is |
| live / hist / pts | Tracks held, and **trail points** held. Most render costs grow with points, not aircraft, so a long run gets slower at a constant count |

Memory is not in it: WebKit exposes no JS heap figure. Watch the app process
(`ps -o rss= -p <pid>`, or Activity Monitor) during the soak.

## Scenarios

| ID | Run | Length | Question |
|---|---|---|---|
| **L1** | `make up-load`. Default view (zoom 8), dots, labels on | 10 min | Baseline at 2000 |
| **L2** | L1 with Map → trajectory style *line* | 10 min | Cost of one `Polyline` per track; do live line trails extend? (suspect 6) |
| **L3** | `make up-load LOAD_PROFILE=ramp LOAD_AIRCRAFT=4000` | ~10 min (2 min a step) | The knee: first step failing a criterion |
| **L4** | L1, then the checklist below | 10 min | Interaction under load |
| **L5** | `make up-load LOAD_PROFILE=churn` | 60 min | Soak: history growth, trail points, memory, flush drift |
| **L6** | Restart the desktop after L5 (`make down-desktop STACK=load && make up-desktop STACK=load`) | — | Start-up with the 24 h history preload |
| **L7** | `make up-load LOAD_PROFILE=cluster` | 10 min | Label layout at worst density |

Between scenarios, `make down-load`. For comparable numbers, start from a fresh
database (`rm .run/load/adsb.db*` with the stack down). The desktop's own
database (`<app-data>/load/`) also accumulates; L5 depends on that, the others
do not care.

**L4 checklist:** each item with the overlay visible. Note anything that takes
over ~200 ms or makes `long` jump.

- [ ] Pan and zoom across the fleet (zoom 6 to 12)
- [ ] Select an aircraft; open the details panel; select another
- [ ] Table: sort by each column; type a callsign filter; scroll to the bottom and back
- [ ] Toggle H3 density on and off
- [ ] Toggle labels; toggle trails; switch colour mode
- [ ] Open DB History and load the last hour

Then `make load-report SINCE=10m SAVE=1`. That writes
`docs/load-results/<date>-<profile>-<count>.md`, which is git-ignored: reports
stay on the machine that ran them, and what they show is summarised here.

## Pass criteria

Starting values, to tune after the first L1. `scripts/load-report.py` applies them:

| Criterion | Threshold |
|---|---|
| fps p50 (idle view) | ≥ 50 |
| fps p5 | ≥ 30 |
| Event-to-paint p95 | ≤ 1000 ms |
| Persist p95 | ≤ 250 ms |
| Lagged lines | 0 |
| L5 | Trail points and memory level off |

## Reading the report

`make load-report [SINCE=10m] [SLICE=2m] [SAVE=1]`. Each row of the first table
is one aircraft count, and a *window* is one 5 s perf sample. The **knee** is
the first row that fails. **Over time** then cuts the run into slices: a drift
at a constant count (trails piling up, the database growing) shows there, not
in the whole-run row. `SAVE=1` never overwrites; a second report of the same
day, profile and count gets `-2`. Before blaming the UI, read across the row:

- `gen lines/s` well below about 5.8 × aircraft, or `blocked ms` high: the feed
  (or the generator's host) is the limit.
- `lagged` above 0: the desktop's ingest fell behind. `flush max` is how long
  the receive loop stopped reading. Since the writer task, the DuckDB write is
  off that loop (`write max`), so a slow write alone no longer drops lines.
  A `last_queue_wait_ms` above zero in `perf.jsonl` means the writer is a whole
  queue (16 s) behind.
- `paint p95` high while `merge` and `map commit` are low: time goes somewhere
  outside React (deck.gl uploads, MapLibre rendering, layout). Profile in Safari's Web
  Inspector, which attaches to the webview.

## Suspected bottlenecks, to confirm

Found by reading the code before any run. Each one is a separate fix, to be
approved on its own.

1. ~~`MapInner.tsx`: a DOM `<Marker>` and `<Tooltip>` per live aircraft, and `aircraftIcon()` builds a new `L.divIcon` every render (about 4000 icon rebuilds a second at 2000).~~
   **Confirmed by `npm run bench:trails` (about 40 ms per flush at 2000
   aircraft), then gone with Leaflet:** on the MapLibre map aircraft are one
   deck.gl `IconLayer`, with no DOM per aircraft. The 2026-12-08 L1 on both
   engines: frame p95 88 → 22 ms, fps p50 41 → 60
   (`rust/adsb-pulsar-client-desktop/docs/MAP_ENGINES.md` → Phase 2 results).
2. ~~`useAircraftTracks.ts`: the `history` array changes identity every flush, so `DeckDotsOverlay` rebuilds and re-uploads the whole history buffer every 500 ms.~~
   **Confirmed (it applied to the live set too) and fixed:** dot buffers are
   now chunked (`lib/deck-dot-chunks.ts`), and only the newest points are
   rebuilt each flush. bench:trails at 2.5M points: flush 79 → 42 ms. What
   remains is the GPU drawing every trail point on each frame (frame p95
   84 ms against 35 ms with dots off). The lever there is how many points are
   drawn, which is a product decision (a trail length cap).
3. `page.tsx` + `h3-density.ts`: H3 density recomputes `latLngToCell` over every position on every flush.
4. ~~`storage.rs` `insert_batch_impl`: one `UPDATE flights` per aircraft per flush, awaited before the emit.~~
   **Confirmed by L1 and fixed.** The 2026-12-04 run (a local report, `docs/load-results/2026-12-04-steady-2000.md`)
   showed 4.2 s to persist a 2000-aircraft batch, and **87% of lines dropped**
   (`lagged`). The desktop took in 1.4k of 11.2k lines/s. Flights are now
   appended and updated set-based (one `UPDATE … FROM` a staged temp table):
   3.5 s → 92 ms per flush in a debug build, 9 ms in release.
   The same run exposed a second effect, also fixed: tokio's default `Burst`
   fired every missed tick after a slow flush, giving a median batch of
   2 aircraft. The flush interval now restarts after each flush.
   The write has also left the receive loop: a writer task takes each flush
   through a 32-flush queue. The second L1 still lost ~9% to the ~215 ms
   in-loop write.
5. `AircraftTrackingContext.tsx`: `shift()` at the 100k cap is O(n); `AircraftDetailsPanel` scans the full positions array every render.
6. ~~`MapInner.tsx` `toLatLngs`: a WeakMap keyed on a positions array that is mutated in place, so live line trails may never extend.~~ Gone with Leaflet; the MapLibre path layer (`lib/map-gl/layers/tracks.ts`) is built from each flush's data. L2 has still not been run.
7. `matchesFilters` recompiles the callsign query once per track.

## Open after the ramp (L3, 2026-12-04)

Found or measured during the first ramp and its follow-ups, and not done.
Each one waits for its own decision.

**Map**
- ~~**The fps drop at ~1.9M trail points.**~~ Seen on Leaflet (frame p95 ~90 →
  ~230 ms at ~1.88M points). On MapLibre the 2026-12-08 L1 held 59–60 fps up to
  2.6M points, so it is not reproduced; it was never explained.
- **Trail length cap** (see suspect 2): no longer needed for the frame rate on
  MapLibre; still a lever for memory. A product decision.
- ~~**Aircraft markers on the GPU** (suspect 1).~~ Done by the MapLibre port.
- Suspects 3, 5 and 7 above are still unmeasured.

**Memory** (load desktop, debug build; `footprint -p <pid>`, never `ps` RSS,
which also counts memory already freed: 11.5 GB RSS was 987 MB of real use)
- **The ~9 GB peak during the run is only partly explained.** The startup history
  preload peaked at 4.2 GB (the JSON part is fixed: Arrow, one request). The other
  4–5 GB is not attributed. Next step: log `footprint` every 10 s during a ramp.
- **DuckDB's sort behind the preload** (~2.6 GB): 24 h of positions sorted to keep
  1M. Load fewer points per track or a shorter window (ties in with the trail cap).
- **No DuckDB `memory_limit`** is set, so it defaults to 80% of RAM (102 GiB on a
  128 GB Mac) and never has to give memory back.
- **The desktop never prunes its database.** `prune_sync` has no caller;
  `raw_messages` keeps every line (112M rows, a 12.5 GB file after one day of
  load runs). Startup cost grows with it, which matters for L5 and L6.
- `flights` took 2,480 blocks (~0.6 GiB) for 2,000 rows in that file, likely
  left over from the per-row updates before the set-based fix. Not checked
  after a fresh run.

**JSON still on the wire**
- The live update (`adsb:message`) is ~630 KB of JSON per flush at 2000
  aircraft. Tauri events can't carry binary; it would need a `Channel`. Not a
  bottleneck in L3 (event-to-paint ~27 ms, merge 1 ms).
- The JSON commands nothing in the desktop calls any more (`query_bbox`,
  `get_trajectory`, `get_flight_summary`, `get_raw_messages`,
  `get_raw_messages_arrow`, `get_aircraft_summary`, `query_opensky_history`)
  could be removed. The agent reads the same data through `tool_service`, not
  through these.

**Runs and tooling**
- The ramp's desktop feed was stopped at 12.4 min by `stop_feed` (the Stop
  button or the chat's `stopFeed` tool); who stopped it is unconfirmed.
  `stop_feed` aborts its tasks without logging, so a stop leaves no trace;
  logging it is a small fix.
- Ramp to 4000: run on 2026-12-08, but the feed's MQTT publisher fails ~20 s
  into the 4000 step (see *Press Start*, above).
- Not yet run: L2, L4, L5 (soak), L6, L7.
- The Arrow paths for OpenSky history and the aircraft summary are covered by
  tests only; the load database has no OpenSky rows.

## The trails bench

`npm run bench:trails` (in `rust/adsb-pulsar-client-desktop`) renders the
shipping map (`MapGlInner`, MapLibre + deck.gl) in WebKit with 2000 live aircraft. Trails grow in place
every 500 ms, as in the app. It crosses trail size, trail dots and labels, and
gives the per-flush and per-frame cost of each. Use it to check a map change
before an L1: it takes minutes, has no stack, and repeats exactly. Results go
to `bench/results/trails-*.md`.

## Caveats

- **The desktop's Rust is a debug build under `tauri dev`**, and that includes
  `adsb-data-engine`'s DuckDB writes. The recorder is a release build. The same
  flush costs roughly 10× more in the desktop than in the recorder, so read the
  desktop's `persist` column with that in mind.

- Profiler commit times exist only in dev and profiling builds. A bundled app
  shows fps and latency but no commit times.
- The load desktop and the dev desktop can run side by side, but they share the
  CPU and GPU. Close the dev one for numbers you mean to keep.
- Selecting a load aircraft may trigger a flight-info lookup that finds nothing
  (`F0xxxx` is not a real allocation). That is expected.
- `make verify STACK=load` is reliable here: at ~11k lines/s its 6 s window
  cannot miss traffic, unlike with a quiet real receiver.
