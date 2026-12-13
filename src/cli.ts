#!/usr/bin/env node
import { Command, CommanderError } from "commander";
import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { jobs, openOptions, RunnerError } from "./contract.js";
import { errorCode } from "./evidence.js";
import { readEvidence, run, videoFile } from "./run.js";
import { connectLive, listLiveSessions, startLive } from "./live-host.js";
import { configureProfile, importProfile, listProfiles, profileStatus, readProfile } from "./profile.js";
import { approveScript, listScripts, listScriptStatuses, scriptDigest } from "./script-catalog.js";
import { report } from "./report.js";
import { listEnvironments } from "./environments.js";
import { listRuns } from "./history.js";
import { serveDashboard } from "./dashboard.js";

const cli = new Command().name("runner").description("Explore and verify browser workflows with Playwright")
  .version("0.2.0").showHelpAfterError().exitOverride();
const output = (value: unknown) => { process.stdout.write(JSON.stringify(value) + "\n"); };
const parse = (value: string) => JSON.parse(value) as unknown;
async function input(file: string) {
  if (file !== "-") return parse(await readFile(file, "utf8"));
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return parse(Buffer.concat(chunks).toString("utf8"));
}
const engine = z.enum(["chromium", "firefox", "webkit"]);
function viewport(value: string) {
  const dimensions = /^(\d+)x(\d+)$/i.exec(value);
  if (!dimensions) throw new RunnerError("invalid_viewport");
  return { width: Number(dimensions[1]), height: Number(dimensions[2]) };
}
const sessionCommand = (name: string, description: string) =>
  cli.command(name).description(description).requiredOption("--session <id>", "Live session ID");

cli.command("run").description("Execute ordered jobs from a JSON file or stdin")
  .argument("[file]", "JSON job array", "-").option("--concurrency <n>", "Maximum active jobs", Number)
  .option("--timeout <ms>", "Batch deadline", Number).action(async (file, options) => {
    const abort = new AbortController();
    const cancel = () => abort.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
      const result = await run(z.array(z.any()).parse(await input(file)), {
        concurrency: options.concurrency, timeoutMs: options.timeout, signal: abort.signal,
      });
      output(result);
      if (result.some(item => item.action !== "completed" ||
          item.verification === "failed" || item.verification === "unknown")) process.exitCode = 1;
    } finally {
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
    }
  });
cli.command("open").description("Start a live session from a URL").argument("<url>")
  .option("--engine <name>").option("--device <name>").option("--environment <preset>").option("--viewport <widthxheight>")
  .option("--mobile").option("--touch").option("--headed").option("--locale <name>").option("--timezone <name>")
  .option("--offline").option("--color-scheme <scheme>").option("--reduced-motion <preference>")
  .option("--profile <name>").option("--capture <file>").option("--locate-only-visible")
  .option("--persistent <name>", "Use a dedicated local browser profile")
  .option("--attach <browser>", "Select explicitly shared tabs in Chrome or Edge")
  .option("--chrome-profile <name>", "Chrome or Edge profile for attachment")
  .option("--timeout <ms>", "Command deadline", Number)
  .action(async (url, options) => {
    if (options.persistent && options.attach || options.chromeProfile && !options.attach)
      throw new RunnerError("invalid_connection_options");
    const environment = Object.fromEntries(Object.entries({
      id: options.environment ?? "default", preset: options.environment,
      engine: options.engine ? engine.parse(options.engine) : undefined,
      device: options.device, viewport: options.viewport ? viewport(options.viewport) : undefined,
      isMobile: options.mobile, hasTouch: options.touch, headed: options.headed,
      locale: options.locale, timezoneId: options.timezone, offline: options.offline,
      colorScheme: options.colorScheme, reducedMotion: options.reducedMotion,
    }).filter(([, value]) => value !== undefined)) as { id: string };
    output(await startLive({
      url, profile: options.profile, capture: options.capture && await input(options.capture) as never,
      locateOnlyVisible: options.locateOnlyVisible, timeoutMs: options.timeout ?? (options.attach ? 120_000 : undefined),
      environment,
      connection: options.attach ? { mode: "attached", browser: z.enum(["chrome", "msedge"]).parse(options.attach),
        profile: options.chromeProfile } : options.persistent ? { mode: "persistent", directory: options.persistent } : undefined,
    }));
  });
sessionCommand("observe", "Read the live semantic snapshot").option("--since <revision>")
  .option("--scope <target-json>").option("--boxes").action(async options =>
    output(await connectLive(options.session, "observe", {
      since: options.since, scope: options.scope && parse(options.scope), boxes: options.boxes,
    })));
sessionCommand("inspect", "Read semantics without changing the observation revision").option("--scope <target-json>")
  .option("--boxes").action(async options => output(await connectLive(options.session, "inspect", {
    scope: options.scope && parse(options.scope), boxes: options.boxes,
  })));
sessionCommand("act", "Apply steps to the live page")
  .option("--revision <id>").option("--click <ref>").option("--file <json>")
  .action(async options => {
    if (Number(Boolean(options.click)) + Number(Boolean(options.file)) !== 1)
      throw new RunnerError("provide_click_or_file");
    const payload = options.file ? z.object({ steps: z.array(z.unknown()), checks: z.array(z.unknown()).optional(),
      revision: z.uuid().optional() }).strict().parse(await input(options.file)) :
      { steps: [{ op: "click", ref: options.click }], revision: undefined };
    const result = await connectLive(options.session, "act", { ...payload, revision: options.revision ?? payload.revision });
    output(result);
    const execution = result as { action?: string; verification?: string };
    if (execution.action !== "completed" || ["failed", "unknown"].includes(execution.verification ?? ""))
      process.exitCode = 1;
  });
sessionCommand("resize", "Resize the current page").argument("<width>", "", Number).argument("<height>", "", Number)
  .action(async (width, height, options) => output(await connectLive(options.session, "resize", { width, height })));
sessionCommand("pause", "Pause the session writer").action(async options =>
  output(await connectLive(options.session, "pause")));
sessionCommand("resume", "Resume with a handoff token").requiredOption("--token <token>")
  .action(async options => output(await connectLive(options.session, "resume", { token: options.token })));
sessionCommand("close", "Close the live session").action(async options => {
  try { output(await connectLive(options.session, "close")); }
  catch (error) {
    if (!(error instanceof RunnerError) || error.code !== "session_closed_or_expired") throw error;
    output({ closed: true });
  }
});
sessionCommand("timeline", "Read a page of live observations")
  .option("--cursor <n>", "", Number).option("--limit <n>", "", Number)
  .action(async options => output(await connectLive(options.session, "timeline", { cursor: options.cursor, limit: options.limit })));
sessionCommand("responsive", "Discover breakpoints and compare responsive layouts")
  .option("--file <json>").option("--widths <widths>", "Comma-separated viewport widths")
  .action(async options => {
    if (options.file && options.widths) throw new RunnerError("provide_widths_or_file");
    const request = options.file ? await input(options.file) : options.widths ?
      { widths: (options.widths as string).split(",").map(Number) } : {};
    output(await connectLive(options.session, "responsive", request));
  });
for (const operation of ["throttle", "screenshot", "record-start"] as const) {
  const description = { throttle: "Set Chromium network and CPU conditions",
    screenshot: "Save a masked screenshot", "record-start": "Start opt-in browser video" }[operation];
  sessionCommand(operation, description).requiredOption("--file <json>")
    .action(async options => output(await connectLive(options.session, operation, await input(options.file))));
}
for (const operation of ["record-stop", "capabilities", "console", "storage", "status"] as const) {
  sessionCommand(operation, "Read or finish " + operation)
    .action(async options => output(await connectLive(options.session, operation)));
}
cli.command("evidence").description("Read a page of retained batch observations").argument("<id>")
  .option("--cursor <n>", "", Number).option("--limit <n>", "", Number)
  .action(async (id, options) => output(await readEvidence(id, options.cursor, options.limit)));
cli.command("report").description("Write a shareable HTML summary of batch results")
  .argument("<results>").argument("<html>").action(async (results, html) => {
    await writeFile(html, report(await input(results)), { flag: "wx" });
    output({ written: true });
  });
cli.command("profile-import").description("Import a Playwright storage state into the local profile store")
  .argument("<profile>").argument("<file>").action(async (profile, file) => output(await importProfile(profile, file)));
cli.command("profile-configure").description("Configure a login probe and optional approved renewal script")
  .argument("<profile>").argument("<file>").action(async (profile, file) => output(await configureProfile(profile, await input(file))));
cli.command("profile-check").description("Refresh the profile’s validation status").argument("<profile>")
  .action(async profile => {
    try { await readProfile(profile, { force: true }); }
    catch (error) { if (!(error instanceof RunnerError)) throw error; }
    const status = await profileStatus(profile);
    output(status);
    if (status.status !== "ready") process.exitCode = 1;
  });
cli.command("profiles").description("List profile status without storage contents").action(async () => output(await listProfiles()));
cli.command("environments").description("List named environment presets").action(async () => output(await listEnvironments()));
cli.command("sessions").description("List live sessions").action(async () => output(await listLiveSessions()));
cli.command("runs").description("List recent batch outcomes").option("--limit <n>", "", Number)
  .action(async options => output(await listRuns(options.limit)));
cli.command("video-file").description("Resolve a retained video evidence ID").argument("<id>")
  .action(async id => output(await videoFile(id)));
cli.command("schema").description("Print the JSON Schema for a CLI input").argument("<type>", "jobs or open")
  .action(type => {
    const key = z.enum(["jobs", "open"]).parse(type);
    output(z.toJSONSchema(key === "jobs" ? jobs : openOptions, { io: "input", target: "draft-7" }));
  });
cli.command("list").description("List workspace script manifests without importing their code").action(async () => output(await listScripts()));
cli.command("script-digest").argument("<id>").action(async id => output(await scriptDigest(id)));
cli.command("script-approve").argument("<id>").argument("<digest>").action(async (id, digest) => output(await approveScript(id, digest)));
cli.command("dashboard").description("Start the local QA browser dashboard").option("--port <port>", "Loopback port", Number)
  .action(async options => {
    const dashboard = await serveDashboard({ port: options.port }, {
      sessions: listLiveSessions, runs: listRuns, profiles: listProfiles, scripts: listScriptStatuses, evidence: readEvidence,
      open: payload => startLive(openOptions.parse(payload)),
      session: (id, operation, payload) => connectLive(id, operation === "inspect" ? "dashboard-inspect" : operation, payload),
    });
    output({ url: dashboard.url });
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => { void dashboard.close().catch(() => undefined); });
    }
  });

try { await cli.parseAsync(); }
catch (error) {
  if (error instanceof CommanderError) process.exitCode = error.exitCode;
  else {
    const code = error instanceof RunnerError ? error.code : error instanceof SyntaxError ? "invalid_json" : errorCode(error);
    const issues = error instanceof z.ZodError ? error.issues.map(issue => ({ path: issue.path, code: issue.code })) : undefined;
    process.stderr.write(JSON.stringify({ code, issues }) + "\n");
    process.exitCode = 2;
  }
}
