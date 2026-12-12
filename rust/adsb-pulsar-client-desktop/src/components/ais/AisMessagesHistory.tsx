"use client";
import { useState } from "react";
import { queryAisMessagesHistory } from "@/lib/commands";
import type { AisMessageRow, AisMessageView } from "@/lib/ais";
import { AisMessageList } from "./AisMessageList";

/** How many recorded messages one load brings. */
export const AIS_MESSAGES_HISTORY_LIMIT = 5_000;

interface Props {
  /** The window to load, ending now. */
  rangeMs: number;
  /** Injected for tests. */
  now?: () => number;
}

function toView(r: AisMessageRow): AisMessageView {
  let details: Record<string, unknown> = {};
  try {
    details = JSON.parse(r.details_json) as Record<string, unknown>;
  } catch {
    // Kept as recorded; the columns still show.
  }
  return {
    received_ms: r.timestamp_ms,
    receiver: r.receiver_id ?? "",
    msg_type: r.msg_type,
    mmsi: r.mmsi,
    dest_mmsi: r.dest_mmsi,
    dac: r.dac,
    fi: r.fi,
    text: r.text,
    payload_hex: r.payload_hex,
    details,
  };
}

/** Analysis AIS: recorded text, binary and link-management messages for a window. */
export function AisMessagesHistory({ rangeMs, now = Date.now }: Props) {
  const [messages, setMessages] = useState<AisMessageView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      const end = now();
      const rows = await queryAisMessagesHistory(end - rangeMs, end, null, AIS_MESSAGES_HISTORY_LIMIT);
      setMessages(rows.map(toView));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col gap-1" data-testid="ais-messages-history">
      <div className="flex items-center gap-2">
        <button
          onClick={load}
          disabled={busy}
          className="rounded bg-slate-700 px-2 py-0.5 text-slate-100 hover:bg-slate-600 disabled:opacity-50"
        >
          {busy ? "Loading…" : "Load messages"}
        </button>
        {messages && <span className="text-slate-500">{messages.length} message(s)</span>}
        {error && <span className="text-red-400">{error}</span>}
      </div>
      {messages && (
        <div className="min-h-0 flex-1">
          <AisMessageList
            messages={messages}
            storageKey="adsb-ais-messages-history"
            emptyMessage="No message recorded in this window."
          />
        </div>
      )}
    </div>
  );
}
