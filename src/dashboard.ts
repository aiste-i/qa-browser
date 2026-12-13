import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import { openOptions, RunnerError, size } from "./contract.js";
import { Evidence } from "./evidence.js";

type SessionOperation = "inspect" | "environment" | "timeline" | "resize" | "preview" | "console" | "storage";
export type DashboardSources = {
  sessions(): Promise<unknown>;
  runs(): Promise<unknown>;
  profiles(): Promise<unknown>;
  scripts(): Promise<unknown>;
  session(id: string, operation: SessionOperation, payload: unknown): Promise<unknown>;
  evidence(id: string, cursor: number, limit: number): Promise<unknown>;
  open?(payload: unknown): Promise<unknown>;
};

const label = z.string().max(512);
const uuid = z.uuid();
const environment = z.object({
  id: label.optional(), engine: label.optional(), device: label.optional(), locale: label.optional(),
  viewport: size.optional(), configuredViewport: size.nullable().optional(),
  colorScheme: label.optional(), offline: z.boolean().optional(), hasTouch: z.boolean().optional(),
});
const checks = z.array(z.object({ index: z.number().int().nonnegative(), status: label })).max(240);
const execution = z.object({ action: label, verification: label, code: label.optional(), checks: checks.optional() });
const sessionRow = z.object({
  id: uuid, status: label.optional(), profile: label.optional(), openedAt: label.optional(),
  expiresAt: label.optional(), environment: environment.optional(),
  connection: label.optional(), durationMs: z.number().nonnegative().optional(),
  private: z.boolean().optional(),
  activeStep: z.number().int().nonnegative().nullish(),
  lastExecution: execution.nullish(),
  capture: z.object({ networkCount: z.number().optional(), eventCount: z.number().optional(),
    failedRequests: z.number().optional() }).optional(),
});
const resultRow = z.object({
  id: label, runId: uuid.optional(), environmentId: label, action: label, verification: label,
  elapsedMs: z.number().optional(), queueMs: z.number().optional(), code: label.optional(),
  evidenceId: uuid.optional(), effectiveEnvironment: environment.optional(),
  checks: checks.optional(),
});
const storedRun = z.object({ runId: uuid, createdAt: label.optional(), results: z.array(resultRow).max(240) });
const profile = z.object({
  id: label.optional(), name: label.optional(), profile: label.optional(), status: label.optional(),
  validatedAt: z.union([z.string().max(80), z.number()]).optional(), checkedAt: label.optional(),
});
const script = z.object({
  id: label, description: label.optional(), approved: z.boolean().optional(),
  approval: label.optional(), effects: label.optional(),
});
const timeline = z.object({
  events: z.array(z.unknown()).max(200), cursor: z.number().int().nonnegative(), truncated: z.boolean(),
  captureTruncated: z.boolean().optional(),
  coverage: z.object({ network: label.optional(), dataLayer: label.optional() }).optional(),
});
const snapshot = z.object({
  title: label.optional(), url: z.string().max(8192).optional(), snapshot: z.string().max(16_000), truncated: z.boolean().optional(),
});
const consoleData = z.object({ available: z.boolean(), messages: z.array(z.object({
  level: label.optional(), type: label.optional(), text: z.string().max(500),
})).max(500).optional() });
const storageData = z.object({ available: z.boolean(), cookieCount: z.number().optional(),
  originCount: z.number().optional(), localStorageKeyCount: z.number().optional() });
const previewData = z.object({
  mime: z.literal("image/png"), data: z.string().max(2_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
const previewRequest = z.strictObject({ confirmPageContent: z.literal(true) });
const dashboardOpen = openOptions.pick({ url: true, profile: true, environment: true }).strict();
const openRequest = z.strictObject({ confirmed: z.literal(true), options: dashboardOpen });
const paging = z.object({
  cursor: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const evidence = new Evidence();
const publicText = (value: string) => evidence.text(value, 16_000);

function publicRows<T>(value: unknown, schema: z.ZodType<T>, max: number) {
  if (!Array.isArray(value)) return null;
  return value.slice(0, max).flatMap(item => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

function publicRuns(value: unknown) {
  const groupedPresent = Array.isArray(value) && value.some(item => storedRun.safeParse(item).success);
  if (groupedPresent) return publicRows(value, storedRun, 40);
  const flat = publicRows(value, resultRow, 240);
  if (!flat) return null;
  const groups = new Map<string, z.infer<typeof storedRun>>();
  for (const result of flat) {
    if (!result.runId) continue;
    const group = groups.get(result.runId) ?? { runId: result.runId, results: [] };
    group.results.push(result);
    groups.set(result.runId, group);
  }
  return [...groups.values()];
}

function scrubStrings(value: unknown): unknown {
  if (typeof value === "string") return publicText(value);
  if (Array.isArray(value)) return value.map(scrubStrings);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubStrings(item)]));
  return value;
}

function publicTimeline(value: unknown) {
  const data = timeline.parse(value);
  return { ...data, events: data.events.map(event => evidence.json(event)) };
}

async function jsonBody(request: IncomingMessage) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new RunnerError("invalid_dashboard_payload");
  let length = 0;
  const parts: Buffer[] = [];
  for await (const chunk of request) {
    const part = Buffer.from(chunk);
    length += part.length;
    if (length > 4096) throw new RunnerError("invalid_dashboard_payload");
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
}

export async function serveDashboard(options: { port?: number }, sources: DashboardSources) {
  const port = z.number().int().min(0).max(65_535).parse(options.port ?? 0);
  const token = randomBytes(32).toString("hex");
  const authorization = Buffer.from("Bearer " + token);
  let sequence = 0;
  let fingerprint = "";
  let gathering: Promise<string> | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;
  const watchers = new Map<ServerResponse, number>();
  let opening = false;
  let origin = "";
  let host = "";
  async function gatherState() {
    const [sessions, runs, profiles, scripts] = await Promise.allSettled([
      sources.sessions(), sources.runs(), sources.profiles(), sources.scripts(),
    ]);
    const state = {
      canOpen: typeof sources.open === "function",
      sessions: sessions.status === "fulfilled" ? publicRows(sessions.value, sessionRow, 100) : null,
      runs: runs.status === "fulfilled" ? publicRuns(runs.value) : null,
      profiles: profiles.status === "fulfilled" ? publicRows(profiles.value, profile, 100) : null,
      scripts: scripts.status === "fulfilled" ? publicRows(scripts.value, script, 100) : null,
    };
    const encoded = JSON.stringify(state);
    if (fingerprint !== encoded) {
      fingerprint = encoded;
      sequence++;
    }
    return JSON.stringify(scrubStrings({ ...state, sequence }));
  }
  function summary() {
    return gathering ??= gatherState().finally(() => { gathering = undefined; });
  }
  async function broadcast() {
    if (!watchers.size) return;
    const data = await summary();
    for (const [response, previous] of watchers) {
      if (response.destroyed || response.writableNeedDrain) continue;
      if (sequence !== previous) {
        response.write("id: " + sequence + "\ndata: " + data + "\n\n");
        watchers.set(response, sequence);
      } else response.write(": heartbeat\n\n");
    }
  }
  const server = createServer({ headersTimeout: 5000, requestTimeout: 8000, maxHeaderSize: 8192 }, async (request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("content-security-policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const json = (status: number, data: unknown) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(data));
    };
    if (!host || request.headers.host !== host || request.headers.origin && request.headers.origin !== origin) {
      json(403, { code: "dashboard_origin_denied" });
      return;
    }
    let url: URL;
    try { url = new URL(request.url ?? "/", origin); }
    catch { json(400, { code: "invalid_dashboard_route" }); return; }
    if (url.origin !== origin) {
      json(403, { code: "dashboard_origin_denied" });
      return;
    }
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/dashboard.css" || url.pathname === "/dashboard.js")) {
      const assets: Record<string, [string, string]> = {
        "/": ["text/html", dashboardHtml], "/dashboard.css": ["text/css", dashboardCss],
        "/dashboard.js": ["text/javascript", "(" + dashboardClient.toString() + ")();"],
      };
      const [type, content] = assets[url.pathname];
      response.writeHead(200, { "content-type": type + "; charset=utf-8" }).end(content);
      return;
    }
    const supplied = Buffer.from(request.headers.authorization ?? "");
    if (supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
      json(401, { code: "dashboard_access_denied" });
      return;
    }
    try {
      if (request.method === "GET" && url.pathname === "/api/state") {
        const state = await summary();
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(state);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/events") {
        if (watchers.size >= 8) { json(429, { code: "dashboard_stream_limit" }); return; }
        response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        response.flushHeaders();
        watchers.set(response, 0);
        response.once("close", () => {
          watchers.delete(response);
          if (!watchers.size) { clearInterval(ticker); ticker = undefined; }
        });
        if (!ticker) ticker = setInterval(() => { void broadcast().catch(() => undefined); }, 3500);
        await broadcast().catch(() => response.destroy());
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/session" && sources.open) {
        const { options } = openRequest.parse(await jsonBody(request));
        if (opening) { json(409, { code: "dashboard_open_in_progress" }); return; }
        opening = true;
        try {
          const value = await sources.open({ ...options, connection: { mode: "isolated" } });
          const launched = z.object({ session: uuid, environment: environment.optional() }).parse(value);
          json(201, scrubStrings(launched));
        } finally { opening = false; }
        return;
      }
      const selected = /^\/api\/session\/([a-f0-9-]+)\/(inspect|environment|timeline|resize|preview|console|storage)$/.exec(url.pathname);
      if (selected) {
        const id = uuid.parse(selected[1]);
        const operation = selected[2] as SessionOperation;
        const needsBody = operation === "resize" || operation === "preview";
        if (request.method !== (needsBody ? "POST" : "GET")) {
          json(405, { code: "dashboard_method_denied" });
          return;
        }
        const payload = operation === "resize" ? size.parse(await jsonBody(request))
          : operation === "preview" ? previewRequest.parse(await jsonBody(request))
          : operation === "timeline" ? paging.parse(Object.fromEntries(url.searchParams)) : {};
        const value = await sources.session(id, operation, payload);
        const data = operation === "timeline" ? publicTimeline(value)
          : operation === "inspect" ? snapshot.parse(value)
          : operation === "preview" ? previewData.parse(value)
          : operation === "console" ? consoleData.parse(value)
          : operation === "storage" ? storageData.parse(value)
          : environment.parse(value);
        json(200, operation === "preview" ? data : scrubStrings(data));
        return;
      }
      const retained = /^\/api\/evidence\/([a-f0-9-]+)$/.exec(url.pathname);
      if (request.method === "GET" && retained) {
        const { cursor, limit } = paging.parse(Object.fromEntries(url.searchParams));
        json(200, publicTimeline(await sources.evidence(uuid.parse(retained[1]), cursor, limit)));
        return;
      }
      json(404, { code: "dashboard_route_unavailable" });
    } catch (error) {
      const code = error instanceof RunnerError && /^[a-z0-9_]{1,80}$/.test(error.code) ? error.code
        : error instanceof z.ZodError || error instanceof SyntaxError ? "invalid_dashboard_data" : "dashboard_source_unavailable";
      json(400, { code });
    }
  });
  server.maxConnections = 32;
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", ready);
  });
  const address = server.address();
  if (typeof address !== "object" || !address) {
    server.close();
    throw new RunnerError("dashboard_address_unavailable");
  }
  host = "127.0.0.1:" + address.port;
  origin = "http://" + host;
  return {
    url: origin + "/#token=" + token,
    close: () => new Promise<void>(resolve => {
      clearInterval(ticker);
      for (const response of watchers.keys()) response.end();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

const dashboardHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browser runner dashboard</title><link rel="stylesheet" href="/dashboard.css"><script defer src="/dashboard.js"></script></head>
<body>
<a class="skip" href="#main">Skip to dashboard</a>
<header class="masthead"><div class="masthead-inner"><a class="brand" href="#main"><span class="brand-icon" aria-hidden="true"></span> Browser runner</a>
<nav aria-label="Dashboard"><a href="#sessions">Sessions</a><a href="#runs">Runs</a><a href="#profiles">Profiles</a><a href="#scripts">Scripts</a></nav>
<p id="connection" class="connection" role="status">Connecting</p></div></header>
<main id="main">
  <div class="page-title"><h1>Browser QA</h1><button id="refresh" type="button" class="secondary">Refresh</button></div>
  <p id="dashboard-error" class="notice" role="alert" hidden></p>
  <section class="summary" aria-label="Run summary">
    <a class="stat" href="#sessions"><span>Live sessions</span><strong id="session-count">Unavailable</strong></a>
    <a class="stat" href="#runs"><span>Recent runs</span><strong id="run-count">Unavailable</strong></a>
    <a class="stat" href="#runs"><span>Results needing attention</span><strong id="attention-count">Unavailable</strong></a>
  </section>
  <div class="workspace">
    <div class="stack">
      <section id="sessions" class="panel"><div class="section-title"><h2>Live sessions</h2>
        <button id="compare-views" class="secondary" type="button" hidden>Compare views</button></div>
        <details id="new-session" class="launch" hidden><summary>Open a session</summary>
          <form id="open-session" class="launch-form">
            <label class="launch-wide">Page URL<input name="url" type="url" required maxlength="8192" placeholder="https://example.test"></label>
            <div><label for="open-profile">Profile</label><select name="profile" id="open-profile"><option value="">No profile</option></select></div>
            <div><label for="open-engine">Browser</label><select name="engine" id="open-engine"><option value="">Automatic</option><option value="chromium">Chromium</option><option value="firefox">Firefox</option><option value="webkit">WebKit</option></select></div>
            <label>Device preset<input name="device" list="devices" maxlength="100"><datalist id="devices"><option value="iPhone 13"></option><option value="Pixel 7"></option><option value="iPad Pro 11"></option></datalist></label>
            <div><label for="open-color">Color scheme</label><select name="colorScheme" id="open-color"><option value="">Browser default</option><option value="light">Light</option><option value="dark">Dark</option></select></div>
            <label>Viewport width<input name="width" type="number" min="1" max="8192"></label>
            <label>Viewport height<input name="height" type="number" min="1" max="8192"></label>
            <div><label for="open-touch">Touch input</label><select name="hasTouch" id="open-touch"><option value="">Browser or device default</option><option value="yes">Enabled</option><option value="no">Disabled</option></select></div>
            <div><label for="open-mobile">Mobile layout</label><select name="isMobile" id="open-mobile"><option value="">Browser or device default</option><option value="yes">Enabled</option><option value="no">Disabled</option></select></div>
            <label>Locale<input name="locale" placeholder="en-GB" maxlength="100"></label>
            <label>Time zone<input name="timezoneId" placeholder="Europe/Vilnius" maxlength="100"></label>
            <label class="launch-wide confirmation"><input name="confirm" type="checkbox" required> Open this URL in a new isolated browser session</label>
            <button type="submit" class="secondary launch-submit">Open session</button>
            <p id="launch-status" class="muted launch-wide" role="status"></p>
          </form>
        </details><div id="session-list" class="list"></div></section>
      <section id="runs" class="panel"><div class="section-title"><h2>Environment comparison</h2></div><div id="run-list" class="list"></div></section>
    </div>
    <section class="panel inspection" aria-labelledby="inspector-heading">
      <div class="section-title"><h2 id="inspector-heading" tabindex="-1">Inspector</h2><button id="clear-detail" class="secondary" type="button" hidden>Clear</button></div>
      <div id="detail"><p class="empty">Select a session or an environment.</p></div>
    </section>
  </div>
  <div class="workspace resources">
    <section id="profiles" class="panel"><div class="section-title"><h2>Profiles</h2></div><div id="profile-list" class="list"></div></section>
    <section id="scripts" class="panel"><div class="section-title"><h2>Workspace scripts</h2></div><div id="script-list" class="list"></div></section>
  </div>
</main></body></html>`;

const dashboardCss = `
:root{color-scheme:light;--surface:#fff;--page:#f4f6f7;--ink:#182734;--sub:#526372;--line:#dce4e8;--accent:#17586e;--accent-bg:#e9f4f7;--danger:#a42d26;--danger-bg:#fceee9;--warn:#7e4c00;--warn-bg:#fff2dc;--good:#1d6452;--good-bg:#e8f5ed;font:15px/1.5 "Segoe UI",Inter,system-ui,sans-serif}
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
html{scroll-margin:1rem}
body{margin:0;background:var(--page);color:var(--ink)}
button,input,select{font:inherit}
a{color:inherit}
button{cursor:pointer}
button:disabled{cursor:default;opacity:.65}
:focus-visible{outline:2px solid #19748c;outline-offset:3px}
.skip{position:absolute;left:1rem;top:1rem;z-index:5;transform:translateY(-200%);background:var(--surface);padding:.5rem}.skip:focus{transform:none}
.masthead{background:#102f3c;color:#fff}
.masthead-inner{max-width:92rem;margin:auto;display:flex;align-items:center;gap:2.5rem;padding:0 clamp(1rem,3vw,2.5rem);min-height:4rem}
.brand{display:flex;align-items:center;gap:.65rem;white-space:nowrap;font-weight:650;text-decoration:none}
.brand-icon{width:1.35rem;height:1.08rem;position:relative;border:1.5px solid #9ed5e4;border-radius:.2rem}
.brand-icon::before{content:"";position:absolute;top:.24rem;width:100%;border-top:1.5px solid #9ed5e4}
.brand-icon::after{content:"";position:absolute;top:.46rem;left:.28rem;width:.28rem;height:.28rem;border:solid #9ed5e4;border-width:1.5px 1.5px 0 0;transform:rotate(45deg)}
nav{display:flex;align-items:center;gap:1.25rem}
nav a{color:#d7e6ea;text-decoration:none;font-size:.88rem}nav a:hover{text-decoration:underline}
.connection{margin-left:auto;color:#d7e6ea;font-size:.82rem;white-space:nowrap}
.connection::before{content:"";display:inline-block;width:.48rem;height:.48rem;border-radius:50%;margin-right:.5rem;background:#efac71;vertical-align:.08rem}
.connection[data-online="true"]::before{background:#8cddaa}
main{max-width:92rem;margin:auto;padding:1.7rem clamp(1rem,3vw,2.5rem) 3rem}
.page-title,.section-title{display:flex;justify-content:space-between;align-items:center;gap:1rem}
h1,h2,h3,p{margin:0}
h1{font-size:clamp(1.7rem,3.8vw,2.65rem);letter-spacing:-.04em;font-weight:650}
h2{font-size:1.05rem;font-weight:650}
h3{font-size:1rem;font-weight:650;overflow-wrap:anywhere}
.summary{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.8rem;margin:1.3rem 0}
.stat,.panel{background:var(--surface);border:1px solid var(--line);border-radius:.7rem;min-width:0}
.stat{padding:.8rem 1rem;text-decoration:none}
.stat:hover{border-color:#81aab7}
.stat span{display:block;color:var(--sub);font-size:.82rem}
.stat strong{display:block;font-size:clamp(1rem,3vw,1.6rem);font-weight:650;letter-spacing:-.035em;margin-top:.18rem}
.workspace{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:1rem;align-items:start}
.stack{display:grid;gap:1rem;min-width:0}
.resources{margin-top:1rem;align-items:stretch}
.section-title{min-height:3.3rem;padding:.7rem 1rem;border-bottom:1px solid var(--line)}
.list{min-width:0}
.list>div+div{border-top:1px solid var(--line)}
.empty,.list-line,.run-block{padding:.85rem 1rem}
.empty,.muted,.caption{color:var(--sub)}
.muted,.caption{font-size:.84rem;overflow-wrap:anywhere}
.list-line{display:flex;gap:.8rem;align-items:center;justify-content:space-between}
.row-actions{display:flex;align-items:center;gap:.65rem}
.secondary,.tab,.inline-button{border:1px solid var(--line);background:var(--surface);color:var(--ink);border-radius:.4rem;padding:.4rem .7rem;white-space:nowrap;font-size:.84rem}
.secondary:hover,.tab:hover,.inline-button:hover{background:var(--accent-bg);border-color:#81aab7}
.inline-button{padding:.26rem .55rem}
.pill{display:inline-flex;align-items:center;border-radius:2rem;padding:.13rem .5rem;font-size:.76rem;white-space:nowrap;color:var(--sub);background:#edf1f3}
.pill[data-tone="good"]{color:var(--good);background:var(--good-bg)}
.pill[data-tone="warn"]{color:var(--warn);background:var(--warn-bg)}
.pill[data-tone="danger"]{color:var(--danger);background:var(--danger-bg)}
.table-scroll{overflow:auto}
table{width:100%;text-align:left;border-collapse:collapse;font-size:.84rem}
th,td{padding:.46rem .38rem;vertical-align:middle}
thead th{font-weight:600;color:var(--sub);white-space:nowrap}
tbody td,tbody th{border-top:1px solid var(--line)}
tbody th{font-weight:600}
td:first-child,th:first-child{padding-left:0}td:last-child,th:last-child{padding-right:0}
.run-block h3{margin-bottom:.55rem}.run-block h3 .muted{margin-left:.5rem;font-weight:400}
.inspection #detail{min-height:12rem}
.detail-header,.detail-content{padding:.85rem 1rem}
.detail-header{border-bottom:1px solid var(--line)}
.detail-header p{margin-top:.25rem}
.tabs,.toolbar{display:flex;flex-wrap:wrap;gap:.42rem}
.tabs{margin-top:.65rem}
.tab[aria-pressed="true"]{color:var(--accent);border-color:#9fc4d0;background:var(--accent-bg);font-weight:650}
.toolbar{margin:.65rem 0;align-items:end}
.toolbar label{font-size:.8rem;color:var(--sub)}
.toolbar input,.toolbar select{display:block;max-width:100%;border:1px solid var(--line);border-radius:.35rem;padding:.34rem .45rem;background:var(--surface);color:var(--ink)}
.toolbar input{width:5.5rem}.toolbar button{height:2.1rem}
.coverage{display:flex;flex-wrap:wrap;gap:.35rem .65rem;margin-bottom:.6rem;font-size:.82rem}
.event-name{overflow-wrap:anywhere;min-width:5rem}.event-payload{overflow-wrap:anywhere;line-height:1.35;max-width:26ch}
.snapshot{white-space:pre-wrap;overflow-wrap:anywhere;max-height:24rem;overflow:auto;background:#f0f4f5;border:1px solid var(--line);padding:.6rem;border-radius:.4rem}
.preview{max-width:100%;border:1px solid var(--line);border-radius:.4rem;margin-top:.65rem}
.notice{margin:.6rem 0;padding:.6rem .75rem;background:var(--danger-bg);color:var(--danger);border-radius:.4rem;font-size:.88rem}
.launch{border-bottom:1px solid var(--line);padding:.55rem 1rem}
.launch summary{cursor:pointer;width:max-content;color:var(--accent);font-weight:600;font-size:.88rem}
.launch-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.55rem .65rem;margin:.75rem 0 .4rem}
.launch-form label{color:var(--sub);font-size:.8rem;min-width:0}
.launch-form>div{min-width:0}
.launch-form input:not([type="checkbox"]),.launch-form select{display:block;width:100%;margin-top:.15rem;min-height:2rem;color:var(--ink);background:var(--surface);border:1px solid var(--line);border-radius:.35rem;padding:.28rem .4rem}
.launch-wide{grid-column:1/-1}
.confirmation{display:flex;align-items:center;gap:.45rem}
.launch-submit{justify-self:start}
.compare-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.5rem}
.compare-grid select{width:100%;margin-bottom:.4rem;border:1px solid var(--line);border-radius:.35rem;padding:.3rem;background:var(--surface);color:var(--ink)}
.compare-pane{min-width:0;max-height:23rem;overflow:auto;background:#e9eef0;border:1px solid var(--line);border-radius:.35rem}
.compare-pane:empty{height:5rem}
.compare-pane img{display:block;max-width:none}
.compare-tools label:not(:first-child){display:flex;align-items:center;gap:.3rem}
.compare-tools input[type="checkbox"]{width:auto}
@media(max-width:53rem){.masthead-inner{flex-wrap:wrap;gap:.4rem .9rem;padding-block:.55rem}.masthead-inner nav{order:3;flex:0 0 100%;gap:1rem}.workspace{grid-template-columns:1fr}.inspection{scroll-margin-top:.75rem}.summary{gap:.42rem}.stat{padding:.52rem .55rem}.stat span{font-size:.75rem}}
@media(prefers-reduced-motion:no-preference){html{scroll-behavior:smooth}}
`;

function dashboardClient() {
  type Environment = z.infer<typeof environment>;
  type Session = z.infer<typeof sessionRow>;
  type Result = z.infer<typeof resultRow>;
  type Run = z.infer<typeof storedRun>;
  type Profile = z.infer<typeof profile>;
  type Script = z.infer<typeof script>;
  type Page = Omit<z.infer<typeof timeline>, "events"> & { events: Array<Record<string, unknown>> };
  type View = z.infer<typeof snapshot>;
  type Selected = { kind: "session"; session: Session } | { kind: "result"; result: Result };
  type Tab = "Snapshot" | "Timeline" | "Network" | "Data layer" | "Checks" | "Preview" | "Console" | "Storage";
  type State = { sequence: number; canOpen: boolean; sessions: Session[] | null; runs: Run[] | null; profiles: Profile[] | null; scripts: Script[] | null };
  const fragment = new URLSearchParams(location.hash.slice(1));
  const token = fragment.get("token");
  if (token) history.replaceState(null, "", location.pathname + location.search);
  const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, value?: string, className?: string) => {
    const node = document.createElement(tag);
    if (value !== undefined) node.textContent = value;
    if (className) node.className = className;
    return node;
  };
  const button = (label: string, handler: () => void, className = "secondary") => {
    const node = make("button", label, className);
    node.type = "button";
    node.addEventListener("click", handler);
    return node;
  };
  const message = (text: string) => make("p", text, "empty");
  const detail = byId("detail");
  const clear = byId<HTMLButtonElement>("clear-detail");
  const connection = byId("connection");
  const refresh = byId<HTMLButtonElement>("refresh");
  const compare = byId<HTMLButtonElement>("compare-views");
  const dashboardError = byId("dashboard-error");
  let selected: Selected | undefined;
  let activeTab: Tab = "Snapshot";
  let selection = 0;
  let lastSequence = 0;
  let updating = false;
  let stepFilter = "";
  let events: Page["events"] = [];
  let nextCursor = 0;
  let latestPage: Page | undefined;
  let view: View | undefined;
  let details: HTMLElement;
  let previewUrl = "";
  let liveSessions: Session[] = [];
  let comparableSessions: Session[] = [];

  async function get<T>(path: string, body?: unknown, timeout = 10_000): Promise<T> {
    const headers: Record<string, string> = { authorization: "Bearer " + token };
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(path, {
      headers, method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout), redirect: "error", cache: "no-store",
    });
    const result = await response.json() as { code?: string };
    if (!response.ok) throw new Error(result.code ?? "dashboard_request_failed");
    return result as T;
  }
  function pill(status: string) {
    const node = make("span", status, "pill");
    node.dataset.tone = /^(verified|approved|active|completed|pass|observed|valid|ready)$/.test(status) ? "good"
      : /^(failed|blocked|error|expired|invalid|fail|unapproved)$/.test(status) ? "danger" : "warn";
    return node;
  }
  function environmentLabel(value?: Environment) {
    if (!value) return "Environment unavailable";
    const viewport = value.configuredViewport ?? value.viewport;
    return [value.engine, value.device, viewport ? viewport.width + " × " + viewport.height : "", value.locale]
      .filter(Boolean).join(" · ") || value.id || "Environment unavailable";
  }
  function dateLabel(raw?: string | number) {
    if (!raw) return "";
    const date = new Date(raw);
    return Number.isNaN(date.valueOf()) ? "" : date.toLocaleString();
  }
  function errorMessage(error: unknown) {
    const code = error instanceof Error ? error.message : "";
    return ({
      session_busy: "The session is busy. Try again after its current command.",
      session_paused: "Resume the session before resizing.",
      session_closed_or_expired: "This session closed or expired.",
      session_interrupted: "The browser session no longer responds.",
      preview_unavailable: "Preview is unavailable for this session.",
      preview_disabled: "Preview is disabled for this session.",
      private_capture_unavailable: "This detail is unavailable for private sessions.",
      dashboard_open_in_progress: "A session is already starting.",
      unknown_device: "Enter a Playwright device name or leave the device field empty.",
      incompatible_device_engine: "Choose Automatic or the browser engine for this device.",
      invalid_locale_or_timezone: "Check the locale and time zone.",
      invalid_dashboard_data: "Check the URL and environment settings.",
      dashboard_access_denied: "Open the full dashboard link from the runner.",
    } as Record<string, string>)[code] ?? "This detail is unavailable.";
  }
  function stateText(node: HTMLElement, value: string) {
    if (node.textContent !== value) node.textContent = value;
  }
  function replaceList<T>(id: string, rows: T[] | null, empty: string, item: (row: T) => HTMLElement) {
    const list = byId(id);
    if (list.contains(document.activeElement)) return;
    const signature = JSON.stringify(rows);
    if (list.dataset.rows === signature) return;
    list.dataset.rows = signature;
    list.replaceChildren(...(rows?.length ? rows.map(item) : [message(rows ? empty : "Unavailable")]));
  }
  function sessionItem(session: Session) {
    const row = make("div", undefined, "list-line");
    const names = make("div");
    names.append(make("h3", session.profile ?? "Session " + session.id.slice(0, 8)),
      make("p", environmentLabel(session.environment), "muted"));
    const indicators = [
      session.activeStep == null ? "" : "Step " + (session.activeStep + 1),
      session.durationMs === undefined ? "" : Math.round(session.durationMs / 1000) + " s",
      session.capture?.failedRequests === undefined ? "" : session.capture.failedRequests + " failed requests",
      session.capture?.eventCount === undefined ? "" : session.capture.eventCount + " data layer events",
    ].filter(Boolean);
    if (indicators.length) names.append(make("p", indicators.join(" · "), "muted"));
    const controls = make("div", undefined, "row-actions");
    const inspect = button("Inspect", () => {
      const current = liveSessions.find(row => row.id === session.id);
      if (current) choose({ kind: "session", session: current });
    });
    inspect.setAttribute("aria-label", "Inspect session " + session.id.slice(0, 8));
    controls.append(pill(session.status ?? "active"), inspect);
    row.append(names, controls);
    return row;
  }
  function table(headings: string[], rows: Array<Array<string | Node>>) {
    const wrapper = make("div", undefined, "table-scroll");
    const result = make("table");
    const head = make("thead");
    const header = make("tr");
    for (const text of headings) {
      const cell = make("th", text);
      cell.scope = "col";
      header.append(cell);
    }
    head.append(header);
    const body = make("tbody");
    for (const cells of rows) {
      const row = make("tr");
      cells.forEach((value, index) => {
        const cell = make(index === 0 ? "th" : "td");
        if (cell instanceof HTMLTableCellElement && index === 0) cell.scope = "row";
        cell.append(typeof value === "string" ? document.createTextNode(value) : value);
        row.append(cell);
      });
      body.append(row);
    }
    result.append(head, body);
    wrapper.append(result);
    return wrapper;
  }
  function runItem(run: Run) {
    const wrapper = make("div", undefined, "run-block");
    const title = make("h3", "Run " + run.runId.slice(0, 8));
    if (run.createdAt) title.append(make("span", dateLabel(run.createdAt), "muted"));
    wrapper.append(title, table(["Job", "Environment", "Verification", "Elapsed", ""], run.results.map(result => {
      const environment = make("div");
      environment.append(document.createTextNode(result.environmentId));
      if (result.effectiveEnvironment) environment.append(make("div", environmentLabel(result.effectiveEnvironment), "muted"));
      const inspect = button("Inspect", () => choose({ kind: "result", result }), "inline-button");
      inspect.setAttribute("aria-label", "Inspect " + result.id + " in " + result.environmentId);
      return [result.id, environment, pill(result.verification), result.elapsedMs === undefined ? "Unavailable" : result.elapsedMs + " ms", inspect];
    })));
    return wrapper;
  }
  function profileItem(profile: Profile) {
    const row = make("div", undefined, "list-line");
    const name = make("div");
    name.append(make("h3", profile.name ?? profile.profile ?? profile.id ?? "Profile"));
    const validatedAt = profile.validatedAt ?? profile.checkedAt;
    if (validatedAt) name.append(make("p", "Validated " + dateLabel(validatedAt), "muted"));
    row.append(name, pill(profile.status ?? "saved"));
    return row;
  }
  function scriptItem(script: Script) {
    const row = make("div", undefined, "list-line");
    const names = make("div");
    names.append(make("h3", script.id));
    if (script.description) names.append(make("p", script.description, "muted"));
    if (script.effects) names.append(make("p", "Effects · " + script.effects, "muted"));
    row.append(names, pill(script.approval ?? (script.approved === undefined ? "Approval unavailable" :
      script.approved ? "approved" : "unapproved")));
    return row;
  }
  function displayOpenForm(canOpen: boolean, profiles: Profile[] | null) {
    byId("new-session").hidden = !canOpen;
    const select = byId<HTMLSelectElement>("open-profile");
    const available = profiles?.flatMap(profile => {
      const id = profile.name ?? profile.profile ?? profile.id;
      return id ? [id] : [];
    }) ?? [];
    if (JSON.stringify(available) === select.dataset.profiles || select === document.activeElement) return;
    select.dataset.profiles = JSON.stringify(available);
    const selected = select.value;
    const guest = make("option", "No profile");
    guest.value = "";
    select.replaceChildren(guest, ...available.map(name => {
      const option = make("option", name);
      option.value = name;
      return option;
    }));
    select.value = available.includes(selected) ? selected : "";
  }
  function displayState(state: State) {
    if (state.sequence < lastSequence) return;
    connection.dataset.online = "true";
    stateText(connection, "Connected");
    dashboardError.hidden = true;
    if (state.sequence === lastSequence) return;
    lastSequence = state.sequence;
    const count = (rows: unknown[] | null) => rows ? String(rows.length) : "Unavailable";
    stateText(byId("session-count"), count(state.sessions));
    stateText(byId("run-count"), count(state.runs));
    stateText(byId("attention-count"), state.runs ? String(state.runs.reduce((total, run) => total + run.results.filter(result =>
      result.action !== "completed" || result.verification === "failed" || result.verification === "unknown").length, 0)) : "Unavailable");
    liveSessions = state.sessions ?? [];
    if (selected?.kind === "session") {
      const previous = selected.session;
      const current = liveSessions.find(row => row.id === previous.id);
      if (current) {
        selected.session = current;
        updateEnvironmentCaption(current.environment);
        if (viewportKey(previous.environment) !== viewportKey(current.environment)) invalidateViewport();
        if (activeTab === "Checks" && JSON.stringify(previous.lastExecution?.checks) !== JSON.stringify(current.lastExecution?.checks))
          displayChecks(current.lastExecution);
      }
    }
    replaceList("session-list", state.sessions, "No live sessions.", sessionItem);
    replaceList("run-list", state.runs, "No retained runs.", runItem);
    replaceList("profile-list", state.profiles, "No saved profiles.", profileItem);
    replaceList("script-list", state.scripts, "No workspace scripts.", scriptItem);
    displayOpenForm(state.canOpen, state.profiles);
    comparableSessions = liveSessions.filter(session => !session.private && session.status !== "closed");
    compare.hidden = comparableSessions.length < 2;
  }
  async function refreshState() {
    if (!token || updating) return;
    updating = true;
    try { displayState(await get<State>("/api/state")); }
    catch (error) {
      connection.dataset.online = "false";
      stateText(connection, "Disconnected");
      stateText(dashboardError, errorMessage(error));
      dashboardError.hidden = false;
    } finally { updating = false; }
  }
  function choose(item?: Selected) {
    selection++;
    selected = item;
    events = [];
    nextCursor = 0;
    latestPage = undefined;
    view = undefined;
    previewUrl = "";
    stepFilter = "";
    clear.hidden = !item;
    if (!item) {
      detail.replaceChildren(message("Select a session or an environment."));
      return;
    }
    activeTab = item.kind === "session" ? "Snapshot" : "Checks";
    displaySelection();
    byId("inspector-heading").focus();
    void loadDetail();
  }
  function displaySelection() {
    if (!selected) return;
    const header = make("div", undefined, "detail-header");
    const item = selected;
    const title = item.kind === "session" ? "Session " + item.session.id.slice(0, 8)
      : item.result.id + " · " + item.result.environmentId;
    const caption = item.kind === "session" ? environmentLabel(item.session.environment)
      : item.result.action + " · " + item.result.verification + (item.result.code ? " · " + item.result.code : "");
    header.append(make("h3", title), make("p", caption, "caption"));
    const tabs = make("div", undefined, "tabs");
    const choices: Tab[] = item.kind === "session" ? ["Snapshot", "Timeline", "Network", "Data layer", "Checks", "Console", "Storage", "Preview"]
      : ["Checks", "Timeline", "Network", "Data layer"];
    for (const tab of choices) {
      const control = button(tab, () => {
        if (tab === activeTab) return;
        activeTab = tab;
        selection++;
        for (const peer of tabs.querySelectorAll("button")) peer.setAttribute("aria-pressed", String(peer === control));
        void loadDetail();
      }, "tab");
      control.setAttribute("aria-pressed", String(tab === activeTab));
      tabs.append(control);
    }
    header.append(tabs);
    details = make("div", undefined, "detail-content");
    detail.replaceChildren(header, details);
  }
  function viewportKey(environment?: Environment) {
    return JSON.stringify([environment?.configuredViewport, environment?.viewport]);
  }
  function updateEnvironmentCaption(environment?: Environment) {
    const caption = detail.querySelector<HTMLElement>(".caption");
    if (caption) stateText(caption, environmentLabel(environment));
  }
  function invalidateViewport() {
    view = undefined;
    previewUrl = "";
    if (activeTab === "Preview") void loadDetail();
    if (activeTab === "Snapshot") {
      const snapshot = details.querySelector<HTMLElement>(".snapshot");
      if (snapshot) stateText(snapshot, "Viewport resized. Refresh the snapshot to see the new layout.");
      else void loadDetail();
    }
  }
  function resizeControls(session: Session) {
    const form = make("form", undefined, "toolbar");
    const width = make("input");
    const height = make("input");
    const viewport = session.environment?.configuredViewport ?? session.environment?.viewport;
    for (const [label, input, initial] of [["Width", width, viewport?.width], ["Height", height, viewport?.height]] as const) {
      input.type = "number"; input.min = "1"; input.max = "8192"; input.required = true;
      input.value = initial === undefined ? "" : String(initial);
      const field = make("label", label);
      field.append(input);
      form.append(field);
    }
    const submit = make("button", "Resize viewport", "secondary");
    submit.type = "submit";
    const note = make("p", "", "muted");
    note.setAttribute("role", "status");
    form.append(submit, note);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      submit.disabled = true;
      stateText(note, "Resizing");
      try {
        const environment = await get<Environment>("/api/session/" + session.id + "/resize", {
          width: width.valueAsNumber, height: height.valueAsNumber,
        });
        stateText(note, environmentLabel(environment));
        if (selected?.kind === "session" && selected.session.id === session.id) {
          selected.session = { ...selected.session, environment };
          updateEnvironmentCaption(environment);
          invalidateViewport();
        }
        void refreshState();
      } catch (error) { stateText(note, errorMessage(error)); }
      finally { submit.disabled = false; }
    });
    return form;
  }
  function displayView(session: Session) {
    if (!view) return;
    details.replaceChildren(make("h3", view.title || "Semantic snapshot"));
    if (view.url) details.append(make("p", view.url, "muted"));
    if (session.connection !== "attached") details.append(resizeControls(session));
    const toolbar = make("div", undefined, "toolbar");
    toolbar.append(button("Refresh snapshot", () => { view = undefined; void loadDetail(); }));
    if (view.truncated) toolbar.append(make("p", "Snapshot truncated", "muted"));
    details.append(toolbar, make("pre", view.snapshot.trim() || "No semantic content.", "snapshot"));
  }
  function displayChecks(result?: Pick<Result, "checks"> | null) {
    details.replaceChildren(make("h3", "Verification"));
    if (!result?.checks?.length) {
      details.append(message("No checks in the selected execution."));
      return;
    }
    details.append(table(["Check", "Status"], result.checks.map(check => ["Check " + (check.index + 1), pill(check.status)])));
  }
  function eventSteps(event: Record<string, unknown>): number[] {
    const list = Array.isArray(event.steps) ? event.steps : Array.isArray(event.stepIndexes) ? event.stepIndexes : [event.step];
    return list.filter((value): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0);
  }
  function displayTimeline() {
    const page = latestPage;
    if (!page) return;
    details.replaceChildren();
    const coverage = make("div", undefined, "coverage");
    for (const [name, status] of [["Network", page.coverage?.network], ["Data layer", page.coverage?.dataLayer]] as const) {
      const item = make("span");
      item.append(document.createTextNode(name + " "), pill(status ?? "Unavailable"));
      coverage.append(item);
    }
    details.append(coverage);
    if (page.captureTruncated) details.append(make("p", "Capture limit reached. Some events were not recorded.", "muted"));
    const toolbar = make("div", undefined, "toolbar");
    const allSteps = [...new Set(events.flatMap(eventSteps))].sort((a, b) => a - b);
    if (allSteps.length) {
      const label = make("label", "Step");
      const select = make("select");
      const option = make("option", "All steps");
      option.value = "";
      select.append(option);
      for (const step of allSteps) {
        const option = make("option", "Step " + (step + 1));
        option.value = String(step);
        select.append(option);
      }
      select.value = stepFilter;
      select.addEventListener("change", () => { stepFilter = select.value; displayTimeline(); details.querySelector("select")?.focus(); });
      select.id = "timeline-step";
      label.htmlFor = select.id;
      const filter = make("div");
      filter.append(label, select);
      toolbar.append(filter);
    }
    toolbar.append(button("Refresh timeline", () => {
      events = []; nextCursor = 0; latestPage = undefined;
      void loadDetail();
    }));
    details.append(toolbar);
    const filter = activeTab === "Network" ? "network" : activeTab === "Data layer" ? "dataLayer" : "";
    const rows = events.filter(event => (!filter || event.source === filter) &&
      (!stepFilter || eventSteps(event).includes(Number(stepFilter))));
    if (rows.length) {
      details.append(table(["Event", "Step", "Result"], rows.map(event => {
        const fields = event.fields as Record<string, unknown> | undefined;
        const network = event.source === "network";
        const name = network ? String(event.method ?? "Request") + " " + String(event.path ?? "")
          : typeof fields?.event === "string" ? fields.event : "Data layer push";
        const text = network ? [event.status, event.outcome].filter(value => value !== undefined).join(" ") || "Pending"
          : fields ? JSON.stringify(fields) : "No captured fields";
        return [make("span", name, "event-name"), eventSteps(event).map(step => step + 1).join(", ") || "—",
          make("span", text, "event-payload")];
      })));
    } else details.append(message("No captured events match this view."));
    if (page.truncated && events.length < 500) details.append(button("Load more events", () => { void loadDetail(true); }));
    if (page.truncated && events.length >= 500) details.append(make("p", "Showing the first 500 captured events.", "muted"));
  }
  function displayPreview() {
    details.replaceChildren();
    const image = make("img", undefined, "preview");
    image.alt = "Current browser tab";
    image.src = previewUrl;
    details.append(button("Refresh preview", () => { previewUrl = ""; void loadDetail(false, true); }), image);
  }
  function displayComparison() {
    if (comparableSessions.length < 2) return;
    const version = ++selection;
    selected = undefined;
    clear.hidden = false;
    const header = make("div", undefined, "detail-header");
    header.append(make("h3", "Compare live viewports"), make("p", "Previews include visible page content.", "caption"));
    const content = make("div", undefined, "detail-content");
    const grid = make("div", undefined, "compare-grid");
    const tools = make("div", undefined, "toolbar compare-tools");
    const note = make("p", "", "muted");
    note.setAttribute("role", "status");
    const zoomLabel = make("label", "Preview zoom");
    const zoom = make("input");
    zoom.type = "range"; zoom.min = "25"; zoom.max = "150"; zoom.value = "100"; zoom.step = "5";
    zoomLabel.append(zoom);
    const scrollLabel = make("label", "Sync scrolling");
    const sync = make("input");
    sync.type = "checkbox"; sync.checked = true;
    scrollLabel.prepend(sync);
    const panels = ["First session", "Second session"].map((name, index) => {
      const wrapper = make("div");
      const select = make("select");
      const label = make("label", name, "muted");
      select.id = "comparison-session-" + index;
      label.htmlFor = select.id;
      for (const session of comparableSessions) {
        const option = make("option", session.id.slice(0, 8) + " · " + environmentLabel(session.environment));
        option.value = session.id;
        select.append(option);
      }
      select.selectedIndex = index;
      const pane = make("div", undefined, "compare-pane");
      pane.tabIndex = 0;
      pane.setAttribute("aria-label", name + " preview");
      wrapper.append(label, select, pane);
      grid.append(wrapper);
      select.addEventListener("change", () => { pane.replaceChildren(); stateText(note, "Load previews for the new selection."); });
      return { select, pane };
    });
    const scale = (image: HTMLImageElement) => { if (image.naturalWidth) image.width = Math.round(image.naturalWidth * zoom.valueAsNumber / 100); };
    zoom.addEventListener("input", () => {
      for (const image of grid.querySelectorAll("img")) scale(image);
    });
    let synchronizing = false;
    for (const [index, { pane }] of panels.entries()) {
      pane.addEventListener("scroll", () => {
        if (!sync.checked || synchronizing) return;
        const other = panels[1 - index].pane;
        const proportion = (value: number, content: number, visible: number) => value / Math.max(1, content - visible);
        synchronizing = true;
        other.scrollTop = proportion(pane.scrollTop, pane.scrollHeight, pane.clientHeight) * (other.scrollHeight - other.clientHeight);
        other.scrollLeft = proportion(pane.scrollLeft, pane.scrollWidth, pane.clientWidth) * (other.scrollWidth - other.clientWidth);
        requestAnimationFrame(() => { synchronizing = false; });
      });
    }
    const load = button("Load previews", async () => {
      if (panels[0].select.value === panels[1].select.value) {
        stateText(note, "Choose two different sessions.");
        return;
      }
      load.disabled = true;
      stateText(note, "Reading previews…");
      for (const { pane, select } of panels) { pane.replaceChildren(); select.disabled = true; }
      try {
        const images = await Promise.allSettled(panels.map(({ select }) =>
          get<{ mime: string; data: string }>("/api/session/" + select.value + "/preview", { confirmPageContent: true })));
        if (version !== selection) return;
        for (const [index, result] of images.entries()) {
          if (result.status === "rejected") {
            panels[index].pane.append(message(errorMessage(result.reason)));
            continue;
          }
          const image = make("img");
          image.alt = index === 0 ? "First session viewport" : "Second session viewport";
          image.addEventListener("load", () => scale(image));
          image.src = "data:" + result.value.mime + ";base64," + result.value.data;
          panels[index].pane.append(image);
        }
        stateText(note, images.every(image => image.status === "fulfilled") ? "Previews ready." : "One or more previews are unavailable.");
      } finally {
        for (const { select } of panels) select.disabled = false;
        load.disabled = false;
      }
    });
    tools.append(load, zoomLabel, scrollLabel);
    content.append(tools, note, grid);
    detail.replaceChildren(header, content);
    byId("inspector-heading").focus();
  }
  async function loadDetail(append = false, previewConfirmed = false) {
    const item = selected;
    if (!item) return;
    const version = ++selection;
    const tab = activeTab;
    const sessionPath = item.kind === "session" ? "/api/session/" + item.session.id + "/" : undefined;
    if (tab === "Checks") { displayChecks(item.kind === "result" ? item.result : item.session.lastExecution); return; }
    const isTimeline = tab === "Timeline" || tab === "Network" || tab === "Data layer";
    if (isTimeline && latestPage && !append) { displayTimeline(); return; }
    details.replaceChildren(message("Reading " + tab.toLowerCase() + "…"));
    try {
      if (item.kind === "session" && tab === "Snapshot") {
        const next = view ?? await get<View>(sessionPath + "inspect");
        if (version !== selection) return;
        view = next;
        displayView(item.session);
        return;
      }
      if (item.kind === "session" && tab === "Preview") {
        if (!previewUrl && !previewConfirmed) {
          details.replaceChildren(make("p", "Preview includes visible page content.", "muted"),
            button("Load preview", () => { void loadDetail(false, true); }));
          return;
        }
        if (previewUrl) {
          const current = await get<Environment>(sessionPath + "environment");
          if (version !== selection) return;
          if (viewportKey(item.session.environment) !== viewportKey(current)) {
            item.session = { ...item.session, environment: current };
            updateEnvironmentCaption(current);
            invalidateViewport();
            return;
          }
          displayPreview();
          return;
        }
        const image = await get<{ mime: string; data: string }>(sessionPath + "preview", { confirmPageContent: true });
        if (version !== selection) return;
        previewUrl = "data:" + image.mime + ";base64," + image.data;
        displayPreview();
        return;
      }
      if (item.kind === "session" && tab === "Console") {
        const value = await get<z.infer<typeof consoleData>>(sessionPath + "console");
        if (version !== selection) return;
        details.replaceChildren(value.available && value.messages?.length ?
          table(["Level", "Message"], value.messages.map(row => [row.level ?? row.type ?? "log", row.text])) :
          message(value.available ? "No console messages captured." : "Console is unavailable."));
        return;
      }
      if (item.kind === "session" && tab === "Storage") {
        const value = await get<z.infer<typeof storageData>>(sessionPath + "storage");
        if (version !== selection) return;
        details.replaceChildren(value.available ? table(["Storage", "Count"], [
          ["Cookies", String(value.cookieCount ?? "Unavailable")],
          ["Origins", String(value.originCount ?? "Unavailable")],
          ["Local storage keys", String(value.localStorageKeyCount ?? "Unavailable")],
        ]) : message("Storage is unavailable."));
        return;
      }
      const endpoint = item.kind === "session" ? sessionPath + "timeline"
        : item.result.evidenceId ? "/api/evidence/" + item.result.evidenceId : undefined;
      if (!endpoint) { details.replaceChildren(message("Evidence is unavailable for this environment.")); return; }
      const response = await get<Page>(endpoint + "?cursor=" + nextCursor + "&limit=50");
      if (version !== selection) return;
      latestPage = { ...response, captureTruncated: latestPage?.captureTruncated || response.captureTruncated };
      events = events.concat(response.events);
      nextCursor = response.cursor;
      displayTimeline();
    } catch (error) {
      if (version === selection) details.replaceChildren(message(errorMessage(error)));
    }
  }
  const launch = byId<HTMLFormElement>("open-session");
  launch.addEventListener("submit", async event => {
    event.preventDefault();
    const input = new FormData(launch);
    const field = (name: string) => String(input.get(name) ?? "").trim() || undefined;
    const preference = (name: string) => field(name) === undefined ? undefined : field(name) === "yes";
    const width = field("width");
    const height = field("height");
    const status = byId("launch-status");
    if (Boolean(width) !== Boolean(height)) {
      stateText(status, "Enter both viewport dimensions.");
      return;
    }
    const submit = launch.querySelector<HTMLButtonElement>("button[type=submit]");
    if (!submit || submit.disabled) return;
    const version = selection;
    submit.disabled = true;
    stateText(status, "Opening session…");
    try {
      const result = await get<{ session: string; environment?: Environment }>("/api/session", {
        confirmed: input.has("confirm"),
        options: {
          url: field("url"), profile: field("profile"),
          environment: {
            id: "default", engine: field("engine"), device: field("device"),
            locale: field("locale"), timezoneId: field("timezoneId"), colorScheme: field("colorScheme"),
            hasTouch: preference("hasTouch"), isMobile: preference("isMobile"),
            viewport: width && height ? { width: Number(width), height: Number(height) } : undefined,
          },
        },
      }, 40_000);
      stateText(status, "Session " + result.session.slice(0, 8) + " is ready.");
      (launch.elements.namedItem("confirm") as HTMLInputElement).checked = false;
      void refreshState();
      if (version === selection) choose({ kind: "session", session: {
        id: result.session, profile: field("profile"), environment: result.environment,
      } });
    } catch (error) { stateText(status, errorMessage(error)); }
    finally { submit.disabled = false; }
  });
  clear.addEventListener("click", () => { choose(); byId("inspector-heading").focus(); });
  compare.addEventListener("click", displayComparison);
  refresh.addEventListener("click", () => { void refreshState(); });
  if (!token) {
    stateText(connection, "Access required");
    stateText(dashboardError, "Open the full dashboard link from the runner.");
    dashboardError.hidden = false;
    refresh.disabled = true;
    return;
  }
  let listening: AbortController | undefined;
  let restart: number | undefined;
  async function listen() {
    if (document.hidden || listening) return;
    const controller = new AbortController();
    listening = controller;
    try {
      await refreshState();
      const response = await fetch("/api/events", {
        headers: { authorization: "Bearer " + token }, signal: controller.signal,
        cache: "no-store", redirect: "error",
      });
      if (!response.ok || !response.body) throw new Error("dashboard_stream_unavailable");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          buffer += part.value;
          if (buffer.length > 2_000_000) throw new Error("dashboard_summary_too_large");
          let boundary;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const event = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = event.split("\n").find(line => line.startsWith("data: "));
            if (!data) continue;
            const state = JSON.parse(data.slice(6)) as State;
            if (state.sequence > lastSequence + 1) await refreshState();
            else displayState(state);
          }
        }
      } finally { await reader.cancel().catch(() => undefined); }
    } catch {
      if (!controller.signal.aborted) await refreshState();
    } finally {
      listening = undefined;
      if (!document.hidden && !controller.signal.aborted) restart = window.setTimeout(() => { void listen(); }, 3500);
    }
  }
  document.addEventListener("visibilitychange", () => {
    window.clearTimeout(restart);
    if (document.hidden) listening?.abort();
    else if (!listening) void listen();
    else if (listening.signal.aborted) restart = window.setTimeout(() => { void listen(); }, 250);
  });
  window.addEventListener("pagehide", () => { window.clearTimeout(restart); listening?.abort(); });
  void listen();
}
