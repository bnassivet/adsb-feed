# DB History flight list on DataGrid

Follow-up to `2026-12-03-track-table-data-grid.md`, approved by the user.

## Context

The flight list in `DBHistoryContent.tsx` is a hand-made virtual list of
three-line cards (58 px estimated, measured with `measureElement`) in a
`max-h-48` box. It has no sorting (server order: last seen, newest first), no
search and no filters, and a three-day browse returns thousands of flights.

## Change

- The list becomes a `DataGrid` with one group and no group header row (new
  `showGroupHeaders` prop, default `true`): the `<details>` summary
  "Flights (N)" already plays that role.
- Columns: select checkbox (fixed), Callsign, Hex, First seen, Last seen,
  Duration, Pts, Min alt, Max alt. Callsign and Hex are searchable and have text
  filters; Pts and altitudes have range filters. Default sort: Last seen,
  descending, the server's order.
- A row click loads that flight's trajectory (as the card's button did; the
  row carries `dbhist-load-<flight_id>`). The checkbox toggles selection and
  does not load (`stopPropagation`). Selected rows are highlighted.
- Times use the display time zone (`formatTime`), so the columns are rebuilt
  when it changes.
- `storageKey = "adsb-dbhist-flights"`.
- Fixed 256 px box (the toolbar takes ~28 px of it).

Unchanged: Select all, → Live, → Analysis, Clear tracks.
Select all still selects every flight of the browse, not only the filtered
rows; it keeps the single-query fast path for that case. Decided with the user:
a second option, **Select shown (N)**, shown while filters hide flights, makes
the selection exactly the filtered rows (reducer `SELECT_ONLY`, toggles; the
grid reports them through `onVisibleKeysChange`).

## Tests (TDD)

1. `DataGrid`: `showGroupHeaders={false}` renders no group row.
2. `DBHistoryContent`: the list has column headers; sorting by Pts reorders
   rows; search narrows rows; a checkbox click selects without loading; a row
   click loads. Existing selection/batch tests stay green unchanged.
