# Receiver location history on DataGrid

Third consumer of `DataGrid` (after the track table and the DB History flight
list), requested by the user.

## Context

`ReceiverHistoryTable` (Settings → Location History) lists one receiver's
location periods (SCD2) in a plain `<table>` with Correct (inline edit) and
Remove per row, and a form below to record a move. Few rows; the gain is
consistency: sorting, search, column filters, column menu and persisted widths,
as in the other tables.

## Change

- Columns (`components/receiver-history/periodColumns.tsx`): From, Until
  ("current" sorts as the latest), Latitude, Longitude, Alt (range filters),
  Source (origin · note, text filter, searchable), and a fixed actions column.
- Inline correction stays: the row being corrected shows inputs in the
  Latitude / Longitude / Alt cells and Save correction / Cancel in the actions
  cell. Rows are 30 px so the inputs fit.
- One group, no group header (`showGroupHeaders={false}`); default sort From
  ascending (oldest first, as before); `storageKey = "adsb-receiver-history"`.
- The box grows with the rows up to 320 px, so a two-period history does not
  sit in a mostly empty box.
- Unchanged: the move form, the error line, the empty-history message.

## Tests (TDD)

Existing tests stay unchanged (they find rows by `receiver-period` and buttons
inside them). New: sorting by a column header, search narrowing by note.
