#!/usr/bin/env python3
"""Tests for scripts/load-report.py.

    python3 scripts/tests/test_load_report.py
"""
import importlib.util
import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("load_report", REPO / "scripts" / "load-report.py")
lr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lr)

T0 = 1_764_770_000_000

GEN_LOG = """[load-sim] listening on 127.0.0.1:40003 -- 4000 aircraft, Ramp { step_s: 60 }, seed 1, rate x1
[load-sim] client connected: 127.0.0.1:55147
[load-sim] ts_ms=%d t=1s aircraft=250 lines/s=1450 blocked_ms=0
[load-sim] ts_ms=%d t=60s aircraft=250 lines/s=1451 blocked_ms=0
[load-sim] ts_ms=%d t=61s aircraft=500 lines/s=2900 blocked_ms=4
[load-sim] ts_ms=%d t=120s aircraft=500 lines/s=2890 blocked_ms=900
""" % (T0 + 1000, T0 + 60_000, T0 + 61_000, T0 + 120_000)


def sample(ts, **kw):
    base = {
        "t_ms": ts, "fps": 60.0, "frame_p95_ms": 17.0, "long_frames": 0,
        "event_to_paint_p95_ms": 80.0, "batch_merge_p95_ms": 2.0, "commit_map_p95_ms": 9.0,
        "lines_lagged_total": 0, "last_persist_ms": 40.0, "max_flush_ms": 60.0,
        "last_sink_ms": 3.0, "last_emit_payload_bytes": 80_000, "hits_per_sec": 1450,
        "live_tracks": 250, "positions_held": 10_000,
    }
    base.update(kw)
    return base


SAMPLES = [
    sample(T0 + 10_000),
    sample(T0 + 30_000, fps=58.0),
    sample(T0 + 70_000, fps=40.0, live_tracks=500, lines_lagged_total=0),
    sample(T0 + 90_000, fps=20.0, event_to_paint_p95_ms=1500.0, lines_lagged_total=12,
           last_persist_ms=400.0, live_tracks=500, positions_held=60_000),
]


class Parsing(unittest.TestCase):
    def test_generator_lines(self):
        gen = lr.parse_generator_log(GEN_LOG)
        self.assertEqual(len(gen), 4)
        self.assertEqual(gen[2], {"ts_ms": T0 + 61_000, "aircraft": 500, "lines": 2900, "blocked_ms": 4})

    def test_old_untimestamped_lines_are_ignored(self):
        self.assertEqual(lr.parse_generator_log("[load-sim] t=1s aircraft=250 lines/s=1 blocked_ms=0\n"), [])

    def test_profile(self):
        self.assertEqual(lr.parse_profile(GEN_LOG), "ramp")
        self.assertIsNone(lr.parse_profile("nothing here"))

    def test_samples_skip_garbage(self):
        text = json.dumps(sample(1)) + "\nnot json\n[1,2]\n\n" + json.dumps(sample(2)) + "\n"
        self.assertEqual([s["t_ms"] for s in lr.read_samples(text)], [1, 2])

    def test_since(self):
        self.assertEqual(lr.parse_since("90s"), 90_000)
        self.assertEqual(lr.parse_since("10m"), 600_000)
        self.assertEqual(lr.parse_since("1h"), 3_600_000)
        with self.assertRaises(ValueError):
            lr.parse_since("soon")


class Rows(unittest.TestCase):
    def setUp(self):
        self.rows = lr.build_rows(SAMPLES, lr.parse_generator_log(GEN_LOG))

    def test_one_row_per_step_in_order(self):
        self.assertEqual([r["aircraft"] for r in self.rows], [250, 500])
        self.assertEqual([r["windows"] for r in self.rows], [2, 2])

    def test_generator_columns_come_from_that_step(self):
        self.assertEqual(self.rows[0]["gen_lines"], 1450.5)
        self.assertEqual(self.rows[1]["blocked_ms_max"], 900)

    def test_lagged_is_the_increase_within_the_step(self):
        self.assertEqual(self.rows[0]["lagged"], 0)
        self.assertEqual(self.rows[1]["lagged"], 12)

    def test_frame_and_latency_summaries(self):
        r = self.rows[1]
        self.assertEqual(r["fps_p50"], 30.0)
        self.assertEqual(r["positions_max"], 60_000)
        self.assertGreater(r["paint_p95"], 1000)

    def test_samples_before_the_generator_started_are_dropped(self):
        rows = lr.build_rows([sample(T0 - 5000)] + SAMPLES, lr.parse_generator_log(GEN_LOG))
        self.assertEqual(sum(r["windows"] for r in rows), 4)

    def test_verdicts(self):
        self.assertEqual(lr.failures(self.rows[0]), [])
        f = lr.failures(self.rows[1])
        for label in ("fps p50", "fps p5", "paint p95", "persist p95", "lagged"):
            self.assertIn(label, " ".join(f))

    def test_markdown(self):
        md = lr.render_markdown(self.rows, "L3 ramp")
        self.assertIn("# L3 ramp", md)
        self.assertIn("| 250 |", md)
        self.assertIn("PASS", md)
        self.assertIn("FAIL", md)
        self.assertIn("Knee", md)


class Additions(unittest.TestCase):
    """Columns and views added after the first two L1 runs."""

    def setUp(self):
        self.rows = lr.build_rows(SAMPLES, lr.parse_generator_log(GEN_LOG))

    def test_batch_size_and_worst_write(self):
        rows = lr.build_rows(
            [sample(T0 + 10_000, last_batch_size=2000, max_persist_ms=300.0),
             sample(T0 + 20_000, last_batch_size=1990, max_persist_ms=1200.0)],
            lr.parse_generator_log(GEN_LOG),
        )
        self.assertEqual(rows[0]["batch"], 1995.0)
        self.assertEqual(rows[0]["write_max"], 1200.0)

    def test_payload_is_the_p95_not_the_median(self):
        # The median hid the real batches behind tiny burst flushes (1 KB).
        rows = lr.build_rows(
            [sample(T0 + 10_000 + i * 5000, last_emit_payload_bytes=b)
             for i, b in enumerate([500] * 9 + [640_000] * 2)],
            lr.parse_generator_log(GEN_LOG),
        )
        self.assertGreater(rows[0]["payload_kb"], 500)

    def test_slices_show_a_trend_within_one_step(self):
        samples = [sample(T0 + 5_000 + i * 5_000, fps=60.0 - i, positions_held=100_000 * (i + 1),
                          lines_lagged_total=i * 10) for i in range(48)]  # 4 minutes
        slices = lr.build_slices(samples, lr.parse_generator_log(GEN_LOG), 60_000)
        self.assertEqual(len(slices), 4)
        self.assertEqual([s["start_min"] for s in slices], [0, 1, 2, 3])
        self.assertGreater(slices[0]["fps_p50"], slices[-1]["fps_p50"])
        self.assertLess(slices[0]["positions_max"], slices[-1]["positions_max"])
        self.assertEqual(slices[1]["lagged"], 120)

    def test_a_slice_is_labelled_with_the_count_most_of_it_ran_at(self):
        # The ramp steps at 61 s; a 60 s slice from 10 s ends just past it.
        # Labelling by its last sample called the 250-aircraft slice "500".
        samples = [sample(T0 + 10_000 + i * 5_000) for i in range(12)]  # 10 s .. 65 s
        slices = lr.build_slices(samples, lr.parse_generator_log(GEN_LOG), 60_000)
        self.assertEqual(slices[0]["aircraft"], 250)


    def test_markdown_has_an_over_time_section_when_there_is_a_trend_to_see(self):
        samples = [sample(T0 + 5_000 + i * 5_000) for i in range(48)]
        gen = lr.parse_generator_log(GEN_LOG)
        md = lr.render_markdown(lr.build_rows(samples, gen), "t", lr.build_slices(samples, gen, 60_000))
        self.assertIn("## Over time", md)
        self.assertIn("| 3 |", md)
        self.assertNotIn("## Over time", lr.render_markdown(self.rows, "t", []))


class StalledWindows(unittest.TestCase):
    """Windows in which no batch reached the UI while the generator ran: the
    feed was stopped (or died). Their 60 fps measures an idle map, not load."""

    def setUp(self):
        self.gen = lr.parse_generator_log(GEN_LOG)
        self.samples = [sample(T0 + 70_000, fps=20.0, batches=10, live_tracks=500),
                        sample(T0 + 80_000, fps=22.0, batches=9, live_tracks=500),
                        sample(T0 + 90_000, fps=60.0, batches=0, live_tracks=500),
                        sample(T0 + 100_000, fps=60.0, batches=0, live_tracks=500)]

    def test_are_left_out_of_the_rows(self):
        rows = lr.build_rows(self.samples, self.gen)
        self.assertEqual(rows[0]["windows"], 2)
        self.assertEqual(rows[0]["fps_p50"], 21.0)

    def test_are_left_out_of_the_slices(self):
        slices = lr.build_slices(self.samples, self.gen, 60_000)
        self.assertEqual(sum(s["windows"] for s in slices), 2)

    def test_samples_without_the_field_are_kept(self):
        # perf.jsonl written before `batches` existed.
        rows = lr.build_rows([sample(T0 + 70_000)], self.gen)
        self.assertEqual(rows[0]["windows"], 1)

    def test_are_counted_and_reported(self):
        self.assertEqual(lr.count_stalled(self.samples, self.gen), 2)
        md = lr.render_markdown(lr.build_rows(self.samples, self.gen), "t", stalled=2)
        self.assertIn("2 windows", md)
        self.assertIn("no batch reached the UI", md)
        self.assertNotIn("no batch reached", lr.render_markdown(lr.build_rows(self.samples, self.gen), "t"))


class Main(unittest.TestCase):
    def run_dir(self, gen=GEN_LOG, samples=SAMPLES):
        d = Path(tempfile.mkdtemp())
        (d / "logs").mkdir()
        (d / "logs" / "mock.log").write_text(gen)
        (d / "logs" / "perf.jsonl").write_text("".join(json.dumps(s) + "\n" for s in samples))
        return d

    def call(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = lr.main(list(args))
        return rc, out.getvalue(), err.getvalue()

    def test_prints_the_report(self):
        rc, out, _ = self.call("--run", str(self.run_dir()))
        self.assertEqual(rc, 0)
        self.assertIn("| 500 |", out)

    def test_out_writes_a_file(self):
        d = self.run_dir()
        rc, _, _ = self.call("--run", str(d), "--out", str(d / "r.md"))
        self.assertEqual(rc, 0)
        self.assertIn("| 250 |", (d / "r.md").read_text())

    def test_since_keeps_only_the_tail(self):
        # Last sample at T0+90s; 30s back keeps the two 500-aircraft windows.
        rc, out, _ = self.call("--run", str(self.run_dir()), "--since", "30s")
        self.assertEqual(rc, 0)
        self.assertNotIn("| 250 |", out)

    def test_save_never_overwrites_a_report(self):
        d = self.run_dir()
        out = d / "results"
        first = lr.unique_path(out / "2026-12-04-ramp-500.md")
        first.parent.mkdir(parents=True, exist_ok=True)
        first.write_text("first run")
        second = lr.unique_path(out / "2026-12-04-ramp-500.md")
        self.assertEqual(second.name, "2026-12-04-ramp-500-2.md")
        second.write_text("second")
        self.assertEqual(lr.unique_path(out / "2026-12-04-ramp-500.md").name, "2026-12-04-ramp-500-3.md")
        self.assertEqual(first.read_text(), "first run")

    def test_no_samples_says_why(self):
        rc, _, err = self.call("--run", str(self.run_dir(samples=[])))
        self.assertEqual(rc, 1)
        self.assertIn("perf overlay", err)

    def test_no_generator_says_why(self):
        rc, _, err = self.call("--run", str(self.run_dir(gen="")))
        self.assertEqual(rc, 1)
        self.assertIn("mock.log", err)


if __name__ == "__main__":
    unittest.main(verbosity=1)
