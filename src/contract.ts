import { z } from "zod";
import type { Locator } from "playwright";

export const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
const scalar = z.union([z.string().max(4096), z.number(), z.boolean(), z.null()]);
const timeout = z.number().int().min(1).max(300_000);
export const url = z.url({ protocol: /^https?$/ }).refine(value => {
  const parsed = new URL(value);
  return !parsed.username && !parsed.password;
}, "Embedded URL credentials are unsupported");
export const size = z.strictObject({
  width: z.number().int().min(1).max(8192),
  height: z.number().int().min(1).max(8192),
});
export const environment = z.strictObject({
  id: name,
  preset: name.optional(),
  engine: z.enum(["chromium", "firefox", "webkit"]).optional(),
  device: z.string().max(100).optional(),
  viewport: size.optional(),
  screen: size.optional(),
  deviceScaleFactor: z.number().min(0.5).max(5).optional(),
  userAgent: z.string().max(512).optional(),
  isMobile: z.boolean().optional(),
  hasTouch: z.boolean().optional(),
  locale: z.string().max(100).optional(),
  timezoneId: z.string().max(100).optional(),
  colorScheme: z.enum(["light", "dark", "no-preference"]).optional(),
  reducedMotion: z.enum(["reduce", "no-preference"]).optional(),
  offline: z.boolean().optional(),
  headed: z.boolean().optional(),
});
type Role = Parameters<Locator["getByRole"]>[0];
const role = z.string().regex(/^[a-z]+$/).transform(value => value as Role);
export const target = z.strictObject({
  role,
  name: z.string().max(512),
  includeHidden: z.boolean().optional(),
  within: z.string().min(1).max(512).optional(),
});
function directed<T extends z.ZodRawShape>(shape: T) {
  return z.union([
    z.strictObject({ ...shape, target, sensitive: z.boolean().optional() }),
    z.strictObject({ ...shape, ref: z.string().regex(/^@(?:f\d+)?e\d+$/), sensitive: z.boolean().optional() }),
  ]);
}
export const step = z.union([
  z.strictObject({ op: z.literal("goto"), url, sensitive: z.boolean().optional() }),
  directed({ op: z.literal("fill"), value: z.string().max(8192) }),
  directed({ op: z.literal(["click", "read"]) }),
  directed({ op: z.literal("press"), key: z.string().min(1).max(80) }),
]);

const origin = url.refine(value => new URL(value).origin === value, "Use a bare origin");
const field = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
export const capture = z.strictObject({
  network: z.strictObject({
    origins: z.array(origin).min(1).max(20),
    paths: z.array(z.string().startsWith("/").max(500)).max(30).optional(),
  }).optional(),
  dataLayer: z.strictObject({
    origins: z.array(origin).min(1).max(20).optional(),
    global: field.default("dataLayer"),
    fields: z.array(field).max(24).default(["event"]),
  }).optional(),
  maxEvents: z.number().int().min(1).max(2000).default(300),
}).refine(value => !value.dataLayer || !!(value.dataLayer.origins ?? value.network?.origins)?.length,
  "Data layer capture requires approved origins");
const match = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("network"), method: z.string().regex(/^[A-Z]+$/).optional(),
    origin: origin.optional(), path: z.string().startsWith("/").optional(),
    status: z.number().int().min(100).max(599).optional(),
    outcome: z.enum(["finished", "failed"]).optional(),
  }),
  z.strictObject({ source: z.literal("dataLayer"), event: z.string().max(256).optional() }),
]);
const window = z.strictObject({ fromStep: z.number().int().nonnegative(), durationMs: timeout });
export const check = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), target, equals: z.string().max(4096) }),
  z.strictObject({ kind: z.literal("url"), equals: url }),
  z.strictObject({ kind: z.literal("output"), field, equals: scalar }),
  z.strictObject({ kind: z.literal("count"), match, window, equals: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal("field"), match, window, field, equals: scalar }),
]);

export const job = z.strictObject({
  id: name,
  profile: name.optional(),
  environments: z.array(environment).min(1).max(24).optional(),
  locateOnlyVisible: z.boolean().default(false),
  allowMatrixWrites: z.boolean().default(false),
  recording: z.strictObject({
    mode: z.enum(["always", "retain-on-failure"]),
    format: z.enum(["mp4", "webm"]).default("mp4"),
    confirmPageContent: z.literal(true),
  }).optional(),
  capture: capture.optional(),
  work: z.union([
    z.strictObject({ steps: z.array(step).min(1).max(100) }),
    z.strictObject({ script: name, input: z.record(z.string(), z.json()).default({}) }),
  ]),
  checks: z.array(check).max(100).default([]),
}).superRefine((value, context) => {
  const environments = value.environments ?? [];
  if (new Set(environments.map(item => item.id)).size !== environments.length)
    context.addIssue({ code: "custom", message: "Environment IDs must be unique within a job" });
  if (environments.length > 1 && !value.allowMatrixWrites &&
      ("script" in value.work || value.work.steps.some(action => !["goto", "read"].includes(action.op))))
    context.addIssue({ code: "custom", message: "Matrix interactions require allowMatrixWrites" });
  if ("steps" in value.work && value.work.steps.some(action => "ref" in action))
    context.addIssue({ code: "custom", message: "Temporary references require a live observation" });
  if (value.recording && (value.profile || "script" in value.work || value.work.steps.some(action => action.sensitive)))
    context.addIssue({ code: "custom", path: ["recording"], message: "Recording requires an isolated, non-sensitive step job" });
});
export const jobs = z.array(job).min(1).max(100).refine(
  items => new Set(items.map(item => item.id)).size === items.length, "Job IDs must be unique",
);
export const batchOptions = z.strictObject({
  concurrency: z.number().int().min(1).max(8).default(1),
  timeoutMs: timeout.default(60_000),
}).default({ concurrency: 1, timeoutMs: 60_000 });
export const openOptions = z.strictObject({
  url, environment: environment.default({ id: "default" }), profile: name.optional(),
  capture: capture.optional(), locateOnlyVisible: z.boolean().default(false),
  timeoutMs: timeout.default(15_000),
  connection: z.discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("isolated") }),
    z.strictObject({ mode: z.literal("persistent"), directory: name }),
    z.strictObject({ mode: z.literal("attached"), browser: z.enum(["chrome", "msedge"]).default("chrome"),
      profile: z.string().regex(/^[\w .-]{1,60}$/).optional() }),
  ]).default({ mode: "isolated" }),
}).superRefine((value, context) => {
  if (value.connection.mode !== "isolated" && value.profile)
    context.addIssue({ code: "custom", path: ["profile"], message: "Saved state applies to isolated contexts" });
  if (value.connection.mode === "attached" && (Object.keys(value.environment).some(key => key !== "id") ||
    value.capture || value.locateOnlyVisible))
    context.addIssue({ code: "custom", path: ["connection"], message: "Attached tabs use existing browser settings" });
});
export const liveAction = z.strictObject({
  revision: z.uuid().optional(), steps: z.array(step).min(1).max(24),
  checks: z.array(check).max(24).default([]),
});

export type Environment = z.infer<typeof environment>;
export type Target = z.infer<typeof target>;
export type Step = z.infer<typeof step>;
export type Check = z.infer<typeof check>;
export type Capture = z.infer<typeof capture>;
export type Job = z.input<typeof job>;
export type OpenOptions = z.input<typeof openOptions>;
export type CheckResult = { index: number; status: "pass" | "fail" | "skipped" | "unknown" };
export type Execution = {
  action: "completed" | "blocked" | "error" | "unknown" | "skipped";
  verification: "verified" | "failed" | "unverified" | "unknown";
  checks: CheckResult[];
  executed: number;
  skipped: number;
  code?: string;
  output?: unknown;
};

export class RunnerError extends Error {
  constructor(readonly code: string) { super(code); }
}
