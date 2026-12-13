import { readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { environment, name, RunnerError, type Environment } from "./contract.js";

const configFolder = (workspace: string) => join(workspace, ".browser", "environments");
export async function expandEnvironment(input: Environment, workspace = process.cwd()): Promise<Environment> {
  if (!input.preset) return input;
  const { preset, ...overrides } = input;
  const folder = configFolder(workspace);
  try {
    const root = await realpath(folder);
    const rootChild = relative(await realpath(workspace), root);
    if (!rootChild || isAbsolute(rootChild) || rootChild === ".." || rootChild.startsWith(".." + sep))
      throw new RunnerError("environment_path_escape");
    const original = join(root, name.parse(preset) + ".json");
    const path = await realpath(original);
    const child = relative(root, path);
    if (child === ".." || child.startsWith(".." + sep) || child !== preset + ".json")
      throw new RunnerError("environment_path_escape");
    const raw = await readFile(path, "utf8");
    if (raw.length > 64_000) throw new RunnerError("environment_too_large");
    const base = environment.omit({ id: true, preset: true }).parse(JSON.parse(raw));
    const values = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
    return environment.parse({ ...base, ...values, preset });
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    throw new RunnerError((error as NodeJS.ErrnoException).code === "ENOENT" ? "environment_missing" : "environment_invalid");
  }
}

export async function listEnvironments(workspace = process.cwd()) {
  const folder = configFolder(workspace);
  const files = await readdir(folder).catch(error => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  const ids = files.filter(file => file.endsWith(".json")).map(file => file.slice(0, -5))
    .filter(id => name.safeParse(id).success).sort();
  return Promise.all(ids.map(async id => ({ preset: id, environment: await expandEnvironment({ id, preset: id }, workspace) })));
}
