import { createHash } from "node:crypto";
import { readFile, readdir, realpath, mkdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { Ajv, type AnySchema, type ValidateFunction } from "ajv";
import type { Page } from "playwright";
import { name, RunnerError } from "./contract.js";
import { dataDir } from "./profile.js";

const manifestSchema = z.strictObject({
  id: name, description: z.string().max(512), runnerVersion: z.enum(["0.1.0", "0.2.0"]),
  entry: z.string().endsWith(".mjs"), files: z.array(z.string()).max(100).default([]),
  origins: z.array(z.url({ protocol: /^https?$/ })).min(1).max(20),
  effects: z.enum(["read", "write"]), digest: z.string().regex(/^[a-f0-9]{64}$/),
  inputSchema: z.record(z.string(), z.json()).optional(),
  outputSchema: z.record(z.string(), z.json()).optional(),
});
type Manifest = z.infer<typeof manifestSchema>;
type Script = (args: { page: Page; input: Record<string, unknown>; signal: AbortSignal; log: (message: string) => void })
  => Promise<unknown>;

async function descendant(directory: string, file: string) {
  const resolved = await realpath(resolve(directory, file));
  const child = relative(directory, resolved);
  if (!child || isAbsolute(child) || child === ".." || child.startsWith(".." + sep))
    throw new RunnerError("script_path_escape");
  return resolved;
}

async function manifests(workspace: string) {
  const folder = join(workspace, ".browser", "scripts");
  const names = await readdir(folder).catch(error => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  if (!names.length) return [];
  const directory = await descendant(await realpath(workspace), relative(workspace, folder));
  const seen = new Set<string>();
  const result = [];
  for (const file of names.filter(file => file.endsWith(".json")).sort()) {
    const path = await descendant(directory, file);
    const manifest = manifestSchema.parse(JSON.parse(await readFile(path, "utf8")));
    if (seen.has(manifest.id)) throw new RunnerError("duplicate_script");
    seen.add(manifest.id);
    result.push({ manifest, directory });
  }
  return result;
}

export async function listScripts(workspace = process.cwd()) {
  return (await manifests(workspace)).map(({ manifest }) => manifest);
}

export async function listScriptStatuses(workspace = process.cwd()) {
  const found = await listScripts(workspace);
  return Promise.all(found.map(async ({ id, description, effects, runnerVersion }) => {
    const approved = await inspect(id, workspace).then(async artifact =>
      artifact.digest === artifact.manifest.digest &&
      await readFile(artifact.approval, "utf8").catch(() => undefined) === artifact.digest, () => false);
    return { id, description, effects, runnerVersion, approved };
  }));
}

async function inspect(id: string, workspace: string) {
  const item = (await manifests(workspace)).find(item => item.manifest.id === id);
  if (!item) throw new RunnerError("script_missing");
  const { directory, manifest } = item;
  const hash = createHash("sha256");
  const { digest: _digest, ...metadata } = manifest;
  hash.update(JSON.stringify(metadata));
  const files = new Map<string, Buffer>();
  let total = 0;
  for (const file of [...new Set([manifest.entry, ...manifest.files])].sort()) {
    if (isAbsolute(file) || file.split(/[\\/]/).includes("..")) throw new RunnerError("script_path_escape");
    hash.update(JSON.stringify(file));
    const bytes = await readFile(await descendant(directory, file));
    total += bytes.length;
    if (total > 10_000_000) throw new RunnerError("script_artifact_too_large");
    files.set(file, bytes);
    hash.update(createHash("sha256").update(bytes).digest());
  }
  const digest = hash.digest("hex");
  const workspaceId = createHash("sha256").update(await realpath(workspace)).digest("hex");
  const approval = join(dataDir, "script-approvals", workspaceId + "." + id);
  return { digest, manifest, files, approval };
}

export async function scriptDigest(id: string, workspace = process.cwd()) {
  const { digest } = await inspect(name.parse(id), workspace);
  return { digest };
}

export async function approveScript(id: string, digest: string, workspace = process.cwd()) {
  const script = await inspect(name.parse(id), workspace);
  if (digest !== script.digest || digest !== script.manifest.digest) throw new RunnerError("script_digest_changed");
  await mkdir(join(dataDir, "script-approvals"), { recursive: true, mode: 0o700 });
  await writeFile(script.approval, digest, { mode: 0o600 });
  return { id, digest, approved: true };
}

function originsGuard(page: Page, manifest: Manifest) {
  const allowed = new Set(manifest.origins.map(value => new URL(value).origin));
  return page.context().route("**/*", route => allowed.has(new URL(route.request().url()).origin) ?
    route.continue() : route.abort("blockedbyclient"));
}

export async function prepareScript(id: string, input: Record<string, unknown>, workspace = process.cwd()) {
  const preflight = await inspect(id, workspace);
  const approved = await readFile(preflight.approval, "utf8").catch(() => undefined);
  if (approved !== preflight.digest || preflight.digest !== preflight.manifest.digest)
    throw new RunnerError("script_not_approved");
  const validator = new Ajv({ strict: true, addUsedSchema: false });
  let inputMatches: ValidateFunction | undefined;
  let outputMatches: ValidateFunction | undefined;
  try {
    if (preflight.manifest.inputSchema) inputMatches = validator.compile(preflight.manifest.inputSchema as AnySchema);
    if (preflight.manifest.outputSchema) outputMatches = validator.compile(preflight.manifest.outputSchema as AnySchema);
  } catch { throw new RunnerError("script_schema_invalid"); }
  if (inputMatches && !inputMatches(input)) throw new RunnerError("script_input_invalid");
  return async ({ page, signal }: { page: Page; signal: AbortSignal }) => {
    const script = await inspect(id, workspace);
    if (script.digest !== approved) throw new RunnerError("script_digest_changed");
    const root = join(dataDir, "script-executions");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(root, "run-"));
    const remove = () => rm(directory, { recursive: true, force: true });
    const abort = () => { void remove().catch(() => undefined); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      for (const [file, bytes] of script.files) {
        signal.throwIfAborted();
        const path = resolve(directory, file);
        const child = relative(directory, path);
        if (!child || isAbsolute(child) || child === ".." || child.startsWith(".." + sep))
          throw new RunnerError("script_path_escape");
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      }
      await originsGuard(page, script.manifest);
      signal.throwIfAborted();
      const entry = pathToFileURL(join(directory, script.manifest.entry));
      const module = await import(entry.href) as { run?: Script };
      if (typeof module.run !== "function") throw new RunnerError("script_missing_run");
      signal.throwIfAborted();
      const output = await module.run({ page, signal, input: structuredClone(input), log: () => undefined });
      const result = z.json().parse(output);
      if (outputMatches && !outputMatches(result)) throw new RunnerError("script_output_invalid");
      return result;
    } finally {
      signal.removeEventListener("abort", abort);
      await remove().catch(() => undefined);
    }
  };
}
