# Run the Browser runner pilot

## Prepare a release candidate

Use `pnpm` in macOS Terminal and `pnpm.cmd` in Windows PowerShell. Follow the [quickstart](quickstart.md) for platform setup.

1. Use Node.js 22.21.1 and pnpm 10.22.0. Run `pnpm install --frozen-lockfile` and `pnpm exec playwright install chromium firefox webkit`.
2. Run `pnpm test` on each target platform. The suite covers the CLI entry points, isolation, renewal, compatibility, observation, diagnostics, and dashboard. The existing GitHub workflow covers Windows and Linux. Run the suite on a Mac for a macOS pilot.
3. Run `pnpm benchmark 5 benchmark.json`. Use a quiet machine. Compare ranges and verify the exit code and the independent write counts before interpreting the samples.
4. Run `pnpm pack` to create the local distribution. Archive the tarball, source and lockfile, Node version, Playwright version, and browser versions together. Keep the last validated bundle and its browsers available before moving users to the new bundle.

The benchmark rotates the run order across the direct Playwright SDK, stock CLI, Browser runner batch and live CLI, and six-job capture modes. The burst trial checks bounded capture against 10,000 synthetic pushes. The workload is the local editor fixture. It measures the commands and browser startup included in each variant and verifies one server write per job. User-facing focus behavior, an external model’s token usage, and real provider acceptance require their own trials.

## Test with two teams

Ask each team to run the acceptance suite from its own clean checkout and keep its version and benchmark output. Have each team select one QA-only application and an unrelated workspace with a reviewed local script.

Use the [team rollout guide](teams.md) to set up shared jobs, environment presets, and script approvals.

| Trial | Pass condition |
|---|---|
| URL-only exploration | The caller starts with a URL and objective, uses observed references, verifies the expected result independently, and records the result and supporting evidence. |
| Layout and handoff | Test desktop and an emulated phone. Resize a live tab. Pause and resume. Attempt a stale reference and confirm it performs no action. |
| Profile and renewals | Run two environments with one saved QA login. Use distinct test records. Confirm isolated storage, one renewal for concurrent work, and no renewal during a transient outage. |
| Capture | Match an expected network response and data layer push in the same step window. Verify duplicates and late captures produce the expected outcomes. |
| Evidence and dashboard | Confirm a failed check and its scoped timeline can be recovered. Check snapshots, retained logs, and reports for fixture credentials. |
| Attachment | With the Playwright extension installed, explicitly share one QA tab from a supported profile. Connect by its exact URL. Close the runner session and check the tab is still open. |
| Headed background | In a dedicated QA browser window, check document focus and timing before and after the background page is opened. Record behaviors that depend on the operating system. |

Add a custom form control, a late modal, an iframe with relative links, and a canvas-only view to the holdout task set. Record where semantics, approved visual evidence, or human confirmation was needed. Use the same calling agent, model, effort, environment, deadlines, and objective for comparisons. Record wrong-target actions, stale references, focus changes, elapsed time, dropped observations, and any caller-supplied token counts. A cross-session leak, false verified result, duplicate write, wrong-target write, or credential disclosure blocks promotion.

## Roll back

Stop launching new sessions with the candidate. Close active runner sessions and let a running batch finish when safe. Open the last validated package from a separate checkout with its original lockfile and cached browser binaries. Point `QA_BROWSER_HOME` at its original private data directory or import approved storage into a new one. Run the verification suite before enabling team use. Keep the failed candidate's redacted results for diagnosis.

To disable an optional feature during a rollout, omit capture, recording, throttling, or attachment from commands and use isolated sessions. Use the JSON CLI or HTML report while the dashboard is stopped. Keep profile state private in both versions.
