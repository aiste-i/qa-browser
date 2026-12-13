import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dataDir } from "./profile.js";
import type { Result } from "./run.js";

const directory = join(dataDir, "runs");
const keep = 200;
export async function rememberRun(runId: string, results: Result[]) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const record = { runId, createdAt: new Date().toISOString(), results: results.map(({ output: _output, ...row }) => row) };
  await writeFile(join(directory, runId + ".json"), JSON.stringify(record), { flag: "wx", mode: 0o600 });
}

export async function listRuns(limit = 30) {
  if (!Number.isInteger(limit) || limit < 1 || limit > keep) throw new RangeError("Invalid run history limit");
  const files = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const records = await Promise.all(files.filter(file => file.isFile() && /^[a-f0-9-]{36}\.json$/.test(file.name))
    .map(file => readFile(join(directory, file.name), "utf8")
      .then(data => data.length <= 1_000_000 ? JSON.parse(data) : null).catch(() => null)));
  return records.filter(Boolean)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
}
