import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { after, before } from "node:test";
import { chromium } from "playwright";

const root = await mkdtemp(join(tmpdir(), "qa-compat-"));
process.env.QA_BROWSER_HOME = join(root, "store");
const { open, run, readEvidence, listEnvironments, listRuns } = await import("../dist/index.js");
const { extensionEndpoint } = await import("../dist/connections.js");
let origin;
let delay;
const server = createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  if (pathname === "/suite/frame") {
    response.writeHead(200, { "content-type": "text/html" }).end('<a href="next?q=private-query">Next view</a>');
    return;
  }
  if (pathname === "/suite/next") {
    response.writeHead(200, { "content-type": "text/html" }).end("<h2>Relative destination</h2>");
    return;
  }
  if (pathname === "/redirect") {
    response.writeHead(302, { location: "/failure" }).end();
    return;
  }
  if (pathname === "/failure") { response.writeHead(500).end("failed"); return; }
  if (pathname === "/late") {
    delay = setTimeout(() => { response.writeHead(200).end("done"); }, 700);
    return;
  }
  response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <h1>Compatibility</h1><label>Main field <input required></label>
    <select aria-label="Plan"><option label="Updated label">Previous text</option></select>
    <button onclick="start()">Begin observation</button><button onclick="store()">Store</button>
    <p aria-live="polite"></p><iframe title="Relative links" src="/suite/frame"></iframe>
    <div hidden><button aria-label="Hidden action">Wait</button></div>
    <label for="associated">Custom label</label><qa-field id="associated" style="display:inline-block;width:4rem;height:2rem"></qa-field>
    <script>
      customElements.define("qa-field", class extends HTMLElement {
        static formAssociated = true;
        constructor() { super(); this.attachInternals(); }
      });
      dataLayer = []; dataLayer.push({ event: "initialized" });
      document.querySelector("p").textContent = localStorage.getItem("reopen") ?? "None";
      function store() { localStorage.setItem("reopen", "Retained storage"); }
      function start() {
        fetch("/redirect").catch(() => undefined);
        fetch("/late").catch(() => undefined);
        dataLayer.push({ event: "fixture" });
      }
    </script>`);
});

before(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  clearTimeout(delay);
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});

test("Playwright 1.66 required fields, option labels, custom labels, cookie paths and async waits", async () => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ locateOnlyVisible: true });
    const page = await context.newPage({ background: true });
    await page.goto(origin);
    const view = await page.locator("body").ariaSnapshot({ mode: "ai" });
    assert.match(view, /textbox "Main field".*\[required\]/);
    assert.match(view, /option "Updated label"/);
    assert.equal(await page.getByLabel("Custom label", { exact: true }).count(), 1);
    assert.equal(await page.getByRole("button", { name: "Hidden action", includeHidden: true }).count(), 0);
    await context.addCookies([{ name: "scope", value: "private-fixture-cookie", url: origin + "/api/login" }]);
    assert.equal((await context.cookies(origin + "/api"))[0].path, "/api");
    assert.equal((await context.cookies(origin + "/api/child")).length, 1);
    assert.equal((await context.cookies(origin + "/other")).length, 0);
    await assert.rejects(page.locator("body").waitForFunction(async () => false, undefined, { timeout: 100 }), /Timeout/);
    await assert.rejects(page.locator("body").waitForFunction(async () => { throw new Error("expected probe"); }), /expected probe/);
  } finally { await browser.close(); }
});

test("runner follows a temporary frame reference using the frame's relative link", async () => {
  const session = await open({ url: origin });
  try {
    const view = await session.observe();
    const ref = /link "Next view"[^\n]*?\[@((?:f\d+)?e\d+)\]/.exec(view.snapshot)?.[1];
    assert.ok(ref, view.snapshot);
    assert.doesNotMatch(view.snapshot, /private-query/);
    await session.inspect({ boxes: true });
    const click = await session.act({ revision: view.revision, steps: [{ op: "click", ref: "@" + ref }] });
    assert.equal(click.action, "completed", JSON.stringify(click));
    assert.match((await session.observe()).snapshot, /Relative destination/);
  } finally { await session.close(); }
});

test("workspace presets override defaults and Firefox runs through the public SDK", async () => {
  const directory = join(root, "workspace", ".browser", "environments");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "desktop.json"), JSON.stringify({
    engine: "firefox", viewport: { width: 1200, height: 900 }, locale: "lt-LT",
  }));
  const workspace = join(root, "workspace");
  assert.equal((await listEnvironments(workspace))[0].preset, "desktop");
  const [result] = await run([{
    id: "desktop-smoke", environments: [{ id: "smoke", preset: "desktop", viewport: { width: 800, height: 700 } }],
    work: { steps: [{ op: "goto", url: origin }] },
    checks: [{ kind: "text", target: { role: "heading", name: "Compatibility" }, equals: "Compatibility" }],
  }], { workspace });
  assert.equal(result.verification, "verified", JSON.stringify(result));
  assert.equal(result.effectiveEnvironment.engine, "firefox");
  assert.equal(result.effectiveEnvironment.locale, "lt-LT");
  assert.equal(result.effectiveEnvironment.configuredViewport.width, 800);
  assert.ok((await listRuns()).some(run => run.runId === result.runId));
});

test("dedicated browser profile leases and reopens persistent site storage", async () => {
  const config = { url: origin, connection: { mode: "persistent", directory: "fixture" } };
  const first = await open(config);
  try {
    await assert.rejects(open(config), /browser_profile_in_use/);
    const result = await first.act({ steps: [{ op: "click", target: { role: "button", name: "Store" } }] });
    assert.equal(result.action, "completed");
    await assert.rejects(first.preview(true), /private_capture_unavailable/);
  } finally { await first.close(); }
  const second = await open(config);
  try { assert.match((await second.inspect()).snapshot, /Retained storage/); }
  finally { await second.close(); }
  assert.equal(extensionEndpoint("chrome", "Profile 1"), "extension://chrome/Profile%201");
  await assert.rejects(open({ url: origin, connection: { mode: "attached" },
    environment: { id: "p", viewport: { width: 500, height: 600 } } }), /existing browser settings/);
});

test("capture distinguishes redirects, status failures, late responses and suppressed steps", async () => {
  const checkWindow = { fromStep: 1, durationMs: 370 };
  const job = {
    id: "network",
    capture: { network: { origins: [origin] }, dataLayer: { origins: [origin] } },
    work: { steps: [{ op: "goto", url: origin },
      { op: "click", target: { role: "button", name: "Begin observation" } }] },
    checks: [
      { kind: "count", match: { source: "network", path: "/redirect", status: 302 }, window: checkWindow, equals: 1 },
      { kind: "count", match: { source: "network", path: "/failure", status: 500 }, window: checkWindow, equals: 1 },
      { kind: "count", match: { source: "network", path: "/late", status: 200 }, window: checkWindow, equals: 0 },
    ],
  };
  const [result] = await run([job]);
  assert.deepEqual(result.checks.map(item => item.status), ["pass", "pass", "unknown"]);
  const evidence = await readEvidence(result.evidenceId);
  assert.equal(evidence.events.find(item => item.path === "/failure").step, 1);
  const [privateResult] = await run([{ ...job, work: { steps: [
    job.work.steps[0], { ...job.work.steps[1], sensitive: true },
  ] } }]);
  assert.deepEqual(privateResult.checks.map(item => item.status), ["unknown", "unknown", "unknown"]);
  const privateEvidence = await readEvidence(privateResult.evidenceId);
  assert.equal(privateEvidence.coverage.network, "partial");
  assert.ok(privateEvidence.events.every(item => item.step !== 1));
});
