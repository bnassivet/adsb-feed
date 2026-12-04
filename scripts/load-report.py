#!/usr/bin/env python3
"""Summarise a load-test run: `make load-report` (docs/LOAD_TEST.md).

Reads two files from a stack's run directory and joins them on time:

    logs/mock.log     the generator's once-a-second line (ts_ms, aircraft,
                      lines/s, blocked_ms) -- what was offered
    logs/perf.jsonl   the desktop perf overlay's 5 s samples -- what the app
                      did with it (frames, latency, flush, lag, payload)

One table row per aircraft count, so a ramp reads as a curve and its knee is
the first row that fails a criterion. Stdlib only, like render-config.py.

    python3 scripts/load-report.py --run .run/load [--since 10m] [--out FILE | --save]
"""
import argparse
from collections import Counter
import json
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]

# Pass criteria: starting values from docs/LOAD_TEST.md, to tune after a first L1.
FPS_P50_MIN = 50.0
FPS_P5_MIN = 30.0
PAINT_P95_MAX_MS = 1000.0
PERSIST_P95_MAX_MS = 250.0


GEN_LINE = re.compile(
    r"ts_ms=(\d+) t=\S+ aircraft=(\d+) lines/s=(\d+) blocked_ms=(\d+)"
)
PROFILE_LINE = re.compile(r"listening on .* -- \d+ aircraft, (\w+)")


def parse_generator_log(text):
    """Status lines as dicts: ts_ms, aircraft, lines, blocked_ms."""
    rows = []
    for m in GEN_LINE.finditer(text):
        ts, aircraft, lines, blocked = (int(g) for g in m.groups())
        rows.append({"ts_ms": ts, "aircraft": aircraft, "lines": lines, "blocked_ms": blocked})
    return rows


def parse_profile(text):
    """The profile named in the generator's start-up line, lower case, or None."""
    m = PROFILE_LINE.search(text)
    return m.group(1).lower() if m else None


def read_samples(text):
    """perf.jsonl rows; lines that are not JSON objects are skipped."""
    rows = []
    for line in text.splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict) and isinstance(row.get("t_ms"), (int, float)):
            rows.append(row)
    return rows


def parse_since(value):
    """'90s', '10m', '1h' -> milliseconds."""
    m = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*([smh])\s*", value or "")
    if not m:
        raise ValueError(f"--since wants a duration like 90s, 10m or 1h, not {value!r}")
    return int(float(m.group(1)) * {"s": 1_000, "m": 60_000, "h": 3_600_000}[m.group(2)])


def pct(xs, p):
    """Percentile with linear interpolation (numpy's default); None ignored."""
    xs = sorted(x for x in xs if isinstance(x, (int, float)))
    if not xs:
        return None
    pos = (len(xs) - 1) * p / 100
    lo, hi = int(pos), min(int(pos) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo)


def _max(xs):
    xs = [x for x in xs if isinstance(x, (int, float))]
    return max(xs) if xs else None


def aircraft_at(gen, ts_ms):
    """The generator's aircraft count in force at ts_ms, None before it started."""
    count = None
    for g in gen:
        if g["ts_ms"] > ts_ms:
            break
        count = g["aircraft"]
    return count


def is_stalled(sample):
    """No batch reached the UI in this window: the feed was stopped or died.
    Its frame rate measures an idle map, not load. A sample written before
    `batches` existed is never stalled."""
    b = sample.get("batches")
    return isinstance(b, (int, float)) and b == 0


def count_stalled(samples, gen):
    """Windows left out because the generator ran but nothing reached the UI."""
    gen = sorted(gen, key=lambda g: g["ts_ms"])
    return sum(1 for s in samples if is_stalled(s) and aircraft_at(gen, s["t_ms"]) is not None)


def build_rows(samples, gen):
    """One summary dict per aircraft count, in the order the counts appeared."""
    gen = sorted(gen, key=lambda g: g["ts_ms"])
    steps = {}
    for s in sorted(samples, key=lambda s: s["t_ms"]):
        n = aircraft_at(gen, s["t_ms"])
        if n is not None and not is_stalled(s):
            steps.setdefault(n, []).append(s)

    rows, lag_baseline = [], None
    for n, ss in steps.items():
        col = lambda k: [s.get(k) for s in ss]  # noqa: E731
        lagged_vals = [v for v in col("lines_lagged_total") if isinstance(v, (int, float))]
        lagged = None
        if lagged_vals:
            base = lag_baseline if lag_baseline is not None else min(lagged_vals)
            lagged = max(lagged_vals) - base
            lag_baseline = lagged_vals[-1]
        # The step is its aircraft count: every generator second at that count.
        step_gen = [g for g in gen if g["aircraft"] == n]
        # p95, not the median: tiny burst flushes once hid the real batches.
        payload = pct(col("last_emit_payload_bytes"), 95)
        rows.append({
            "aircraft": n,
            "windows": len(ss),
            "batch": pct(col("last_batch_size"), 50),
            "write_max": _max(col("max_persist_ms")),
            "gen_lines": pct([g["lines"] for g in step_gen], 50),
            "blocked_ms_max": _max([g["blocked_ms"] for g in step_gen]),
            "hits_per_sec": pct(col("hits_per_sec"), 50),
            "lagged": lagged,
            "persist_p95": pct(col("last_persist_ms"), 95),
            "flush_max": _max(col("max_flush_ms")),
            "emit_p95": pct(col("last_sink_ms"), 95),
            "payload_kb": None if payload is None else payload / 1024,
            "fps_p50": pct(col("fps"), 50),
            "fps_p5": pct(col("fps"), 5),
            "frame_p95": pct(col("frame_p95_ms"), 50),
            "long_frames": sum(v for v in col("long_frames") if isinstance(v, (int, float))),
            "paint_p95": pct(col("event_to_paint_p95_ms"), 95),
            "merge_p95": pct(col("batch_merge_p95_ms"), 95),
            "map_commit_p95": pct(col("commit_map_p95_ms"), 95),
            "live_tracks": pct(col("live_tracks"), 50),
            "positions_max": _max(col("positions_held")),
        })
    return rows


def build_slices(samples, gen, slice_ms):
    """The run cut into consecutive slices of `slice_ms`, oldest first, so a
    drift at a constant aircraft count (trails piling up) shows as a trend."""
    gen = sorted(gen, key=lambda g: g["ts_ms"])
    ss = [s for s in sorted(samples, key=lambda s: s["t_ms"])
          if aircraft_at(gen, s["t_ms"]) is not None and not is_stalled(s)]
    if not ss:
        return []
    t0 = ss[0]["t_ms"]
    groups = {}
    for s in ss:
        groups.setdefault(int((s["t_ms"] - t0) // slice_ms), []).append(s)
    out, lag_baseline = [], None
    for i in sorted(groups):
        g = groups[i]
        col = lambda k: [s.get(k) for s in g]  # noqa: E731
        lagged_vals = [v for v in col("lines_lagged_total") if isinstance(v, (int, float))]
        lagged = None
        if lagged_vals:
            base = lag_baseline if lag_baseline is not None else min(lagged_vals)
            lagged = max(lagged_vals) - base
            lag_baseline = lagged_vals[-1]
        start = i * slice_ms / 60_000
        out.append({
            "start_min": int(start) if start == int(start) else round(start, 1),
            # The count most of the slice ran at: a ramp step falling just
            # before the slice's end must not relabel it.
            "aircraft": Counter(aircraft_at(gen, s["t_ms"]) for s in g).most_common(1)[0][0],
            "windows": len(g),
            "lagged": lagged,
            "persist_p95": pct(col("last_persist_ms"), 95),
            "write_max": _max(col("max_persist_ms")),
            "fps_p50": pct(col("fps"), 50),
            "fps_p5": pct(col("fps"), 5),
            "frame_p95": pct(col("frame_p95_ms"), 50),
            "paint_p95": pct(col("event_to_paint_p95_ms"), 95),
            "live_tracks": pct(col("live_tracks"), 50),
            "positions_max": _max(col("positions_held")),
        })
    return out


def unique_path(path):
    """`path`, or `<stem>-2<ext>`, `-3`, ... -- a saved report is never overwritten."""
    path = Path(path)
    if not path.exists():
        return path
    n = 2
    while (candidate := path.with_name(f"{path.stem}-{n}{path.suffix}")).exists():
        n += 1
    return candidate


def failures(row):
    """The pass criteria a row misses, as short labels; empty when it passes."""
    out = []
    if row["fps_p50"] is not None and row["fps_p50"] < FPS_P50_MIN:
        out.append(f"fps p50 < {FPS_P50_MIN:.0f}")
    if row["fps_p5"] is not None and row["fps_p5"] < FPS_P5_MIN:
        out.append(f"fps p5 < {FPS_P5_MIN:.0f}")
    if row["paint_p95"] is not None and row["paint_p95"] > PAINT_P95_MAX_MS:
        out.append(f"paint p95 > {PAINT_P95_MAX_MS:.0f} ms")
    if row["persist_p95"] is not None and row["persist_p95"] > PERSIST_P95_MAX_MS:
        out.append(f"persist p95 > {PERSIST_P95_MAX_MS:.0f} ms")
    if row["lagged"]:
        out.append(f"lagged {row['lagged']:.0f}")
    return out


def fmt(v, digits=0):
    if v is None:
        return "–"
    return f"{v:,.{digits}f}"


COLUMNS = [
    # (header, key, digits)
    ("aircraft", "aircraft", 0),
    ("windows", "windows", 0),
    ("batch", "batch", 0),
    ("gen lines/s", "gen_lines", 0),
    ("blocked ms", "blocked_ms_max", 0),
    ("app lines/s", "hits_per_sec", 0),
    ("lagged", "lagged", 0),
    ("persist p95", "persist_p95", 0),
    ("write max", "write_max", 0),
    ("flush max", "flush_max", 0),
    ("emit p95", "emit_p95", 1),
    ("payload KB", "payload_kb", 0),
    ("fps p50", "fps_p50", 0),
    ("fps p5", "fps_p5", 0),
    ("frame p95", "frame_p95", 0),
    ("long frames", "long_frames", 0),
    ("paint p95", "paint_p95", 0),
    ("merge p95", "merge_p95", 1),
    ("map commit p95", "map_commit_p95", 1),
    ("live", "live_tracks", 0),
    ("points", "positions_max", 0),
]


SLICE_COLUMNS = [
    ("from (min)", "start_min", 0),
    ("aircraft", "aircraft", 0),
    ("windows", "windows", 0),
    ("lagged", "lagged", 0),
    ("persist p95", "persist_p95", 0),
    ("write max", "write_max", 0),
    ("fps p50", "fps_p50", 0),
    ("fps p5", "fps_p5", 0),
    ("frame p95", "frame_p95", 0),
    ("paint p95", "paint_p95", 0),
    ("live", "live_tracks", 0),
    ("points", "positions_max", 0),
]


def render_markdown(rows, title, slices=None, stalled=0):
    lines = [
        f"# {title}",
        "",
        "Durations in ms. One row per aircraft count; a window is one 5 s perf sample.",
        f"Pass: fps p50 >= {FPS_P50_MIN:.0f}, fps p5 >= {FPS_P5_MIN:.0f}, "
        f"paint p95 <= {PAINT_P95_MAX_MS:.0f} ms, persist p95 <= {PERSIST_P95_MAX_MS:.0f} ms, "
        "no lagged lines (docs/LOAD_TEST.md).",
        "",
        "| " + " | ".join(h for h, _, _ in COLUMNS) + " | verdict |",
        "|" + "---:|" * len(COLUMNS) + "---|",
    ]
    knee = None
    for r in rows:
        f = failures(r)
        if f and knee is None:
            knee = (r["aircraft"], f)
        cells = [fmt(r[k], d) for _, k, d in COLUMNS]
        cells[0] = str(r["aircraft"])  # no thousands separator: it is a key
        lines.append("| " + " | ".join(cells) + " | " + ("PASS" if not f else "FAIL: " + ", ".join(f)) + " |")
    lines.append("")
    if knee:
        lines.append(f"**Knee:** {knee[0]} aircraft ({', '.join(knee[1])}).")
    else:
        lines.append("**Knee:** not reached at the counts measured.")
    lines.append("")
    lines.append(
        "`blocked ms` rising means the feed, not the desktop, could not keep up. "
        "`persist`/`flush`/`emit` are sampled once per window from the 1 s metrics event. "
        "`flush max` is how long the receive loop stopped reading; `write max` is the "
        "writer task's worst DuckDB write, off that loop."
        + (f" {stalled} windows in which no batch reached the UI while the generator "
           "ran (feed stopped?) are left out." if stalled else "")
    )
    if slices and len(slices) >= 2:
        lines += [
            "",
            "## Over time",
            "",
            "Each row is a slice of the run. A trend at a constant aircraft count is "
            "what the whole-run row above averages away: trails piling up, a database growing.",
            "",
            "| " + " | ".join(h for h, _, _ in SLICE_COLUMNS) + " |",
            "|" + "---:|" * len(SLICE_COLUMNS),
        ]
        for sl in slices:
            cells = [fmt(sl[k], d) for _, k, d in SLICE_COLUMNS]
            cells[0], cells[1] = str(sl["start_min"]), str(sl["aircraft"])
            lines.append("| " + " | ".join(cells) + " |")
    return "\n".join(lines) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description="Summarise a load-test run (docs/LOAD_TEST.md).")
    ap.add_argument("--run", default=str(REPO / ".run" / "load"), help="the stack's run directory")
    ap.add_argument("--since", help="only the last N of the run: 90s, 10m, 1h")
    ap.add_argument("--title", help="report heading (default: profile and peak count)")
    ap.add_argument("--slice", default="2m", help="length of an 'Over time' row: 30s, 2m, ...")
    out = ap.add_mutually_exclusive_group()
    out.add_argument("--out", help="also write the report to this file")
    out.add_argument("--save", action="store_true", help="write it to docs/load-results/")
    a = ap.parse_args(argv)

    run = Path(a.run)
    gen_path, perf_path = run / "logs" / "mock.log", run / "logs" / "perf.jsonl"
    gen_text = gen_path.read_text() if gen_path.exists() else ""
    gen = parse_generator_log(gen_text)
    if not gen:
        print(
            f"error: no timestamped generator lines in {gen_path}.\n"
            "  Is this a load stack ([dump1090] mock_kind = \"load\"), and was the generator\n"
            "  rebuilt since the line got its ts_ms (make build)?",
            file=sys.stderr,
        )
        return 1
    samples = read_samples(perf_path.read_text()) if perf_path.exists() else []
    if not samples:
        print(
            f"error: no samples in {perf_path}.\n"
            "  The perf overlay records only while it is on (a load stack opens with it on;\n"
            "  Ctrl+Alt+P toggles it), one sample every 5 s.",
            file=sys.stderr,
        )
        return 1
    if a.since:
        try:
            cutoff = max(s["t_ms"] for s in samples) - parse_since(a.since)
        except ValueError as e:
            print(f"error: {e}", file=sys.stderr)
            return 2
        samples = [s for s in samples if s["t_ms"] >= cutoff]
        gen = [g for g in gen if g["ts_ms"] >= cutoff - 5_000] or gen

    rows = build_rows(samples, gen)
    try:
        slices = build_slices(samples, gen, parse_since(a.slice))
    except ValueError as e:
        print(f"error: --slice: {e}", file=sys.stderr)
        return 2
    profile = parse_profile(gen_text) or "load"
    peak = max((r["aircraft"] for r in rows), default=0)
    title = a.title or f"Load run: {profile}, up to {peak} aircraft"
    md = render_markdown(rows, title, slices, stalled=count_stalled(samples, gen))
    print(md, end="")

    target = Path(a.out) if a.out else None
    if a.save:
        import datetime
        day = datetime.datetime.fromtimestamp(samples[-1]["t_ms"] / 1000).strftime("%Y-%m-%d")
        target = unique_path(REPO / "docs" / "load-results" / f"{day}-{profile}-{peak}.md")
    if target:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(md)
        print(f"\nwritten to {target}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
