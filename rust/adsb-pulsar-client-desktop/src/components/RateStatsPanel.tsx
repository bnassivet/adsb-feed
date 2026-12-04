"use client";
import { useState } from "react";
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { formatRate, formatTick, Y_AXIS_WIDTH, toBandRows } from "@/lib/rate-history";
import { GRID_DASH, GRID_STROKE, frostedTooltipStyle } from "@/lib/chart-style";
import type { DbRateStats, DbRateStatsState } from "@/hooks/useDbRateStats";
import type { RateMetric, RateStats } from "@/lib/types";

const STREAMS: { metric: RateMetric; label: string; color: string; description: string }[] = [
  { metric: "raw_messages", label: "msgs/s", color: "#22d3ee", description: "Recorded raw SBS-1 messages (only while REC is on)" },
  { metric: "positions", label: "pos/s", color: "#4ade80", description: "Recorded positions" },
  { metric: "opensky_states", label: "osky/s", color: "#a78bfa", description: "Recorded OpenSky states, by fetch time, per minute" },
];

const TICK = { fontSize: 9, fill: "#64748b" };

/** "5 min", "75 s", "2 h": a bucket width for the source note. */
export function formatSpan(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return s % 60 === 0 ? `${s / 60} min` : `${s} s`;
  return s % 3600 === 0 ? `${s / 3600} h` : `${Math.round(s / 60)} min`;
}

function coverage(s: RateStats): string {
  const total = s.summary.active_seconds + s.summary.offline_seconds;
  return total === 0 ? "–" : `${Math.round((100 * s.summary.active_seconds) / total)}%`;
}

function hasData(s: RateStats): boolean {
  return s.summary.active_seconds > 0;
}

function tickTime(rangeMs: number) {
  return (ms: number) => {
    const d = new Date(ms);
    return rangeMs > 86_400_000
      ? d.toLocaleDateString([], { weekday: "short", day: "2-digit" })
      : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  };
}

/**
 * DB mode: statistics of per-second rates from DuckDB. A summary table for
 * every stream, then for the chosen one its P5–P95 band over time and the
 * distribution of its rates.
 */
export function RateStatsPanel({ stats }: { stats: DbRateStats }) {
  const [metric, setMetric] = useState<RateMetric>("raw_messages");
  const current = stats[metric];
  const stream = STREAMS.find((s) => s.metric === metric)!;
  const rows = toBandRows(current);
  const span = rows.length > 1 ? rows[rows.length - 1].t - rows[0].t : current.bucket_width_ms;
  const histogram = current.histogram.map((b) => ({ ...b, mid: (b.lo + b.hi) / 2, label: formatRate(b.lo) }));

  return (
    <div className="@container space-y-2">
      <table className="w-full text-[10px] font-mono" data-testid="rate-stats-table">
        <thead className="text-slate-500">
          <tr>
            <th className="text-left font-normal" />
            <th className="text-right font-normal" title="Mean rate">mean</th>
            <th className="text-right font-normal" title="Standard deviation of the per-second rate">σ</th>
            <th className="text-right font-normal" title="Median">P50</th>
            <th className="text-right font-normal" title="95th percentile">P95</th>
            <th className="text-right font-normal">max</th>
            <th
              className="text-right font-normal"
              title={`Share of the range with the feed up (silences of ${formatSpan(current.offline_gap_ms)} or more are offline)`}
            >
              up
            </th>
          </tr>
        </thead>
        <tbody>
          {STREAMS.map((s) => {
            const st = stats[s.metric];
            const sum = st.summary;
            return (
              <tr key={s.metric} data-testid={`rate-stats-row-${s.metric}`} title={s.description}>
                <td className="text-left" style={{ color: s.color }}>
                  {s.label}
                </td>
                {hasData(st) ? (
                  <>
                    <td className="text-right text-slate-200">{formatRate(sum.mean)}</td>
                    <td className="text-right text-slate-400">{formatRate(sum.stddev)}</td>
                    <td className="text-right text-slate-300">{formatRate(sum.p50)}</td>
                    <td className="text-right text-slate-300">{formatRate(sum.p95)}</td>
                    <td className="text-right text-slate-400">{formatRate(sum.max)}</td>
                    <td className="text-right text-slate-500">{coverage(st)}</td>
                  </>
                ) : (
                  <td colSpan={6} className="text-right text-slate-600 font-sans">
                    no data in range
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>

      <div role="tablist" className="flex gap-0.5">
        {STREAMS.map((s) => (
          <button
            key={s.metric}
            type="button"
            role="tab"
            aria-selected={metric === s.metric}
            onClick={() => setMetric(s.metric)}
            className={`px-1.5 py-0.5 text-[9px] rounded transition-colors ${
              metric === s.metric ? "bg-cyan-900/60 text-cyan-300" : "text-slate-500 hover:text-slate-400"
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>

      {hasData(current) ? (
        <div className="grid grid-cols-1 @lg:grid-cols-[3fr_2fr] gap-2">
          <div>
            <div className="text-[9px] text-slate-500 uppercase mb-0.5">Over time · P5–P95, mean, median</div>
            <ResponsiveContainer width="100%" height={120}>
              <ComposedChart data={rows} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                <CartesianGrid vertical={false} stroke={GRID_STROKE} strokeDasharray={GRID_DASH} />
                <XAxis
                  dataKey="t"
                  type="number"
                  scale="time"
                  domain={["dataMin", "dataMax"]}
                  tickFormatter={tickTime(span)}
                  tick={TICK}
                  minTickGap={30}
                />
                <YAxis tick={TICK} width={Y_AXIS_WIDTH} tickFormatter={formatTick} />
                <Tooltip
                  contentStyle={frostedTooltipStyle}
                  labelFormatter={(t) => new Date(Number(t)).toLocaleString()}
                  formatter={(v, name) => [
                    Array.isArray(v) ? `${formatRate(Number(v[0]))} – ${formatRate(Number(v[1]))}` : formatRate(Number(v)),
                    name,
                  ]}
                />
                <Area
                  dataKey="band"
                  name="P5–P95"
                  stroke="none"
                  fill={stream.color}
                  fillOpacity={0.2}
                  isAnimationActive={false}
                />
                <Line dataKey="mean" name="mean" stroke={stream.color} strokeWidth={1.5} dot={false} isAnimationActive={false} />
                <Line
                  dataKey="p50"
                  name="median"
                  stroke={stream.color}
                  strokeOpacity={0.7}
                  strokeDasharray="3 3"
                  dot={false}
                  isAnimationActive={false}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
          <div>
            <div className="text-[9px] text-slate-500 uppercase mb-0.5">Distribution · seconds per rate</div>
            <ResponsiveContainer width="100%" height={120}>
              <BarChart data={histogram} margin={{ top: 4, right: 4, bottom: 0, left: 0 }} barCategoryGap={1}>
                <CartesianGrid vertical={false} stroke={GRID_STROKE} strokeDasharray={GRID_DASH} />
                <XAxis dataKey="mid" type="number" domain={[0, "dataMax"]} tick={TICK} tickFormatter={formatTick} />
                <YAxis tick={TICK} width={Y_AXIS_WIDTH} allowDecimals={false} tickFormatter={formatTick} />
                <Tooltip
                  contentStyle={frostedTooltipStyle}
                  labelFormatter={(_, p) => {
                    const b = p?.[0]?.payload as { lo: number; hi: number } | undefined;
                    return b ? `${formatRate(b.lo)} – ${formatRate(b.hi)} /s` : "";
                  }}
                  formatter={(v) => [`${Number(v).toLocaleString("en-US")} s`, "time"]}
                />
                <Bar dataKey="count" fill={stream.color} fillOpacity={0.6} isAnimationActive={false} />
                <ReferenceLine x={current.summary.mean} stroke="#e2e8f0" strokeDasharray="2 2" label={{ value: "mean", fontSize: 8, fill: "#94a3b8", position: "top" }} />
                <ReferenceLine x={current.summary.p95} stroke="#f87171" strokeDasharray="2 2" label={{ value: "P95", fontSize: 8, fill: "#f87171", position: "top" }} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      ) : (
        <div className="h-[120px] flex items-center justify-center text-[11px] text-slate-500">
          No {stream.label} recorded in this range.
        </div>
      )}

      <p className="text-[9px] text-slate-500 leading-snug" data-testid="rate-stats-source">
        DuckDB · per-second rates, zeros included; silences of {formatSpan(current.offline_gap_ms)} or more (as long as it
        takes the connection status to show connection lost) count as offline and are left out ·
        buckets of {formatSpan(current.bucket_width_ms)} · osky per minute · msgs = recorded raw messages (REC) ·
        hits are not stored.
      </p>
    </div>
  );
}

/**
 * The statistics, or why there are none yet: loading, storage unavailable or
 * a failed query. Shared by the status-bar popover and DB History.
 */
export function RateStatsView({ state }: { state: DbRateStatsState }) {
  if (state.stats) return <RateStatsPanel stats={state.stats} />;
  return (
    <div className="h-[150px] flex items-center justify-center text-[11px] text-slate-500">
      {state.unavailable
        ? "History storage is not available."
        : state.error
          ? `Could not read statistics: ${state.error}`
          : "Computing statistics…"}
    </div>
  );
}

