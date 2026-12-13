import { z } from "zod";
import { name } from "./contract.js";

const rows = z.array(z.object({
  id: name, environmentId: name, elapsedMs: z.number().nonnegative(),
  action: z.enum(["completed", "blocked", "error", "unknown", "skipped"]),
  verification: z.enum(["verified", "failed", "unverified", "unknown"]),
  code: name.optional(),
  checks: z.array(z.object({
    index: z.number().int().nonnegative(),
    status: z.enum(["pass", "fail", "skipped", "unknown"]),
  })),
  evidenceId: z.uuid().optional(),
  videoId: z.uuid().optional(),
  recordingError: z.literal("video_unavailable").optional(),
})).max(240);
const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function report(data: unknown) {
  const results = rows.parse(data);
  const table = results.map(row => {
    const checks = row.checks.map(check => `<li>Check ${check.index + 1} <strong>${check.status}</strong></li>`).join("");
    return `<tr><th scope="row">${escape(row.id)}</th><td>${escape(row.environmentId)}</td>
<td>${row.action}</td><td class="${row.verification}">${row.verification}</td><td>${row.elapsedMs} ms</td>
<td>${row.code ? escape(row.code) : "—"}</td><td>${checks ? "<ul>" + checks + "</ul>" : "—"}</td>
<td>${row.evidenceId ? "<code>" + escape(row.evidenceId) + "</code>" : "—"}</td>
<td>${row.videoId ? "<code>" + escape(row.videoId) + "</code>" : row.recordingError ? "Video unavailable" : "—"}</td></tr>`;
  }).join("\n");
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browser runner results</title>
<style>
:root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}
body{margin:0}main{max-width:90rem;margin:auto;padding:2rem clamp(1rem,4vw,4rem)}
h1{font-size:clamp(1.7rem,4vw,2.7rem);line-height:1.15;letter-spacing:-.03em}
section{overflow:auto}table{width:100%;border-collapse:collapse;text-align:left}
th,td{border-bottom:1px solid GrayText;padding:.75rem;vertical-align:top}
thead th{background:Canvas;color:CanvasText;white-space:nowrap}ul{margin:0;padding-inline-start:1rem}
.failed,.unknown{font-weight:750}.verified{font-weight:650}code{font-size:.85em}
</style>
<main><h1>Browser runner results</h1><section aria-label="Job results" tabindex="0">
<table><thead><tr><th>Job</th><th>Environment</th><th>Action</th><th>Verification</th>
<th>Elapsed</th><th>Code</th><th>Checks</th><th>Evidence ID</th><th>Video ID</th></tr></thead><tbody>${table}</tbody></table>
</section></main></html>
`;
}
