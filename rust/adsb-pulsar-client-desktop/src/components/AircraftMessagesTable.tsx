"use client";
import { useMemo } from "react";
import { DataGrid, type GridGroup } from "./data-grid/DataGrid";
import { buildMessageColumns } from "./aircraft-messages/columns";
import { messageKey, type SbsMessageRow } from "@/lib/aircraft-messages";

const ROW_HEIGHT = 24;

/**
 * The selected aircraft's SBS-1 messages, newest first by default. Rows are
 * immutable (a new array per flush), so the grid compares them by identity.
 * It follows new rows while scrolled to the top (or, sorted oldest first, the
 * bottom) and holds the rows on screen anywhere else.
 */
export function AircraftMessagesTable({
  rows,
  tzName,
  emptyMessage = "No messages",
}: {
  rows: readonly SbsMessageRow[];
  tzName: string | undefined;
  emptyMessage?: string;
}) {
  const columns = useMemo(() => buildMessageColumns(tzName), [tzName]);
  const groups = useMemo<GridGroup<SbsMessageRow>[]>(() => [{ id: "messages", label: "Messages", rows }], [rows]);
  return (
    <div className="h-72 min-h-0 flex flex-col text-xs">
      <DataGrid<SbsMessageRow>
        columns={columns}
        groups={groups}
        getRowKey={messageKey}
        showGroupHeaders={false}
        rowHeight={ROW_HEIGHT}
        rowTestId={() => "aircraft-message"}
        storageKey="adsb-aircraft-messages"
        defaultSort={{ id: "time", desc: true }}
        emptyMessage={emptyMessage}
        columnWidths="scroll"
        follow="top"
      />
    </div>
  );
}
