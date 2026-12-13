import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { RunnerError } from "./contract.js";
import { dataDir } from "./profile.js";

export async function persistentDirectory(key: string) {
  const directory = join(dataDir, "browser-profiles", key);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export async function claimBrowser(key: string) {
  const port = 49_152 + createHash("sha256").update(key).digest().readUInt16BE() % 16_384;
  const lock = createServer(socket => socket.destroy());
  try {
    await new Promise<void>((ready, reject) => {
      lock.once("error", reject);
      lock.listen(port, "127.0.0.1", ready);
    });
  } catch { throw new RunnerError("browser_profile_in_use"); }
  lock.unref();
  return () => { lock.close(); };
}

export function extensionEndpoint(browser: "chrome" | "msedge", profile?: string) {
  return "extension://" + browser + (profile ? "/" + encodeURIComponent(profile) : "");
}

export async function sharedTab(config: { browser: "chrome" | "msedge"; profile?: string }, url: string, timeout: number) {
  const endpoint = extensionEndpoint(config.browser, config.profile);
  const release = await claimBrowser(endpoint.toLowerCase());
  try {
    const browser = await chromium.connectOverCDP(endpoint, { timeout });
    const matching = browser.contexts().flatMap(context => context.pages()).filter(page => page.url() === new URL(url).href);
    if (matching.length !== 1) {
      await browser.close().catch(() => undefined);
      throw new RunnerError(matching.length ? "shared_tab_ambiguous" : "shared_tab_missing");
    }
    return { browser, page: matching[0], release };
  } catch (error) { release(); throw error; }
}
