"use client";
import { useMemo } from "react";
import { DataGrid, type GridColumn, type GridGroup } from "../data-grid/DataGrid";
import { timeAgo } from "@/lib/format";
import { messageSummary, msgTypeLabel, type AisMessageView } from "@/lib/ais";

interface Props {
  messages: readonly AisMessageView[];
  /** The clock ages are measured against; absent: absolute times. */
  nowMs?: number;
  /** For a recorded list: its own grid settings. */
  storageKey?: string;
  emptyMessage?: string;
}

// Two messages can share a millisecond: the index keeps keys unique.
type Row = AisMessageView & { key: string };

function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19);
}

export function buildMessageColumns(nowMs: number | undefined): GridColumn<Row>[] {
  return [
    {
      id: "time",
      header: nowMs == null ? "Time (UTC)" : "Received",
      value: (m) => m.received_ms,
      cell: (m) => (nowMs == null ? clock(m.received_ms) : timeAgo(m.received_ms, nowMs)),
      size: 80,
    },
    {
      id: "type",
      header: "Type",
      value: (m) => m.msg_type,
      cell: (m) => `${m.msg_type} · ${msgTypeLabel(m.msg_type)}`,
      size: 170,
      searchable: true,
    },
    { id: "mmsi", header: "From", value: (m) => m.mmsi, cell: (m) => m.mmsi, size: 90, searchable: true },
    {
      id: "summary",
      header: "Content",
      value: (m) => messageSummary(m),
      cell: (m) => <span title={JSON.stringify(m.details)}>{messageSummary(m) || "—"}</span>,
      size: 320,
      searchable: true,
    },
    { id: "receiver", header: "Receiver", value: (m) => m.receiver, cell: (m) => m.receiver, size: 90, defaultHidden: true },
  ];
}

/** Text (12/14), binary (6/8/25/26) and link-management messages, newest first. */
export function AisMessageList({ messages, nowMs, storageKey = "adsb-ais-messages", emptyMessage }: Props) {
  const columns = useMemo(() => buildMessageColumns(nowMs), [nowMs]);
  const groups = useMemo<GridGroup<Row>[]>(() => {
    const rows = messages.map((m, i) => ({ ...m, key: `${m.received_ms}:${m.mmsi}:${i}` }));
    return [{ id: "messages", label: "Messages", rows }];
  }, [messages]);
  return (
    <div className="h-full" data-testid="ais-message-list">
      <DataGrid<Row>
        columns={columns}
        groups={groups}
        getRowKey={(m) => m.key}
        getRowVersion={(m) => m.key}
        showGroupHeaders={false}
        rowHeight={26}
        rowTestId={() => "ais-message-row"}
        storageKey={storageKey}
        defaultSort={{ id: "time", desc: true }}
        emptyMessage={
          emptyMessage ?? "No text, binary or link-management message heard yet. Ship positions are under Ships."
        }
      />
    </div>
  );
}
