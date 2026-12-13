"use client";
import { useEffect, useRef, useState } from "react";
import { CAMERA_MODE_TEXT, type CameraModeKind, type FocusMember } from "@/lib/camera-mode";

/** Viewfinder corners around a dot. */
export function FocusIcon({ color = "#333", size = 16 }: { color?: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 8V4h4M17 4h4v4M21 16v4h-4M7 20H3v-4" />
      <circle cx="12" cy="12" r="2.5" fill={color} stroke="none" />
    </svg>
  );
}

/** A camera behind a heading arrow. */
export function FollowIcon({ color = "#333", size = 16 }: { color?: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3l5 9h-10z" fill={color} />
      <rect x="7" y="15" width="10" height="6" rx="1.5" />
    </svg>
  );
}

const ICONS: Record<CameraModeKind, typeof FocusIcon> = { focus: FocusIcon, follow: FollowIcon };
// Beside "Center on selection" (right-12), 6 px apart.
const POSITION: Record<CameraModeKind, string> = { focus: "right-[86px]", follow: "right-[124px]" };
const ACTIVE_COLOR = "#2563eb";

interface ButtonProps {
  kind: CameraModeKind;
  /** This mode is on (for whichever aircraft). */
  active: boolean;
  /** No selected aircraft with a position, and the mode is off. */
  disabled: boolean;
  onClick: () => void;
}

/** Map button for Focus or Follow; pressed again, it stops the mode. */
export function CameraModeButton({ kind, active, disabled, onClick }: ButtonProps) {
  const text = CAMERA_MODE_TEXT[kind];
  const off = disabled && !active;
  const title = active
    ? `${text.stop} (${text.key} or Esc)`
    : off
      ? "No selected aircraft on the map"
      : `${text.start}: the selected aircraft (${text.key})`;
  const Icon = ICONS[kind];
  return (
    <button
      onClick={onClick}
      disabled={off}
      aria-pressed={active}
      aria-label={text.start}
      title={title}
      className={`absolute top-11 ${POSITION[kind]} z-[1000] w-8 h-8 rounded shadow-md border flex items-center justify-center transition disabled:opacity-40 disabled:cursor-not-allowed ${
        active ? "bg-blue-50 border-blue-500 hover:bg-blue-100" : "bg-white border-gray-300 hover:bg-gray-100 disabled:hover:bg-white"
      }`}
    >
      <Icon color={active ? ACTIVE_COLOR : "#333"} />
    </button>
  );
}

/** The aircraft a running Focus holds, and what the band's list can do with them. */
export interface FocusList {
  members: FocusMember[];
  /** Select an aircraft: alone (going to it), or added to the selection (a tick). */
  onSelect: (key: string, additive: boolean) => void;
  onSelectAll: () => void;
  /** Take an added aircraft out of the focus. */
  onRemove: (key: string) => void;
}

interface PillProps {
  kind: CameraModeKind;
  /** The aircraft's callsign, else its hex. */
  name: string;
  /** Other aircraft added to the focus. */
  added?: number;
  onStop: () => void;
  /** Focus only: the band's text opens the list of the aircraft it holds. */
  list?: FocusList;
}

/** What the camera is doing, top centre of the map, with its Stop. */
export function CameraModePill({ kind, name, added = 0, onStop, list }: PillProps) {
  const text = CAMERA_MODE_TEXT[kind];
  const Icon = ICONS[kind];
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const withList = kind === "focus" && list != null;
  const shown = open && withList;
  // Open: Esc closes the list and goes no further (the next one stops the
  // focus), and a press outside closes it.
  useEffect(() => {
    if (!shown) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
    };
    const onPress = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPress, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPress, true);
    };
  }, [shown]);
  const label = (
    <>
      {text.on} {name}
      {added > 0 ? ` +${added}` : ""} · Esc
    </>
  );
  return (
    <div ref={root} className="absolute top-2.5 left-1/2 -translate-x-1/2 z-[1000] flex flex-col items-center">
      <div className="flex items-center gap-2 rounded-full bg-blue-600/90 pl-3 pr-1 py-0.5 text-xs text-white shadow-md">
        <Icon color="#fff" size={12} />
        {withList ? (
          <button
            onClick={() => setOpen((o) => !o)}
            aria-expanded={shown}
            aria-haspopup="listbox"
            title="The aircraft in focus"
            className="flex items-center gap-1 rounded hover:bg-white/20 px-0.5"
          >
            <span>{label}</span>
            <span aria-hidden className={`transition-transform ${shown ? "rotate-180" : ""}`}>
              ▾
            </span>
          </button>
        ) : (
          <span>{label}</span>
        )}
        <button onClick={onStop} aria-label={text.stop} title={text.stop} className="w-5 h-5 rounded-full hover:bg-white/20 flex items-center justify-center">
          ×
        </button>
      </div>
      {shown && <FocusListPanel list={list} />}
    </div>
  );
}

function FocusListPanel({ list }: { list: FocusList }) {
  return (
    <div className="mt-1 min-w-[220px] rounded-md border border-gray-200 bg-white text-xs text-gray-800 shadow-lg">
      <div className="flex items-center justify-between border-b border-gray-100 px-2 py-1 text-gray-500">
        <span>In focus ({list.members.length})</span>
        <button onClick={list.onSelectAll} className="rounded px-1 text-blue-600 hover:bg-blue-50">
          Select all
        </button>
      </div>
      <ul role="listbox" aria-label="Aircraft in focus" aria-multiselectable className="max-h-64 overflow-y-auto py-0.5">
        {list.members.map((m) => (
          <li key={m.key} role="option" aria-selected={m.selected} className={`flex items-center gap-1.5 px-2 py-0.5 ${m.selected ? "bg-blue-50" : "hover:bg-gray-50"}`}>
            <input type="checkbox" checked={m.selected} onChange={() => list.onSelect(m.key, true)} aria-label={`Select ${m.name}`} className="accent-blue-600" />
            <button onClick={() => list.onSelect(m.key, false)} aria-label={`Go to ${m.name}`} title={`Select ${m.name} alone`} className="flex flex-1 items-baseline gap-1.5 text-left">
              <span className="font-medium">{m.name}</span>
              {m.name !== m.hex && <span className="font-mono text-[10px] text-gray-400">{m.hex}</span>}
              {m.altitude != null && <span className="text-gray-500">{m.altitude.toLocaleString("en-US")} ft</span>}
              {m.focused && <span className="ml-auto rounded bg-blue-100 px-1 text-[10px] text-blue-700">focused</span>}
            </button>
            {!m.focused && (
              <button onClick={() => list.onRemove(m.key)} aria-label={`Remove ${m.name} from focus`} title="Remove from focus" className="ml-auto w-4 h-4 rounded text-gray-400 hover:bg-gray-200 hover:text-gray-700">
                ×
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
