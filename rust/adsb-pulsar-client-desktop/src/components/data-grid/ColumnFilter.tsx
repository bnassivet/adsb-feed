"use client";
import { useState } from "react";
import { parseBound, type RangeValue } from "@/lib/data-grid/filter-fns";

interface Props {
  kind: "text" | "range";
  /** The column's header, used in the inputs' accessible names. */
  label: string;
  onChange: (value: string | RangeValue) => void;
}

const input =
  "w-full min-w-0 px-1 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-sky-600";

/**
 * A per-column filter: "contains" text, or a min–max range. Keeps its own text so a
 * half-typed bound ("-", "1e") is not lost; the grid remounts it to clear it.
 */
export function ColumnFilter({ kind, label, onChange }: Props) {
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
