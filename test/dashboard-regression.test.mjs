import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { serveDashboard } from "../dist/dashboard.js";
import { inspectResponsive } from "../dist/diagnostics.js";

const id = "f844b43d-f5f2-4c18-a956-eecdd05cfba1";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aezkAAAAASUVORK5CYII=";

test("the live inspector refreshes checks and requires fresh confirmation after viewport changes", async t => {
  let viewport = { width: 1280, height: 720 };
  let effectiveViewport = viewport;
  let lastExecution;
  let previewRequests = 0;
  let pausePreview;
  const environment = () => ({ engine: "chromium", configuredViewport: viewport });
  const dashboard = await serveDashboard({}, {
    sessions: async () => [{ id, environment: environment(), lastExecution }],
    runs: async () => [], profiles: async () => [], scripts: async () => [],
    evidence: async () => ({}),
    session: async (_id, operation, payload) => {
      if (operation === "inspect") return { title: "Fixture", snapshot: "heading Fixture" };
      if (operation === "resize") viewport = effectiveViewport = payload;
      if (operation === "preview") {
        previewRequests++;
        await pausePreview?.();
        return { mime: "image/png", data: png };
      }
      if (operation === "timeline") return payload.cursor === 0
        ? { events: [{ source: "network", path: "/first" }], cursor: 1, truncated: true, captureTruncated: true }
        : { events: [{ source: "network", path: "/last" }], cursor: 2, truncated: false, captureTruncated: true };
      return operation === "environment" ? { ...environment(), configuredViewport: effectiveViewport } : environment();
    },
  });
  t.after(() => dashboard.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(dashboard.url);
  const button = name => page.getByRole("button", { name, exact: true });
  const image = page.getByRole("img", { name: "Current browser tab" });
  await button("Inspect session " + id.slice(0, 8)).click();
  await button("Checks").click();
  await page.getByText("No checks in the selected execution.").waitFor();
  lastExecution = { action: "completed", verification: "verified", checks: [{ index: 0, status: "pass" }] };
  await page.locator("#refresh").click();
  await page.getByRole("row", { name: "Check 1 pass" }).waitFor();

  await button("Preview").click();
  await button("Load preview").click();
  await image.waitFor();
  await button("Snapshot").click();
  await page.getByLabel("Width", { exact: true }).fill("390");
  await page.getByLabel("Height", { exact: true }).fill("844");
  await button("Resize viewport").click();
  await page.getByText("Viewport resized. Refresh the snapshot to see the new layout.").waitFor();
  await button("Preview").click();
  await button("Load preview").waitFor();
  assert.equal(await image.count(), 0);
  assert.equal(previewRequests, 1);

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  pausePreview = () => {
    started.resolve();
    return release.promise;
  };
  try {
    await button("Load preview").click();
    await started.promise;
    viewport = effectiveViewport = { width: 500, height: 900 };
    await page.locator("#refresh").click();
    await button("Load preview").waitFor();
    const finished = page.waitForResponse(response => response.url().endsWith("/preview"));
    release.resolve();
    await (await finished).finished();
    await button("Load preview").waitFor();
    assert.equal(await image.count(), 0);
    assert.equal(previewRequests, 2);
  } finally { release.resolve(); }
  pausePreview = undefined;
  await button("Load preview").click();
  await image.waitFor();
  assert.equal(previewRequests, 3);

  await button("Checks").click();
  await button("Preview").click();
  await image.waitFor();
  assert.equal(previewRequests, 3);
  await button("Checks").click();
  effectiveViewport = { width: 600, height: 900 };
  await button("Preview").click();
  await button("Load preview").waitFor();
  assert.equal(await image.count(), 0);
  assert.equal(previewRequests, 3);

  await button("Timeline").click();
  const notice = page.getByText("Capture limit reached. Some events were not recorded.");
  await notice.waitFor();
  await button("Load more events").click();
  await page.getByText("Request /last", { exact: true }).waitFor();
  await notice.waitFor();
  assert.equal(await button("Load more events").count(), 0);
});

test("responsive control comparisons exclude controls hidden by ancestor opacity", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><style>
    .mobile { display: none }
    @media (max-width: 500px) {
      .desktop { opacity: 0; pointer-events: none }
      .mobile { display: block }
    }
    .faint { opacity: .01 }
  </style>
  <div class="desktop"><button>Desktop menu</button></div>
  <div class="desktop" id="shadow"></div>
  <div class="mobile"><button>Mobile menu</button></div>
  <div class="faint"><button>Faint control</button></div>`);
  await page.locator("#shadow").evaluate(host => {
    host.attachShadow({ mode: "open" }).innerHTML = "<button>Shadow menu</button>";
  });
  const report = await inspectResponsive(page, { minWidth: 390, maxWidth: 800, widths: [390, 800], maxSamples: 2, settleMs: 0 });
  const names = sample => sample.controls.map(control => control.name).sort();
  assert.deepEqual(names(report.samples[0]), ["Faint control", "Mobile menu"]);
  assert.deepEqual(names(report.samples[1]), ["Desktop menu", "Faint control", "Shadow menu"]);
});
