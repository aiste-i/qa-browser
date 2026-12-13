import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdtemp, mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { fixture } from "./fixture.mjs";

const root = await mkdtemp(join(tmpdir(), "qa-runner-test-"));
process.env.QA_BROWSER_HOME = join(root, "store");
const { run, open, importProfile, readEvidence, listScripts, scriptDigest, approveScript, videoFile } = await import("../dist/index.js");
const { connectLive } = await import("../dist/live-host.js");
let site;
before(async () => { site = await fixture(); });
after(async () => { await site.close(); await rm(root, { recursive: true, force: true }); });
const byRole = (role, name) => ({ role, name });
const go = url => ({ op: "goto", url });
const click = name => ({ op: "click", target: byRole("button", name) });
const title = value => ({ op: "fill", target: byRole("textbox", "Title"), value });
const expected = value => ({ kind: "text", target: byRole("status", "Save status"), equals: value });
function ref(view, label) {
  const value = view.snapshot.split("\n").find(line => line.includes('"' + label + '"'))?.match(/\[@(e\d+)\]/)?.[1];
  assert.ok(value, view.snapshot);
  return "@" + value;
}

test("SDK explores a previously unseen page and invalidates references on resize", async () => {
  const page = await open({ url: site.origin });
  try {
    const wide = await page.observe();
    assert.match(wide.snapshot, /heading "Editor"/);
    const replace = ref(wide, "Replace menu");
    const wideMenu = ref(wide, "Wide menu");
    const change = await page.act({ revision: wide.revision, steps: [
      { op: "click", ref: replace }, { op: "click", ref: wideMenu },
    ] });
    assert.equal(change.executed, 1, JSON.stringify(change));
    assert.equal(change.code, "stale_reference", JSON.stringify(change));
    const current = await page.observe();
    const resized = await page.resize({ width: 390, height: 844 });
    assert.equal(resized.viewport.width, 390);
    const stale = await page.act({ revision: current.revision, steps: [{ op: "click", ref: ref(current, "Wide menu") }] });
    assert.equal(stale.code, "stale_reference");
    const narrow = await page.observe();
    const result = await page.act({ revision: narrow.revision, steps: [
      { op: "fill", ref: ref(narrow, "Title"), value: "private entered value" },
      { op: "click", ref: ref(narrow, "Save") },
    ], checks: [expected("Saved")] });
    assert.equal(result.verification, "verified", JSON.stringify(result));
    assert.doesNotMatch((await page.observe()).snapshot, /private entered value/);
  } finally { await page.close(); }
});

test("matrices isolate one profile, preserve order, and report actual device behavior", async () => {
  const seed = join(root, "seed.json");
  await writeFile(seed, JSON.stringify({ cookies: [], origins: [
    { origin: site.origin, localStorage: [{ name: "draft", value: "fixture-secret-seed" }] },
  ] }));
  await importProfile("seed", seed);
  const checks = [
    { kind: "text", target: { role: "paragraph", name: "", within: "body" }, equals: "fixture-secret-seed" },
    expected("Saved"),
  ];
  const results = await run([{
    id: "matrix", profile: "seed", allowMatrixWrites: true, environments: [
      { id: "desktop" }, { id: "phone", device: "iPhone 13", locale: "de-DE", timezoneId: "Europe/Berlin" },
    ],
    work: { steps: [go(site.origin), title("temporary value"), click("Save")] },
    checks: [
      { ...checks[0], target: { role: "paragraph", name: "", within: ".seed" } },
      expected("deliberately wrong"),
    ],
  }], { concurrency: 2 });
  assert.deepEqual(results.map(result => result.environmentId), ["desktop", "phone"]);
  for (const result of results) {
    assert.equal(result.action, "completed", JSON.stringify(result));
    assert.deepEqual(result.checks.map(check => check.status), ["pass", "fail"]);
  }
  assert.equal(results[1].effectiveEnvironment.engine, "webkit");
  assert.equal(results[1].effectiveEnvironment.locale, "de-DE");
  assert.equal(results[1].effectiveEnvironment.timezoneId, "Europe/Berlin");
  assert.ok(results[1].effectiveEnvironment.hasTouch);
  assert.equal(results[1].effectiveEnvironment.configuredViewport.width, 390);
  assert.doesNotMatch(JSON.stringify(results), /fixture-secret-seed|temporary value/);
  const verifySeed = await run([{ id: "seed-again", profile: "seed", work: { steps: [go(site.origin)] },
    checks: [{ ...checks[0], target: { role: "paragraph", name: "", within: ".seed" } }] }]);
  assert.equal(verifySeed[0].verification, "verified", JSON.stringify(verifySeed));
});

test("ambiguous targets cause zero writes and unchecked actions remain unverified", async () => {
  const start = site.writes();
  const result = await run([{ id: "ambiguous", work: { steps: [go(site.origin + "/?duplicate"), click("Save")] } }]);
  assert.equal(result[0].code, "target_ambiguous");
  assert.equal(site.writes(), start);
  const unchecked = await run([{ id: "unchecked", work: { steps: [go(site.origin)] } }]);
  assert.equal(unchecked[0].verification, "unverified");
});

test("network and data layer checks share a bounded window and preserve duplicates", async () => {
  const match = { source: "dataLayer", event: "saved" };
  const window = { fromStep: 1, durationMs: 350 };
  const template = {
    id: "capture",
    capture: {
      network: { origins: [site.origin], paths: ["/save"] },
      dataLayer: { origins: [site.origin], fields: ["event", "recordId", "token"] },
    },
    checks: [
      { kind: "count", match, window, equals: 1 },
      { kind: "field", match, window, field: "recordId", equals: 7 },
      { kind: "count", match: { source: "network", origin: site.origin, path: "/save", method: "POST", status: 200 },
        window, equals: 1 },
    ],
  };
  const [clean, duplicate] = await run([
    { ...template, work: { steps: [go(site.origin), click("Save")] } },
    { ...template, id: "duplicate", work: { steps: [go(site.origin + "/?doublePush"), click("Save")] } },
  ], { concurrency: 2 });
  assert.equal(clean.verification, "verified", JSON.stringify(clean));
  assert.equal(duplicate.verification, "failed");
  const first = await readEvidence(clean.evidenceId, 0, 1);
  const later = await readEvidence(clean.evidenceId, first.cursor);
  assert.ok(first.truncated);
  assert.ok(first.events.concat(later.events).some(event => event.fields?.event === "startup"));
  assert.doesNotMatch(JSON.stringify([first, later]), /fixture-private-token/);
  const [outside, disconnected] = await run([
    { ...template, id: "outside", work: { steps: [go(site.origin), click("Save")] },
      checks: [{ kind: "count", match: { source: "network", path: "/unobserved" }, window, equals: 0 }] },
    { ...template, id: "disconnect", work: { steps: [go(site.origin + "/?disconnect"), click("Save")] } },
  ]);
  assert.equal(outside.verification, "unknown");
  assert.equal(disconnected.verification, "unknown");
  assert.deepEqual(disconnected.checks.map(check => check.status), ["pass", "pass", "unknown"]);
});

test("desktop CLI reconnects across processes, gates handoff, and closes idempotently", async () => {
  const invoke = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, ["dist/cli.js", ...args], { timeout: 25_000 });
    return JSON.parse(stdout);
  };
  const { session } = await invoke("open", site.origin);
  try {
    const before = await invoke("observe", "--session", session);
    const { token } = await invoke("pause", "--session", session);
    await assert.rejects(invoke("resize", "390", "844", "--session", session), /session_paused/);
    await invoke("resume", "--session", session, "--token", token);
    const stale = await invoke("act", "--session", session, "--revision", before.revision, "--click", ref(before, "Save"))
      .catch(error => JSON.parse(error.stdout));
    assert.equal(stale.code, "stale_reference");
    const view = await invoke("observe", "--session", session);
    const action = await invoke("act", "--session", session, "--revision", view.revision, "--click", ref(view, "Save"));
    assert.equal(action.action, "completed");
    const updated = await invoke("observe", "--session", session);
    assert.match(updated.snapshot, /Saved/);
    const privateSteps = join(root, "sensitive-action.json");
    await writeFile(privateSteps, JSON.stringify({ steps: [
      { op: "fill", target: byRole("textbox", "Title"), value: "private step", sensitive: true },
    ] }));
    await invoke("act", "--session", session, "--revision", updated.revision, "--file", privateSteps);
    await assert.rejects(connectLive(session, "dashboard-inspect"), /private_capture_unavailable/);
    assert.equal((await connectLive(session, "console")).available, false);
    assert.equal((await connectLive(session, "storage")).available, false);
  } finally { await invoke("close", "--session", session); }
  assert.equal((await invoke("close", "--session", session)).closed, true);
});

test("workspace scripts require approval and a changed digest blocks the next execution", async () => {
  const workspace = join(root, "workspace");
  const directory = join(workspace, ".browser", "scripts");
  await mkdir(directory, { recursive: true });
  const manifest = { id: "qa.read", description: "Read a fixture heading", runnerVersion: "0.1.0",
    entry: "read.mjs", files: ["helper.mjs"], origins: [site.origin], effects: "read", digest: "0".repeat(64),
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
    outputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false },
  };
  const artifact = join(directory, "read.mjs");
  const helper = join(directory, "helper.mjs");
  await writeFile(helper, 'export const suffix = "";');
  await writeFile(artifact, 'import { suffix } from "./helper.mjs"; export async function run({ page, input }) { await page.goto(input.url); return { title: await page.title() + suffix }; }');
  const manifestPath = join(directory, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest));
  manifest.digest = (await scriptDigest("qa.read", workspace)).digest;
  await writeFile(manifestPath, JSON.stringify(manifest));
  assert.equal((await listScripts(workspace))[0].id, "qa.read");
  const job = [{ id: "script", work: { script: "qa.read", input: { url: site.origin } },
    checks: [{ kind: "output", field: "title", equals: "QA fixture" }] }];
  assert.equal((await run(job, { workspace }))[0].code, "script_not_approved");
  await approveScript("qa.read", manifest.digest, workspace);
  assert.equal((await run(job, { workspace }))[0].verification, "verified");
  assert.equal((await run([{ ...job[0], work: { script: "qa.read", input: {} } }], { workspace }))[0].code,
    "script_input_invalid");
  await writeFile(helper, 'export const suffix = " updated";');
  assert.equal((await run(job, { workspace }))[0].code, "script_not_approved");
  manifest.digest = (await scriptDigest("qa.read", workspace)).digest;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await approveScript("qa.read", manifest.digest, workspace);
  job[0].checks[0].equals = "QA fixture updated";
  assert.equal((await run(job, { workspace }))[0].verification, "verified");
  const secondWorkspace = join(root, "independent-workspace");
  await cp(workspace, secondWorkspace, { recursive: true });
  assert.equal((await run(job, { workspace: secondWorkspace }))[0].code, "script_not_approved");
  await approveScript("qa.read", manifest.digest, secondWorkspace);
  assert.equal((await run(job, { workspace: secondWorkspace }))[0].verification, "verified");
});

test("CLI exports a portable results report without output or captured payloads", async () => {
  const results = join(root, "results.json");
  const html = join(root, "report.html");
  const videoId = "eaf30c9e-40be-4e16-a4cf-6b021d64a665";
  await writeFile(results, JSON.stringify([{ id: "test-job", environmentId: "desktop",
    action: "completed", verification: "failed", elapsedMs: 42, checks: [{ index: 0, status: "fail" }],
    videoId,
    output: { token: "secret-output" },
  }]));
  await promisify(execFile)(process.execPath, ["dist/cli.js", "report", results, html]);
  const text = await readFile(html, "utf8");
  assert.match(text, /test-job/);
  assert.match(text, /<strong>fail<\/strong>/);
  assert.ok(text.includes(videoId));
  assert.doesNotMatch(text, /secret-output/);
});

test("batch video is retained for a failed check and discarded for a passing check", async () => {
  const base = {
    capture: { dataLayer: { origins: [site.origin] } },
    recording: { mode: "retain-on-failure", format: "mp4", confirmPageContent: true },
    work: { steps: [go(site.origin), click("Save")] },
  };
  const wait = { kind: "count", match: { source: "dataLayer", event: "saved" },
    window: { fromStep: 1, durationMs: 200 }, equals: 1 };
  const [failed, passed] = await run([
    { ...base, id: "failed-video", checks: [expected("Unintended"), wait] },
    { ...base, id: "passing-video", checks: [expected("Saved"), wait] },
  ]);
  assert.equal(failed.verification, "failed");
  assert.ok(failed.videoId, JSON.stringify(failed));
  const video = await videoFile(failed.videoId);
  assert.equal((await readFile(video.path)).subarray(4, 8).toString(), "ftyp");
  assert.equal(passed.verification, "verified");
  assert.equal(passed.videoId, undefined);
  assert.equal(passed.recordingError, undefined);
});

test("batch reports when requested video cannot be saved", async () => {
  const videoDirectory = join(process.env.QA_BROWSER_HOME, "video");
  const moved = videoDirectory + "-moved";
  let displaced = false;
  const server = createServer(async (request, response) => {
    if (request.url !== "/") { response.writeHead(404).end(); return; }
    try {
      await rename(videoDirectory, moved);
      displaced = true;
      response.writeHead(200, { "content-type": "text/html" }).end("<h1>Ready</h1>");
    } catch { response.writeHead(500).end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const [result] = await run([{
      id: "unavailable-video",
      recording: { mode: "always", format: "mp4", confirmPageContent: true },
      work: { steps: [go("http://127.0.0.1:" + server.address().port)] },
      checks: [{ kind: "text", target: byRole("heading", "Ready"), equals: "Ready" }],
    }]);
    assert.equal(result.verification, "verified");
    assert.equal(result.videoId, undefined);
    assert.equal(result.recordingError, "video_unavailable");
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (displaced) await rename(moved, videoDirectory);
  }
});
