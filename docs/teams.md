# Add scripts and expand QA Browser for teams

Start with declarative jobs for workflows that fit `goto`, `fill`, `click`, `press`, and `read`. Add a reviewed workspace script when you need branching, an application-specific wait, reusable page helpers, or a structured result. Use the SDK when a team needs to generate jobs or integrate results with its own tools.

## Organize a team workspace

A team can use the runner source checkout, a dedicated QA repository, or an application repository with the local QA Browser package installed. Run commands from the workspace that contains its `.browser` directory. When the runner source is elsewhere, use its absolute CLI path. With an installed package, use `pnpm exec runner` on macOS and `pnpm.cmd exec runner` on Windows.

```text
team-qa/
  .browser/
    environments/
      desktop.json
      webkit-phone.json
    scripts/
      read-heading.json
      read-heading.mjs
      helpers/
  jobs/
    smoke.json
    checkout.json
```

Share reviewed job files, environment presets, script manifests, entries, and declared helper files in the team repository. The QA Browser source checkout ignores `.browser/` by default. If you choose to share workspace files from that checkout, adjust its ignore rules for the specific directories you want to track. Keep profile exports, credentials, approvals, and local media out of shared Git history.

Create the directories in the team workspace. On macOS, run `mkdir -p .browser/environments .browser/scripts jobs`. In Windows PowerShell, run `New-Item -ItemType Directory -Force -Path .browser/environments,.browser/scripts,jobs`.

## Add a reusable environment

Create `.browser/environments/webkit-phone.json`.

```json
{ "device": "iPhone 13", "locale": "en-GB", "timezoneId": "Europe/London" }
```

List presets with `node dist/cli.js environments`. Use the preset with `open URL --environment webkit-phone`, or reference it in a batch job.

```json
{ "id": "phone-de", "preset": "webkit-phone", "locale": "de-DE", "timezoneId": "Europe/Berlin" }
```

The job entry’s values override the preset. The preset file contains environment settings, while the job entry supplies the environment ID.

## Add and run a workspace script

This example reads the demo page’s heading and returns it for an explicit result check. Start the [local demo](quickstart.md#inspect-the-demo-in-the-dashboard) first.

1. Create `.browser/scripts/read-heading.mjs`.

   ```js
   export async function run({ page, input, signal }) {
     await page.goto(input.url, { waitUntil: "domcontentloaded", signal });
     const heading = await page.getByRole("heading", { name: "Editor", exact: true })
       .innerText({ signal });
     return { heading: heading.trim() };
   }
   ```

2. Create `.browser/scripts/read-heading.json`. Replace the origin with the demo URL printed by your terminal.

   ```json
   {
     "id": "team.read-heading",
     "description": "Read the Editor heading from the QA fixture",
     "runnerVersion": "0.2.0",
     "entry": "read-heading.mjs",
     "files": [],
     "origins": ["http://127.0.0.1:49152"],
     "effects": "read",
     "digest": "0000000000000000000000000000000000000000000000000000000000000000",
     "inputSchema": {
       "type": "object",
       "properties": { "url": { "type": "string" } },
       "required": ["url"],
       "additionalProperties": false
     },
     "outputSchema": {
       "type": "object",
       "properties": { "heading": { "type": "string" } },
       "required": ["heading"],
       "additionalProperties": false
     }
   }
   ```

3. Run `node dist/cli.js list` to see the manifest. Run `node dist/cli.js script-digest team.read-heading` and replace the zero string with the returned digest.
4. Review the entry, helper files, permitted browser origins, and side effects. Then run `node dist/cli.js script-approve team.read-heading DIGEST` with that exact digest. Approval is local to this workspace path and QA Browser data directory.
5. Create `script-job.json`. Use the same demo URL as in the manifest.

   ```json
   [
     {
       "id": "editor-script",
       "work": {
         "script": "team.read-heading",
         "input": { "url": "http://127.0.0.1:49152" }
       },
       "checks": [{ "kind": "output", "field": "heading", "equals": "Editor" }]
     }
   ]
   ```

6. Run `node dist/cli.js run script-job.json`. Look for `verification: "verified"` and `output.heading: "Editor"`.

Declare local helpers in `files` and import them by relative path, for example `./helpers/editor.mjs`. Bundle external npm dependencies into the reviewed artifact. The runner stages the entry and declared files together. Each module exports an asynchronous `run({ page, input, signal, log })` and returns JSON. Use `signal` for operations you can cancel. Optional input and output schemas use JSON Schema draft-07. Set the manifest digest again and repeat review and approval whenever the reviewed artifacts or manifest policy change.

Approved scripts run as trusted local Node.js code with workstation privileges. The origin list limits the runner’s browser request routing. Treat approval as review of everything the script can do. For a multi-environment script job, the runner requires `allowMatrixWrites: true` even if the script declares `effects: "read"`. Use the flag only after reviewing the workflow for safe repeated execution. Use one environment per job when environments need distinct inputs or records.

## Choose a workflow for each team

| Team | First shared checks | Expand when needed |
| --- | --- | --- |
| Product QA | Smoke jobs for sign-in, critical navigation, and a verified save. | Add workflow-specific scripts when state, branching, or setup exceeds declarative steps. Use QA-only accounts and test records. |
| Design and accessibility | Desktop, phone, and tablet presets. Compare screenshots and review the semantic snapshot and responsive report. | Add breakpoints, locale, dark mode, and reduced motion. Use dedicated accessibility tooling for compliance checks. |
| Analytics | Count the expected events and assert selected fields in a window after the interaction. | Keep per-app capture policies with approved origins and fields. Verify missing and duplicate events in the fixture or QA environment. |
| Release engineering | Run a read-only smoke matrix and retain the result JSON and HTML report. | Use the SDK to create job matrices and enforce an explicit verification policy. Preserve approved evidence with the CI artifact. |

For a shared rollout:

1. Pick one flow and identify the observable result that proves it worked. A successful click alone stays `unverified`.
2. Commit the job, preset, and reviewed script files together. Keep the application tier, record setup, and result checks in the team’s documentation.
3. Set up a private `QA_BROWSER_HOME` and QA profile on each workstation or CI worker. Approve scripts in the workspace on that machine. Configure profile renewal from the workspace that provides the approved renewal script.
4. Run the exact job before expanding it across environments. Isolated browser storage does not isolate a shared app backend. Use unique records or a read-only workflow when running environments in parallel.
5. Keep JSON as the automation input and use the HTML summary for people. Inspect the result rows if your release gate requires every environment to be `verified`. A CLI exit code of zero can include `unverified` rows.
6. Assign a team owner for selectors, approved origins, and fixture data. Update the manifest digest and approvals when the approved artifacts change.

Use the [pilot and rollback guide](pilot.md) when onboarding teams or moving to a new runner version.

## Extend the runner for a shared feature

Keep application-specific selectors, input data, and business checks in the team workspace. When several teams need a new built-in action or check, work in the source checkout. Add its input to `src/contract.ts` and its execution to `src/session.ts` or `src/observation.ts`. If the feature needs a CLI command, wire it through `src/cli.ts`. Update `src/dashboard.ts` when users need to launch or inspect the feature there. Test the public command or SDK method with a local fixture. Update the CLI reference and an example before distributing the changed package.
