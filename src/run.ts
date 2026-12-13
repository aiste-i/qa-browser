import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile, stat, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { batchOptions, jobs, RunnerError, type Execution, type Job, type Step } from "./contract.js";
import { errorCode } from "./evidence.js";
import { dataDir, readProfile } from "./profile.js";
import { prepareScript } from "./script-catalog.js";
import { resolveEnvironment, Session } from "./session.js";
import { expandEnvironment } from "./environments.js";
import { rememberRun } from "./history.js";

export type RunOptions = { concurrency?: number; timeoutMs?: number; signal?: AbortSignal; workspace?: string };
export type Result = Execution & {
  runId: string; id: string; environmentId: string; effectiveEnvironment?: Awaited<ReturnType<Session["effective"]>>;
  evidenceId?: string; videoId?: string; recordingError?: "video_unavailable";
  elapsedMs: number; queueMs: number; truncated: boolean; captureTruncated: boolean;
};

const evidenceDirectory = join(dataDir, "evidence");
const videoDirectory = join(dataDir, "video");

export async function videoFile(id: string) {
  const key = z.uuid().parse(id);
  for (const format of ["mp4", "webm"]) {
    const path = join(videoDirectory, key + "." + format);
    if (await stat(path).then(info => info.isFile(), () => false)) return { path, format };
  }
  throw new RunnerError("video_unavailable");
}
async function saveEvidence(id: string, timeline: ReturnType<Session["timeline"]>) {
  await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });
  await writeFile(join(evidenceDirectory, id + ".json"), JSON.stringify(timeline), { flag: "wx", mode: 0o600 });
}

export async function readEvidence(id: string, cursor = 0, limit = 50) {
  const key = z.uuid().parse(id);
  z.number().int().nonnegative().parse(cursor);
  z.number().int().min(1).max(200).parse(limit);
  const record: { events: Array<{ sequence: number }>; coverage: unknown; truncated: boolean; captureTruncated?: boolean } =
    JSON.parse(await readFile(join(evidenceDirectory, key + ".json"), "utf8"));
  const available = record.events.filter(event => event.sequence > cursor);
  const events = available.slice(0, limit);
  return { events, coverage: record.coverage, cursor: events.at(-1)?.sequence ?? cursor,
    captureTruncated: record.captureTruncated ?? false,
    truncated: available.length > events.length || record.truncated };
}

export async function run(raw: readonly Job[], options: RunOptions = {}): Promise<Result[]> {
  const started = performance.now();
  const { signal: external, workspace, ...batch } = options;
  const { concurrency, timeoutMs } = batchOptions.parse(batch);
  const input = jobs.parse(raw);
  const runId = randomUUID();
  const deadline = started + timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = external ? AbortSignal.any([external, timeout]) : timeout;
  const matrices = await Promise.all(input.flatMap(job =>
    (job.environments ?? [{ id: "default" }]).map(async environment => ({
      job, environment: resolveEnvironment(await expandEnvironment(environment, workspace)),
    }))));
  if (matrices.length > 240) throw new RunnerError("batch_matrix_too_large");
  if (matrices.some(({ job, environment }) => job.recording?.format === "mp4" && environment.browser !== "chromium"))
    throw new RunnerError("mp4_requires_chromium");
  const profiles = new Map<string, ReturnType<typeof readProfile>>();
  const scripts = new Map<string, ReturnType<typeof prepareScript>>();
  for (const job of input) {
    if (job.profile && !profiles.has(job.profile)) profiles.set(job.profile, readProfile(job.profile, { signal }));
    if ("script" in job.work) scripts.set(job.id, prepareScript(job.work.script, job.work.input, workspace));
  }
  await Promise.allSettled<unknown>([...profiles.values(), ...scripts.values()]);
  const results: Result[] = Array.from({ length: matrices.length });
  let next = 0;
  async function worker() {
    while (next < matrices.length) {
      const position = next++;
      const { job, environment } = matrices[position];
      const queueEnd = performance.now();
      const base = { runId, id: job.id, environmentId: environment.id, queueMs: Math.round(queueEnd - started) };
      const steps = "steps" in job.work ? job.work.steps.length : 1;
      const blank = (action: Execution["action"], code: string): Result => ({
        ...base, action, code, verification: "unverified", executed: 0, skipped: steps,
        checks: job.checks.map((_, index) => ({ index, status: "skipped" })),
        elapsedMs: Math.round(performance.now() - queueEnd), truncated: false, captureTruncated: false,
      });
      if (signal.aborted || queueEnd >= deadline) {
        results[position] = blank("skipped", "run_interrupted");
        continue;
      }
      let session: Session | undefined;
      let onAbort: (() => void) | undefined;
      let videoPath: string | undefined;
      let keepVideo = false;
      try {
        const storage = job.profile ? await profiles.get(job.profile) : undefined;
        const script = await scripts.get(job.id);
        signal.throwIfAborted();
        session = await Session.create(environment, {
          ...job, storage, signal, timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
        });
        const active = session;
        onAbort = () => { void active.close().catch(() => undefined); };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
        let candidateVideo: string | undefined;
        if (job.recording) {
          candidateVideo = randomUUID();
          await mkdir(videoDirectory, { recursive: true, mode: 0o700 });
          videoPath = join(videoDirectory, candidateVideo + "." + job.recording.format);
          await session.recordStart({ path: videoPath, confirmPageContent: true });
        }
        const work = script ? { script } : { steps: (job.work as { steps: Step[] }).steps };
        const execution = await session.execute(work,
          job.checks, { deadline, signal });
        let recordingError: Result["recordingError"];
        if (job.recording) {
          const recorded = await session.recordStop().catch(() => undefined);
          const shouldRetain = job.recording.mode === "always" || execution.action !== "completed" ||
            execution.verification === "failed" || execution.verification === "unknown";
          keepVideo = shouldRetain && !!recorded && "bytes" in recorded && recorded.bytes > 0;
          if (shouldRetain && !keepVideo) recordingError = "video_unavailable";
        }
        const effectiveEnvironment = !signal.aborted ? await session.effective().catch(() => undefined) : undefined;
        const timeline = session.timeline(0, job.capture?.maxEvents ?? 0);
        let evidenceId: string | undefined;
        if (job.capture) {
          const id = randomUUID();
          await saveEvidence(id, timeline).then(() => { evidenceId = id; }, () => undefined);
        }
        results[position] = { ...base, ...execution, evidenceId, videoId: keepVideo ? candidateVideo : undefined,
          recordingError, effectiveEnvironment,
          code: execution.code ?? (job.capture && !evidenceId ? "evidence_unavailable" : undefined),
          elapsedMs: Math.round(performance.now() - queueEnd), truncated: timeline.truncated,
          captureTruncated: timeline.captureTruncated };
      } catch (error) {
        results[position] = signal.aborted ? blank("skipped", "run_interrupted") :
          blank(error instanceof RunnerError ? "blocked" : "error",
            error instanceof RunnerError ? error.code : errorCode(error));
      } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
        await session?.close().catch(() => undefined);
        if (videoPath && !keepVideo) await rm(videoPath, { force: true }).catch(() => undefined);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, matrices.length) }, worker));
  await rememberRun(runId, results).catch(() => undefined);
  return results;
}
