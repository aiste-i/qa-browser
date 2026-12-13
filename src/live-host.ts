import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { openOptions, RunnerError, target, type OpenOptions } from "./contract.js";
import { errorCode } from "./evidence.js";
import { dataDir } from "./profile.js";
import { openSession } from "./session.js";

const directory = join(dataDir, "sessions");
const idleMs = 10 * 60_000;
const startupPath = (id: string) => join(directory, id + ".startup.json");
const addressPath = (id: string) => join(directory, id + ".json");
const credentials = z.strictObject({
  port: z.number().int().min(1).max(65535), token: z.string().regex(/^[a-f0-9]{64}$/),
  profile: z.string().optional(), openedAt: z.string().optional(),
});
const status = z.union([
  credentials.extend({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), code: z.string() }),
]);

export async function connectLive(id: string, operation: string, payload: unknown = {}, timeoutMs = 320_000) {
  const key = z.uuid().parse(id);
  let address;
  try { address = status.parse(JSON.parse(await readFile(addressPath(key), "utf8"))); }
  catch { throw new RunnerError("session_closed_or_expired"); }
  if (!address.ok) throw new RunnerError(address.code);
  let response: Response;
  try {
    response = await fetch("http://127.0.0.1:" + address.port + "/" + operation, {
      method: "POST", headers: { authorization: "Bearer " + address.token, "content-type": "application/json" },
      body: JSON.stringify(payload), redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { throw new RunnerError("session_interrupted"); }
  const result = await response.json() as { code?: string };
  if (!response.ok) throw new RunnerError(result.code ?? "session_interrupted");
  return result;
}

export async function listLiveSessions() {
  const files = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const entries = await Promise.all(files.filter(file => file.isFile() && file.name.endsWith(".json") &&
    z.uuid().safeParse(file.name.slice(0, -5)).success).slice(0, 100).map(async file => {
    const id = file.name.slice(0, -5);
    try {
      const address = status.parse(JSON.parse(await readFile(addressPath(id), "utf8")));
      if (!address.ok) return null;
      const state = await connectLive(id, "status", {}, 2000).catch(() => ({ status: "interrupted" }));
      return { ...state, id, profile: address.profile, openedAt: address.openedAt };
    } catch { return null; }
  }));
  return entries.filter(item => item !== null);
}

export async function startLive(raw: OpenOptions) {
  const options = openOptions.parse({ ...raw,
    timeoutMs: raw.timeoutMs ?? (raw.connection?.mode === "attached" ? 120_000 : undefined) });
  const readyBy = Date.now() + options.timeoutMs;
  const id = randomUUID();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(startupPath(id), JSON.stringify(options), { flag: "wx", mode: 0o600 });
  let spawnFailed = false;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), id, String(readyBy)], {
    stdio: "ignore", detached: true, windowsHide: true,
  });
  child.on("error", () => { spawnFailed = true; });
  child.unref();
  try {
    while (Date.now() < readyBy && !spawnFailed) {
      const state = await readFile(addressPath(id), "utf8").then(text => {
        const parsed = status.safeParse(JSON.parse(text));
        return parsed.success ? parsed.data : undefined;
      }, () => undefined).catch(() => undefined);
      if (state && !state.ok) throw new RunnerError(state.code);
      const remaining = readyBy - Date.now();
      if (remaining <= 0) break;
      if (state?.ok) {
        const environment = await connectLive(id, "environment", {}, remaining);
        if (Date.now() >= readyBy) break;
        return { session: id, idleMs, environment };
      }
      await delay(Math.min(65, remaining));
    }
    throw new RunnerError("session_start_timeout");
  } catch (error) {
    await Promise.all([startupPath(id), addressPath(id)].map(path => rm(path, { force: true })));
    if (Date.now() >= readyBy) throw new RunnerError("session_start_timeout");
    throw error;
  }
}

async function body(request: IncomingMessage) {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of request) {
    const bytes = Buffer.from(part);
    length += bytes.length;
    if (length > 256_000) throw new RunnerError("command_too_large");
    parts.push(bytes);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
}

async function serve(id: string, readyBy: number) {
  const text = await readFile(startupPath(id), "utf8");
  await rm(startupPath(id), { force: true });
  const configuration = openOptions.parse(JSON.parse(text));
  const session = await openSession(configuration, readyBy - Date.now());
  let environment: Awaited<ReturnType<typeof session.effective>> | undefined;
  const openedAt = new Date().toISOString();
  const token = randomBytes(32).toString("hex");
  let expiry: ReturnType<typeof setTimeout>;
  let shuttingDown = false;
  let expiresAt = readyBy;
  let started = false;
  const reset = () => {
    clearTimeout(expiry);
    expiresAt = Date.now() + idleMs;
    expiry = setTimeout(() => { void shutdown(); }, idleMs);
  };
  const hold = () => {
    clearTimeout(expiry);
    expiry = setTimeout(() => { void shutdown(); }, 330_000);
  };
  const operations: Record<string, (payload: unknown) => unknown> = {
    environment: async () => (environment = await session.effective()),
    status: () => ({ ...session.status(), environment, expiresAt: new Date(expiresAt).toISOString() }),
    observe: payload => session.observe(z.strictObject({
      scope: target.optional(), since: z.uuid().optional(), boxes: z.boolean().optional(),
    }).parse(payload)),
    inspect: payload => session.inspect(z.strictObject({ scope: target.optional(), boxes: z.boolean().optional() }).parse(payload)),
    "dashboard-inspect": () => {
      if (session.status().private) throw new RunnerError("private_capture_unavailable");
      return session.inspect();
    },
    act: payload => session.act(payload),
    resize: async payload => (environment = await session.resize(payload)),
    pause: () => session.pause(),
    resume: payload => session.resume(z.strictObject({ token: z.uuid() }).parse(payload).token),
    timeline: payload => {
      const { cursor, limit } = z.strictObject({
        cursor: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(200).default(50),
      }).parse(payload);
      return session.timeline(cursor, limit);
    },
    responsive: payload => session.responsive(payload),
    screenshot: payload => session.screenshot(payload),
    preview: payload => session.preview(z.strictObject({ confirmPageContent: z.literal(true) }).parse(payload).confirmPageContent),
    "record-start": payload => session.recordStart(payload),
    "record-stop": () => session.recordStop(),
    throttle: async payload => {
      const result = await session.throttle(payload);
      environment = await session.effective().catch(() => undefined);
      return result;
    },
    capabilities: () => session.capabilities(),
    console: () => session.consoleMessages(),
    storage: () => session.storageSummary(),
    close: () => ({ closed: true }),
  };
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    response.setHeader("cache-control", "no-store");
    const address = server.address();
    if (!address || typeof address === "string" || shuttingDown ||
        request.headers.host !== "127.0.0.1:" + address.port || request.headers.origin ||
        request.method !== "POST" || request.headers.authorization !== "Bearer " + token) {
      response.writeHead(403).end('{"code":"session_access_denied"}');
      return;
    }
    const operation = request.url?.slice(1) ?? "";
    if (!Object.hasOwn(operations, operation)) {
      response.writeHead(404).end('{"code":"unknown_session_operation"}');
      return;
    }
    const touches = operation !== "status";
    if (touches && started) hold();
    try {
      const result = await operations[operation](await body(request));
      response.end(JSON.stringify(result), () => {
        if (operation === "environment" && !started && !shuttingDown && Date.now() < readyBy) {
          started = true;
          reset();
        }
        if (operation === "close") void shutdown();
      });
    } catch (error) {
      response.writeHead(400).end(JSON.stringify({ code: error instanceof RunnerError ? error.code : errorCode(error) }));
    } finally { if (touches && started && !shuttingDown) reset(); }
  });
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(expiry);
    server.close();
    await rm(addressPath(id), { force: true }).catch(() => undefined);
    await session.close().catch(() => undefined);
  }
  try {
    await new Promise<void>((ready, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", ready);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new RunnerError("session_start_failed");
    const remaining = readyBy - Date.now();
    if (remaining <= 0) throw new RunnerError("session_start_timeout");
    await writeFile(addressPath(id), JSON.stringify({ ok: true, port: address.port, token, openedAt,
      profile: configuration.profile }), { mode: 0o600 });
    if (!started) expiry = setTimeout(() => { void shutdown(); }, Math.max(0, readyBy - Date.now()));
    process.once("SIGINT", () => { void shutdown(); });
    process.once("SIGTERM", () => { void shutdown(); });
  } catch (error) { await shutdown(); throw error; }
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) {
  const id = z.uuid().parse(process.argv[2]);
  const readyBy = z.coerce.number().int().positive().parse(process.argv[3]);
  void serve(id, readyBy).catch(async error => {
    const code = error instanceof RunnerError ? error.code : errorCode(error);
    if (Date.now() < readyBy) {
      await writeFile(addressPath(id), JSON.stringify({ ok: false, code }), { mode: 0o600 }).catch(() => undefined);
      if (Date.now() >= readyBy) await rm(addressPath(id), { force: true }).catch(() => undefined);
    }
    process.exitCode = 1;
  });
}
