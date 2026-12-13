import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CDPSession, Page } from "playwright";
import { z } from "zod";
import { RunnerError, size } from "./contract.js";
import { Evidence } from "./evidence.js";

const width = size.shape.width;
const file = z.string().min(1).max(1024);
const masks = z.array(z.string().min(1).max(512)).max(20).default([]);
const confirmedContent = z.literal(true);
const responsiveOptions = z.strictObject({
  widths: z.array(width).min(1).max(24).optional(),
  minWidth: width.default(320),
  maxWidth: width.default(1440),
  height: size.shape.height.optional(),
  maxSamples: z.number().int().min(1).max(24).default(16),
  settleMs: z.number().int().min(0).max(1000).default(40),
  evidence: z.strictObject({
    directory: file, confirmPageContent: confirmedContent, masks,
    maxImages: z.number().int().min(1).max(8).default(3),
  }).optional(),
}).refine(value => value.minWidth <= value.maxWidth &&
  new Set(value.widths ?? []).size <= value.maxSamples);

type Geometry = { x: number; y: number; width: number; height: number };
type Subject = { role: string; name: string };
type Control = Subject & { count: number };
type Issue =
  | { kind: "overflow"; amount: number }
  | (Subject & { kind: "clipping" | "obstructed"; region: Geometry });
type Sample = {
  width: number;
  actualWidth: number;
  height: number;
  issues: Issue[];
  controls: Control[];
  coverage: { elements: number; truncated: boolean; childFrames: number };
};

async function mediaCoverage(page: Page) {
  return page.evaluate(() => {
    const stack: (CSSStyleSheet | CSSGroupingRule)[] = [];
    const seen = new Set<CSSStyleSheet | CSSGroupingRule>();
    const queries = new Set<string>();
    const containers = new Set<Element>();
    const roots: (Document | ShadowRoot)[] = [document];
    let inaccessible = 0;
    let containerQueries = 0;
    let truncated = false;
    let visited = 0;

    function inspectNodes(root: Document | ShadowRoot) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (++visited > 3000) { truncated = true; break; }
        const element = node as Element;
        if (element.shadowRoot) roots.push(element.shadowRoot);
        const style = getComputedStyle(element);
        if (style.containerType.split(" ").some(type => type === "inline-size" || type === "size") &&
            containers.size < 12) containers.add(element);
      }
    }

    for (const root of roots) {
      if (root instanceof Document) stack.push(...Array.from(root.styleSheets).slice(0, 1000));
      else {
        const styles = root.querySelectorAll<HTMLStyleElement | HTMLLinkElement>("style,link[rel=stylesheet]");
        for (const style of Array.from(styles).slice(0, 1000)) if (style.sheet) stack.push(style.sheet);
      }
      stack.push(...root.adoptedStyleSheets.slice(0, 1000));
      if (!truncated) inspectNodes(root);
    }

    for (const item of stack) {
      if (seen.has(item)) continue;
      seen.add(item);
      try {
        if (item instanceof CSSStyleSheet && item.media.mediaText) queries.add(item.media.mediaText);
        for (const rule of item.cssRules) {
          if (++visited > 9000) { truncated = true; break; }
          if (rule instanceof CSSImportRule && rule.styleSheet) {
            if (rule.media.mediaText) queries.add(rule.media.mediaText);
            stack.push(rule.styleSheet);
          }
          if (rule instanceof CSSMediaRule) queries.add(rule.conditionText);
          if (typeof CSSContainerRule !== "undefined" && rule instanceof CSSContainerRule) containerQueries++;
          if (rule instanceof CSSGroupingRule) stack.push(rule);
        }
      } catch {
        inaccessible++;
      }
      if (visited > 9000) break;
    }

    return {
      queries: [...queries],
      inaccessible,
      containerQueries,
      containerCandidates: [...containers].map(element => ({
        tag: element.localName, width: Math.round(element.getBoundingClientRect().width),
      })),
      truncated,
    };
  });
}

function viewportBreakpoints(queries: string[]) {
  const found = new Set<number>();
  const widths = [
    /^(?:(?:min|max)-)?width\s*:\s*(\d+(?:\.\d+)?)px$/i,
    /^width\s*(?:<=|>=|=|<|>)\s*(\d+(?:\.\d+)?)px$/i,
    /^(\d+(?:\.\d+)?)px\s*(?:<=|>=|=|<|>)\s*width$/i,
    /^(\d+(?:\.\d+)?)px\s*(?:<=|>=|<|>)\s*width\s*(?:<=|>=|<|>)\s*(\d+(?:\.\d+)?)px$/i,
  ];
  let unsupported = 0;
  const widthFeature = /(?<![\w-])(?:(?:min-|max-)?width)\b/gi;
  for (const query of queries) {
    let parsedTerms = 0;
    for (const term of query.matchAll(/\(([^()]*)\)/g)) {
      const expression = term[1].trim();
      if (!/\bwidth\b/i.test(expression)) continue;
      const match = widths.map(pattern => pattern.exec(expression)).find(value => value);
      if (!match) continue;
      parsedTerms++;
      for (const value of match.slice(1)) found.add(Number(value));
    }
    unsupported += Math.max(0, [...query.matchAll(widthFeature)].length - parsedTerms);
  }
  return { widths: [...found].sort((a, b) => a - b), unsupported };
}

async function measure(page: Page, requestedWidth: number): Promise<Sample> {
  return page.evaluate(width => {
    const root = document.documentElement;
    const height = window.innerHeight;
    const actualWidth = root.clientWidth;
    const issues: Issue[] = [];
    const overflow = root.scrollWidth - actualWidth;
    if (overflow > 1) issues.push({ kind: "overflow", amount: overflow });

    const roots: (Document | ShadowRoot)[] = [document];
    const controls = new Map<string, Control>();
    const clipping = new Set(["clip", "hidden"]);
    const selector = "a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=true]," +
      "[role=button],[role=link],[role=checkbox],[role=radio],[role=menuitem],[role=tab],[role=switch],[role=combobox]";
    let elements = 0;
    let truncated = false;
    let checked = 0;

    const subject = (node: Element) => {
      const labelledBy = (node.getAttribute("aria-labelledby") ?? "").split(/\s+/).slice(0, 5)
        .map(id => document.getElementById(id)?.textContent?.slice(0, 160) ?? "").join(" ").trim();
      const labels = (node as HTMLInputElement).labels;
      const label = labels ? Array.from(labels).slice(0, 3).map(assigned => assigned.textContent?.slice(0, 160) ?? "").join(" ") : "";
      const name = node.getAttribute("aria-label") || labelledBy || label || node.textContent?.slice(0, 160) ||
        node.getAttribute("alt") || node.getAttribute("title") || "";
      const role = node.getAttribute("role")?.split(" ")[0] || ({ a: "link", input: "input" } as Record<string, string>)[node.localName] ||
        node.localName;
      return { role: role.slice(0, 40), name: name.replace(/\s+/g, " ").trim().slice(0, 120) };
    };
    const region = (rect: DOMRect) => ({
      x: Math.round(rect.left), y: Math.round(rect.top),
      width: Math.round(rect.width), height: Math.round(rect.height),
    });
    const composedWithin = (target: Element, element: Element): boolean => {
      let candidate: Element | null = target;
      while (candidate) {
        if (candidate === element) return true;
        const root = candidate.getRootNode();
        candidate = candidate.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      return false;
    };
    const hasTransparentAncestor = (node: Element) => {
      const parent = (element: Element) => {
        const tree = element.getRootNode();
        return element.assignedSlot ?? element.parentElement ?? (tree instanceof ShadowRoot ? tree.host : null);
      };
      for (let ancestor = parent(node); ancestor; ancestor = parent(ancestor)) {
        if (getComputedStyle(ancestor).opacity === "0") return true;
      }
      return false;
    };
    const hit = (x: number, y: number) => {
      let element = document.elementFromPoint(x, y);
      while (element?.shadowRoot) {
        const inner = element.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === element) break;
        element = inner;
      }
      return element;
    };
    const outsideScroller = (node: Element, x: number, y: number) => {
      for (let parent = node.parentElement; parent && parent !== root; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        const bounds = parent.getBoundingClientRect();
        if ((style.overflowX === "auto" || style.overflowX === "scroll") &&
            (x < bounds.left || x >= bounds.right)) return true;
        if ((style.overflowY === "auto" || style.overflowY === "scroll") &&
            (y < bounds.top || y >= bounds.bottom)) return true;
      }
      return false;
    };
    const record = (issue: Issue) => {
      if (issues.length < 60) issues.push(issue);
      else truncated = true;
    };

    for (const tree of roots) {
      const walker = document.createTreeWalker(tree, NodeFilter.SHOW_ELEMENT);
      for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        if (elements === 2500) { truncated = true; break; }
        elements++;
        const node = current as Element;
        if (node.shadowRoot) roots.push(node.shadowRoot);
        const isControl = node.matches(selector);
        if (!isControl && !Array.from(node.childNodes).slice(0, 20)
          .some(child => child.nodeType === Node.TEXT_NODE && child.textContent?.trim())) continue;
        const bounds = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        if (!bounds.width || !bounds.height || style.visibility !== "visible" || style.display === "none" ||
            style.opacity === "0") continue;
        const identity = subject(node);
        if (isControl && !hasTransparentAncestor(node)) {
          const key = JSON.stringify(identity);
          const existing = controls.get(key);
          if (existing) existing.count++;
          else if (controls.size < 140) controls.set(key, { ...identity, count: 1 });
          else truncated = true;
        }
        if ((clipping.has(style.overflowX) && node.scrollWidth - node.clientWidth > 1) ||
            (clipping.has(style.overflowY) && node.scrollHeight - node.clientHeight > 1)) {
          record({ kind: "clipping", ...identity, region: region(bounds) });
        }
        if (!isControl || style.pointerEvents === "none") continue;
        const left = Math.max(0, bounds.left);
        const right = Math.min(actualWidth, bounds.right);
        const top = Math.max(0, bounds.top);
        const bottom = Math.min(height, bounds.bottom);
        if (right - left < 3 || bottom - top < 3) continue;
        if (++checked > 140) { truncated = true; continue; }
        const x = (left + right) / 2;
        const y = (top + bottom) / 2;
        if (outsideScroller(node, x, y)) continue;
        const covering = hit(x, y);
        if (covering && !composedWithin(covering, node) && !composedWithin(node, covering))
          record({ kind: "obstructed", ...identity, region: region(bounds) });
      }
      if (elements === 2500) break;
    }
    return {
      width, actualWidth, height, issues, controls: [...controls.values()],
      coverage: { elements, truncated, childFrames: window.frames.length },
    };
  }, requestedWidth);
}

function controlChanges(first: Sample, second: Sample) {
  const original = new Map(first.controls.map(control => [JSON.stringify([control.role, control.name]), control.count]));
  return second.controls.flatMap(control => {
    const added = control.count - (original.get(JSON.stringify([control.role, control.name])) ?? 0);
    return added > 0 ? [{ ...control, count: added }] : [];
  });
}

export async function inspectResponsive(page: Page, input: unknown = {}, redact?: (text: string) => string) {
  const options = responsiveOptions.parse(input);
  const originalViewport = page.viewportSize();
  if (!originalViewport) throw new RunnerError("responsive_requires_managed_viewport");
  const sanitize = redact ?? ((value: string) => new Evidence().text(value));
  const raw = await mediaCoverage(page);
  const { widths, unsupported } = viewportBreakpoints(raw.queries);
  const candidates = widths.filter(width => width >= options.minWidth - 1 && width <= options.maxWidth + 1);
  const fallback = !candidates.length || raw.inaccessible > 0 || raw.containerQueries > 0 || unsupported > 0 || raw.truncated;
  const chosen = new Set(options.widths);
  const sampleWidth = (width: number) => {
    if (chosen.size < options.maxSamples && width >= options.minWidth && width <= options.maxWidth) chosen.add(width);
  };
  sampleWidth(options.minWidth);
  sampleWidth(options.maxWidth);
  const fallbackWidths = fallback ? [1, 2, 3, 4, 5].map(part =>
    Math.round(options.minWidth + (options.maxWidth - options.minWidth) * part / 6)) : [];
  if (fallbackWidths.length) sampleWidth(fallbackWidths[2]);
  const critical = candidates.flatMap(width => [Math.floor(width), Math.ceil(width)].flatMap(width => [width, width - 1, width + 1]));
  for (const width of critical) sampleWidth(width);
  if (fallback) {
    for (const width of fallbackWidths) sampleWidth(width);
  }

  const samples: Sample[] = [];
  const crops: Array<{ width: number; issue: number; path: string; bytes: number }> = [];
  let cropFailures = 0;
  let cropAttempts = 0;
  try {
    for (const width of [...chosen].sort((a, b) => a - b)) {
      await page.setViewportSize({ width, height: options.height ?? originalViewport.height });
      if (options.settleMs) await delay(options.settleMs);
      const sample = await measure(page, width);
      const controls = new Map<string, Control>();
      for (const control of sample.controls) {
        control.name = sanitize(control.name);
        control.role = sanitize(control.role);
        const key = JSON.stringify([control.role, control.name]);
        const existing = controls.get(key);
        if (existing) existing.count += control.count;
        else controls.set(key, control);
      }
      sample.controls = [...controls.values()];
      for (const issue of sample.issues) {
        if ("name" in issue) issue.name = sanitize(issue.name);
        if ("role" in issue) issue.role = sanitize(issue.role);
      }
      samples.push(sample);
      if (options.evidence && cropAttempts < options.evidence.maxImages) {
        const index = sample.issues.findIndex(issue => "region" in issue &&
          issue.region.x < sample.actualWidth && issue.region.y < sample.height &&
          issue.region.x + issue.region.width > 0 && issue.region.y + issue.region.height > 0);
        const issue = sample.issues[index];
        if (issue && "region" in issue) {
          cropAttempts++;
          const x = Math.max(0, issue.region.x - 6);
          const y = Math.max(0, issue.region.y - 6);
          const cropWidth = Math.min(sample.actualWidth, issue.region.x + issue.region.width + 6) - x;
          const cropHeight = Math.min(sample.height, issue.region.y + issue.region.height + 6) - y;
          try {
            const result = await captureScreenshot(page, {
              confirmPageContent: options.evidence.confirmPageContent,
              path: join(options.evidence.directory, "viewport-" + width + "-" + randomUUID() + ".png"),
              masks: options.evidence.masks,
              region: { x, y, width: cropWidth, height: cropHeight },
            });
            crops.push({ width, issue: index, ...result });
          } catch { cropFailures++; }
        }
      }
    }
  } finally {
    if (!page.isClosed()) await page.setViewportSize(originalViewport);
  }
  const allCriticalWidths = new Set(critical.filter(width => width >= options.minWidth && width <= options.maxWidth));
  return {
    coverage: {
      breakpoints: candidates,
      unsampledCriticalWidths: [...allCriticalWidths].filter(width => !chosen.has(width)).sort((a, b) => a - b),
      stylesheetInaccessible: raw.inaccessible,
      unsupportedWidthConditions: unsupported,
      containerQueries: raw.containerQueries,
      containerCandidates: raw.containerCandidates,
      usedFallbackSweep: fallbackWidths.some(width => chosen.has(width)),
      truncated: raw.truncated || samples.some(sample => sample.coverage.truncated),
    },
    samples,
    evidence: options.evidence ? { crops, failed: cropFailures } : undefined,
    comparisons: samples.slice(1).map((current, index) => {
      const previous = samples[index];
      return {
        from: previous.width,
        to: current.width,
        controlsAdded: controlChanges(previous, current),
        controlsRemoved: controlChanges(current, previous),
        issuesBefore: previous.issues.length,
        issuesAfter: current.issues.length,
      };
    }),
    restoredViewport: originalViewport,
  };
}

const recordingOptions = z.strictObject({ path: file, confirmPageContent: confirmedContent });
const screenshotOptions = recordingOptions.extend({
  masks,
  region: z.strictObject({ ...size.shape, x: z.number().int().min(0), y: z.number().int().min(0) }).optional(),
  fullPage: z.boolean().default(false),
}).refine(value => !value.region || !value.fullPage);

async function absent(path: string) {
  const exists = await lstat(path).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (exists) throw new RunnerError("evidence_file_exists");
}

export async function captureScreenshot(page: Page, input: unknown) {
  const options = screenshotOptions.parse(input);
  const path = resolve(options.path);
  if (extname(path).toLowerCase() !== ".png") throw new RunnerError("screenshot_requires_png");
  await absent(path);
  const pixels = await page.evaluate(({ fullPage, region }) => {
    const width = region?.width ?? (fullPage ? document.documentElement.scrollWidth : window.innerWidth);
    const height = region?.height ?? (fullPage ? document.documentElement.scrollHeight : window.innerHeight);
    return width * height * window.devicePixelRatio ** 2;
  }, { fullPage: options.fullPage, region: options.region });
  if (pixels > 24_000_000) throw new RunnerError("screenshot_area_too_large");
  const privateFields = "input,textarea,select,[contenteditable]:not([contenteditable=false]),iframe,[data-qa-private]";
  const screenshot = await page.screenshot({
    type: "png",
    clip: options.region,
    fullPage: options.fullPage,
    mask: [privateFields, ...options.masks].map(selector => page.locator(selector)),
    maskColor: "#18181b",
    caret: "hide",
    timeout: 15_000,
  });
  try {
    await writeFile(path, screenshot, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new RunnerError("evidence_file_exists");
    throw error;
  }
  return { path, bytes: screenshot.byteLength };
}

const protocolSessions = new WeakMap<Page, Promise<CDPSession>>();
function protocolSession(page: Page) {
  const existing = protocolSessions.get(page);
  if (existing) return existing;
  const opened = page.context().newCDPSession(page);
  protocolSessions.set(page, opened);
  void opened.catch(() => { if (protocolSessions.get(page) === opened) protocolSessions.delete(page); });
  return opened;
}

async function isChromium(page: Page) {
  const engine = page.context().browser()?.browserType().name();
  if (engine) return engine === "chromium";
  return !!await protocolSession(page).catch(() => undefined);
}

export async function diagnosticCapabilities(page: Page) {
  const chromium = await isChromium(page);
  return {
    responsive: page.viewportSize() !== null,
    screenshot: true,
    recording: chromium ? ["webm", "mp4"] : ["webm"],
    networkThrottle: chromium,
    cpuThrottle: chromium,
  };
}

type Recorded = { path: string; bytes: number };
type Recording = {
  ready: Promise<{ directory: string; temporary: string; destination: string; stop: () => Promise<void> }>;
  onClose: () => void;
  stopping?: Promise<Recorded>;
};
const recordings = new WeakMap<Page, Recording>();

export async function startRecording(page: Page, input: unknown) {
  const options = recordingOptions.parse(input);
  if (recordings.has(page)) throw new RunnerError("recording_already_active");
  const destination = resolve(options.path);
  const extension = extname(destination).toLowerCase();
  if (![".webm", ".mp4"].includes(extension)) throw new RunnerError("recording_format_unsupported");
  const record: Recording = {
    onClose: () => { void stopRecording(page).catch(() => undefined); },
    ready: (async () => {
      if (extension === ".mp4" && !await isChromium(page)) throw new RunnerError("mp4_requires_chromium");
      await absent(destination);
      const directory = await mkdtemp(join(tmpdir(), "qa-browser-recording-"));
      const temporary = join(directory, "recording" + extension);
      try {
        const recording = await page.screencast.start({ path: temporary });
        return { directory, temporary, destination, stop: () => recording.dispose() };
      } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
      }
    })(),
  };
  recordings.set(page, record);
  page.once("close", record.onClose);
  try {
    await record.ready;
  } catch (error) {
    recordings.delete(page);
    page.off("close", record.onClose);
    throw error;
  }
  return { path: destination, format: extension.slice(1), recording: true };
}

export async function stopRecording(page: Page): Promise<Recorded | { recording: false }> {
  const record = recordings.get(page);
  if (!record) return { recording: false };
  return record.stopping ??= (async () => {
    try {
      const { directory, temporary, destination, stop } = await record.ready;
      try {
        await stop();
        const { size: bytes } = await stat(temporary);
        if (!bytes) throw new RunnerError("recording_empty");
        await chmod(temporary, 0o600);
        await copyFile(temporary, destination, constants.COPYFILE_EXCL);
        return { path: destination, bytes };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new RunnerError("evidence_file_exists");
        throw error;
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    } finally {
      page.off("close", record.onClose);
      recordings.delete(page);
    }
  })();
}

const throttleConfig = z.strictObject({
  latencyMs: z.number().int().min(0).max(30_000).optional(),
  downloadKbps: z.number().int().min(1).max(10_000_000).optional(),
  uploadKbps: z.number().int().min(1).max(10_000_000).optional(),
  cpuRate: z.number().min(1).max(30).optional(),
  offline: z.boolean().optional(),
}).refine(value => Object.values(value).some(value => value !== undefined));
const throttleOptions = z.union([z.strictObject({ reset: z.literal(true) }), throttleConfig]);
type Throttle = z.infer<typeof throttleConfig>;
const throttles = new WeakMap<Page, { baselineOffline: boolean; applied: Throttle }>();
const throttling = new WeakSet<Page>();
function hasNetworkLimits(options: Throttle) {
  return options.offline !== undefined || options.latencyMs !== undefined ||
    options.downloadKbps !== undefined || options.uploadKbps !== undefined;
}

async function applyThrottle(cdp: CDPSession, options: Throttle, removePriorNetwork: boolean, baselineOffline: boolean) {
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: options.cpuRate ?? 1 });
  const networkLimits = hasNetworkLimits(options);
  if (!networkLimits && !removePriorNetwork) return;
  const network = {
    offline: options.offline ?? baselineOffline,
    latency: options.latencyMs ?? 0,
    downloadThroughput: options.downloadKbps === undefined ? -1 : options.downloadKbps * 125,
    uploadThroughput: options.uploadKbps === undefined ? -1 : options.uploadKbps * 125,
  };
  await cdp.send("Network.emulateNetworkConditionsByRule", {
    matchedNetworkConditions: networkLimits || baselineOffline ? [{ urlPattern: "", ...network }] : [],
  });
  await cdp.send("Network.overrideNetworkState", network);
}

export async function setThrottle(page: Page, input: unknown) {
  const options = throttleOptions.parse(input);
  if (throttling.has(page)) throw new RunnerError("throttle_busy");
  throttling.add(page);
  try {
    if (!await isChromium(page)) throw new RunnerError("throttle_requires_chromium");
    const previous = throttles.get(page);
    if ("reset" in options && !previous) return { reset: true as const };
    const cdp = await protocolSession(page);
    const baselineOffline = previous?.baselineOffline ?? await page.evaluate(() => !navigator.onLine);
    const priorNetwork = previous !== undefined && hasNetworkLimits(previous.applied);
    try {
      if ("reset" in options) {
        await applyThrottle(cdp, {}, priorNetwork, baselineOffline);
        throttles.set(page, { baselineOffline, applied: {} });
        return { reset: true as const };
      }
      await applyThrottle(cdp, options, priorNetwork, baselineOffline);
      throttles.set(page, { baselineOffline, applied: options });
      return { applied: options };
    } catch (error) {
      await applyThrottle(cdp, previous?.applied ?? {}, !("reset" in options) && hasNetworkLimits(options), baselineOffline)
        .catch(() => undefined);
      throw error;
    }
  } finally {
    throttling.delete(page);
  }
}
