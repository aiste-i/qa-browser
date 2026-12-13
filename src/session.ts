import { randomUUID } from "node:crypto";
import { chromium, devices, firefox, webkit, type Browser, type BrowserContext,
  type BrowserContextOptions, type Locator, type Page } from "playwright";
import { environment, liveAction, openOptions, RunnerError, size, target, type Capture,
  type Check, type CheckResult, type Environment, type Execution, type OpenOptions,
  type Step, type Target } from "./contract.js";
import { Evidence, errorCode } from "./evidence.js";
import { Observation } from "./observation.js";
import { applyProfile, readProfile, type Storage } from "./profile.js";
import { expandEnvironment } from "./environments.js";
import { claimBrowser, persistentDirectory, sharedTab } from "./connections.js";
import { inspectResponsive, captureScreenshot, startRecording, stopRecording,
  setThrottle, diagnosticCapabilities } from "./diagnostics.js";

const engines = { chromium, firefox, webkit };
export function resolveEnvironment(raw: Environment) {
  const { id, device, engine, offline, headed, preset, ...overrides } = environment.parse(raw);
  const descriptor = device ? devices[device] : undefined;
  if (device && !descriptor) throw new RunnerError("unknown_device");
  if (descriptor && engine && engine !== descriptor.defaultBrowserType) throw new RunnerError("incompatible_device_engine");
  const { defaultBrowserType, ...settings } = descriptor ?? {};
  const browser = engine ?? defaultBrowserType ?? "chromium";
  const context: BrowserContextOptions = { viewport: { width: 1280, height: 720 }, ...settings, ...overrides, offline,
    acceptDownloads: false, serviceWorkers: "block" };
  if (browser === "firefox" && context.isMobile) throw new RunnerError("unsupported_mobile_engine");
  try { new Intl.DateTimeFormat(context.locale, { timeZone: context.timezoneId }); }
  catch { throw new RunnerError("invalid_locale_or_timezone"); }
  return { id, device, preset, browser, context, headed: headed ?? false };
}
export type ResolvedEnvironment = ReturnType<typeof resolveEnvironment>;
type Script = (args: { page: Page; signal: AbortSignal }) => Promise<unknown>;
type Commands = { steps: readonly Step[] } | { script: Script };
type ExecutionOptions = { deadline: number; revision?: string; signal?: AbortSignal; stopOnNavigation?: boolean };
export type View = { revision: string; url: string; title: string; snapshot: string; truncated: boolean; unchanged?: boolean;
  changes?: { added: string[]; removed: string[] } };
export type LiveSession = Pick<Session, "id" | "observe" | "act" | "resize" | "pause" | "resume" |
  "timeline" | "effective" | "inspect" | "status" | "responsive" | "screenshot" | "preview" |
  "recordStart" | "recordStop" | "throttle" | "capabilities" | "consoleMessages" | "storageSummary" | "close">;

export class Session {
  readonly id = randomUUID();
  readonly evidence = new Evidence();
  readonly observation: Observation;
  private revision?: string;
  private lastView?: View;
  private scope?: Target;
  private refs = new Map<string, string>();
  private epoch = 0;
  private busy = false;
  private closed = false;
  private pauseToken?: string;
  private handoff = false;
  private closePromise?: Promise<void>;
  private readonly startedAt = Date.now();
  private readonly consoleBuffer: Array<{ level: string; text: string }> = [];
  private lastExecution?: Omit<Execution, "output">;
  private activeStep?: number;

  private constructor(private readonly browser: Browser | null, private readonly context: BrowserContext,
    private readonly page: Page, private readonly settings: ResolvedEnvironment,
    private readonly timeoutMs: number, evidence: Evidence, observation: Observation,
    private readonly connection: "isolated" | "persistent" | "attached" = "isolated",
    private readonly privateContent = false, private readonly release?: () => void) {
    this.evidence = evidence;
    this.observation = observation;
    page.on("framenavigated", () => { this.epoch++; this.revision = undefined; });
    page.on("frameattached", () => { this.epoch++; this.revision = undefined; });
    page.on("framedetached", () => { this.epoch++; this.revision = undefined; });
    if (!privateContent) {
      page.on("console", message => {
        if (this.observation.isSuppressed()) return;
        if (this.consoleBuffer.length >= 100) this.consoleBuffer.shift();
        this.consoleBuffer.push({ level: message.type(), text: message.text().slice(0, 1000) });
      });
    }
  }

  static async create(settings: ResolvedEnvironment, options: {
    timeoutMs: number; capture?: Capture; storage?: Storage; locateOnlyVisible?: boolean; signal?: AbortSignal;
    profileDirectory?: string; deadline?: number;
  }) {
    const evidence = new Evidence();
    const observation = new Observation(options.capture, evidence);
    const contextSettings = { ...settings.context, ...applyProfile(options.storage, evidence),
      locateOnlyVisible: options.locateOnlyVisible };
    const directory = options.profileDirectory ? await persistentDirectory(options.profileDirectory) : undefined;
    const release = directory && await claimBrowser(directory.toLowerCase());
    let browser: Browser | null = null;
    let context: BrowserContext | undefined;
    try {
      options.signal?.throwIfAborted();
      const launch = { headless: !settings.headed, timeout: options.deadline === undefined ? options.timeoutMs :
        Math.max(1, Math.ceil(options.deadline - performance.now())) };
      if (directory) {
        context = await engines[settings.browser].launchPersistentContext(directory, { ...launch, ...contextSettings });
        browser = context.browser();
      } else {
        browser = await engines[settings.browser].launch(launch);
        options.signal?.throwIfAborted();
        context = await browser.newContext(contextSettings);
      }
      options.signal?.throwIfAborted();
      context.setDefaultTimeout(options.timeoutMs);
      context.setDefaultNavigationTimeout(options.timeoutMs);
      await observation.attach(context);
      const page = context.pages()[0] ??
        await context.newPage({ background: settings.headed && settings.browser === "chromium" });
      options.signal?.throwIfAborted();
      return new Session(browser, context, page, settings, options.timeoutMs, evidence, observation,
        directory ? "persistent" : "isolated", Boolean(directory || options.storage), release || undefined);
    } catch (error) {
      await context?.close().catch(() => undefined);
      await browser?.close().catch(() => undefined);
      if (release) release();
      throw error;
    }
  }

  static async attach(settings: ResolvedEnvironment, config: { browser: "chrome" | "msedge"; profile?: string },
    url: string, timeout: number, timeoutMs = timeout) {
    const { browser, page, release } = await sharedTab(config, url, timeout);
    const evidence = new Evidence();
    return new Session(browser, page.context(), page, settings, timeoutMs, evidence, new Observation(undefined, evidence),
      "attached", true, release);
  }

  private async exclusive<T>(command: () => Promise<T>, mutation = true) {
    if (this.closed) throw new RunnerError("session_closed");
    if (this.busy) throw new RunnerError("session_busy");
    if (mutation && this.pauseToken) throw new RunnerError("session_paused");
    this.busy = true;
    try { return await command(); }
    finally { this.busy = false; }
  }

  private async snapshot(scope?: Target, boxes = false) {
    const locator = scope ? await this.strict(scope) : this.page.locator("body");
    return locator.ariaSnapshot({ mode: "ai", boxes, timeout: this.timeoutMs });
  }

  private async reading(scope?: Target, boxes = false) {
    const parsed = scope && target.parse(scope);
    for (let attempt = 0; attempt < 3; attempt++) {
      const epoch = this.epoch;
      try {
        const raw = await this.snapshot(parsed, boxes);
        const url = this.evidence.url(this.page.url());
        const title = this.evidence.text(await this.page.title(), 256);
        if (epoch !== this.epoch) continue;
        const snapshot = this.evidence.text(raw, 16_000).replace(/\[ref=((?:f\d+)?e\d+)\]/g, "[@$1]");
        return { raw, url, title, snapshot, truncated: raw.length > 16_000 };
      } catch (error) {
        if (epoch === this.epoch) throw error;
      }
    }
    throw new RunnerError("observation_changed");
  }

  async inspect(options: { scope?: Target; boxes?: boolean } = {}) {
    return this.exclusive(async () => {
      const { raw: _raw, ...view } = await this.reading(options.scope, options.boxes);
      return view;
    }, false);
  }

  async observe(options: { scope?: Target; since?: string; boxes?: boolean } = {}): Promise<View> {
    return this.exclusive(async () => {
      const { raw, url, title, snapshot, truncated } = await this.reading(options.scope, options.boxes);
      if (options.since && this.lastView?.revision === options.since && this.revision === options.since &&
          this.lastView.snapshot === snapshot && this.lastView.url === url && this.lastView.title === title) {
        return { ...this.lastView, snapshot: "", unchanged: true };
      }
      let changes: View["changes"];
      if (options.since && this.lastView?.revision === options.since && this.lastView.url === url &&
          !this.lastView.truncated && !truncated && JSON.stringify(this.scope) === JSON.stringify(options.scope)) {
        const before = new Set(this.lastView.snapshot.split("\n"));
        const after = new Set(snapshot.split("\n"));
        changes = { added: [...after].filter(line => !before.has(line)).slice(0, 24),
          removed: [...before].filter(line => !after.has(line)).slice(0, 24) };
      }
      this.refs = new Map();
      for (const line of raw.slice(0, 16_000).split("\n")) {
        const ref = /\[ref=((?:f\d+)?e\d+)\]/.exec(line)?.[1];
        if (ref) this.refs.set("@" + ref, line.trim().replace(/\s*\[box=[^\]]+\]/, "").replace(/\s*\[active\]/, ""));
      }
      this.scope = options.scope;
      this.revision = randomUUID();
      this.lastView = { revision: this.revision, url, title, snapshot, truncated, changes };
      return this.lastView;
    }, false);
  }

  private async strict(target: Target, action = false) {
    const scope = target.within ? this.page.locator(target.within) : this.page;
    const selected = scope.getByRole(target.role, { name: target.name, exact: true, includeHidden: target.includeHidden });
    const locator = action ? selected.filter({ visible: true }) : selected;
    const count = await locator.count();
    if (count !== 1) throw new RunnerError(count === 0 ? "target_missing" : "target_ambiguous");
    return locator;
  }

  private async resolve(step: Exclude<Step, { op: "goto" }>, revision?: string) {
    if ("target" in step) return this.strict(step.target, step.op !== "read");
    const ref = step.ref;
    const line = this.refs.get(ref);
    if (!line || !revision || revision !== this.revision) throw new RunnerError("stale_reference");
    const nativeRef = ref.slice(1);
    const raw = await this.snapshot(this.scope).catch(() => { throw new RunnerError("stale_reference"); });
    const current = raw.split("\n").find(row => row.includes("[ref=" + nativeRef + "]"))
      ?.trim().replace(/\s*\[active\]/, "");
    const locator = this.page.getByRef(nativeRef);
    if (current !== line || revision !== this.revision || await locator.count() !== 1 || !await locator.isVisible())
      throw new RunnerError("stale_reference");
    return locator;
  }

  async act(raw: unknown) {
    const input = liveAction.parse(raw);
    if (this.handoff && !this.pauseToken && (!input.revision || input.revision !== this.revision)) {
      return this.exclusive(async (): Promise<Execution> => ({
        action: "blocked", verification: "unverified", code: "stale_reference", executed: 0,
        skipped: input.steps.length, checks: input.checks.map((_, index) => ({ index, status: "skipped" })),
      }));
    }
    return this.execute({ steps: input.steps }, input.checks, {
      deadline: performance.now() + this.timeoutMs, revision: input.revision, stopOnNavigation: true,
    });
  }

  execute(work: Commands, checks: readonly Check[], options: ExecutionOptions) {
    return this.exclusive(async () => {
      try {
        const outcome = await this.perform(work, checks, options);
        const { output: _output, ...summary } = outcome;
        this.lastExecution = summary;
        return outcome;
      } finally { this.activeStep = undefined; }
    });
  }

  private async perform(work: Commands, checks: readonly Check[], options: ExecutionOptions): Promise<Execution> {
    let executed = 0;
    let output: unknown;
    let code: string | undefined;
    let action: Execution["action"] = "completed";
    const outputs: Record<string, unknown> = {};
    const marks: number[] = [];
    const stepCount = "steps" in work ? work.steps.length : 1;
    const deadline = () => Math.max(1, Math.ceil(options.deadline - performance.now()));
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(deadline())]) :
      AbortSignal.timeout(deadline());
    this.observation.beginOperation();
    if ("script" in work) {
      let abort: (() => void) | undefined;
      try {
        signal.throwIfAborted();
        marks[0] = this.observation.beginStep(0);
        const stopped = new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
        });
        output = await Promise.race([stopped, work.script({ page: this.page, signal })]);
        signal.throwIfAborted();
        executed = 1;
      } catch (error) {
        action = marks.length ? "unknown" : "skipped";
        code = signal.aborted ? "run_interrupted" : error instanceof RunnerError ? error.code : "script_failed";
      } finally { if (abort) signal.removeEventListener("abort", abort); }
    } else {
      for (const [index, step] of work.steps.entries()) {
        this.activeStep = index;
        let effectDispatched = false;
        try {
          signal.throwIfAborted();
          const epoch = this.epoch;
          if (step.op === "goto") {
            if (step.sensitive) await stopRecording(this.page);
            marks[index] = this.observation.beginStep(index, step.sensitive);
            await this.page.goto(step.url, { waitUntil: "domcontentloaded", timeout: deadline(), signal });
          } else {
            const locator = await this.resolve(step, options.revision);
            if (step.op === "fill") this.evidence.hide(step.value);
            signal.throwIfAborted();
            if (step.sensitive) await stopRecording(this.page);
            marks[index] = this.observation.beginStep(index, step.sensitive);
            if (step.op === "read") outputs[String(index)] = await locator.innerText({ timeout: deadline(), signal });
            else {
              effectDispatched = true;
              if (step.op === "click") await locator.click({ timeout: deadline(), signal });
              if (step.op === "fill") await locator.fill(step.value, { timeout: deadline(), signal });
              if (step.op === "press") await locator.press(step.key, { timeout: deadline(), signal });
            }
          }
          executed++;
          if (options.stopOnNavigation && epoch !== this.epoch && executed < stepCount) {
            action = "blocked";
            code = "navigation_boundary";
            break;
          }
        } catch (error) {
          code = signal.aborted ? "run_interrupted" : error instanceof RunnerError ? error.code : errorCode(error);
          action = effectDispatched ? "unknown" : signal.aborted && executed === 0 ? "skipped" :
            error instanceof RunnerError ? "blocked" : "error";
          break;
        }
      }
      if (Object.keys(outputs).length) output = outputs;
    }

    const windows = checks.flatMap((check, index) =>
      check.kind === "count" || check.kind === "field" ? [{ index, check }] : []);
    const results: CheckResult[] = [];
    if (action === "completed" && executed === stepCount) {
      for (const [index, check] of checks.entries()) {
        if (check.kind === "count" || check.kind === "field") continue;
        try {
          signal.throwIfAborted();
          const actual = check.kind === "url" ? new URL(this.page.url()).href :
            check.kind === "text" ? (await (await this.strict(check.target)).innerText({ timeout: deadline(), signal })).trim() :
            (output as Record<string, unknown> | undefined)?.[check.field];
          const expected = check.kind === "url" ? new URL(check.equals).href : check.equals;
          results.push({ index, status: actual === expected ? "pass" : "fail" });
        } catch { results.push({ index, status: "unknown" }); }
      }
      results.push(...await this.observation.verify(windows, marks, options.deadline, signal));
    } else {
      results.push(...checks.map((_, index): CheckResult => ({ index, status: action === "unknown" ? "unknown" : "skipped" })));
    }
    results.sort((a, b) => a.index - b.index);
    const verification = results.some(check => check.status === "fail") ? "failed" :
      action === "unknown" || results.some(check => check.status === "unknown") ? "unknown" :
      results.length && results.every(check => check.status === "pass") ? "verified" : "unverified";
    if (options.stopOnNavigation && (marks.length || code === "stale_reference")) this.revision = undefined;
    return { action, verification, checks: results, executed, skipped: stepCount - executed, code,
      output: output === undefined ? undefined : this.evidence.json(output) };
  }

  async effective() {
    const screen = await this.page.evaluate(() => ({
      viewport: { width: window.innerWidth, height: window.innerHeight },
      screen: { width: window.screen.width, height: window.screen.height },
      deviceScaleFactor: window.devicePixelRatio, touchPoints: navigator.maxTouchPoints ?? 0,
      touchEvents: "ontouchstart" in window || typeof TouchEvent === "function" && matchMedia("(pointer: coarse)").matches,
      locale: navigator.language, timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
      colorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
      reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduce" : "no-preference",
      offline: !navigator.onLine,
    }));
    return { ...screen, id: this.settings.id, engine: this.settings.browser, version: this.browser?.version(),
      device: this.settings.device, configuredViewport: this.page.viewportSize(),
      preset: this.settings.preset, connection: this.connection,
      isMobile: this.settings.context.isMobile ?? false, hasTouch: this.settings.context.hasTouch ?? false,
      observedTouch: screen.touchPoints > 0 || screen.touchEvents };
  }

  async resize(input: unknown) {
    const viewport = size.parse(input);
    return this.exclusive(async () => {
      if (this.connection === "attached") throw new RunnerError("attached_emulation_unavailable");
      await this.page.setViewportSize(viewport);
      this.revision = undefined;
      return this.effective();
    });
  }

  pause() {
    if (this.closed || this.busy || this.pauseToken) throw new RunnerError("session_unavailable");
    this.revision = undefined;
    this.pauseToken = randomUUID();
    return { token: this.pauseToken };
  }

  resume(token: string) {
    if (this.closed || this.busy || !this.pauseToken || this.pauseToken !== token)
      throw new RunnerError("session_handoff_rejected");
    this.pauseToken = undefined;
    this.revision = undefined;
    this.handoff = true;
    return { resumed: true };
  }

  timeline(cursor = 0, limit = 50) { return this.observation.read(cursor, limit); }

  status() {
    return { status: this.closed || this.page.isClosed() ? "closed" : this.busy ? "running" :
      this.pauseToken ? "paused" : "ready", startedAt: this.startedAt, activeStep: this.activeStep,
      durationMs: Date.now() - this.startedAt, connection: this.connection,
      private: this.privateContent || this.observation.isSuppressed(),
      lastExecution: this.lastExecution,
      capture: this.observation.summary() };
  }

  responsive(options: unknown) {
    return this.exclusive(async () => {
      if (this.connection === "attached") throw new RunnerError("attached_emulation_unavailable");
      if ((this.privateContent || this.observation.isSuppressed()) &&
          options && typeof options === "object" && "evidence" in options)
        throw new RunnerError("private_capture_unavailable");
      this.revision = undefined;
      return inspectResponsive(this.page, options, text => this.evidence.text(text));
    });
  }

  screenshot(options: unknown) {
    return this.exclusive(async () => {
      if (this.privateContent || this.observation.isSuppressed()) throw new RunnerError("private_capture_unavailable");
      return captureScreenshot(this.page, options);
    }, false);
  }

  preview(confirmed: boolean) {
    return this.exclusive(async () => {
      if (!confirmed || this.privateContent || this.observation.isSuppressed())
        throw new RunnerError("private_capture_unavailable");
      const mask = this.page.locator('input, textarea, select, [contenteditable], [data-private], [data-sensitive]');
      const image = await this.page.screenshot({ scale: "css", timeout: Math.min(this.timeoutMs, 5000), mask: [mask],
        animations: "allow", caret: "hide" });
      if (image.length > 1_000_000) throw new RunnerError("preview_too_large");
      return { mime: "image/png", data: image.toString("base64") };
    }, false);
  }

  recordStart(options: unknown) {
    return this.exclusive(async () => {
      if (this.privateContent || this.observation.isSuppressed()) throw new RunnerError("private_capture_unavailable");
      return startRecording(this.page, options);
    });
  }

  recordStop() { return this.exclusive(() => stopRecording(this.page), false); }

  throttle(options: unknown) {
    return this.exclusive(async () => {
      if (this.connection === "attached") throw new RunnerError("attached_emulation_unavailable");
      return setThrottle(this.page, options);
    });
  }

  async capabilities() {
    return { ...await diagnosticCapabilities(this.page), connection: this.connection,
      canResize: this.connection !== "attached", imageEvidence: !this.privateContent };
  }

  consoleMessages() {
    const available = !this.privateContent && !this.observation.isSuppressed();
    return { available, messages: available ? this.consoleBuffer.map(message => ({
      ...message, text: this.evidence.text(message.text, 500),
    })) : [] };
  }

  async storageSummary() {
    return this.exclusive(async () => {
      if (this.privateContent || this.observation.isSuppressed()) return { available: false };
      const state = await this.context.storageState();
      return { available: true, cookieCount: state.cookies.length, originCount: state.origins.length,
        localStorageKeyCount: state.origins.reduce((total, entry) => total + entry.localStorage.length, 0) };
    }, false);
  }

  close() {
    if (!this.closePromise) {
      this.closed = true;
      this.closePromise = (async () => {
        try {
          if (this.connection !== "attached") {
            await stopRecording(this.page).catch(() => undefined);
            await this.context.close();
          }
        } finally {
          try { if (this.connection !== "persistent") await this.browser?.close(); }
          finally { this.release?.(); }
        }
      })();
    }
    return this.closePromise;
  }
}

export function open(raw: OpenOptions): Promise<LiveSession> {
  return openSession(raw);
}

export async function openSession(raw: OpenOptions, startupBudgetMs?: number): Promise<LiveSession> {
  const input = openOptions.parse({ ...raw,
    timeoutMs: raw.timeoutMs ?? (raw.connection?.mode === "attached" ? 120_000 : undefined) });
  const budget = Math.min(input.timeoutMs, startupBudgetMs ?? input.timeoutMs);
  const expired = new RunnerError("session_start_timeout");
  if (budget <= 0) throw expired;
  const deadline = performance.now() + budget;
  const controller = new AbortController();
  const { signal } = controller;
  const remaining = () => {
    const time = Math.ceil(deadline - performance.now());
    if (time <= 0) throw expired;
    return time;
  };
  const start = async () => {
    const settings = resolveEnvironment(await expandEnvironment(input.environment));
    remaining();
    const storage = input.profile ? await readProfile(input.profile, { signal, deadline }) : undefined;
    const timeout = remaining();
    const session = input.connection.mode === "attached"
      ? await Session.attach(settings, input.connection, input.url, timeout, input.timeoutMs)
      : await Session.create(settings, { ...input, storage, signal, deadline,
        profileDirectory: input.connection.mode === "persistent" ? input.connection.directory : undefined });
    try {
      remaining();
      if (input.connection.mode !== "attached") {
        const result = await session.execute({ steps: [{ op: "goto", url: input.url }] }, [], { deadline, signal });
        remaining();
        if (result.action !== "completed") throw new RunnerError(result.code ?? "navigation_failed");
      }
      return session;
    } catch (error) { await session.close().catch(() => undefined); throw error; }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(expired);
      reject(expired);
    }, budget);
  });
  try { return await Promise.race([start(), stopped]); }
  catch (error) { remaining(); throw error; }
  finally { clearTimeout(timer); }
}
