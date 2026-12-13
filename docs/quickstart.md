# Run your first QA check

Start a local demo, inspect it in the dashboard, then run a two-environment check and open the HTML report. You need a copy of the QA Browser source directory containing `package.json` and `pnpm-lock.yaml`.

If you are moving from Windows to a Mac, copy or check out the source on the Mac and install dependencies there. Reuse your job and script files. Install fresh browser binaries for the Mac.

## Install on macOS

Use macOS 14 (Sonoma) or later, Node.js 22 or later, and pnpm 10.22.0. Install Node.js for your Mac’s architecture. If you already have Node.js and the pinned pnpm version on your path, skip the global install command. [Node.js downloads](https://nodejs.org/en/download) · [pnpm installation](https://pnpm.io/installation) · [Playwright system requirements](https://playwright.dev/docs/intro#system-requirements)

In Terminal, change to your source directory. The examples below use the default macOS shell, zsh.

```zsh
cd "/path/to/qa-browser"
node --version
npm install --global pnpm@10.22.0
pnpm --version
pnpm install --frozen-lockfile
pnpm exec playwright install chromium firefox webkit
pnpm run build
node dist/cli.js --version
```

The last command prints `0.2.0`. Playwright downloads its own browser binaries. Its default macOS cache is `~/Library/Caches/ms-playwright`. Run the install command again when the project’s Playwright version changes. [Playwright browser installation and cache](https://playwright.dev/docs/browsers#managing-browser-binaries)

## Install on Windows

Use Node.js 22 or later and pnpm 10.22.0. In PowerShell, change to the source directory. If you already have the pinned pnpm version, skip the global install command.

```powershell
Set-Location 'C:\path\to\qa-browser'
node --version
npm.cmd install --global pnpm@10.22.0
pnpm.cmd --version
pnpm.cmd install --frozen-lockfile
pnpm.cmd exec playwright install chromium firefox webkit
pnpm.cmd run build
node dist/cli.js --version
```

## Inspect the demo in the dashboard

1. From the source directory, run `pnpm run demo` on macOS or `pnpm.cmd run demo` on Windows. The terminal prints JSON with a URL such as `http://127.0.0.1:49152`. Leave the demo running.
2. Open a second terminal in the source directory and run `node dist/cli.js dashboard`. Open the full URL from its JSON output. Keep the token in that URL private and leave the dashboard running.
3. Under **Live sessions**, expand **Open a session**. Enter the demo URL. Use automatic browser selection. Select the isolated-session confirmation and press **Open session**.
4. In the **Inspector**, look for the **Editor** heading and **Save** button in **Snapshot**. If the session is already listed, select **Inspect** beside it.
5. In **Snapshot**, set **Width** to `390` and **Height** to `844`, then select **Resize viewport**. Refresh the snapshot. The fixture shows **Narrow menu** at this width and **Wide menu** above 500 pixels.
6. Select **Preview**, then **Load preview**, to view the rendered page when page content is safe to display.

For a side-by-side comparison, open a second session with the same demo URL and the `iPhone 13` preset. Keep **Browser** on **Automatic**. Select **Compare views**, select the two sessions, and confirm before loading previews.

## Run a desktop and phone check

In a third terminal or in your editor, save the following as `jobs.json` in the source directory. Replace the URL with the one from your demo terminal. Keep the demo running while the jobs execute.

```json
[
  {
    "id": "demo-editor",
    "environments": [
      { "id": "desktop", "engine": "chromium", "viewport": { "width": 1440, "height": 900 } },
      { "id": "phone", "device": "iPhone 13" }
    ],
    "work": {
      "steps": [{ "op": "goto", "url": "http://127.0.0.1:49152" }]
    },
    "checks": [
      { "kind": "text", "target": { "role": "heading", "name": "Editor" }, "equals": "Editor" }
    ]
  }
]
```

On macOS:

```zsh
node dist/cli.js run jobs.json --concurrency 2 > results.json
node dist/cli.js report results.json results.html
open results.html
```

On Windows PowerShell:

```powershell
node dist/cli.js run jobs.json --concurrency 2 | Set-Content -Encoding utf8NoBOM results.json
node dist/cli.js report results.json results.html
Invoke-Item results.html
```

Use PowerShell 7 or later for the Windows example. It writes UTF-8 without a byte order mark. The runner expects UTF-8 JSON without a byte order mark. Choose a new HTML filename if you run `report` again, since the command protects existing files.

The report shows a row for each environment. Both rows should show `completed` and `verified`. Refresh the dashboard to inspect the same run under **Environment comparison**.

## Finish or run the acceptance suite

Run `node dist/cli.js sessions` to find live session IDs. Run `node dist/cli.js close --session ID` for each session you opened. Press **Control+C** in the demo and dashboard terminals.

Use `pnpm test` on macOS or `pnpm.cmd test` on Windows to build and run the acceptance suite. The suite uses local fixtures and installed Playwright browsers.

Next, use the [workflow guide](workflows.md) to act on a page, check a save request, or reuse login state.
