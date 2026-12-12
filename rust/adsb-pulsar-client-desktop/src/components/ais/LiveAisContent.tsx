"use client";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import { useAisStats } from "@/hooks/useAisStations";
import type { AisMessageView, Station, Vessel } from "@/lib/ais";
import { VesselTable } from "./VesselTable";
import { StationTable } from "./StationTable";
import { AisMessageList } from "./AisMessageList";
import { AisTypeCounts } from "./AisTypeCounts";

export type LiveAisView = "ships" | "stations" | "messages" | "types";

const VIEWS: { id: LiveAisView; label: string }[] = [
  { id: "ships", label: "Ships" },
  { id: "stations", label: "Stations & AtoN" },
  { id: "messages", label: "Messages" },
  { id: "types", label: "Types" },
];

interface Props {
  vessels: readonly Vessel[];
  stations: readonly Station[];
  messages: readonly AisMessageView[];
  selectedMmsi: number | null;
  onSelect: (mmsi: number | null) => void;
  nowMs: number;
}

/** The Live AIS tab: one view at a time, remembered. */
export function LiveAisContent({ vessels, stations, messages, selectedMmsi, onSelect, nowMs }: Props) {
  const [view, setView] = useLocalStorage<LiveAisView>("adsb-live-ais-view", "ships");
  // Counts are polled only while their view is open.
  const stats = useAisStats(view === "types");
  const count: Record<LiveAisView, number | null> = {
    ships: vessels.length,
    stations: stations.length,
    messages: messages.length,
    types: null,
  };
  return (
    <div className="flex h-full flex-col">
      <div role="tablist" aria-label="Live AIS views" className="flex gap-1 border-b border-slate-800 px-2 py-1">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            role="tab"
            aria-selected={view === v.id}
            onClick={() => setView(v.id)}
            className={`rounded px-2 py-0.5 text-[11px] transition ${
              view === v.id ? "bg-slate-700 text-slate-100" : "text-slate-400 hover:bg-slate-800"
            }`}
          >
            {v.label}
            {count[v.id] != null && <span className="ml-1 text-slate-500">{count[v.id]}</span>}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        {view === "ships" && <VesselTable vessels={vessels} selectedMmsi={selectedMmsi} onSelect={onSelect} nowMs={nowMs} />}
        {view === "stations" && <StationTable stations={stations} nowMs={nowMs} />}
        {view === "messages" && <AisMessageList messages={messages} nowMs={nowMs} />}
        {view === "types" && <AisTypeCounts stats={stats} />}
      </div>
    </div>
  );
}
