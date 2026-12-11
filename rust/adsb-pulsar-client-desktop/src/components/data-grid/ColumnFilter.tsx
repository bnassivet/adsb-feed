"use client";
import { useEffect, useRef, useState } from "react";
import { parseBound, type RangeValue, type SelectValue } from "@/lib/data-grid/filter-fns";
import type { FilterKind } from "@/lib/data-grid/pipeline";

interface Option {
  value: string | number;
  label: string;
  title?: string;
}

interface Props {
  kind: FilterKind;
  /** The column's header, used in the inputs' accessible names. */
  label: string;
  /** A "select" filter's choices. */
  options?: readonly Option[];
  /** A select filter sends `undefined` when every choice is ticked: no filter. */
  onChange: (value: string | RangeValue | SelectValue | undefined) => void;
}

const input =
  "w-full min-w-0 px-1 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-sky-600";

/**
 * A per-column filter: "contains" text, a min–max range, or a choice among the column's
 * values. Keeps its own text so a half-typed bound ("-", "1e") is not lost; the grid
 * remounts it to clear it.
 */
export function ColumnFilter({ kind, label, options = [], onChange }: Props) {
  if (kind === "select") return <SelectFilter label={label} options={options} onChange={onChange} />;
  return <InputFilter kind={kind} label={label} onChange={onChange} />;
}

function InputFilter({ kind, label, onChange }: { kind: "text" | "range"; label: string; onChange: Props["onChange"] }) {
  const [text, setText] = useState("");
  const [min, setMin] = useState("");
  const [max, setMax] = useState("");

  if (kind === "text") {
    return (
      <input
        aria-label={`${label} filter`}
        placeholder="contains"
        value={text}
        onChange={e => {
          setText(e.target.value);
          onChange(e.target.value);
        }}
        onClick={e => e.stopPropagation()}
        className={input}
      />
    );
  }

  return (
    <div className="flex gap-0.5 w-full">
      <input
        aria-label={`${label} minimum`}
        placeholder="min"
        inputMode="decimal"
        value={min}
        onChange={e => {
          setMin(e.target.value);
          onChange([parseBound(e.target.value), parseBound(max)]);
        }}
        className={input}
      />
      <input
        aria-label={`${label} maximum`}
        placeholder="max"
        inputMode="decimal"
        value={max}
        onChange={e => {
          setMax(e.target.value);
          onChange([parseBound(min), parseBound(e.target.value)]);
        }}
        className={input}
      />
    </div>
  );
}

/**
 * A button summarising the choice ("all", "none", one label, or "n of m") that opens a
 * checklist over the rows. Ticked = shown. All, None and Invert act on every choice; All
 * is always offered, as the way back to no filter.
 */
function SelectFilter({ label, options, onChange }: { label: string; options: readonly Option[]; onChange: Props["onChange"] }) {
  const values = options.map(o => o.value);
  // null: every choice ticked, i.e. no filter (rows with other or missing values included).
  const [ticked, setTicked] = useState<SelectValue | null>(null);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  // A click anywhere else closes the list.
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  const isTicked = (v: string | number) => ticked === null || ticked.includes(v);
  const count = ticked === null ? values.length : ticked.length;
  const summary =
    count === values.length
      ? "all"
      : count === 0
        ? "none"
        : count === 1
          ? (options.find(o => o.value === ticked![0])?.label ?? String(ticked![0]))
          : `${count} of ${values.length}`;

  /** Applies a new set of ticked values, kept in option order; all ticked is no filter. */
  const set = (next: (v: string | number) => boolean) => {
    const kept = values.filter(next);
    const all = kept.length === values.length;
    setTicked(all ? null : kept);
    onChange(all ? undefined : kept);
  };

  const action = "px-1 text-sky-400 hover:underline";
  return (
    <div ref={root} className="relative w-full" onClick={e => e.stopPropagation()}>
      <button
        type="button"
        aria-label={`${label} filter: ${summary}`}
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className={`${input} flex items-center justify-between gap-0.5 text-left`}
      >
        <span className={`truncate ${ticked === null ? "text-slate-500" : ""}`}>{summary}</span>
        <span aria-hidden className="text-[8px] text-slate-500">▼</span>
      </button>
      {open && (
        <div
          role="group"
          aria-label={`${label} values`}
          className="absolute left-0 top-full z-20 mt-0.5 min-w-[9rem] rounded border border-slate-700 bg-slate-900 p-1 shadow-lg"
        >
          <div className="mb-0.5 flex gap-1 whitespace-nowrap">
            <button type="button" onClick={() => set(() => true)} className={action}>
              All
            </button>
            <button type="button" onClick={() => set(() => false)} className={action}>
              None
            </button>
            <button type="button" onClick={() => set(v => !isTicked(v))} className={action}>
              Invert selection
            </button>
          </div>
          {options.map(o => (
            <label key={o.value} title={o.title} className="flex items-center gap-1.5 px-1 py-0.5 rounded hover:bg-slate-800 cursor-pointer whitespace-nowrap">
              <input
                type="checkbox"
                checked={isTicked(o.value)}
                onChange={() => set(v => (v === o.value ? !isTicked(v) : isTicked(v)))}
              />
              <span>{o.label}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
