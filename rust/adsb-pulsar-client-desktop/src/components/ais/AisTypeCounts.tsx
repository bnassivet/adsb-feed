"use client";
import type { AisStats } from "@/lib/ais";

/** Messages received per AIS type since the app started, and what was left out. */
export function AisTypeCounts({ stats }: { stats: AisStats | null }) {
  if (stats == null) {
    return <div className="p-3 text-xs text-slate-500">Waiting for the counts…</div>;
  }
  const ignored = new Set(stats.ignored_types);
  const max = Math.max(1, ...stats.by_type.map((t) => t.count));
  return (
    <div className="h-full overflow-y-auto p-2 text-xs text-slate-300" data-testid="ais-type-counts">
      <div className="mb-2 text-slate-400">
        {stats.filtered} filtered (ignore_types) · {stats.rejected} rejected (did not decode)
      </div>
      <table className="w-full">
        <tbody>
          {stats.by_type.map((t) => (
            <tr key={t.msg_type} data-testid={`ais-type-${t.msg_type}`} className={t.count === 0 ? "text-slate-600" : ""}>
              <td className="w-8 pr-2 text-right font-mono">{t.msg_type === 0 ? "—" : t.msg_type}</td>
              <td className="w-56 pr-2">
                {t.name}
                {ignored.has(t.msg_type) && <span className="ml-1 text-amber-500">(ignored)</span>}
              </td>
              <td className="w-16 pr-2 text-right font-mono">{t.count}</td>
              <td>
                <div className="h-1.5 rounded bg-sky-600" style={{ width: `${(100 * t.count) / max}%` }} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
