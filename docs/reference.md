# CLI and SDK reference

From the source directory, run `node dist/cli.js COMMAND`. From a workspace with the package installed, run `pnpm exec runner COMMAND` on macOS or `pnpm.cmd exec runner COMMAND` on Windows. Use `--help` or `COMMAND --help` for command syntax.

## Command map

| Task | Commands |
| --- | --- |
| Start, find, and close live sessions | `open URL`, `sessions`, `status --session ID`, `close --session ID` |
| Observe or act | `observe --session ID`, `inspect --session ID`, `act --session ID --file actions.json`, `act --session ID --revision REVISION --click '@e4'` |
| Hand off | `pause --session ID`, `resume --session ID --token TOKEN` |
| Compare sizes | `resize WIDTH HEIGHT --session ID`, `responsive --session ID`, `environments` |
| Run jobs and generate reports | `run jobs.json`, `runs --limit 10`, `report results.json results.html`, `dashboard` |
| Read or collect evidence | `timeline --session ID`, `evidence ID`, `video-file ID`, `console --session ID`, `storage --session ID` |
| Run diagnostics | `capabilities --session ID`, `throttle`, `screenshot`, `record-start`, `record-stop` |
| Manage saved profiles | `profile-import NAME FILE`, `profile-configure NAME FILE`, `profile-check NAME`, `profiles` |
| Manage workspace scripts | `list`, `script-digest ID`, `script-approve ID DIGEST` |
| Get JSON Schemas | `schema jobs`, `schema open` |

`run` accepts a file or stdin. Use `run -` to read JSON from stdin explicitly. Commands normally emit JSON to stdout. Exit code 1 from `run` or `act` means an action did not complete or verification failed or was unknown. Exit code 2 covers command, input, or operational errors. Inspect the JSON even when the exit code is zero.

## Job fields and outcomes

A batch accepts up to 100 jobs and 240 job-environment combinations. IDs are unique within their job or environment scope. The default batch timeout is 60 seconds and concurrency defaults to one. Use `--timeout` in milliseconds and `--concurrency` from 1 to 8. Results follow input job and environment order.

| Input | Meaning |
| --- | --- |
| `work.steps` | `goto`, `fill`, `click`, `press`, or `read`. Batch steps target a unique accessible `role` and exact `name`. Live steps can also use an observed reference and revision. |
| `work.script` and `work.input` | Select an approved workspace script and pass its JSON input. Use either steps or a script per job. |
| `checks` | `text` compares a target’s visible text, `url` compares canonical URLs, `output` compares a JSON output field, `count` counts matching events, and `field` compares a field from a matching event. |
| `environments` | One or more engine, device, viewport, or named-preset configurations. Include `allowMatrixWrites: true` when repeating an approved interaction or script across environments. |
| `profile`, `capture`, `recording` | Optional saved login, scoped event capture, and opt-in batch video. |
| `verification` | `verified` means all requested checks passed, `failed` means at least one check failed, `unknown` means the outcome or evidence is uncertain, and `unverified` means verification did not take place. |
| `action`, `code`, `executed`, `skipped` | Describe execution independently of verification. Use them to tell a fully completed command from an incomplete or uncertain one. |

For recording restrictions and combinations validated at runtime, see `src/contract.ts` in the source checkout.

## Storage and common failures

| Topic | What to check |
| --- | --- |
| Runner state directory | On macOS, the default is `~/qa-browser`. On Windows, it is `%LOCALAPPDATA%\qa-browser`. The directory contains profile data, session addresses, run history, evidence, and local script approvals. |
| Alternate state directory | On macOS, run `export QA_BROWSER_HOME="$HOME/Library/Application Support/QA Browser"`. On PowerShell, run `$env:QA_BROWSER_HOME = Join-Path $env:LOCALAPPDATA 'qa-browser-team'`. Use the same value in each terminal that opens or reconnects to a session or dashboard. |
| Playwright executable missing | Run `pnpm exec playwright install chromium firefox webkit` on macOS. Use `pnpm.cmd` on Windows. If you set `PLAYWRIGHT_BROWSERS_PATH`, use the same path for installation and execution. [Playwright browser paths](https://playwright.dev/docs/browsers#managing-browser-binaries) |
| `target_missing` or `target_ambiguous` | Observe the current page. Use its accessible role and name, or narrow the target’s container with `within`. |
| `stale_reference` or `session_closed_or_expired` | Observe again with the current session ID. If the session has expired, open a fresh one. Live sessions expire after ten idle minutes. |
| `session_start_timeout` | Check the URL, installed engine, and profile status. Increase `open --timeout MS` if setup legitimately takes longer. The deadline covers profile validation, browser startup, and initial navigation. |
| Unexpected `unknown` evidence check | Check the origin and path scope, selected fields, step index, window duration, capture limits, and sensitive steps. An origin-wide check with only some paths captured has insufficient coverage. |
| `script_not_approved` or `script_digest_changed` | Use the intended workspace and state directory. Review the script and declared files again, update the manifest digest, and approve that digest. |
| JSON input rejected on Windows | Save as UTF-8 without a byte order mark. In PowerShell 7, use `Set-Content -Encoding utf8NoBOM`. |

Use `open results.html` to view a generated report on macOS. Use `Invoke-Item results.html` on Windows. The report includes outcome summaries, check statuses, and retained evidence or video IDs. Use those IDs with the runner to retrieve the underlying artifacts.

## SDK

Use ESM. From a consumer project with the package installed, import from `qa-browser`. In an example `.mjs` file saved at the built source root, change the import to `./dist/index.js`. Run the following with the local demo URL as its first argument.

```js
import { open, run } from "qa-browser";

const url = process.argv[2];
if (!url) throw new Error("Pass the QA demo URL as an argument.");

const session = await open({ url, environment: { id: "desktop", engine: "chromium" } });
try {
  console.log((await session.observe()).snapshot);
} finally {
  await session.close();
}

const results = await run([{
  id: "editor",
  work: { steps: [{ op: "goto", url }] },
  checks: [{ kind: "text", target: { role: "heading", name: "Editor" }, equals: "Editor" }]
}]);
console.log(results);
if (results.some(result => result.verification !== "verified")) process.exitCode = 1;
```

Pass `{ concurrency, timeoutMs, signal, workspace }` as the second argument to `run` when you need those controls. `workspace` determines where to look for scripts and environment presets. SDK live sessions live inside your Node process. Close them explicitly. Use the CLI to keep a live session across terminal invocations.

Other public exports include `readEvidence`, `videoFile`, `listRuns`, `listEnvironments`, profile functions, script management functions, and the `jobs` and `openOptions` schemas. The source checkout lists them in `src/index.ts`.

To install from a tarball, run `pnpm run build` and `pnpm pack` from the source directory. Use `pnpm.cmd` on Windows. In the consumer project, run `pnpm add /path/to/qa-browser-0.2.0.tgz` and install the browsers with `pnpm dlx playwright@1.66.0 install chromium firefox webkit`. Use the `runner` binary or SDK imports in the consumer project. The demo and acceptance suite run from a source checkout.
