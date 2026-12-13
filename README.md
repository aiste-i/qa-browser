# Browser runner

Browser runner is a local Playwright 1.66 SDK, CLI, and dashboard. You can explore an unfamiliar site, run the same checks across devices, or diagnose a failure with scoped evidence. The caller chooses the actions and expected results.

## Setup on Windows

Use Node.js 22 or later and pnpm 10.22.0.

```powershell
pnpm.cmd install --frozen-lockfile
pnpm.cmd exec playwright install chromium firefox webkit
pnpm.cmd run build
node dist/cli.js --help
pnpm.cmd test
```

Start `pnpm.cmd demo` in a separate terminal for a local test site. It prints a URL you can substitute for `https://example.com` in the exploration commands.

## Open the dashboard

```powershell
node dist/cli.js dashboard
```

Open the full URL printed by the command in your browser. Keep the terminal running. The dashboard can launch an isolated session using a URL, QA profile, engine, device, and viewport. Select a session to inspect it or resize its tab. Compare two live viewports side by side, or select a finished run to compare environments, checks, and captured events. Live previews require confirmation and are disabled for authenticated or attached tabs. The dashboard URL contains a private access token.

## Explore a page

```powershell
$live = node dist/cli.js open https://example.com --viewport 1440x900 | ConvertFrom-Json
$view = node dist/cli.js observe --session $live.session | ConvertFrom-Json
$view.snapshot
```

An observation includes a revision ID and temporary references such as `@e4`. After each action or viewport change, observe again before using another reference.

```powershell
node dist/cli.js act --session $live.session --revision $view.revision --click '@e4'
node dist/cli.js inspect --session $live.session --boxes
node dist/cli.js responsive --session $live.session --widths '320,390,768,1440'
node dist/cli.js close --session $live.session
```

Use the reference printed for the control you want. Use `act --file actions.json` for several steps or explicit checks. `inspect` leaves the current revision valid. `observe --since REVISION` can return bounded changes from the previous observation. `--scope` accepts a JSON role target. A live session expires after ten minutes of inactivity. `pause` returns the token that `resume` requires. Observe after resuming and pass the new revision to each action.

If navigation stops a multi-step `act`, the result reports `navigation_boundary` with executed and skipped counts. Observe the new page before sending the remaining steps.

Pass `--device "iPhone 13"` to apply the Playwright device preset. `--viewport 390x844` on its own changes dimensions only. `--headed` shows the browser window, with Chromium opening the controlled page in the background. `--boxes` and the effective environment describe the emulated page.

`open --timeout MS` sets one startup deadline for profile validation, browser startup, and initial navigation.

Remove `--widths` from `responsive` to discover eligible CSS breakpoints. Add `--file responsive.json` to set a scan range, a sample cap, or an explicitly approved crop directory. The report lists potential overflow, clipping, overlap, and control changes. It restores the previous viewport and invalidates references. Check the coverage fields for complex queries and inaccessible stylesheets.

### Connection modes

| How to open | What it uses |
|---|---|
| `open URL` | A new isolated browser context with optional `--profile NAME` starting storage. |
| `open URL --persistent qa-work` | A dedicated local automation profile that retains site storage between sessions. One runner leases a profile at a time. |
| `open EXACT_TAB_URL --attach chrome --chrome-profile "Profile 1"` | An explicitly shared Chrome tab. Install the Playwright extension and select the QA tab in its consent screen. The runner matches the tab’s exact URL. Closing the runner disconnects the session. |

Use the attached tab’s existing environment. For device changes, open a fresh isolated session. A dedicated profile and an attached tab can both retain authenticated state, so they have more restrictive evidence controls.

## Run a batch

Save this example as `jobs.json`.

```json
[
  {
    "id": "home",
    "environments": [
      { "id": "desktop", "viewport": { "width": 1440, "height": 900 } },
      { "id": "phone", "device": "iPhone 13" }
    ],
    "work": { "steps": [{ "op": "goto", "url": "https://example.com" }] },
    "checks": [{ "kind": "text", "target": { "role": "heading", "name": "Example Domain" }, "equals": "Example Domain" }]
  }
]
```

```powershell
node dist/cli.js run jobs.json --concurrency 2 | Set-Content -Encoding utf8NoBOM results.json
node dist/cli.js report results.json results.html
```

Jobs return in input order, including their environment order. A successful action with no checks stays `unverified`. An interaction error after dispatch can yield `unknown`. The runner does not replay a dispatched interaction. Use `allowMatrixWrites: true` only when the environments can safely perform the same interaction on the application under test.

Run `node dist/cli.js schema jobs` to print the batch input schema. The runner also checks combinations such as unique IDs and matrix write permission at runtime.

Save repeatable environment settings as `.browser/environments/NAME.json`. Use `environments` to list presets, `open URL --environment NAME` to use one, and `{ "id": "mobile-de", "preset": "phone", "locale": "de-DE" }` to override a setting in a job.

## Observation and profiles

- Add `capture.network.origins` and optionally `paths` to collect request metadata. Add `capture.dataLayer` with approved `origins`, `global`, and `fields` to observe array pushes. If `origins` is omitted from the data layer policy, the runner uses the network origins.
- `count` and `field` checks use a window with zero-based `fromStep` and `durationMs`. Checks with insufficient coverage return `unknown`. Use `timeline --session ID` for live observations or `evidence ID` for retained batch observations. Both support `--cursor` and `--limit`. In timeline and evidence responses, `truncated` means another page is available. In timelines, evidence, and batch results, `captureTruncated` means the capture limit caused event loss.
- `profile-import NAME storage.json` imports a Playwright storage state. Use `--profile NAME` for exploration or `profile` in a batch job. Each environment receives a separate copy. Use `profile-configure NAME profile.json` to add an application-specific probe and approved renewal script. Then run `profile-check NAME` to validate it.
- The default data directory is `%LOCALAPPDATA%\qa-browser` on Windows. Use `QA_BROWSER_HOME` to set a different per-user directory. This directory contains local profile data, session addresses and redacted batch evidence.
- Capture is opt-in. The runner omits request bodies, request headers and URL queries from evidence. Redaction covers known submitted values, storage seeds and common secret formats. Treat arbitrary page text and caller-selected fields as application data. Use a QA account and an approved data policy when collecting evidence for sharing.

For authenticated QA, configure a protected probe endpoint. This example renews only when the application confirms that the saved login is missing or expired.

```json
{
  "probe": {
    "url": "https://qa.example.test/account",
    "signInUrl": "https://qa.example.test/login",
    "readySelector": "[data-qa=account]",
    "signedOutStatuses": [401]
  },
  "renewal": { "script": "workspace.qa-sign-in", "input": {} },
  "timeoutMs": 30000,
  "validForMs": 30000
}
```

Run `profile-configure` from the renewal script’s workspace. The runner checks again after renewal before publishing storage. A server error or throttled response blocks renewal. If a renewal is interrupted, reconcile the QA account and import a fresh seed or deliberately reconfigure the profile before trying again.

### Diagnostics and media

Start with `capabilities --session ID` to see which diagnostics the current browser supports.

| Command | Example JSON file passed with `--file` |
|---|---|
| `throttle --session ID` | `{"latencyMs":150,"downloadKbps":1000,"uploadKbps":500,"cpuRate":2}` |
| `throttle --session ID` | `{"reset":true}` |
| `screenshot --session ID` | `{"path":"fixture.png","confirmPageContent":true,"masks":[".private"]}` |
| `record-start --session ID` | `{"path":"fixture.webm","confirmPageContent":true}` |

Finish video with `record-stop --session ID`. Use MP4 with Chromium or WebM with a supporting engine. File paths in a live command resolve from the directory where you opened the session. If a batch job requests `"recording": {"mode":"retain-on-failure","format":"mp4","confirmPageContent":true}`, use its returned `videoId` with `video-file ID`. The HTML report includes the ID. If the runner cannot save a video it would otherwise retain, the result includes `recordingError` alongside the action and verification outcomes.

Add `"sensitive": true` to steps that enter protected information. This stops active video and suppresses capture until the next non-sensitive step. Video records page pixels directly. Review what the page displays before enabling it.

## Workspace scripts

Put each manifest in `.browser/scripts/`. Supply `id`, `description`, `runnerVersion` (`"0.2.0"`), `entry` (an `.mjs` file), `files` (other reviewed files), `origins`, `effects` (`"read"` or `"write"`), and a SHA-256 `digest`. Existing `"0.1.0"` manifests still work. Include local helpers in `files` and import them by relative path. Bundle npm dependencies with the entry. The `list` command reads manifests without importing artifacts.

Set `digest` to 64 zeros initially. Run `script-digest ID`, set the manifest to the returned digest, then run `script-approve ID DIGEST` after reviewing the artifact. A job selects it with `"work": { "script": "ID", "input": {} }`. The module exports async `run({ page, input, signal, log })` and returns JSON. Optional `inputSchema` and `outputSchema` fields accept JSON Schema draft-07. Approved scripts run as trusted local Node.js code with workstation privileges. Respect the abort signal and keep imports within the reviewed artifact.

## Verify and distribute

Run `pnpm.cmd test` for the acceptance suite and `pnpm.cmd benchmark 5 benchmark.json` for local comparisons. The [pilot and rollback guide](docs/pilot.md) covers packaging, field acceptance, and rollback. Mobile device results describe browser emulation.
