"use client";
import { useId, type ReactNode } from "react";

/**
 * One foldable section of the Aircraft Details panel. The body is not
 * rendered while folded, so a folded section does no work (the Messages
 * section's stream stops with it). `summary` sits in the header while
 * folded, for what must stay visible (an emergency squawk, a count).
 */
export function DetailsSection({
  title,
  open,
  onToggle,
  summary,
  children,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
  summary?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="border-b border-slate-800">
      <button
        id={headingId}
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="w-full flex items-center gap-1.5 px-3 py-1.5 text-left hover:bg-slate-800/60 transition"
      >
        <span aria-hidden className={`text-[9px] text-slate-500 transition-transform ${open ? "rotate-90" : ""}`}>
          ▶
        </span>
        <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide">{title}</span>
        {!open && summary != null && <span className="ml-auto flex items-center gap-1 text-xs text-slate-400">{summary}</span>}
      </button>
      {open && <div className="pb-1">{children}</div>}
    </section>
  );
}
