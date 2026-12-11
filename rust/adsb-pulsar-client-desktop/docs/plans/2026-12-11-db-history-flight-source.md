# DB History flights: Source column (Receiver, OpenSky, Mixed)

## Context
The DB History flight list reads only the receiver's `flights` table. The user wants a
Source column with Receiver, OpenSky and Mixed, and chose to **add OpenSky-only flights**
to the list, rather than tagging receiver flights alone.

## Design
- **Option, at the user's request**: an *Include OpenSky flights* checkbox under the time range, off by
  default and kept in `adsb-dbhist-include-opensky`. While it is off, the browse doesn't query OpenSky
  and every flight is Receiver. Changing it after a browse runs that browse again.
- Browse also fetches the window's stored OpenSky states (`query_opensky_history_arrow`,
  one table, so it works over Quack) and splits them into flights with
  `openSkyRowsToHistoryTracks`. Its 1 h gap matches the receiver's `gap_threshold_ms`.
  A failure (no OpenSky recording) gives an empty list, as the state count already does.
- Pure `src/lib/db-flight-sources.ts`, `mergeFlightSources(receiver, openSkyTracks)`:
  - A receiver flight with an OpenSky flight of the same hex overlapping its time span is
    **Mixed**. The overlapping OpenSky flights are attached to it, not listed.
  - Otherwise it is **Receiver**.
  - An OpenSky flight overlapping no receiver flight becomes its own **OpenSky** row
    (`flight_id` = its `osky:HEX_n` track id, Pts = its state count).
- Loading (row click, → Live, → Analysis):
  - Receiver and Mixed rows load receiver positions as today.
  - Mixed rows also load their OpenSky flights, as separate `osky:` tracks; history never
    merges the two sources.
  - OpenSky rows load from the tracks already built at browse time, with no query.
  - The select-all fast path applies when every receiver/Mixed row is selected.
- The analytics keep receiver flights only, so their figures don't change meaning.
- Column: `source`, a select filter with Receiver / OpenSky / Mixed options. OpenSky is
  amber, as in Messages.

## Tests
- `db-flight-sources.test.ts`:
  - overlap and hex matching
  - an OpenSky flight at the edges of a receiver flight
  - one OpenSky flight overlapping two receiver flights
  - the attached tracks
- `DBHistoryContent.test.tsx`:
  - Source values shown
  - filter
  - an OpenSky row loads without a trajectory query
  - a Mixed row loads both tracks
  - a failing OpenSky query still lists receiver flights

## Docs
DESIGN.md → DB History flight list; desktop CLAUDE.md gotcha; `graphify update .`
