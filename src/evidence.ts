import { z } from "zod";

const sensitiveField = /password|secret|token|cookie|authorization|credential|card.?number|cvc|cvv|email|phone|session|api.?key/i;
export function sensitive(key: string) { return sensitiveField.test(key); }

export class Evidence {
  private readonly secrets = new Set<string>();

  hide(value: string) {
    if (value) this.secrets.add(value);
  }

  text(value: string, limit = 4096) {
    let safe = value.replace(/https?:\/\/[^\s<>"']+/gi, match => this.url(match))
      .replace(/^([ \t]*-?[ \t]*\/(?:url|baseURI):[ \t]*["']?)([^?\r\n#"']*)[?#][^\r\n"']*/gm, "$1$2")
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted]")
      .replace(/\bBearer\s+[^\s"',]+/gi, "Bearer [redacted]")
      .replace(/\b(?:password|secret|token|cookie|authorization|credential|api[_-]?key)\s*[:=]\s*[^\s"',]+/gi, "[redacted]");
    for (const secret of this.secrets) {
      safe = safe.replaceAll(secret, "[redacted]");
      const encoded = encodeURIComponent(secret.toWellFormed());
      if (encoded !== secret) safe = safe.replaceAll(encoded, "[redacted]");
    }
    return safe.slice(0, limit);
  }

  url(value: string) {
    try {
      const url = new URL(value);
      if (!["http:", "https:"].includes(url.protocol)) return "[unavailable URL]";
      if (value === url.origin) return url.origin;
      const path = url.pathname.replace(/\/(?:reset|token|secret|auth|verify|invite|session)\/[^/]+/gi, "/[redacted]");
      return url.origin + path;
    } catch { return "[unavailable URL]"; }
  }

  json(value: unknown): unknown {
    return this.clean(value, { remaining: 1500 }, 0);
  }

  private clean(value: unknown, budget: { remaining: number }, depth: number): unknown {
    if (--budget.remaining < 0 || depth > 12) return "[truncated]";
    if (typeof value === "string") return this.text(value);
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    if (Array.isArray(value)) return value.slice(0, 100).map(item => this.clean(item, budget, depth + 1));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).slice(0, 100).map(([key, item]) => [
        this.text(key, 128), sensitive(key) ? "[redacted]" : this.clean(item, budget, depth + 1),
      ]));
    }
    return null;
  }
}

export function errorCode(error: unknown) {
  if (error instanceof z.ZodError) return "invalid_input";
  if (error instanceof Error && error.name === "TimeoutError") return "step_timeout";
  return "operation_failed";
}
