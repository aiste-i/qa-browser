import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

const root = await mkdtemp(join(tmpdir(), "qa-capture-test-"));
process.env.QA_BROWSER_HOME = join(root, "store");
const { run, readEvidence } = await import("../dist/index.js");
let origin;
const server = createServer((request, response) => {
  if (request.url !== "/") {
    response.writeHead(200).end("ok");
    return;
  }
  response.writeHead(200, { "content-type": "text/html" }).end(`
    <button>Collect</button>
    <button>Replace layer</button>
    <script>
      window.dataLayer = [];
      document.querySelectorAll("button")[0].onclick = () => {
        dataLayer.push({ event: "saved", detail: "a".repeat(513) });
        dataLayer.push({ event: "x".repeat(513) });
        fetch("/token/fixture-value?session=discarded");
        fetch("/other");
      };
      document.querySelectorAll("button")[1].onclick = () => {
        Object.defineProperty(window, "dataLayer", { value: [] });
      };
    </script>`);
});
before(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});

const path = "/token/fixture-value";
const window = { fromStep: 1, durationMs: 350 };
const work = (name = "Collect") => ({ steps: [
  { op: "goto", url: origin },
  { op: "click", target: { role: "button", name } },
] });

test("filtered capture and omitted data layer fields report unknown where needed", async () => {
  const [result] = await run([{
    id: "capture-scope",
    work: work(),
    capture: {
      network: { origins: [origin], paths: [path] },
      dataLayer: { fields: ["event", "detail"] },
    },
    checks: [
      { kind: "count", match: { source: "network", origin }, window, equals: 1 },
      { kind: "count", match: { source: "network", origin, path }, window, equals: 1 },
      { kind: "field", match: { source: "dataLayer", event: "saved" }, window, field: "detail", equals: "a".repeat(513) },
      { kind: "count", match: { source: "dataLayer", event: "missing" }, window, equals: 0 },
      { kind: "count", match: { source: "dataLayer" }, window, equals: 2 },
    ],
  }]);
  assert.deepEqual(result.checks.map(check => check.status), ["unknown", "pass", "unknown", "unknown", "pass"]);
  const first = await readEvidence(result.evidenceId, 0, 1);
  assert.equal(first.truncated, true);
  assert.equal(first.captureTruncated, false);
  const later = await readEvidence(result.evidenceId, first.cursor);
  assert.equal(later.truncated, false);
  const network = later.events.find(event => event.source === "network");
  assert.equal(network.origin, origin);
  assert.equal(network.path, "/[redacted]");
  assert.doesNotMatch(JSON.stringify(later), /fixture-value|discarded/);
});

test("data layer probe loss appears in verification and persisted coverage", async () => {
  const [result] = await run([{
    id: "capture-probe",
    work: work("Replace layer"),
    capture: { dataLayer: { origins: [origin] } },
    checks: [{ kind: "count", match: { source: "dataLayer" }, window, equals: 0 }],
  }]);
  assert.equal(result.checks[0].status, "unknown");
  const timeline = await readEvidence(result.evidenceId);
  assert.equal(timeline.coverage.dataLayer, "partial");
  assert.equal(timeline.captureTruncated, false);
});

test("capacity loss remains visible on the final evidence page and batch result", async () => {
  const [dataLayer, network] = await run([{
    id: "capture-capacity",
    work: work(),
    capture: { dataLayer: { origins: [origin] }, maxEvents: 1 },
    checks: [{ kind: "count", match: { source: "dataLayer" }, window, equals: 1 }],
  }, {
    id: "network-capacity",
    work: work(),
    capture: { network: { origins: [origin], paths: [path, "/other"] }, maxEvents: 1 },
    checks: [{ kind: "count", match: { source: "network", path }, window, equals: 1 }],
  }]);
  for (const [result, source] of [[dataLayer, "dataLayer"], [network, "network"]]) {
    assert.equal(result.truncated, false);
    assert.equal(result.captureTruncated, true);
    const timeline = await readEvidence(result.evidenceId, 0, 1);
    assert.equal(timeline.events.length, 1);
    assert.equal(timeline.truncated, false);
    assert.equal(timeline.captureTruncated, true);
    assert.equal(timeline.coverage[source], "partial");
  }
});
