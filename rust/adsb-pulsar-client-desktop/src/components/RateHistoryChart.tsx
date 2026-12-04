"use client";
import { useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { downsample, formatRate, formatTick, sliceWindow, Y_AXIS_WIDTH, type RateSample } from "@/lib/rate-history";
import { GRID_DASH, GRID_STROKE, frostedTooltipStyle } from "@/lib/chart-style";

type SeriesKey = "hits" | "msgs" | "pos" | "osky";

/**
 * Each series, with the axis it is read against. hits and msgs run one to two
 * orders of magnitude above positions, so on one axis pos/s would be a flat
 * line at the bottom: pos/s (and OpenSky, smaller still) get the right axis.
 */
export const RATE_SERIES: { key: SeriesKey; label: string; color: string; axis: "lines" | "pos"; description: string }[] = [
  { key: "hits", label: "hits/s", color: "#fbbf24", axis: "lines", description: "Every line received" },
  { key: "msgs", label: "msgs/s", color: "#22d3ee", axis: "lines", description: "MSG messages used to update aircraft" },
  { key: "pos", label: "pos/s", color: "#4ade80", axis: "pos", description: "Messages carrying a position" },
  { key: "osky", label: "osky/s", color: "#a78bfa", axis: "pos", description: "OpenSky reports (poll-averaged)" },
];

const TICK = { fontSize: 9, fill: "#64748b" };

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/**
 * Session chart: the in-memory per-second rates over the chosen window,
 * ending at the newest sample (not at "now", which would make the render
 * impure). Line breaks mark feed stops and restarts.
 */
export function RateHistoryChart({ samples, windowMs }: { samples: RateSample[]; windowMs: number }) {
  const [hidden, setHidden] = useState<ReadonlySet<SeriesKey>>(new Set());

  if (samples.length === 0) {
    return (
      <div className="h-[150px] flex items-center justify-center text-[11px] text-slate-500">
        Collecting rates — one point per second while the feed runs.
      </div>
    );
  }

  const newest = samples[samples.length - 1].t;
  const data = downsample(sliceWindow(samples, newest, windowMs));
  const hasOsky = data.some((s) => s.osky !== null);
  const series = RATE_SERIES.filter((s) => s.key !== "osky" || hasOsky);
  const shown = series.filter((s) => !hidden.has(s.key));
  const toggle = (key: SeriesKey) =>
    setHidden((h) => {
      const next = new Set(h);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <div>
      <ResponsiveContainer width="100%" height={150}>
        <LineChart data={data} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke={GRID_STROKE} strokeDasharray={GRID_DASH} />
          <XAxis
            dataKey="t"
            type="number"
            scale="time"
            domain={["dataMin", "dataMax"]}
            tickFormatter={clock}
            tick={TICK}
            minTickGap={40}
          />
          <YAxis yAxisId="lines" tick={TICK} width={Y_AXIS_WIDTH} tickFormatter={formatTick} />
          <YAxis yAxisId="pos" orientation="right" tick={TICK} width={Y_AXIS_WIDTH} tickFormatter={formatTick} />
          <Tooltip
            contentStyle={frostedTooltipStyle}
            labelFormatter={(t) => clock(Number(t))}
            formatter={(v, name) => [formatRate(typeof v === "number" ? v : null), name]}
          />
          {shown.map((s) => (
            <Line
              key={s.key}
              yAxisId={s.axis}
              dataKey={s.key}
              name={s.label}
              stroke={s.color}
              strokeWidth={1.5}
              dot={false}
              connectNulls={false}
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
      <ul className="flex flex-wrap items-center gap-x-1 mt-1" data-testid="rate-legend">
        {series.map((s) => {
          const on = !hidden.has(s.key);
          return (
            <li key={s.key}>
              <button
                type="button"
                onClick={() => toggle(s.key)}
                aria-pressed={on}
                title={`${s.description} — ${s.axis === "lines" ? "left" : "right"} axis. Click to ${on ? "hide" : "show"}.`}
                className={`flex items-center gap-1 px-1 rounded text-[10px] select-none hover:bg-slate-800 ${
                  on ? "text-slate-300" : "text-slate-600 line-through"
                }`}
              >
                <span
                  className="inline-block w-2 h-2 rounded-[2px]"
                  style={on ? { backgroundColor: s.color } : { boxShadow: `inset 0 0 0 1px ${s.color}` }}
                />
                {s.label}
              </button>
            </li>
          );
        })}
        <li className="ml-auto text-[9px] text-slate-600">left: hits, msgs · right: pos{hasOsky ? ", osky" : ""}</li>
      </ul>
    </div>
  );
}
