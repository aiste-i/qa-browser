import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { serveDashboard } from "../dist/dashboard.js";

const sessionId = "f844b43d-f5f2-4c18-a956-eecdd05cfba1";
const secondSessionId = "f844b43d-f5f2-4c18-a956-eecdd05cfba2";
const runId = "9db32030-3f9f-420f-ade9-3fa09f67d5ab";
const evidenceId = "2ebd6b5c-8185-4323-8e44-dc84619de07f";

function sources() {
  const operations = [];
  const opened = [];
  let viewport = { width: 1280, height: 720 };
  const environment = () => ({ id: "desktop", engine: "chromium", configuredViewport: viewport });
  const evidence = async (_id, cursor) => ({
    events: cursor ? [] : [
      { sequence: 1, source: "network", method: "POST", path: "/save", status: 201, step: 0 },
      { sequence: 2, source: "dataLayer", fields: { event: "saved", password: "test-secret" }, step: 1 },
    ],
    cursor: 2, truncated: false, coverage: { network: "observed", dataLayer: "partial" },
  });
  return {
    operations,
    opened,
    sessions: async () => [{ id: sessionId, status: "active", environment: environment(), credentials: "test-secret" },
      { id: secondSessionId, status: "ready", environment: { id: "phone", engine: "webkit", configuredViewport: { width: 390, height: 844 } } }],
    runs: async () => [{ runId, results: [{
      id: "editor", environmentId: "desktop", action: "completed", verification: "failed",
      elapsedMs: 65, evidenceId, checks: [{ index: 0, status: "fail" }], output: { token: "test-secret" },
    }] }],
    profiles: async () => [{ name: "staging", status: "valid", password: "test-secret" }],
    scripts: async () => [{ id: "verify-editor", approved: true }],
    open: async payload => {
      opened.push(payload);
      return { session: sessionId, environment: environment() };
    },
    evidence,
    session: async (id, operation, payload) => {
      operations.push({ id, operation, payload });
      if (operation === "resize") viewport = payload;
      if (operation === "timeline") return evidence(id, payload.cursor);
      if (operation === "inspect") return {
        title: "QA fixture", url: "https://example.test/editor?token=test-secret",
        snapshot: "heading Editor\nbutton Save", truncated: false,
      };
      if (operation === "console") return { available: true, messages: [{ level: "log", text: "Fixture ready" }] };
      if (operation === "storage") return { available: true, originCount: 1, cookieCount: 2 };
      if (operation === "preview") return { mime: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aezkAAAAASUVORK5CYII=" };
      return environment();
    },
  };
}

test("dashboard validates its browser boundary and emits selected data only", async () => {
  const source = sources();
  const dashboard = await serveDashboard({}, source);
  try {
    const url = new URL(dashboard.url);
    const authorization = "Bearer " + new URLSearchParams(url.hash.slice(1)).get("token");
    const route = path => new URL(path, url);
    const publicPage = await fetch(route("/"));
    assert.match(publicPage.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.doesNotMatch(await publicPage.text(), /test-secret/);
    assert.equal((await fetch(route("/api/state"))).status, 401);
    assert.equal((await fetch(route("/api/events"))).status, 401);
    assert.equal((await fetch(route("/api/state"), { headers: { authorization, origin: "https://other.example" } })).status, 403);
    const response = await fetch(route("/api/state"), { headers: { authorization } });
    const state = await response.text();
    assert.doesNotMatch(state, /test-secret/);
    assert.equal(JSON.parse(state).sessions[0].environment.configuredViewport.width, 1280);
    const stream = await fetch(route("/api/events"), { headers: { authorization }, signal: AbortSignal.timeout(6000) });
    assert.match(stream.headers.get("content-type"), /text\/event-stream/);
    const reader = stream.body.getReader();
    try {
      const event = new TextDecoder().decode((await reader.read()).value);
      assert.match(event, /id: \d+\ndata:/);
      assert.doesNotMatch(event, /test-secret/);
    } finally { await reader.cancel(); }
    assert.equal((await fetch(route("/api/session/" + sessionId + "/resize"), { headers: { authorization } })).status, 405);
    assert.equal((await fetch(route("/api/session/" + sessionId + "/act"), {
      headers: { authorization, "content-type": "application/json" }, method: "POST", body: "{}",
    })).status, 404);
    assert.equal(source.operations.length, 0);
    const snapshot = await fetch(route("/api/session/" + sessionId + "/inspect"), { headers: { authorization } });
    assert.doesNotMatch(await snapshot.text(), /test-secret/);
    const timeline = await fetch(route("/api/evidence/" + evidenceId), { headers: { authorization } });
    assert.doesNotMatch(await timeline.text(), /test-secret/);
    const open = payload => fetch(route("/api/session"), {
      headers: { authorization, "content-type": "application/json" }, method: "POST", body: JSON.stringify(payload),
    });
    assert.equal((await open({ confirmed: false, options: { url: "https://example.test/" } })).status, 400);
    assert.equal((await open({ confirmed: true, options: { url: "https://example.test/", connection: { mode: "attached" } } })).status, 400);
    assert.equal(source.opened.length, 0);
  } finally { await dashboard.close(); }
});

test("dashboard renders an environment comparison and controls a live session on a narrow browser", async () => {
  const source = sources();
  const dashboard = await serveDashboard({}, source);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(dashboard.url);
    await page.getByText("Connected", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).hash, "");
    await page.getByRole("link", { name: "Results needing attention 1" }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole("button", { name: "Inspect editor in desktop" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("row", { name: "Check 1 fail" }).waitFor();
    await page.getByRole("button", { name: "Network", exact: true }).click();
    await page.getByRole("row", { name: "POST /save 1 201" }).waitFor();
    await page.getByRole("button", { name: "Data layer", exact: true }).click();
    await page.getByRole("row").filter({ hasText: "saved" }).waitFor();
    assert.doesNotMatch(await page.getByRole("main").innerText(), /test-secret/);
    await page.getByRole("button", { name: "Inspect session f844b43d" }).first().click();
    await page.getByRole("heading", { name: "QA fixture" }).waitFor();
    await page.getByLabel("Width", { exact: true }).fill("390");
    await page.getByLabel("Height", { exact: true }).fill("844");
    await page.getByRole("button", { name: "Resize viewport" }).click();
    await page.getByText("chromium · 390 × 844", { exact: true }).first().waitFor();
    assert.deepEqual(source.operations.find(item => item.operation === "resize"), {
      id: sessionId, operation: "resize", payload: { width: 390, height: 844 },
    });
    await page.getByRole("button", { name: "Console", exact: true }).click();
    await page.getByRole("row", { name: "log Fixture ready" }).waitFor();
    await page.getByRole("button", { name: "Storage", exact: true }).click();
    await page.getByRole("row", { name: "Cookies 2" }).waitFor();
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await page.getByRole("button", { name: "Load preview", exact: true }).waitFor();
    assert.ok(!source.operations.some(item => item.operation === "preview"));
    await page.getByRole("button", { name: "Load preview", exact: true }).click();
    await page.getByRole("img", { name: "Current browser tab" }).waitFor();
    assert.deepEqual(source.operations.find(item => item.operation === "preview"), {
      id: sessionId, operation: "preview", payload: { confirmPageContent: true },
    });
    await page.getByText("Open a session", { exact: true }).click();
    await page.getByLabel("Page URL", { exact: true }).fill("https://example.test/editor");
    await page.getByLabel("Profile", { exact: true }).selectOption("staging");
    await page.getByLabel("Browser", { exact: true }).selectOption("webkit");
    await page.getByLabel("Device preset", { exact: true }).fill("iPhone 13");
    await page.getByLabel("Viewport width", { exact: true }).fill("390");
    await page.getByLabel("Viewport height", { exact: true }).fill("844");
    await page.getByLabel("Touch input", { exact: true }).selectOption("yes");
    await page.getByLabel("Locale", { exact: true }).fill("en-GB");
    await page.getByLabel("Open this URL in a new isolated browser session").check();
    await page.getByRole("button", { name: "Open session", exact: true }).click();
    await page.getByText("Session f844b43d is ready.", { exact: true }).waitFor();
    assert.deepEqual(source.opened, [{
      url: "https://example.test/editor", profile: "staging", connection: { mode: "isolated" },
      environment: { id: "default", engine: "webkit", device: "iPhone 13", locale: "en-GB", hasTouch: true,
        viewport: { width: 390, height: 844 } },
    }]);
    await page.getByRole("button", { name: "Compare views", exact: true }).click();
    await page.getByRole("button", { name: "Load previews", exact: true }).click();
    await page.getByRole("img", { name: "First session viewport" }).waitFor();
    await page.getByRole("img", { name: "Second session viewport" }).waitFor();
    assert.ok(source.operations.some(item => item.operation === "preview" && item.id === secondSessionId));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await dashboard.close();
  }
});
