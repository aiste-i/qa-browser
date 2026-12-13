import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { fixture } from "../test/fixture.mjs";

const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const cli = join(dirname(require.resolve("playwright/package.json")), "cli.js");
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const local = await mkdtemp(join(tmpdir(), "qa-runner-bench-"));
await mkdir(join(local, ".playwright"));
const site = await fixture();
const packageVersion = JSON.parse(await readFile(require.resolve("playwright/package.json"), "utf8")).version;
const args = process.argv.slice(2);
const count = Number(args[0] ?? 5);
if (!Number.isInteger(count) || count < 1 || count > 40 || args.length > 2) throw new RangeError("Use 1 to 40 repeats");
process.env.QA_BROWSER_HOME = join(local, "qa-data");
const { run, readEvidence } = await import("../dist/index.js");
const target = { role: "button", name: "Save" };
const jobs = [{ id: "editor", work: { steps: [{ op: "goto", url: site.origin }, { op: "click", target }] },
  checks: [{ kind: "text", target: { role: "status", name: "Save status" }, equals: "Saved" }],
}];
const invoker = (...path) => async (...args) => {
  const { stdout } = await execute(process.execPath, [...path, ...args], { cwd: local, timeout: 35_000 });
  return JSON.parse(stdout);
};
const own = invoker(resolve(root, "dist/cli.js"));
const stock = invoker(cli, "cli");
const browser = await chromium.launch();
const browserVersion = browser.version();
await browser.close();
async function direct() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(site.origin, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Save", exact: true }).click();
    assert.equal(await page.getByRole("status", { name: "Save status" }).innerText(), "Saved");
  } finally { await browser.close(); }
}
async function stockCLI() {
  const id = "qa-bench-" + randomUUID().slice(0, 8);
  const command = (...args) => stock("-s=" + id, "--json", ...args);
  try {
    const opened = await command("open", "--browser", "chromium", "--idle-timeout", "30000", site.origin);
    const view = await stockSnapshot(opened);
    const ref = /button "Save"[^\n]*?\[ref=(e\d+)\]/.exec(view)?.[1];
    if (!ref) throw new Error("Cannot locate Save in the stock CLI's JSON observation");
    await command("click", ref);
    const output = id + ".yml";
    await command("snapshot", "--filename", output);
    const text = await readFile(join(local, output), "utf8");
    if (!text.includes("Saved")) throw new Error("Stock CLI did not observe Saved");
  } finally { await command("close").catch(() => undefined); }
}
async function stockSnapshot(result) {
  const file = result.result?.snapshot?.file;
  assert.ok(file && file.startsWith(".playwright-cli"), "Stock CLI has no snapshot file");
  return readFile(resolve(local, file), "utf8");
}
async function runnerCLI() {
  const file = join(local, "bench.json");
  await writeFile(file, JSON.stringify(jobs));
  const [result] = await own("run", file);
  assert.equal(result.verification, "verified");
}
async function runnerLive() {
  const { session } = await own("open", site.origin);
  try {
    const view = await own("observe", "--session", session);
    const ref = /button "Save"[^\n]*?\[@(e\d+)\]/.exec(view.snapshot)?.[1];
    assert.ok(ref);
    const result = await own("act", "--session", session, "--revision", view.revision, "--click", "@" + ref);
    assert.equal(result.action, "completed");
    assert.match((await own("inspect", "--session", session)).snapshot, /Saved/);
  } finally { await own("close", "--session", session); }
}
function capture(mode) {
  return async () => {
    const dataLayer = { origins: [site.origin], fields: ["event", "recordId"] };
    const network = { origins: [site.origin], paths: ["/save"] };
    const policy = mode === "off" ? undefined : mode === "network" ? { network } : { dataLayer, network };
    const results = await run(Array.from({ length: 6 }, (_, index) => ({
      ...jobs[0], id: "editor-" + index, capture: policy,
    })), { concurrency: 6 });
    assert.ok(results.every(item => item.verification === "verified" && (!policy || item.evidenceId)));
  };
}
async function burst() {
  const template = { ...jobs[0], id: "burst", work: { steps: [
    { op: "goto", url: site.origin + "/?burst" }, { op: "click", target },
  ] } };
  const [result] = await run([{
    ...template, capture: { dataLayer: { origins: [site.origin] }, maxEvents: 100 },
    checks: [
      ...template.checks,
      { kind: "count", match: { source: "dataLayer", event: "burst" },
        window: { fromStep: 1, durationMs: 1200 }, equals: 0 },
    ],
  }]);
  const evidence = await readEvidence(result.evidenceId);
  assert.equal(evidence.coverage.dataLayer, "partial");
  assert.equal(result.checks[0].status, "pass");
  assert.equal(result.checks[1].status, "fail");
}
const variants = [
  { name: "direct-sdk", work: direct, writes: 1 },
  { name: "stock-cli", work: stockCLI, writes: 1 },
  { name: "runner-batch-cli", work: runnerCLI, writes: 1 },
  { name: "runner-live-cli", work: runnerLive, writes: 1 },
  { name: "runner-six-capture-off", work: capture("off"), writes: 6 },
  { name: "runner-six-capture-network", work: capture("network"), writes: 6 },
  { name: "runner-six-capture-fields", work: capture("fields"), writes: 6 },
  { name: "runner-capture-burst", work: burst, writes: 1 },
].map(item => ({ ...item, samples: [], failures: [] }));
let cleanup;
try {
  for (let index = 0; index < count; index++) {
    for (const [offset] of variants.entries()) {
      const variant = variants[(index + offset) % variants.length];
      const writes = site.writes();
      const start = performance.now();
      try {
        await variant.work();
        await waitForWrites(writes + variant.writes);
        assert.equal(site.writes() - writes, variant.writes);
        variant.samples.push(Math.round(performance.now() - start));
      } catch (error) {
        const detail = (error.stderr || error.message).trim().split("\n").slice(0, 3).join(" ");
        variant.failures.push({ error: detail, observedWrites: site.writes() - writes });
      }
    }
  }
} finally {
  await site.close();
  try { await rm(local, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
  catch (error) { cleanup = { directory: local, code: error.code ?? "cleanup_failed" }; }
}
const report = { node: process.version, playwright: packageVersion, chromium: browserVersion,
  order: "rotated sequential", scope: "synthetic editor with independent server write count",
  cleanup,
  samples: variants.map(({ name, samples, failures }) => {
    const sorted = samples.toSorted((a, b) => a - b);
    const median = sorted.length ? (sorted[Math.floor(sorted.length / 2)] + sorted[Math.ceil(sorted.length / 2) - 1]) / 2 : null;
    return { name, samplesMs: samples, medianMs: median, rangeMs: sorted.length ? [sorted[0], sorted.at(-1)] : null, failures };
  }),
};
const json = JSON.stringify(report, null, 2) + "\n";
if (args[1]) await writeFile(args[1], json, { flag: "wx" });
process.stdout.write(json);
if (variants.some(variant => variant.failures.length)) process.exitCode = 1;

async function waitForWrites(count) {
  const end = performance.now() + 2000;
  while (site.writes() < count && performance.now() < end)
    await new Promise(resolve => setTimeout(resolve, 20));
}
