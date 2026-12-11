"use client";
import { useRef, useState } from "react";
import { EyeIcon } from "@/components/EyeIcon";
import {
  areaCost,
  areaSqDeg,
  canActivateArea,
  GAP_THRESHOLD_MS,
  MAX_AREA_SQ_DEG,
  MAX_AREAS,
  type OpenSkyArea,
  type OpenSkyMode,
  type OpenSkyServiceView,
} from "@/lib/opensky";

export interface OpenSkyControlsProps {
  /** The layer switch: draws OpenSky aircraft and keeps the watch lease. */
  show: boolean;
  onToggle: () => void;
  mode: OpenSkyMode;
  onModeChange: (mode: OpenSkyMode) => void;
  areas: OpenSkyArea[];
  /** Starts drawing an area on the map; the pick lands in `areas`. */
  onDrawArea: () => void;
  onRemoveArea: (id: string) => void;
  /** Pins or unpins an area: aircraft followed from a pinned area start pinned. */
  onToggleAreaPin?: (id: string) => void;
  /** Global eye over every area; per-area eyes keep their own state under it. */
  areasShown?: boolean;
  onToggleAreasShown?: () => void;
  /** Global switch: off, no area is polled; per-area switches keep their state. */
  areasActive?: boolean;
  onToggleAreasActive?: () => void;
  onToggleAreaShown?: (id: string) => void;
  /** Polled or not. Activation is refused past {@link MAX_AREAS} active. */
  onToggleAreaActive?: (id: string) => void;
  /** An empty string clears the description. */
  onSetAreaDescription?: (id: string, description: string) => void;
  /** Aircraft currently asked for (lowercase icao24). */
  watched: string[];
  /** OpenSky aircraft currently drawn. */
  shownCount: number;
  service: OpenSkyServiceView;
  pendingEnabled: boolean | null;
  serviceError: string | null;
  watchError: string | null;
  onServiceToggle: (enabled: boolean) => void;
  nowMs: number;
}

/** One line saying what the service is doing, in the user's terms. */
export function describeOpenSkyService(view: OpenSkyServiceView, nowMs: number): {
  text: string;
  tone: "ok" | "warn" | "error";
} | null {
  if (view.availability === "offline") {
    return { text: "OpenSky service offline", tone: "error" };
  }
  const s = view.status;
  if (!s) return null;
  switch (s.state) {
    case "idle":
      return { text: "Idle: nothing to watch, no credits spent", tone: "ok" };
    case "polling":
    case "waiting": {
      const every = s.interval_seconds ? ` every ${Math.round(s.interval_seconds)} s` : "";
      return { text: `Polling${every} (${s.cycle_cost} credit${s.cycle_cost === 1 ? "" : "s"} a poll)`, tone: "ok" };
    }
    case "retrying":
      return { text: `Retrying: ${s.last_error ?? "OpenSky unavailable"}`, tone: "warn" };
    case "rate_limited": {
      const mins = s.rate_limited_until_ms
        ? Math.max(1, Math.ceil((s.rate_limited_until_ms - nowMs) / 60_000))
        : null;
      return { text: `Rate limited by OpenSky${mins ? `, retry in ${mins} min` : ""}`, tone: "warn" };
    }
    case "unauthorized":
      return { text: "OpenSky refused the credentials ([opensky] client_id/secret)", tone: "error" };
    case "disabled":
      return { text: "Paused", tone: "warn" };
  }
}

const TONE_CLASS = { ok: "text-slate-500", warn: "text-amber-400", error: "text-red-400" };

/**
 * What each mode changes: when a followed aircraft is asked for (computeWatch), and
 * whether OpenSky's copy of an aircraft the receiver is tracking is drawn
 * (visibleExternal, every OpenSky track, areas included). Selecting asks for nothing.
 */
const MODE_TITLES: Record<OpenSkyMode, string> = {
  gaps:
    `Ask OpenSky for a followed aircraft once the receiver has lost it for ${GAP_THRESHOLD_MS / 1000} s. ` +
    "Hide OpenSky's copy of any aircraft the receiver is tracking.",
  always:
    "Ask OpenSky for followed aircraft all the time, and show OpenSky's position beside the receiver's. " +
    "Areas are polled in either mode.",
};

export function OpenSkyControls(props: OpenSkyControlsProps) {
  const {
    show,
    onToggle,
    mode,
    onModeChange,
    areas,
    onToggleAreaPin,
    areasShown = true,
    onToggleAreasShown,
    areasActive = true,
    onToggleAreasActive,
    onToggleAreaShown,
    onToggleAreaActive,
    onSetAreaDescription,
    onDrawArea,
    onRemoveArea,
    watched,
    shownCount,
    service,
    pendingEnabled,
    serviceError,
    watchError,
    onServiceToggle,
    nowMs,
  } = props;
  const status = service.status;
  const line = describeOpenSkyService(service, nowMs);
  const enabled = pendingEnabled ?? status?.enabled ?? true;

  return (
    <div className="flex flex-col gap-1.5 text-xs">
      <label className="flex items-center gap-2 text-slate-400 cursor-pointer select-none">
        <input type="checkbox" checked={show} onChange={onToggle} className="accent-violet-500" />
        <span>Fill gaps from OpenSky</span>
      </label>

      {show && (
        <div className="ml-5 flex flex-col gap-1.5">
          {!status && service.availability !== "offline" && (
            <p className="text-[11px] text-slate-500">
              Waiting for the OpenSky service ([opensky] enabled, live source MQTT)…
            </p>
          )}

          {status && (
            <label className="flex items-center gap-1.5 text-[11px] text-slate-400 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={enabled}
                disabled={pendingEnabled !== null || service.availability === "offline"}
                onChange={() => onServiceToggle(!enabled)}
                className="accent-violet-500"
              />
              <span>Poll OpenSky</span>
              {pendingEnabled !== null && (
                <span className="text-[10px] text-slate-500">{pendingEnabled ? "resuming…" : "pausing…"}</span>
              )}
            </label>
          )}
          {line && <p className={`text-[11px] ${TONE_CLASS[line.tone]}`}>{line.text}</p>}
          {status && !status.authenticated && (
            <p className="text-[11px] text-amber-400">Anonymous: 400 credits a day, no track backfill</p>
          )}
          {serviceError && (
            <p role="alert" className="text-[11px] text-red-400">{serviceError}</p>
          )}
          {watchError && (
            <p role="alert" className="text-[11px] text-red-400">{watchError}</p>
          )}

          <div role="group" aria-label="When to show OpenSky" className="flex gap-1">
            {(["gaps", "always"] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={mode === m}
                onClick={() => onModeChange(m)}
                className={`px-2 py-0.5 rounded border text-[11px] ${
                  mode === m
                    ? "bg-violet-600/30 border-violet-500 text-violet-200"
                    : "border-slate-600 text-slate-400 hover:text-slate-200"
                }`}
                title={MODE_TITLES[m]}
              >
                {m === "gaps" ? "Gaps only" : "Always"}
              </button>
            ))}
          </div>

          <p className="text-[11px] text-slate-500">
            {watched.length > 0
              ? `Following ${watched.length} selected aircraft`
              : "Select aircraft to follow them through gaps"}
            {shownCount > 0 && ` · ${shownCount} from OpenSky on the map`}
          </p>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-1">
              <span className="flex items-center gap-1.5 text-[11px] text-slate-400">
                {onToggleAreasShown && (
                  <button
                    type="button"
                    aria-label="Show all areas on the map"
                    aria-pressed={areasShown}
                    onClick={onToggleAreasShown}
                    title={areasShown ? "Hide every area (still polled)" : "Show the areas"}
                    className={areasShown ? "text-slate-300 hover:text-white" : "text-slate-600 hover:text-slate-300"}
                  >
                    <EyeIcon open={areasShown} />
                  </button>
                )}
                {onToggleAreasActive && (
                  <input
                    type="checkbox"
                    aria-label="Poll areas"
                    checked={areasActive}
                    onChange={onToggleAreasActive}
                    title={areasActive ? "Stop polling every area (no credits)" : "Poll the active areas"}
                    className="accent-violet-500"
                  />
                )}
                <span>Areas</span>
                {areas.length > 0 && (
                  <span className={`text-[10px] ${areasActive ? "text-slate-500" : "text-slate-600 line-through"}`}>
                    {areas.filter((a) => !a.inactive).length}/{MAX_AREAS} active
                  </span>
                )}
              </span>
              <button
                type="button"
                onClick={onDrawArea}
                className="px-2 py-0.5 rounded border border-slate-600 text-[11px] text-slate-300 hover:text-white"
              >
                Draw area
              </button>
            </div>
            {areas.length === 0 && (
              <p className="text-[11px] text-slate-500">None. Draw one over a blind sector.</p>
            )}
            <ul className={`flex flex-col gap-1 ${areasShown && areasActive ? "" : "opacity-60"}`}>
              {areas.map((a) => (
                <AreaRow
                  key={a.id}
                  area={a}
                  canActivate={canActivateArea(areas)}
                  onToggleShown={onToggleAreaShown}
                  onToggleActive={onToggleAreaActive}
                  onTogglePin={onToggleAreaPin}
                  onSetDescription={onSetAreaDescription}
                  onRemove={onRemoveArea}
                />
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}

interface AreaRowProps {
  area: OpenSkyArea;
  /** Whether one more area may be active. */
  canActivate: boolean;
  onToggleShown?: (id: string) => void;
  onToggleActive?: (id: string) => void;
  onTogglePin?: (id: string) => void;
  onSetDescription?: (id: string, description: string) => void;
  onRemove: (id: string) => void;
}

/** One area: eye, poll switch, size and cost, pin, remove, and its description. */
function AreaRow({ area: a, canActivate, onToggleShown, onToggleActive, onTogglePin, onSetDescription, onRemove }: AreaRowProps) {
  // The draft exists only while editing: null = not editing.
  const [draft, setDraft] = useState<string | null>(null);
  // Escape unmounts the input, and some engines fire blur on a removed focused
  // element: without this the cancelled text would be saved by onBlur.
  const cancelled = useRef(false);
  const sq = areaSqDeg(a);
  const cost = areaCost(a);
  const tooLarge = sq > MAX_AREA_SQ_DEG;
  const shown = !a.hidden;
  const active = !a.inactive;
  const blocked = !active && !canActivate;
  const description = a.description?.trim() ?? "";

  const save = () => {
    if (draft === null || cancelled.current) return;
    if (draft.trim() !== description) onSetDescription?.(a.id, draft.trim());
    setDraft(null);
  };

  return (
    <li className="flex flex-col text-[11px]">
      <div className="flex items-center justify-between gap-1">
        <span className="flex items-center gap-1.5 min-w-0">
          {onToggleShown && (
            <button
              type="button"
              aria-label={`Show area ${a.id} on the map`}
              aria-pressed={shown}
              onClick={() => onToggleShown(a.id)}
              title={shown ? "Hide this area and the aircraft found only in it (still polled)" : "Show this area"}
              className={shown ? "text-slate-300 hover:text-white" : "text-slate-600 hover:text-slate-300"}
            >
              <EyeIcon open={shown} />
            </button>
          )}
          {onToggleActive && (
            <input
              type="checkbox"
              aria-label={`Poll area ${a.id}`}
              checked={active}
              disabled={blocked}
              onChange={() => onToggleActive(a.id)}
              title={
                blocked
                  ? `The service polls at most ${MAX_AREAS} areas: deactivate one first`
                  : active
                    ? "Polled: costs credits. Uncheck to stop polling it"
                    : "Not polled. Check to poll it"
              }
              className="accent-violet-500 disabled:opacity-40"
            />
          )}
          <span
            className={`truncate ${
              !active ? "text-slate-500" : tooLarge ? "text-red-400" : cost > 1 ? "text-amber-400" : "text-slate-400"
            }`}
          >
            {a.id} · {sq.toFixed(1)} sq° ·{" "}
            {!active
              ? "not polled"
              : tooLarge
                ? "too large, refused"
                : `${cost} credit${cost === 1 ? "" : "s"}/poll`}
          </span>
        </span>
        <span className="flex items-center">
          {onTogglePin && (
            <button
              type="button"
              aria-label={`Pin aircraft followed from area ${a.id}`}
              aria-pressed={a.pin === true}
              onClick={() => onTogglePin(a.id)}
              title={
                a.pin
                  ? "Pinned: aircraft followed from this area are followed beyond 5 min / 250 NM"
                  : "Pin: aircraft followed from this area start pinned (followed beyond 5 min / 250 NM)"
              }
              className={`px-1 rounded ${a.pin ? "bg-violet-800/60" : "grayscale opacity-60 hover:opacity-100"}`}
            >
              📌
            </button>
          )}
          <button
            type="button"
            aria-label={`Remove area ${a.id}`}
            onClick={() => onRemove(a.id)}
            className="text-slate-500 hover:text-red-400 px-1"
          >
            ×
          </button>
        </span>
      </div>
      {onSetDescription &&
        (draft !== null ? (
          <input
            type="text"
            autoFocus
            aria-label={`Description of area ${a.id}`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              if (e.key === "Enter") save();
              else if (e.key === "Escape") {
                cancelled.current = true;
                setDraft(null);
              }
            }}
            placeholder="Add a description"
            className="ml-5 px-1 py-0.5 rounded bg-slate-800 border border-slate-600 text-[11px] text-slate-200"
          />
        ) : (
          <button
            type="button"
            onClick={() => {
              cancelled.current = false;
              setDraft(description);
            }}
            title="Edit the description"
            className={`ml-5 text-left truncate ${description ? "text-slate-300" : "text-slate-600 italic hover:text-slate-400"}`}
          >
            {description || "Add a description"}
          </button>
        ))}
    </li>
  );
}
