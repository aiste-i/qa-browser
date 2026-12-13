import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, readFile, open, rename, rm, readdir, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright";
import { z } from "zod";
import { name, RunnerError, url } from "./contract.js";
import { sensitive, type Evidence } from "./evidence.js";

export const dataDir = process.env.QA_BROWSER_HOME ??
  join(process.env.LOCALAPPDATA ?? homedir(), "qa-browser");
const directory = join(dataDir, "profiles");
const storage = z.object({
  cookies: z.array(z.object({
    name: z.string(), value: z.string(), domain: z.string(), path: z.string(),
    expires: z.number(), httpOnly: z.boolean(), secure: z.boolean(),
    sameSite: z.enum(["Strict", "Lax", "None"]),
  }).passthrough()),
  origins: z.array(z.object({
    origin: z.url(), localStorage: z.array(z.object({ name: z.string(), value: z.string() })),
  }).passthrough()),
});
type BrowserStorage = Awaited<ReturnType<import("playwright").BrowserContext["storageState"]>>;
export type Storage = BrowserStorage & { origins: Array<BrowserStorage["origins"][number] & { indexedDB?: unknown }> };

const policySchema = z.strictObject({
  probe: z.strictObject({
    url, signInUrl: url.optional(), readySelector: z.string().min(1).max(512).optional(),
    signedOutStatuses: z.array(z.number().int().min(400).max(499).refine(status => status !== 429))
      .min(1).max(12).default([401]),
    allowedOrigins: z.array(url.refine(value => new URL(value).origin === value)).max(12).default([]),
  }),
  renewal: z.strictObject({ script: name, input: z.record(z.string(), z.json()).default({}) }).optional(),
  timeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
  validForMs: z.number().int().min(0).max(300_000).default(30_000),
});
const configSchema = policySchema.extend({ revision: z.uuid(), workspace: z.string().min(1) });
type Configuration = z.infer<typeof configSchema>;
type Validation = { status: "ready" | "blocked" | "unavailable"; checkedAt: number; code?: string };
export type ProfileStatus = {
  profile: string; configured: boolean; statePresent: boolean;
  status: Validation["status"] | "unvalidated"; checkedAt?: string; fresh?: boolean; code?: string;
};
const validationSchema = z.object({
  generation: z.string(), revision: z.uuid(), status: z.enum(["ready", "blocked", "unavailable"]),
  checkedAt: z.number().int(), code: name.optional(),
});
type CachedValidation = z.infer<typeof validationSchema>;
type Seed = { generation: string; state: Storage | undefined };
type ProbeStatus = "ready" | "signedOut" | "unavailable";
const absentSeed: Seed = { generation: "none", state: undefined };
const statePath = (key: string) => join(directory, key + ".json");
const configurations = join(directory, "configuration");
const configPath = (key: string) => join(configurations, key + ".json");
const validationPath = (key: string) => join(directory, "validation", key + ".json");
const renewalPath = (key: string) => join(directory, "renewals", key + ".json");
const stateLimit = 8_000_000;

async function optionalJson(path: string, limit: number): Promise<{ bytes: Buffer; json: unknown } | undefined> {
  try {
    const bytes = await readFile(path);
    if (bytes.length > limit) throw new RunnerError("profile_too_large");
    return { bytes, json: JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")) as unknown };
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new RunnerError("profile_invalid");
  }
}

function parseState(raw: unknown) {
  const parsed = storage.safeParse(raw);
  if (!parsed.success) throw new RunnerError("profile_invalid");
  return parsed.data as Storage;
}

async function readSeed(key: string): Promise<Seed> {
  const file = await optionalJson(statePath(key), stateLimit);
  if (!file) return absentSeed;
  if (file.json && typeof file.json === "object" && "generation" in file.json && "state" in file.json) {
    const id = z.uuid().safeParse(file.json.generation);
    if (!id.success) throw new RunnerError("profile_invalid");
    return { generation: id.data, state: parseState(file.json.state) };
  }
  return { generation: createHash("sha256").update(file.bytes).digest("hex"), state: parseState(file.json) };
}

async function readConfiguration(key: string) {
  const file = await optionalJson(configPath(key), 128_000);
  if (!file) return undefined;
  const config = configSchema.safeParse(file.json);
  if (!config.success) throw new RunnerError("profile_config_invalid");
  return config.data;
}

async function readValidation(key: string, config: Configuration | undefined, seed: Seed) {
  if (!config) return undefined;
  const file = await optionalJson(validationPath(key), 4096).catch(() => undefined);
  const parsed = validationSchema.safeParse(file?.json);
  const validation = parsed.success ? parsed.data : undefined;
  if (validation?.revision === config.revision && validation.generation === seed.generation) return validation;
  return undefined;
}

async function atomicJson(path: string, value: unknown, limit: number) {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > limit) throw new RunnerError("profile_too_large");
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = join(parent, randomUUID() + ".tmp");
  try {
    const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try { await file.writeFile(json); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function withProfileLock<T>(key: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await realpath(directory);
  const identity = process.platform === "win32" ? (root + "/" + key).toLowerCase() : root + "/" + key;
  const port = 20_000 + createHash("sha256").update(identity).digest().readUInt32BE() % 28_000;
  // The kernel releases this exclusive loopback binding if its owning process exits.
  const lock = createServer(socket => socket.destroy());
  while (true) {
    signal.throwIfAborted();
    const acquired = await new Promise<boolean>((complete, fail) => {
      const onError = (error: NodeJS.ErrnoException) => {
        lock.off("listening", onListening);
        if (error.code === "EADDRINUSE") complete(false);
        else fail(new RunnerError("profile_lock_unavailable"));
      };
      const onListening = () => { lock.off("error", onError); complete(true); };
      lock.once("error", onError);
      lock.once("listening", onListening);
      lock.listen({ port, host: "127.0.0.1", exclusive: true });
    });
    if (acquired) {
      try { signal.throwIfAborted(); return await work(); }
      finally { await new Promise<void>(complete => lock.close(() => complete())); }
    }
    await delay(50, undefined, { signal });
  }
}

function unconfiguredState(seed: Seed) {
  const state = seed.state;
  if (!state) throw new RunnerError("profile_missing");
  if (state.cookies.length && !state.origins.length &&
      state.cookies.every(cookie => cookie.expires > 0 && cookie.expires * 1000 <= Date.now()))
    throw new RunnerError("profile_expired");
  return state;
}

function reuse(validation: CachedValidation | undefined, config: Configuration, seed: Seed) {
  if (!validation) return;
  const age = Date.now() - validation.checkedAt;
  if (validation.status === "ready" && seed.state && age >= 0 && age < config.validForMs) return seed.state;
  if (validation.status !== "ready" && age >= 0 && age < 1500)
    throw new RunnerError(validation.code ?? "profile_probe_unavailable");
}

function sameEndpoint(left: string, right: string) {
  const a = new URL(left);
  const b = new URL(right);
  return a.origin === b.origin && a.pathname === b.pathname;
}

async function probe(browser: Browser, state: Storage | undefined, policy: Configuration["probe"],
  signal: AbortSignal, timeout: number): Promise<ProbeStatus> {
  const context = await browser.newContext({ storageState: state, serviceWorkers: "block", acceptDownloads: false });
  try {
    const allowed = new Set([new URL(policy.url).origin, ...policy.allowedOrigins]);
    if (policy.signInUrl) allowed.add(new URL(policy.signInUrl).origin);
    await context.route("**/*", route => allowed.has(new URL(route.request().url()).origin) ?
      route.continue() : route.abort("blockedbyclient"));
    const page = await context.newPage();
    const response = await page.goto(policy.url, { waitUntil: "domcontentloaded", timeout, signal });
    if (!response || response.status() >= 500 || response.status() === 429) return "unavailable";
    if (policy.signedOutStatuses.includes(response.status()) ||
        policy.signInUrl && sameEndpoint(page.url(), policy.signInUrl)) return "signedOut";
    if (!response.ok() || !sameEndpoint(page.url(), policy.url)) return "unavailable";
    if (policy.readySelector) await page.locator(policy.readySelector).waitFor({ state: "visible", timeout, signal });
    return "ready";
  } catch { return "unavailable"; }
  finally { await context.close().catch(() => undefined); }
}

async function commitSeed(key: string, state: Storage) {
  const seed = { generation: randomUUID(), state };
  await atomicJson(statePath(key), seed, stateLimit);
  return seed;
}

async function record(key: string, config: Configuration, seed: Seed, validation: Validation) {
  await atomicJson(validationPath(key), {
    ...validation, revision: config.revision, generation: seed.generation,
  }, 4096).catch(() => undefined);
}

async function refresh(browser: Browser, config: Configuration, seed: Seed, signal: AbortSignal,
  beforeEffect: () => Promise<void>): Promise<Storage | undefined> {
  if (!config.renewal) return undefined;
  const { prepareScript } = await import("./script-catalog.js");
  const run = await prepareScript(config.renewal.script, config.renewal.input, config.workspace);
  const context = await browser.newContext({ storageState: seed.state, serviceWorkers: "block", acceptDownloads: false });
  const page = await context.newPage();
  let interrupted: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    await beforeEffect();
    signal.throwIfAborted();
    const stopped = new Promise<never>((_, reject) => {
      interrupted = () => reject(signal.reason);
      signal.addEventListener("abort", interrupted, { once: true });
    });
    await Promise.race([stopped, run({ page, signal })]);
    signal.throwIfAborted();
    return parseState(await context.storageState({ indexedDB: true }));
  } finally {
    if (interrupted) signal.removeEventListener("abort", interrupted);
    await context.close().catch(() => undefined);
  }
}

async function validateSeed(key: string, config: Configuration, initial: Seed, signal: AbortSignal, deadline: number) {
  let validation: Validation = { status: "unavailable", code: "profile_probe_unavailable", checkedAt: Date.now() };
  let seed = initial;
  const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
  const browser = await chromium.launch({ timeout: remaining() }).catch(() => undefined);
  if (!browser) throw new RunnerError("profile_probe_unavailable");
  const abort = () => { void browser.close().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const result = await probe(browser, seed.state, config.probe, signal, remaining());
    signal.throwIfAborted();
    if (result === "ready" && seed.state) {
      validation = { status: "ready", checkedAt: Date.now() };
      await rm(renewalPath(key), { force: true }).catch(() => undefined);
      return seed.state;
    }
    if (result === "signedOut") {
      validation = { status: "blocked", code: "profile_sign_in_required", checkedAt: Date.now() };
      const path = renewalPath(key);
      const journal = (await optionalJson(path, stateLimit))?.json;
      const matching = journal && typeof journal === "object" && "revision" in journal &&
        "generation" in journal && journal.revision === config.revision && journal.generation === seed.generation;
      const staged = matching && "candidate" in journal ? parseState(journal.candidate) : undefined;
      if (matching && !staged) {
        validation.code = "profile_renewal_interrupted";
        throw new RunnerError(validation.code);
      }
      const attempt = { revision: config.revision, generation: seed.generation };
      const next = staged ?? await refresh(browser, config, seed, signal, () => atomicJson(path, attempt, stateLimit)).catch(error => {
        signal.throwIfAborted();
        validation.code = error instanceof RunnerError &&
          ["script_missing", "script_not_approved", "script_digest_changed"].includes(error.code)
          ? error.code : "profile_renewal_failed";
        return undefined;
      });
      if (next) {
        if (!staged) await atomicJson(path, { ...attempt, candidate: next }, stateLimit);
        const renewed = await probe(browser, next, config.probe, signal, remaining());
        signal.throwIfAborted();
        if (renewed === "ready") {
          seed = await commitSeed(key, next);
          await rm(path, { force: true }).catch(() => undefined);
          validation = { status: "ready", checkedAt: Date.now() };
          return next;
        }
        if (renewed === "unavailable")
          validation = { status: "unavailable", code: "profile_probe_unavailable", checkedAt: Date.now() };
      }
    } else if (result === "ready") {
      validation = { status: "blocked", code: "profile_missing", checkedAt: Date.now() };
    }
    throw new RunnerError(validation.code ?? "profile_probe_unavailable");
  } finally {
    signal.removeEventListener("abort", abort);
    if (!signal.aborted) await record(key, config, seed, validation);
    await browser.close().catch(() => undefined);
  }
}

export async function readProfile(profile: string, options: {
  signal?: AbortSignal; force?: boolean; deadline?: number;
} = {}) {
  const key = name.parse(profile);
  options.signal?.throwIfAborted();
  const config = await readConfiguration(key);
  const seed = await readSeed(key);
  options.signal?.throwIfAborted();
  if (!config) return unconfiguredState(seed);
  const deadline = Math.min(performance.now() + config.timeoutMs, options.deadline ?? Infinity);
  const expiry = AbortSignal.timeout(config.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, expiry]) : expiry;
  const cached = !options.force && reuse(await readValidation(key, config, seed), config, seed);
  signal.throwIfAborted();
  if (cached) return cached;
  try {
    return await withProfileLock(key, signal, async () => {
      const currentConfig = await readConfiguration(key);
      const currentSeed = await readSeed(key);
      signal.throwIfAborted();
      if (!currentConfig) return unconfiguredState(currentSeed);
      const currentCached = !options.force &&
        reuse(await readValidation(key, currentConfig, currentSeed), currentConfig, currentSeed);
      signal.throwIfAborted();
      return currentCached || validateSeed(key, currentConfig, currentSeed, signal, deadline);
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    if (expiry.aborted) throw new RunnerError("profile_validation_timeout");
    throw error;
  }
}

export async function importProfile(profile: string, path: string) {
  const key = name.parse(profile);
  const file = await optionalJson(path, stateLimit);
  if (!file) throw new RunnerError("profile_missing");
  const state = parseState(file.json);
  await withProfileLock(key, AbortSignal.timeout(30_000), () => commitSeed(key, state));
  return { profile: key, imported: true };
}

export async function configureProfile(profile: string, raw: unknown, workspace = process.cwd()) {
  const key = name.parse(profile);
  const policy = policySchema.parse(raw);
  const config = { ...policy, revision: randomUUID(), workspace: resolve(workspace) };
  await withProfileLock(key, AbortSignal.timeout(30_000), () => atomicJson(configPath(key), config, 128_000));
  return profileStatus(key);
}

export async function profileStatus(profile: string): Promise<ProfileStatus> {
  const key = name.parse(profile);
  const [config, seed] = await Promise.all([readConfiguration(key), readSeed(key)]);
  const validation = await readValidation(key, config, seed);
  return { profile: key, configured: !!config, statePresent: !!seed.state,
    status: validation?.status ?? "unvalidated", checkedAt: validation && new Date(validation.checkedAt).toISOString(),
    fresh: validation && config && Date.now() - validation.checkedAt < config.validForMs,
    code: validation?.code };
}

export async function checkProfile(profile: string): Promise<ProfileStatus> {
  let code: string | undefined;
  try { await readProfile(profile, { force: true }); }
  catch (error) {
    if (!(error instanceof RunnerError)) throw error;
    code = error.code;
  }
  const { configured, statePresent, fresh } = await profileStatus(profile);
  const checkedAt = new Date().toISOString();
  if (!configured && (!code || code === "profile_missing"))
    return { profile, configured, statePresent, status: "unvalidated", code };
  const blocked = code && [
    "profile_missing", "profile_expired", "profile_sign_in_required", "profile_renewal_interrupted",
    "profile_renewal_failed", "script_missing", "script_not_approved", "script_digest_changed",
  ].includes(code);
  return { profile, configured, statePresent, status: code ? blocked ? "blocked" : "unavailable" : "ready",
    checkedAt, fresh: !code && !!fresh, code };
}

export async function listProfiles() {
  const each = (path: string) => readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = (await Promise.all([each(directory), each(configurations)])).flat();
  const keys = new Set<string>();
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    const key = file.name.slice(0, -5);
    if (name.safeParse(key).success) keys.add(key);
  }
  return Promise.all([...keys].sort().map(key => profileStatus(key).catch((): ProfileStatus => ({
    profile: key, configured: false, statePresent: false, status: "unavailable", code: "profile_invalid",
  }))));
}

export function applyProfile(state: Storage | undefined, evidence: Evidence): BrowserContextOptions {
  if (!state) return {};
  for (const cookie of state.cookies) evidence.hide(cookie.value);
  let budget = 8192;
  const nested = (value: unknown, privateValue: boolean, depth = 0): void => {
    if (--budget < 0 || depth > 16) return;
    if (typeof value === "string" && value.length <= 8192 &&
        (privateValue || value.startsWith("eyJ") && value.includes("."))) evidence.hide(value);
    if (Array.isArray(value)) {
      for (const child of value) nested(child, privateValue, depth + 1);
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) nested(child, privateValue || sensitive(key), depth + 1);
    }
  };
  for (const origin of state.origins) {
    for (const item of origin.localStorage) {
      evidence.hide(item.value);
      try { nested(JSON.parse(item.value), sensitive(item.name)); }
      catch { /* Plain scalar local-storage values are already registered. */ }
    }
    if ("indexedDB" in origin) nested(origin.indexedDB, false);
  }
  return { storageState: structuredClone(state) };
}
