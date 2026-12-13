import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function fixture(t, requestHandler) {
  const root = await mkdtemp(join(tmpdir(), "qa-session-"));
  const server = createServer(requestHandler);
  const manuallyClose = () => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  };
  t.after(async () => {
    await manuallyClose();
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const invoke = async (...args) => {
    const options = { env: { ...process.env, QA_BROWSER_HOME: root }, timeout: 15_000 };
    const result = await exec(process.execPath, [cli, ...args], options).catch(error => error);
    return { exit: result.code ?? 0, stdout: result.stdout?.trim(), stderr: result.stderr?.trim() };
  };
  return { root, origin: "http://127.0.0.1:" + server.address().port, invoke };
}

function ready(response) {
  response.writeHead(200, { "content-type": "text/html" }).end("<h1>Ready</h1>");
}

test("profile-check exits nonzero when a fresh probe times out after a cached success", async t => {
  let stall = false;
  const { root, origin, invoke } = await fixture(t, (request, response) => {
    if (!stall) ready(response);
  });
  const seed = join(root, "seed.json");
  const config = join(root, "config.json");
  await writeFile(seed, JSON.stringify({ cookies: [], origins: [] }));
  await writeFile(config, JSON.stringify({ probe: { url: origin }, timeoutMs: 2000, validForMs: 120_000 }));
  assert.equal((await invoke("profile-import", "fixture", seed)).exit, 0);
  assert.equal((await invoke("profile-configure", "fixture", config)).exit, 0);
  const good = await invoke("profile-check", "fixture");
  assert.equal(good.exit, 0, JSON.stringify(good));
  assert.equal(JSON.parse(good.stdout).status, "ready");

  stall = true;
  const failed = await invoke("profile-check", "fixture");
  assert.equal(failed.exit, 1, JSON.stringify(failed));
  const current = JSON.parse(failed.stdout);
  assert.equal(current.status, "unavailable");
  assert.equal(current.code, "profile_validation_timeout");
  assert.equal(current.fresh, false);
});

test("CLI open applies its deadline to profile validation before attempting navigation", async t => {
  let navigations = 0;
  let probes = 0;
  const { origin, invoke, root } = await fixture(t, (request, response) => {
    if (request.url === "/probe") probes++;
    if (request.url === "/target") {
      navigations++;
      ready(response);
    }
  });
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ probe: { url: origin + "/probe" }, timeoutMs: 8000 }));
  assert.equal((await invoke("profile-configure", "fixture", config)).exit, 0);
  const started = performance.now();
  const result = await invoke("open", origin + "/target", "--profile", "fixture", "--timeout", "2500");
  const elapsed = performance.now() - started;
  assert.equal(result.exit, 2, JSON.stringify(result));
  assert.equal(JSON.parse(result.stderr).code, "session_start_timeout");
  assert.ok(elapsed < 6500, "CLI returned after " + elapsed + " ms");
  assert.equal(probes, 1);
  assert.equal(navigations, 0);
});

test("a navigation boundary reports incomplete work and the CLI exits nonzero", async t => {
  const { root, origin, invoke } = await fixture(t, (request, response) => ready(response));
  const opened = await invoke("open", origin);
  assert.equal(opened.exit, 0, JSON.stringify(opened));
  const { session } = JSON.parse(opened.stdout);
  try {
    const actions = join(root, "actions.json");
    await writeFile(actions, JSON.stringify({
      steps: [{ op: "goto", url: origin + "/next" }, { op: "goto", url: origin + "/unexpected" }],
      checks: [{ kind: "url", equals: origin + "/unexpected" }],
    }));
    const attempt = await invoke("act", "--session", session, "--file", actions);
    assert.equal(attempt.exit, 1, JSON.stringify(attempt));
    assert.deepEqual(JSON.parse(attempt.stdout), {
      action: "blocked", verification: "unverified", code: "navigation_boundary",
      executed: 1, skipped: 1, checks: [{ index: 0, status: "skipped" }],
    });
    const observed = await invoke("observe", "--session", session);
    assert.equal(JSON.parse(observed.stdout).url, origin + "/next");
  } finally { await invoke("close", "--session", session); }
});

test("URL checks use canonical URLs and still distinguish a different query", async t => {
  const { root, origin, invoke } = await fixture(t, (request, response) => ready(response));
  const opened = await invoke("open", origin);
  assert.equal(opened.exit, 0, JSON.stringify(opened));
  const { session } = JSON.parse(opened.stdout);
  try {
    const actions = join(root, "actions.json");
    await writeFile(actions, JSON.stringify({
      steps: [{ op: "goto", url: origin }],
      checks: [origin, origin + "/", origin + "/?page=2"].map(equals => ({ kind: "url", equals })),
    }));
    const attempt = await invoke("act", "--session", session, "--file", actions);
    assert.equal(attempt.exit, 1);
    assert.deepEqual(JSON.parse(attempt.stdout).checks.map(check => check.status), ["pass", "pass", "fail"]);
  } finally { await invoke("close", "--session", session); }
});

test("live status reports offline throttle and its reset", async t => {
  const { root, origin, invoke } = await fixture(t, (request, response) => ready(response));
  const opened = await invoke("open", origin);
  assert.equal(opened.exit, 0, JSON.stringify(opened));
  const { session, environment } = JSON.parse(opened.stdout);
  assert.equal(environment.offline, false);
  try {
    const options = join(root, "throttle.json");
    for (const [throttle, offline] of [[{ offline: true }, true], [{ reset: true }, false]]) {
      await writeFile(options, JSON.stringify(throttle));
      const applied = await invoke("throttle", "--session", session, "--file", options);
      assert.equal(applied.exit, 0, JSON.stringify(applied));
      const status = await invoke("status", "--session", session);
      assert.equal(JSON.parse(status.stdout).environment.offline, offline);
    }
  } finally { await invoke("close", "--session", session); }
});
