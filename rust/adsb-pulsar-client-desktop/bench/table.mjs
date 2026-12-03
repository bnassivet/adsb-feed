#!/usr/bin/env node
/**
 * Track-table benchmark driver: the DataGrid table against the table it replaced
 * (src/test/reference/LegacyAircraftTable.tsx), in a real browser with real layout.
 * The page is src/bench/TableBench.tsx; plan: docs/plans/2026-12-03-track-table-data-grid.md.
 *
 *   npm run bench:table                               # webkit, 200/2000/20000, 3 reps
 *   npm run bench:table -- --sizes 2000 --reps 1      # smoke run
 *   npm run bench:table -- --no-build --engines webkit,chromium --headed
 *
 * Per run it records:
 *   - scroll stability: select a row, scroll away, wait 4 live flushes; did the view move?
 *   - last-row reachability: scrolled to the bottom, is the last track's row fully inside?
 *   - flush cost: commit time of a live flush (10% of tracks mutated, new array)
 *   - frame times while scrolling top -> bottom -> top during flushes (p50, p95, worst)
 *
 * Headless by default: the table is DOM, not WebGL, so software rendering does not
 * bias it. Frame numbers are trusted only when idle rAF runs at >= 45 Hz (logged).
 * WebKit first: the desktop app runs in WKWebView.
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
  const o = { engines: ["webkit"], sizes: [200, 2_000, 20_000], variants: ["grid", "legacy"], reps: 3, height: 256, headless: true, build: true, timeout: 60_000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const list = () => argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    if (a === "--engines") o.engines = list();
    else if (a === "--sizes") o.sizes = list().map(Number);
    else if (a === "--variants") o.variants = list();
    else if (a === "--reps") o.reps = Number(argv[++i]);
    else if (a === "--height") o.height = Number(argv[++i]);
    else if (a === "--headed") o.headless = false;
    else if (a === "--no-build") o.build = false;
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

// Same build and static server as bench/run.mjs (the map bench).
function build() {
  console.log("Building bench pages (BENCH=1, dist .next-bench)…");
  const r = spawnSync("npx", ["next", "build", "--webpack"], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, BENCH: "1", NEXT_DIST_DIR: ".next-bench" },
  });
  if (r.status !== 0) throw new Error("bench build failed");
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".txt": "text/plain", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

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

async function runOne(browser, base, variant, size, opts) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
  // The root layout's providers call Tauri: give them an invoke that never settles.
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
    await page.goto(`${base}/bench/table/?variant=${variant}&size=${size}&height=${opts.height}`);
    await page.waitForFunction(() => window.__tableBench, null, { timeout: opts.timeout });
    const idleHz = Math.round(await page.evaluate(idleRefreshHz));
    const flush = await page.evaluate(() => window.__tableBench.flushCost(6));
    const frames = await page.evaluate(() => window.__tableBench.scrollFrames(3000));
    const reach = await page.evaluate(() => window.__tableBench.lastRowReachable());
    const stable = await page.evaluate(() => window.__tableBench.scrollStability(4));
    return { variant, size, idleHz, flush, frames, reach, stable };
  } catch (e) {
    return { variant, size, error: String(e?.message ?? e).split("\n")[0] };
  } finally {
    await ctx.close().catch(() => {});
  }
}

const median = (xs) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};

const opts = parseArgs(process.argv.slice(2));
if (opts.build) build();
if (os.platform() === "darwin") spawn("caffeinate", ["-dimsu", "-w", String(process.pid)], { stdio: "ignore" }).unref();
const server = await serve();
const base = `http://127.0.0.1:${server.address().port}`;
const engines = { webkit, chromium };
const all = [];
const started = new Date();

for (const engineName of opts.engines) {
  const browser = await engines[engineName].launch({ headless: opts.headless });
  console.log(`\n== ${engineName} ${browser.version()}`);
  for (const size of opts.sizes) {
    for (let rep = 0; rep < opts.reps; rep++) {
      // Alternate which variant goes first, so neither always runs on a cold cache.
      const order = rep % 2 ? [...opts.variants].reverse() : opts.variants;
      for (const variant of order) {
        const r = { engine: engineName, rep, ...(await runOne(browser, base, variant, size, opts)) };
        all.push(r);
        const hz = r.idleHz != null && r.idleHz < 45 ? ` ⚠ idle ${r.idleHz} Hz` : "";
        console.log(
          r.error
            ? `${String(size).padStart(6)} rep${rep} ${variant.padEnd(6)} ERROR ${r.error}`
            : `${String(size).padStart(6)} rep${rep} ${variant.padEnd(6)} flush ${r.flush.median.toFixed(1)} ms · frames p95 ${r.frames.p95.toFixed(1)} worst ${r.frames.worst.toFixed(1)} ms · last row ${r.reach.reachable ? "ok" : `HIDDEN ${r.reach.overflowPx.toFixed(0)}px`} · scroll ${r.stable.moved ? "PULLED BACK" : "stable"}${hz}`,
        );
      }
    }
  }
  await browser.close();
}
server.close();

// Aggregate: median over reps per engine/size/variant.
const groups = new Map();
for (const r of all) {
  if (r.error) continue;
  const k = `${r.engine}|${r.size}|${r.variant}`;
  (groups.get(k) ?? groups.set(k, []).get(k)).push(r);
}
const lines = [
  "| Engine | Tracks | Table | Flush median (ms) | Flush worst (ms) | Scroll p95 (ms) | Scroll worst (ms) | Last row | Scroll stays | Idle Hz |",
  "|---|---:|---|---:|---:|---:|---:|---|---|---:|",
];
for (const [k, rs] of groups) {
  const [engine, size, variant] = k.split("|");
  lines.push(
    `| ${engine} | ${size} | ${variant} | ${median(rs.map((r) => r.flush.median)).toFixed(1)} | ${median(rs.map((r) => r.flush.worst)).toFixed(1)} | ${median(rs.map((r) => r.frames.p95)).toFixed(1)} | ${median(rs.map((r) => r.frames.worst)).toFixed(1)} | ${rs.every((r) => r.reach.reachable) ? "reachable" : `hidden in ${rs.filter((r) => !r.reach.reachable).length}/${rs.length}`} | ${rs.every((r) => !r.stable.moved) ? "yes" : `pulled back in ${rs.filter((r) => r.stable.moved).length}/${rs.length}`} | ${median(rs.map((r) => r.idleHz))} |`,
  );
}
const errors = all.filter((r) => r.error);
const stamp = started.toISOString().replace(/[:.]/g, "-").slice(0, 19);
const md = [
  `# Track table benchmark — ${started.toISOString()}`,
  "",
  `Host: ${os.cpus()[0]?.model}, ${os.cpus().length} cores · ${opts.headless ? "headless" : "headed"} · box ${opts.height}px · reps ${opts.reps} (median shown)`,
  "",
  ...lines,
  ...(errors.length ? ["", `Errors: ${errors.length}`, ...errors.map((e) => `- ${e.engine} ${e.size} ${e.variant}: ${e.error}`)] : []),
].join("\n");
await mkdir(RESULTS, { recursive: true });
await writeFile(join(RESULTS, `table-${stamp}.json`), JSON.stringify({ options: opts, results: all }, null, 2));
await writeFile(join(RESULTS, `table-${stamp}.md`), md);
console.log(`\n${md}\nWrote bench/results/table-${stamp}.{json,md}`);
process.exit(errors.length ? 1 : 0);
