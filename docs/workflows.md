# QA Browser workflows

Run the commands from the source directory unless a step says otherwise. The `node` commands work in macOS Terminal and Windows PowerShell. Use [the demo](quickstart.md#inspect-the-demo-in-the-dashboard) to try the workflows locally. Replace example IDs, URLs, and output paths with your own values.

## Explore and act on a live page

On macOS, use Node to extract the session and revision from CLI JSON. This avoids an extra dependency on `jq`.

```zsh
url='http://127.0.0.1:49152'
session=$(node dist/cli.js open "$url" --viewport 1440x900 |
  node -p 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).session')
view=$(node dist/cli.js observe --session "$session")
printf '%s\n' "$view" | node -p 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).snapshot'
revision=$(printf '%s\n' "$view" |
  node -p 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).revision')
```

On Windows PowerShell:

```powershell
$url = 'http://127.0.0.1:49152'
$live = node dist/cli.js open $url --viewport 1440x900 | ConvertFrom-Json
$session = $live.session
$view = node dist/cli.js observe --session $session | ConvertFrom-Json
$view.snapshot
$revision = $view.revision
```

Find the reference next to **Save** and substitute it for `@e4` below. Quote the reference in either shell.

```sh
node dist/cli.js act --session "$session" --revision "$revision" --click '@e4'
node dist/cli.js observe --session "$session"
```

Use the revision and references from the same observation. Observe again after an action, navigation, viewport change, or handoff. To read the page without replacing the current revision, use `inspect`. To request a bounded diff, pass `observe --since REVISION`.

For an action you plan to repeat, use a unique accessible role and name. Save the following as `actions.json`. The demo starts on **Editor** with an empty **Title** field.

```json
{
  "steps": [
    { "op": "fill", "target": { "role": "textbox", "name": "Title" }, "value": "QA draft" },
    { "op": "click", "target": { "role": "button", "name": "Save" } }
  ],
  "checks": [
    { "kind": "text", "target": { "role": "status", "name": "Save status" }, "equals": "Saved" }
  ]
}
```

```sh
node dist/cli.js act --session "$session" --file actions.json
```

If two controls share a role and accessible name, scope the target with `within`, a CSS selector for their container. If a navigation stops the remaining steps with `navigation_boundary`, observe the new page and send only the unfinished steps. After an ambiguous outcome, inspect the app before retrying an interaction that could repeat a write.

For a handoff, run `pause --session ID` and give its token to the next operator through a private channel. They run `resume --session ID --token TOKEN`, then observe again. Run `close --session ID` when you finish.

## Compare layouts and device settings

```sh
node dist/cli.js open "$url" --device 'iPhone 13'
node dist/cli.js inspect --session "$session" --boxes
node dist/cli.js resize 390 844 --session "$session"
node dist/cli.js responsive --session "$session" --widths '320,390,500,501,768,1440'
```

The first command opens another session and prints its ID. The other commands use your existing `$session`. Use `--viewport 390x844` to change dimensions only. Use `--device 'iPhone 13'` to apply the Playwright device settings and matching WebKit engine. Device presets and explicit engines must be compatible.

Omit `--widths` to discover eligible CSS breakpoints. Or save the following as `responsive.json` and pass `--file responsive.json`.

```json
{ "minWidth": 320, "maxWidth": 1440, "maxSamples": 16, "settleMs": 80 }
```

Review overflow, clipping, obstructed controls, and control additions or removals. Check the coverage fields for complex CSS queries and inaccessible stylesheets. The sweep restores the original viewport. Observe again before reusing page references. For screenshots of reported issues, supply an `evidence` object with an output `directory`, `confirmPageContent: true`, and any CSS `masks`.

## Verify an HTTP request and an analytics event

Save this as `capture-job.json`. Replace all instances of `http://127.0.0.1:49152` with the demo origin. An origin includes the scheme, host, and optional port, with no trailing slash.

```json
[
  {
    "id": "demo-save",
    "capture": {
      "network": { "origins": ["http://127.0.0.1:49152"], "paths": ["/save"] },
      "dataLayer": { "fields": ["event", "recordId"] },
      "maxEvents": 100
    },
    "work": {
      "steps": [
        { "op": "goto", "url": "http://127.0.0.1:49152" },
        { "op": "fill", "target": { "role": "textbox", "name": "Title" }, "value": "Captured draft" },
        { "op": "click", "target": { "role": "button", "name": "Save" } }
      ]
    },
    "checks": [
      {
        "kind": "count",
        "match": { "source": "network", "path": "/save", "method": "POST", "status": 200 },
        "window": { "fromStep": 2, "durationMs": 1200 },
        "equals": 1
      },
      {
        "kind": "count",
        "match": { "source": "dataLayer", "event": "saved" },
        "window": { "fromStep": 2, "durationMs": 1200 },
        "equals": 1
      },
      {
        "kind": "field",
        "match": { "source": "dataLayer", "event": "saved" },
        "window": { "fromStep": 2, "durationMs": 1200 },
        "field": "recordId",
        "equals": 7
      }
    ]
  }
]
```

Run `node dist/cli.js run capture-job.json`. The demo should return three passing checks. Copy the returned `evidenceId` into `node dist/cli.js evidence ID --limit 20`, or inspect the run in the dashboard. For a live session, save the inner `capture` object as its own JSON file and pass `open URL --capture capture.json`. Read it with `timeline --session ID`.

Check windows use zero-based step indexes. Restrict a network check’s `path` to a captured path when the capture policy filters paths. When data layer origins are omitted, they inherit the network origins. A custom array name uses the data layer `global` field. Follow the returned `cursor` while `truncated` indicates another page. `captureTruncated` signals event loss at the capture limit. Narrow the scope or increase the limit within the supported bounds if you need more complete evidence.

## Diagnose rendering or network behavior

Start with `node dist/cli.js capabilities --session ID`. Use `console --session ID` to read available console messages and `storage --session ID` to see storage counts without values.

Save the payload for a diagnostic as JSON, then pass it with `--file`.

| Command after `node dist/cli.js` | Example JSON payload |
| --- | --- |
| `throttle --session ID --file throttle.json` | `{"latencyMs":150,"downloadKbps":1000,"uploadKbps":500,"cpuRate":2}` |
| `throttle --session ID --file offline.json` | `{"offline":true}` |
| `throttle --session ID --file reset.json` | `{"reset":true}` |
| `screenshot --session ID --file screenshot.json` | `{"path":"fixture.png","confirmPageContent":true,"masks":[".private"]}` |
| `record-start --session ID --file recording.json` | `{"path":"fixture.webm","confirmPageContent":true}` |

Chromium supports network and CPU throttling. Reset throttling before retesting under normal conditions. Use `record-stop --session ID` to save a recording. Use MP4 with Chromium or WebM with an engine that reports support. Relative media paths start at the working directory where you opened the session. Use new filenames for subsequent captures.

To retain batch video only for failures or uncertain outcomes, add `"recording": {"mode":"retain-on-failure","format":"mp4","confirmPageContent":true}` to an isolated, non-sensitive Chromium job with declarative steps. Resolve the saved file with `video-file ID` using the result’s `videoId`. A `recordingError` describes video availability independently of the check result.

Capture is opt-in. Network evidence omits request bodies, request headers, and query strings. Evidence redaction covers known submitted values and common secret formats. Review page text and chosen capture fields before sharing them. Mark protected inputs with `"sensitive": true`. The runner stops active video and suppresses capture until the next non-sensitive step. Images and video contain visible page pixels.

## Reuse a QA login

| Connection | Choose it when… |
| --- | --- |
| `open URL` | You want a new isolated context. |
| `open URL --profile NAME` | You want an isolated context seeded from a saved Playwright storage state. Batch jobs can use the same named profile, with a separate copy for each environment. |
| `open URL --persistent qa-work` | You want a dedicated automation profile to retain site storage across live sessions. Only one runner can lease the profile at a time. |
| `open EXACT_TAB_URL --attach chrome` | You need an existing QA tab you explicitly share. Use `msedge` for Edge. |

For a saved profile, export a Playwright storage-state file from a dedicated QA login. In an existing Playwright script, use `await context.storageState({ path: "qa-state.json" })` after signing in. Keep that file private.

```sh
node dist/cli.js profile-import team-qa qa-state.json
node dist/cli.js profile-configure team-qa profile.json
node dist/cli.js profile-check team-qa
node dist/cli.js open 'https://qa.example.test/account' --profile team-qa
```

For `profile.json`, use a protected URL and a selector that appears only after sign-in. Adapt the URLs, selector, and signed-out status codes to your application.

```json
{
  "probe": {
    "url": "https://qa.example.test/account",
    "signInUrl": "https://qa.example.test/login",
    "readySelector": "[data-qa=account]",
    "signedOutStatuses": [401]
  },
  "timeoutMs": 30000,
  "validForMs": 30000
}
```

`profile-check` performs a fresh probe and exits nonzero when the current validation fails. A saved state without a configured probe has status `unvalidated`. To allow renewal, add `"renewal": {"script":"workspace.qa-sign-in","input":{}}` and run `profile-configure` from the renewal script’s workspace. The runner renews only on a confirmed signed-out result, then probes again before publishing the refreshed state. Reconcile any interrupted renewal with your QA account before reimporting storage or reconfiguring renewal. See [team scripts and rollout](teams.md).

On macOS or Windows, attach to Chrome or Edge by installing the Playwright extension in the intended browser profile. Open the QA page in that profile first. Copy its exact URL, start `open`, and select only the intended tab in the extension’s consent prompt.

```sh
node dist/cli.js open 'https://qa.example.test/account' --attach chrome --chrome-profile 'Profile 1'
```

Supply the actual browser profile name or omit `--chrome-profile` to use the default. Keep the attached tab’s browser and device settings. Use a fresh isolated session for emulation or capture. Closing the runner disconnects the attached tab and leaves the browser open. [Playwright extension attachment](https://playwright.dev/docs/getting-started-cli#connecting-to-your-browser)
