import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);

test("profile renewal is single-flight, resumable after a probe outage, and never replays an interruption", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-profile-test-"));
  const workspace = join(root, "workspace");
  const scripts = join(workspace, ".browser", "scripts");
  let renewals = 0;
  let probes = 0;
  let outage = false;
  let outageAfterRenewal = false;
  let holdRenewal;
  let heldResponse;
  const token = "synthetic-profile-cookie-value";
  const server = createServer((request, response) => {
    if (request.url === "/renew" && request.method === "POST") {
      renewals++;
      if (holdRenewal) {
        heldResponse = response;
        holdRenewal();
        return;
      }
      response.writeHead(200, {
        "set-cookie": "qa_session=" + token + "; Path=/; HttpOnly; SameSite=Lax",
        "content-type": "application/json",
      }).end("{}");
      if (outageAfterRenewal) outage = true;
      return;
    }
    if (request.url === "/probe") {
      probes++;
      if (outage) { response.writeHead(503).end("maintenance"); return; }
      if (request.headers.cookie?.includes("qa_session=" + token))
        response.writeHead(200, { "content-type": "text/html" }).end('<h1 id="ready">Ready</h1>');
      else response.writeHead(401).end("sign in");
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const oldDataDir = process.env.QA_BROWSER_HOME;
  process.env.QA_BROWSER_HOME = join(root, "data");
  try {
    const { configureProfile, profileStatus, listProfiles, readProfile } = await import("../dist/profile.js");
    const { scriptDigest, approveScript } = await import("../dist/script-catalog.js");
    await mkdir(scripts, { recursive: true });
    const file = join(scripts, "renew.json");
    await writeFile(join(scripts, "renew.mjs"), `export async function run({ page, input }) {
      const response = await page.context().request.post(input.endpoint);
      if (!response.ok()) throw new Error("fixture renewal failed");
      return null;
    }`);
    const manifest = { id: "fixture.renew", description: "Renew the fixture test account", runnerVersion: "0.1.0",
      entry: "renew.mjs", origins: [origin], effects: "write", digest: "0".repeat(64) };
    await writeFile(file, JSON.stringify(manifest));
    manifest.digest = (await scriptDigest(manifest.id, workspace)).digest;
    await writeFile(file, JSON.stringify(manifest));
    await approveScript(manifest.id, manifest.digest, workspace);
    const policy = {
      probe: { url: origin + "/probe", readySelector: "#ready" },
      renewal: { script: manifest.id, input: { endpoint: origin + "/renew" } },
      timeoutMs: 20_000, validForMs: 120_000,
    };
    await configureProfile("test-account", policy, workspace);
    const moduleUrl = new URL("../dist/profile.js", import.meta.url).href;
    const command = `
      import { readProfile } from ${JSON.stringify(moduleUrl)};
      const checks = await Promise.all(Array.from({ length: 3 }, () => readProfile("test-account")));
      process.stdout.write(JSON.stringify(checks.map(state => state.cookies.some(cookie => cookie.name === "qa_session"))));
    `;
    const invoke = () => exec(process.execPath, ["--input-type=module", "-e", command],
      { cwd: fileURLToPath(new URL("../", import.meta.url)), timeout: 25_000, env: process.env });
    const results = await Promise.all([invoke(), invoke()]);
    for (const result of results) assert.deepEqual(JSON.parse(result.stdout), [true, true, true]);
    assert.equal(renewals, 1);
    assert.equal(probes, 2);
    assert.equal((await profileStatus("test-account")).status, "ready");
    assert.doesNotMatch(JSON.stringify(await listProfiles()), new RegExp(token));

    outage = true;
    await assert.rejects(readProfile("test-account", { force: true }), { message: "profile_probe_unavailable" });
    assert.equal(renewals, 1);
    assert.equal((await profileStatus("test-account")).status, "unavailable");
    outage = false;
    await readProfile("test-account", { force: true });
    assert.equal(renewals, 1);
    assert.equal((await profileStatus("test-account")).status, "ready");

    await configureProfile("test-account.config", { probe: { url: origin + "/probe" } });
    await assert.rejects(readProfile("test-account.config", { force: true }), { message: "profile_sign_in_required" });
    assert.deepEqual((await listProfiles()).map(item => item.profile), ["test-account", "test-account.config"]);

    await configureProfile("probe-outage", policy, workspace);
    outageAfterRenewal = true;
    await assert.rejects(readProfile("probe-outage"), { message: "profile_probe_unavailable" });
    assert.equal(renewals, 2);
    outage = false;
    outageAfterRenewal = false;
    await readProfile("probe-outage", { force: true });
    assert.equal(renewals, 2);
    assert.equal((await profileStatus("probe-outage")).status, "ready");

    await configureProfile("interrupted", policy, workspace);
    const receiving = new Promise(resolve => { holdRenewal = resolve; });
    const abort = new AbortController();
    const blocked = assert.rejects(readProfile("interrupted", { signal: abort.signal }),
      { message: "fixture interruption" });
    await receiving;
    abort.abort(new Error("fixture interruption"));
    heldResponse.writeHead(503).end();
    await blocked;
    await assert.rejects(readProfile("interrupted", { force: true }), { message: "profile_renewal_interrupted" });
    assert.equal(renewals, 3);
  } finally {
    if (oldDataDir === undefined) delete process.env.QA_BROWSER_HOME;
    else process.env.QA_BROWSER_HOME = oldDataDir;
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
