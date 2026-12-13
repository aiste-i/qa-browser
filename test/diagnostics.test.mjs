import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, test } from "node:test";
import { chromium, webkit } from "playwright";
import {
  captureScreenshot, diagnosticCapabilities, inspectResponsive,
  setThrottle, startRecording, stopRecording,
} from "../dist/diagnostics.js";

let browser;
let directory;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "qa-diagnostics-"));
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  if (directory) await rm(directory, { force: true, recursive: true });
});

test("responsive sweep finds CSS breakpoints, compares observations and restores the tab", async () => {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  try {
    await page.setContent(`<style>
      * { box-sizing: border-box }
      body { margin: 0 }
      .compact, .occluder, .desktop-plus { display: none }
      .carousel { max-width: 100%; overflow-x: auto }
      .carousel div { width: 1300px }
      .container { container-type: inline-size }
      @container (width > 650px) { .container p { color: green } }
      @media (max-width: 480px) {
        .wide { display: none }
        .compact, .occluder { display: block }
        .content { width: 550px }
        .label { width: 50px; white-space: nowrap; overflow: hidden }
        .covered { position: absolute; left: 10px; top: 140px }
        .occluder { position: absolute; left: 0; top: 130px; width: 150px; height: 60px }
      }
      @media (width >= 800px) { .desktop-plus { display: inline-block } }
      @media (min-width: calc(60em + 1px)) { .content { background: white } }
    </style>
    <main>
      <div class="content">
        <button class="wide">Desktop actions</button><button class="compact">Mobile menu</button>
        <button class="desktop-plus">Extra action</button>
        <p class="label">Potentially clipped label</p>
        <button class="covered">Covered action</button><div class="occluder"></div>
      </div>
      <div class="carousel"><div>Intentional carousel</div></div>
      <div class="container"><p>Container content</p></div>
    </main>`);
    const report = await inspectResponsive(page, {
      widths: [460, 1100], maxSamples: 16, settleMs: 0,
      evidence: { directory, confirmPageContent: true, maxImages: 1 },
    });
    assert.deepEqual(report.coverage.breakpoints, [480, 800]);
    assert.ok(report.coverage.containerQueries > 0);
    assert.ok(report.coverage.containerCandidates.length > 0);
    assert.ok(report.coverage.unsupportedWidthConditions > 0);
    assert.equal(report.coverage.usedFallbackSweep, true);
    assert.ok(report.samples.find(sample => sample.width === 479));
    const narrow = report.samples.find(sample => sample.width === 480);
    assert.ok(narrow.issues.some(issue => issue.kind === "overflow" && issue.amount >= 70));
    assert.ok(narrow.issues.some(issue => issue.kind === "clipping" && issue.name === "Potentially clipped label"));
    assert.ok(narrow.issues.some(issue => issue.kind === "obstructed" && issue.name === "Covered action"));
    const wide = report.samples.find(sample => sample.width === 481);
    assert.ok(wide.issues.every(issue => issue.kind !== "overflow"));
    assert.ok(wide.controls.some(control => control.name === "Desktop actions"));
    const added = report.comparisons.find(comparison => comparison.from === 480 && comparison.to === 481);
    assert.ok(added.controlsRemoved.some(control => control.name === "Mobile menu"));
    assert.ok(added.controlsAdded.some(control => control.name === "Desktop actions"));
    assert.equal(report.evidence.failed, 0);
    assert.equal(report.evidence.crops.length, 1);
    const crop = report.evidence.crops[0];
    assert.equal((await readFile(crop.path)).length, crop.bytes);
    assert.ok(report.samples.find(sample => sample.width === crop.width).issues[crop.issue].region);
    assert.deepEqual(page.viewportSize(), { width: 900, height: 600 });
    assert.equal(await page.locator(".desktop-plus").isVisible(), true);
  } finally { await page.close(); }
});

test("screenshot requires confirmation, masks an actual region and protects existing files", async () => {
  const page = await browser.newPage({ viewport: { width: 300, height: 200 }, deviceScaleFactor: 1 });
  try {
    await page.setContent('<style>body{margin:0} input{position:absolute;left:8px;top:8px;width:150px;height:40px;background:lime}</style><input value="private value">');
    const path = join(directory, "masked.png");
    await assert.rejects(() => captureScreenshot(page, { path }));
    const result = await captureScreenshot(page, {
      path, confirmPageContent: true, region: { x: 0, y: 0, width: 160, height: 100 },
    });
    const png = await readFile(path);
    assert.equal(result.bytes, png.length);
    assert.equal(png.readUInt32BE(16), 160);
    assert.equal(png.readUInt32BE(20), 100);
    const pixel = await page.evaluate(async data => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      return [...context.getImageData(25, 30, 1, 1).data];
    }, png.toString("base64"));
    assert.deepEqual(pixel, [24, 24, 27, 255]);
    await assert.rejects(() => captureScreenshot(page, { path, confirmPageContent: true }),
      { code: "evidence_file_exists" });
    assert.deepEqual(await readFile(path), png);
  } finally { await page.close(); }
});

test("Chromium MP4 and WebM recordings produce playable-format files and stop idempotently", async () => {
  const page = await browser.newPage({ viewport: { width: 320, height: 240 } });
  try {
    await page.setContent('<p>Before</p><style>body { background: white }</style>');
    assert.deepEqual((await diagnosticCapabilities(page)).recording, ["webm", "mp4"]);
    for (const [format, signature] of [["mp4", "66747970"], ["webm", "1a45dfa3"]]) {
      const path = join(directory, "motion." + format);
      await assert.rejects(() => startRecording(page, { path }));
      await startRecording(page, { path, confirmPageContent: true });
      await assert.rejects(() => startRecording(page, { path, confirmPageContent: true }),
        { code: "recording_already_active" });
      for (let frame = 0; frame < 5; frame++) {
        await page.locator("p").evaluate((paragraph, frame) => { paragraph.textContent = "Frame " + frame; }, frame);
        await delay(80);
      }
      const result = await stopRecording(page);
      const data = await readFile(path);
      const offset = format === "mp4" ? 4 : 0;
      assert.equal(data.subarray(offset, offset + 4).toString("hex"), signature);
      assert.equal(result.bytes, data.length);
      const decoded = await page.evaluate(({ format, payload }) => new Promise((resolve, reject) => {
        const video = document.createElement("video");
        const deadline = setTimeout(() => reject(new Error("Timed out reading recorded video")), 2500);
        video.addEventListener("loadedmetadata", () => {
          clearTimeout(deadline);
          resolve({ width: video.videoWidth, height: video.videoHeight });
        }, { once: true });
        video.addEventListener("error", () => {
          clearTimeout(deadline);
          reject(new Error("The browser could not decode the recording"));
        }, { once: true });
        video.src = "data:video/" + format + ";base64," + payload;
      }), { format, payload: data.toString("base64") });
      assert.deepEqual(decoded, { width: 320, height: 240 });
      assert.deepEqual(await stopRecording(page), { recording: false });
    }
  } finally { await page.close(); }
});

test("Chromium throttle changes page request behavior, resets and keeps a sibling online", async () => {
  const server = createServer((request, response) => {
    response.setHeader("cache-control", "no-store");
    response.end(request.url);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const sibling = await context.newPage();
    await Promise.all([page.goto(url), sibling.goto(url)]);
    const fetch = page => page.evaluate(() => window.fetch("/network-test")
      .then(response => response.text()).catch(() => "offline"));
    await assert.rejects(() => setThrottle(page, { downloadKbps: -12 }));
    const result = await setThrottle(page, { offline: true, cpuRate: 3 });
    assert.equal(result.applied.cpuRate, 3);
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    assert.equal(await fetch(page), "offline");
    assert.equal(await fetch(sibling), "/network-test");
    await setThrottle(page, { reset: true });
    assert.equal(await page.evaluate(() => navigator.onLine), true);
    assert.equal(await fetch(page), "/network-test");
    const disconnected = await browser.newContext({ offline: true });
    try {
      const offlinePage = await disconnected.newPage();
      await setThrottle(offlinePage, { cpuRate: 2 });
      assert.equal(await offlinePage.evaluate(() => navigator.onLine), false);
      await setThrottle(offlinePage, { reset: true });
      assert.equal(await offlinePage.evaluate(() => navigator.onLine), false);
    } finally { await disconnected.close(); }
  } finally {
    await context.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test("WebKit advertises its video capability and declines Chromium-only diagnostics", async () => {
  const browser = await webkit.launch();
  try {
    const page = await browser.newPage();
    const capabilities = await diagnosticCapabilities(page);
    assert.deepEqual(capabilities.recording, ["webm"]);
    assert.equal(capabilities.networkThrottle, false);
    assert.equal(capabilities.cpuThrottle, false);
    await assert.rejects(() => setThrottle(page, { latencyMs: 100 }), { code: "throttle_requires_chromium" });
    await assert.rejects(() => startRecording(page, {
      path: join(directory, "unsupported.mp4"), confirmPageContent: true,
    }), { code: "mp4_requires_chromium" });
  } finally { await browser.close(); }
});
