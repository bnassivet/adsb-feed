#!/usr/bin/env node
/**
 * Trails bench driver (docs/LOAD_TEST.md): the shipping MapInner with a live
 * fleet whose trails grow in place, as in the app. Attributes per-flush and
 * per-frame cost to trail points, trail dots and labels.
 *
 *   npm run bench:trails                                   # webkit, 2000 aircraft
 *   npm run bench:trails -- --points 50,1250 --reps 1 --no-build
 *
 * Options: --engines webkit,chromium  --aircraft 2000  --points 50,300,1250
 *          --positions 1,0  --labels 0,1  --reps 2  --duration 8000
 *          --headless  --no-build
 *
 * HEADED by default: trail dots are deck.gl (WebGL), and headless engines
 * render WebGL in software.
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { readFile, mkdir, writeFile, stat } from "node:fs/promises";
import { extname, join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { webkit, chromium } from "@playwright/test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, ".next-bench");
const RESULTS = join(ROOT, "bench", "results");

function parseArgs(argv) {
  const o = {
    engines: ["webkit"], aircraft: 2000, points: [50, 300, 1250], positions: [1, 0], labels: [0, 1],
    reps: 2, duration: 8000, headless: false, build: true, timeout: 120_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const list = () => argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    if (a === "--engines") o.engines = list();
    else if (a === "--aircraft") o.aircraft = Number(argv[++i]);
    else if (a === "--points") o.points = list().map(Number);
    else if (a === "--positions") o.positions = list().map(Number);
    else if (a === "--labels") o.labels = list().map(Number);
    else if (a === "--reps") o.reps = Number(argv[++i]);
    else if (a === "--duration") o.duration = Number(argv[++i]);
    else if (a === "--headless") o.headless = true;
    else if (a === "--no-build") o.build = false;
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

// Same build and static server as the map and table benches.
function build() {
  console.log("Building bench pages (BENCH=1, dist .next-bench)…");
  const r = spawnSync("npx", ["next", "build", "--webpack"], {
    cwd: ROOT, stdio: "inherit", env: { ...process.env, BENCH: "1", NEXT_DIST_DIR: ".next-bench" },
  });
  if (r.status !== 0) throw new Error("bench build failed");
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".txt": "text/plain", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };

function serve() {
  const server = createServer(async (req, res) => {
    const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let file = join(DIST, p);
    if (!file.startsWith(DIST)) return res.writeHead(403).end();
    try {
      if ((await stat(file)).isDirectory()) file = join(file, "index.html");
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
      res.end(await readFile(file));
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

function idleRefreshHz() {
  return new Promise((ok) => {
    const ts = [];
    const tick = (t) => (ts.push(t) < 31 ? requestAnimationFrame(tick) : ok(30_000 / (ts[30] - ts[0])));
    requestAnimationFrame(tick);
  });
}

async function runOne(browser, base, c, opts) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // Tiles and everything else external: aborted. What is measured is our layers.
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
  await ctx.addInitScript(() => {
    let id = 0;
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => ++id,
      unregisterCallback: () => {},
      invoke: () => new Promise(() => {}),
      convertFileSrc: (p) => p,
      metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  });
  const page = await ctx.newPage();
  try {
    await page.goto(`${base}/bench/trails/?aircraft=${opts.aircraft}&points=${c.points}&positions=${c.positions}&labels=${c.labels}`);
    await page.waitForFunction(() => window.__trails, null, { timeout: opts.timeout });
    const idleHz = Math.round(await page.evaluate(idleRefreshHz));
    await page.evaluate(() => window.__trails.run(2000)); // warm-up: JIT, first uploads
    const r = await page.evaluate((d) => window.__trails.run(d), opts.duration);
    return { ...c, idleHz, ...r };
  } catch (e) {
    return { ...c, error: String(e?.message ?? e).split("\n")[0] };
  } finally {
    await ctx.close().catch(() => {});
  }
}

const median = (xs) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};
const f = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : "–");

const opts = parseArgs(process.argv.slice(2));
if (opts.build) build();
if (os.platform() === "darwin") spawn("caffeinate", ["-dimsu", "-w", String(process.pid)], { stdio: "ignore" }).unref();
const server = await serve();
const base = `http://127.0.0.1:${server.address().port}`;
const engines = { webkit, chromium };
const combos = [];
for (const points of opts.points)
  for (const positions of opts.positions)
    for (const labels of opts.labels) combos.push({ points, positions, labels });
const all = [];
const started = new Date();

for (const engineName of opts.engines) {
  const browser = await engines[engineName].launch({ headless: opts.headless });
  console.log(`\n== ${engineName} ${browser.version()} · ${opts.aircraft} aircraft`);
  for (let rep = 0; rep < opts.reps; rep++) {
    for (const c of rep % 2 ? [...combos].reverse() : combos) {
      const r = { engine: engineName, rep, ...(await runOne(browser, base, c, opts)) };
      all.push(r);
      const hz = r.idleHz != null && r.idleHz < 45 ? ` ⚠ idle ${r.idleHz} Hz` : "";
      console.log(
        r.error
          ? `${String(c.points).padStart(5)} pts/ac dots ${c.positions} labels ${c.labels}  ERROR ${r.error}`
          : `${String(c.points).padStart(5)} pts/ac dots ${c.positions} labels ${c.labels}  flush ${f(r.flushMs)} ms (max ${f(r.flushMax, 0)}) · frames p50 ${f(r.frames.p50)} p95 ${f(r.frames.p95)} max ${f(r.frames.max, 0)} · >50ms ${f(r.frames.over50Pct)}%${hz}`,
      );
    }
  }
  await browser.close();
}
server.close();

const groups = new Map();
for (const r of all) {
  if (r.error) continue;
  const k = `${r.engine}|${r.points}|${r.positions}|${r.labels}`;
  (groups.get(k) ?? groups.set(k, []).get(k)).push(r);
}
const lines = [
  "| Engine | Points/aircraft | Trail points | Trail dots | Labels | Flush median (ms) | Flush max (ms) | Frame p50 (ms) | Frame p95 (ms) | Worst frame (ms) | Frames > 50 ms | Idle Hz |",
  "|---|---:|---:|---|---|---:|---:|---:|---:|---:|---:|---:|",
];
for (const [k, rs] of groups) {
  const [engine, points, positions, labels] = k.split("|");
  lines.push(
    `| ${engine} | ${points} | ${(Number(points) * opts.aircraft).toLocaleString("en")} | ${positions === "1" ? "on" : "off"} | ${labels === "1" ? "on" : "off"} | ${f(median(rs.map((r) => r.flushMs)))} | ${f(median(rs.map((r) => r.flushMax)), 0)} | ${f(median(rs.map((r) => r.frames.p50)))} | ${f(median(rs.map((r) => r.frames.p95)))} | ${f(median(rs.map((r) => r.frames.max)), 0)} | ${f(median(rs.map((r) => r.frames.over50Pct)))}% | ${median(rs.map((r) => r.idleHz))} |`,
  );
}
const errors = all.filter((r) => r.error);
const stamp = started.toISOString().replace(/[:.]/g, "-").slice(0, 19);
const md = [
  `# Trails benchmark — ${started.toISOString()}`,
  "",
  `Host: ${os.cpus()[0]?.model}, ${os.cpus().length} cores · ${opts.headless ? "headless" : "headed"} · ${opts.aircraft} live aircraft, a flush every 500 ms, trails grown in place · ${opts.duration} ms per run after a 2 s warm-up · reps ${opts.reps} (median shown)`,
  "",
  ...lines,
  ...(errors.length ? ["", `Errors: ${errors.length}`, ...errors.map((e) => `- ${e.engine} ${e.points} ${e.positions} ${e.labels}: ${e.error}`)] : []),
].join("\n");
await mkdir(RESULTS, { recursive: true });
await writeFile(join(RESULTS, `trails-${stamp}.json`), JSON.stringify({ options: opts, results: all }, null, 2));
await writeFile(join(RESULTS, `trails-${stamp}.md`), md);
console.log(`\n${md}\nWrote bench/results/trails-${stamp}.{json,md}`);
process.exit(errors.length ? 1 : 0);
