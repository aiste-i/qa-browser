import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserContext, Frame, Request } from "playwright";
import type { Capture, Check, CheckResult } from "./contract.js";
import { Evidence, sensitive } from "./evidence.js";

type Primitive = string | number | boolean | null;
type Base = { sequence: number; at: number; page?: number; frame?: number; document?: string;
  step?: number; operation?: number };
type Network = Base & {
  source: "network"; origin: string; path: string; method: string;
  outcome?: "finished" | "failed"; status?: number; settledAt?: number; responseAt?: number;
};
type DataLayer = Base & { source: "dataLayer"; fields: Record<string, Primitive>; omitted?: string[] };
type Event = Network | DataLayer;
type ObservedCheck = Extract<Check, { kind: "count" | "field" }>;

export class Observation {
  private readonly events: Event[] = [];
  private readonly requests = new WeakMap<Request, Network>();
  private readonly pages = new WeakMap<object, number>();
  private readonly frames = new WeakMap<Frame, number>();
  private readonly documents = new WeakMap<Frame, string>();
  private readonly gaps = new Map<Event["source"], number>();
  private readonly suppressed: Array<{ start: number; end: number }> = [];
  private operation = 0;
  private step?: number;
  private muted = false;
  private sequence = 0;
  private pageSequence = 0;
  private frameSequence = 0;
  private bytes = 0;
  private captureTruncated = false;
  private dataLayerReady?: () => Promise<boolean | undefined>;

  constructor(private readonly policy: Capture | undefined, private readonly evidence: Evidence) {}

  beginOperation() {
    this.operation++;
    this.step = undefined;
  }

  isSuppressed() { return this.muted; }

  beginStep(step: number, sensitive = false) {
    const now = performance.now();
    if (this.muted && !sensitive) this.suppressed.at(-1)!.end = now;
    if (!this.muted && sensitive) {
      if (this.suppressed.length >= 1000) {
        this.gap("network");
        this.gap("dataLayer");
      } else this.suppressed.push({ start: now, end: Infinity });
    }
    this.muted = sensitive;
    this.step = step;
    return now;
  }

  private identity(frame: Frame, document?: string) {
    const page = frame.page();
    if (!this.pages.has(page)) this.pages.set(page, ++this.pageSequence);
    if (!this.frames.has(frame)) this.frames.set(frame, ++this.frameSequence);
    return { page: this.pages.get(page), frame: this.frames.get(frame), document: document ?? this.documents.get(frame) };
  }

  private append(event: Event) {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (this.events.length >= (this.policy?.maxEvents ?? 0) || this.bytes + bytes > 262_144) {
      this.captureTruncated = true;
      this.gap(event.source);
      return false;
    }
    this.events.push(event);
    this.bytes += bytes;
    return true;
  }

  private gap(source: Event["source"]) {
    if (!this.gaps.has(source)) this.gaps.set(source, performance.now());
  }

  async attach(context: BrowserContext) {
    const policy = this.policy;
    if (policy?.network) {
      const { origins, paths } = policy.network;
      context.on("request", request => {
        if (this.muted) return;
        const url = new URL(request.url());
        if (!origins.includes(url.origin) || (paths && !paths.includes(url.pathname))) return;
        let frame = {};
        try { frame = this.identity(request.frame()); }
        catch { /* Service worker and early navigation requests can lack frame attribution. */ }
        const event: Network = {
          ...frame, sequence: ++this.sequence, at: performance.now(), source: "network",
          origin: url.origin, path: url.pathname, method: request.method(), step: this.step, operation: this.operation,
        };
        if (this.append(event)) this.requests.set(request, event);
      });
      context.on("response", response => {
        if (this.muted) return;
        const event = this.requests.get(response.request());
        if (event) {
          event.status = response.status();
          event.responseAt = performance.now();
        }
      });
      context.on("requestfinished", request => this.settle(request, "finished"));
      context.on("requestfailed", request => this.settle(request, "failed"));
    }
    if (!policy?.dataLayer) return;
    const binding = "__qa_observation_" + randomUUID().replaceAll("-", "");
    const probe = binding + "_active";
    const origins = policy.dataLayer.origins ?? policy.network!.origins;
    const fields = policy.dataLayer.fields.filter(field => !sensitive(field));
    await context.exposeBinding(binding, ({ frame }, message: unknown) => {
      let origin: string;
      try { origin = new URL(frame.url()).origin; }
      catch { return; }
      if (!origins.includes(origin)) return;
      if (!message || typeof message !== "object" || !("document" in message) ||
          typeof message.document !== "string" || message.document.length > 80) return;
      this.documents.set(frame, message.document);
      if ("ready" in message) return;
      if ("gap" in message) {
        if (message.gap === "capacity") this.captureTruncated = true;
        this.gap("dataLayer");
        return;
      }
      if (this.muted) return;
      if (!("fields" in message) || !message.fields || typeof message.fields !== "object") return;
      const value = message.fields as Record<string, unknown>;
      const omitted: string[] = [];
      const selected: Record<string, Primitive> = {};
      for (const field of fields) {
        if (!Object.hasOwn(value, field)) continue;
        const item = value[field];
        if (Array.isArray(item) && item.length === 0) omitted.push(field);
        else if (typeof item === "string" && item.length <= 512 || typeof item === "number" && Number.isFinite(item) ||
            typeof item === "boolean" || item === null) selected[field] = item;
      }
      this.append({
        ...this.identity(frame, message.document), sequence: ++this.sequence,
        at: performance.now(), source: "dataLayer", fields: selected, omitted: omitted.length ? omitted : undefined,
        step: this.step, operation: this.operation,
      });
    });
    await context.addInitScript(({ binding, probe, global, fields, origins, maxEvents }) => {
      if (!origins.includes(location.origin)) return;
      const document = Math.random().toString(36).slice(2);
      const scope = window as unknown as Record<string, unknown>;
      const send = scope[binding] as (event: unknown) => Promise<void>;
      function emit(event: object) { void send({ document, ...event }).catch(() => undefined); }
      const wrapped = new WeakMap<object, unknown>();
      let available = maxEvents;
      let budget = 200_000;
      let reportedGap = false;
      function instrument(value: unknown) {
        if (!Array.isArray(value) || wrapped.has(value)) return value;
        const push = value.push;
        try {
          Object.defineProperty(value, "push", { configurable: true, writable: true, value: function (
            this: unknown[], ...items: unknown[]
          ) {
            const snapshots = this === value ? items.slice(0, available).map(item => {
              const picked: Record<string, unknown> = {};
              if (!item || typeof item !== "object") return picked;
              for (const field of fields) {
                const descriptor = Object.getOwnPropertyDescriptor(item, field);
                const entry: unknown = descriptor?.value;
                if (typeof entry === "string" && entry.length > 512) picked[field] = [];
                else if (typeof entry === "string" || typeof entry === "number" ||
                    typeof entry === "boolean" || entry === null) picked[field] = entry;
              }
              return picked;
            }) : [];
            const length = Reflect.apply(push, this, items);
            if (this === value) {
              available -= items.length;
              for (const fields of snapshots) {
                budget -= JSON.stringify(fields).length * 2 + 96;
                if (budget < 0) break;
                emit({ fields });
              }
              if ((available < 0 || budget < 0) && !reportedGap) {
                reportedGap = true;
                available = 0;
                emit({ gap: "capacity" });
              }
              available = Math.max(0, available);
            }
            return length;
          } });
          wrapped.set(value, value.push);
        } catch { emit({ gap: true }); }
        return value;
      }
      try {
        let current = instrument(scope[global]);
        const get = () => current;
        Object.defineProperty(scope, global, {
          configurable: true, enumerable: true, get,
          set: value => { current = instrument(value); },
        });
        Object.defineProperty(scope, probe, { value: () =>
          Object.getOwnPropertyDescriptor(scope, global)?.get === get &&
          (current === undefined || Array.isArray(current) && wrapped.get(current) === current.push) });
        emit({ ready: true });
      } catch { emit({ gap: true }); }
    }, { binding, probe, global: policy.dataLayer.global, fields, origins, maxEvents: policy.maxEvents });
    this.dataLayerReady = async () => {
      const frames = context.pages().flatMap(page => page.frames()).filter(frame => origins.includes(new URL(frame.url()).origin));
      if (!frames.length) return undefined;
      const active = await Promise.all(frames.map(frame => frame.evaluate(probe => {
        const check = (window as unknown as Record<string, unknown>)[probe];
        return typeof check === "function" && check() === true;
      }, probe).catch(() => false)));
      return active.every(Boolean);
    };
  }

  private settle(request: Request, outcome: "finished" | "failed") {
    if (this.muted) return;
    const event = this.requests.get(request);
    if (event) {
      event.outcome = outcome;
      event.settledAt = performance.now();
    }
  }

  async verify(windows: Array<{ index: number; check: ObservedCheck }>, marks: number[], deadline: number,
    signal?: AbortSignal): Promise<CheckResult[]> {
    const last = Math.max(0, ...windows.map(({ check }) =>
      (marks[check.window.fromStep] ?? -Infinity) + check.window.durationMs));
    const wait = Math.ceil(Math.min(last, deadline) - performance.now());
    if (wait > 0) await delay(wait, undefined, { signal }).catch(() => undefined);
    const dataLayerReady = this.dataLayerReady && !signal?.aborted ? await Promise.race([
      this.dataLayerReady().catch(() => false),
      delay(1000, false, { ref: false, signal }).catch(() => undefined),
    ]) : undefined;
    const dataLayerCovered = dataLayerReady ??
      !windows.some(({ check }) => check.match.source === "dataLayer");
    if (dataLayerReady === false) this.gap("dataLayer");
    return windows.map(({ index, check }) => ({
      index, status: this.verifyWindow(check, marks, signal?.aborted ?
        Math.min(deadline, performance.now()) : deadline, dataLayerCovered),
    }));
  }

  private verifyWindow(check: ObservedCheck, marks: number[], deadline: number,
    dataLayerCovered: boolean): CheckResult["status"] {
    const start = marks[check.window.fromStep];
    if (start === undefined || !this.policy?.[check.match.source]) return "unknown";
    const end = start + check.window.durationMs;
    const match = check.match;
    if (match.source === "network" && this.policy.network &&
        (match.origin && !this.policy.network.origins.includes(match.origin) ||
        this.policy.network.paths && (!match.path || !this.policy.network.paths.includes(match.path)))) return "unknown";
    if (match.source === "dataLayer" && match.event && !this.policy.dataLayer?.fields.includes("event")) return "unknown";
    let unresolved = false;
    const candidates = this.events.filter(event => {
      if (event.at < start || event.at >= end) return false;
      if (event.source === "network" && match.source === "network") {
        return (!match.origin || event.origin === match.origin) && (!match.path || event.path === match.path) &&
          (!match.method || event.method === match.method);
      }
      if (event.source !== "dataLayer" || match.source !== "dataLayer") return false;
      if (match.event && event.omitted?.includes("event")) unresolved = true;
      return !match.event || event.fields.event === match.event;
    });
    const matches = candidates.filter(event => {
      if (event.source !== "network" || match.source !== "network") return true;
      if (match.status !== undefined && (event.responseAt ?? Infinity) >= end) {
        unresolved = true;
        return false;
      }
      if (match.outcome && (event.settledAt ?? Infinity) >= end) { unresolved = true; return false; }
      return (match.status === undefined || event.status === match.status) &&
        (!match.outcome || event.outcome === match.outcome);
    });
    if (check.kind === "count" && matches.length > check.equals) return "fail";
    if (check.kind === "field" && matches.length > 1) return "unknown";
    const gap = (this.gaps.get(match.source) ?? Infinity) < end ||
      this.suppressed.some(interval => interval.start < end && interval.end > start);
    if (gap || unresolved || end > deadline || performance.now() < end ||
        match.source === "dataLayer" && !dataLayerCovered) return "unknown";
    if (check.kind === "count") return matches.length === check.equals ? "pass" : "fail";
    const item = matches[0];
    if (!item) return "fail";
    if (sensitive(check.field)) return "unknown";
    if (item.source === "dataLayer" && !this.policy.dataLayer?.fields.includes(check.field)) return "unknown";
    if (item.source === "dataLayer" && item.omitted?.includes(check.field)) return "unknown";
    if (item.source === "network" &&
        (check.field === "status" && (item.responseAt ?? Infinity) >= end ||
        check.field === "outcome" && (item.settledAt ?? Infinity) >= end)) return "unknown";
    const values = item.source === "dataLayer" ? item.fields : {
      method: item.method, path: item.path, origin: item.origin,
      status: (item.responseAt ?? Infinity) < end ? item.status : undefined,
      outcome: (item.settledAt ?? Infinity) < end ? item.outcome : undefined,
    };
    return (values as Record<string, unknown>)[check.field] === check.equals ? "pass" : "fail";
  }

  read(cursor: number, limit: number) {
    const events = this.events.filter(event => event.sequence > cursor).slice(0, limit);
    const next = events.at(-1)?.sequence ?? cursor;
    return {
      events: events.map(event => {
        if (event.source === "network") return this.evidence.json({
          ...event, path: this.evidence.url(event.origin + event.path).slice(event.origin.length),
        });
        const { omitted, ...captured } = event;
        return this.evidence.json(captured);
      }),
      cursor: next,
      truncated: this.events.some(event => event.sequence > next),
      captureTruncated: this.captureTruncated,
      coverage: this.summary().coverage,
    };
  }

  summary() {
    const partial = this.suppressed.length > 0;
    return {
      networkCount: this.policy?.network ? this.events.filter(event => event.source === "network").length : undefined,
      failedRequests: this.policy?.network ? this.events.filter(event => event.source === "network" &&
        (event.outcome === "failed" || (event.status ?? 0) >= 400)).length : undefined,
      eventCount: this.policy?.dataLayer ? this.events.filter(event => event.source === "dataLayer").length : undefined,
      coverage: {
        network: !this.policy?.network ? "unavailable" : partial || this.gaps.has("network") ? "partial" : "observed",
        dataLayer: !this.policy?.dataLayer ? "unavailable" : partial || this.gaps.has("dataLayer") ? "partial" : "observed",
      },
    };
  }
}
