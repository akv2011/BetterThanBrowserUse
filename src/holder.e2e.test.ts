import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDaemon } from "./daemon.ts";
import { startHolder } from "./holder.ts";
import { ensureDisplay } from "./testing/display.ts";
import { HEAP_SNAPSHOT_CODE, heapBytes, mcpClient } from "./testing/mcp-client.ts";

let home = "";
let udd = "";
let holder: ReturnType<typeof startHolder>;
const procs: ChildProcess[] = [];
let display: ChildProcess[] = [];

/** Quit the holder's Chrome as Cmd+Q would. A Chrome still starting up ignores SIGTERM, so ask again. */
async function quitChrome(): Promise<void> {
  const sock = path.join(home, "chrome.sock");
  for (let i = 0; i < 80 && (holder.chromePid || fs.existsSync(sock)); i++) {
    if (i % 8 === 0 && holder.chromePid) try { process.kill(holder.chromePid); } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
}

const daemonOn = (socketPath: string) =>
  startDaemon({
    port: 0,
    extensionDir: path.join(import.meta.dirname, "..", "extension"),
    env: { ...process.env, CBB_HOME: home, CBB_CHROME_DIR: udd },
    pipe: { chromeBinary: chromium.executablePath(), userDataDir: udd, socketPath },
  });

beforeAll(async () => {
  display = await ensureDisplay();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cbb-holder-home-"));
  udd = fs.mkdtempSync(path.join(os.tmpdir(), "cbb-holder-udd-"));
  fs.writeFileSync(path.join(home, "profiles.json"), JSON.stringify({ "pw-test": "Default" }));
  holder = startHolder({
    chromeBinary: chromium.executablePath(),
    userDataDir: udd,
    socketPath: path.join(home, "chrome.sock"),
    extraArgs: ["--headless=new"],
  });
});

afterAll(() => {
  for (const p of [...procs, ...display]) p.kill();
  holder?.close();
  // Chrome is still writing its profile while it exits; rmSync retries ENOTEMPTY.
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(udd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// 11-29 12:14Z: a launch failed with "spawn EAGAIN" and the holder crashed on the unhandled error, 7 times in 8 minutes.
it("survives a Chrome that fails to start, and keeps answering", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cbb-holder-fail-"));
  const broken = startHolder({ chromeBinary: path.join(dir, "no-such-chrome"), userDataDir: path.join(dir, "udd"), socketPath: path.join(dir, "chrome.sock") });
  try {
    await new Promise((r) => setTimeout(r, 2_500)); // the failed launch and its first retry
    expect(broken.chromePid, "no Chrome, and the holder is still here").toBeUndefined();
    expect(broken.idle).toBe(true);
  } finally {
    broken.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

describe("holder: the daemon restarts, Chrome does not", () => {
  it("keeps the same Chrome across a daemon restart, with full access before and after", async () => {
    const sock = path.join(home, "chrome.sock");
    const alive = () => { try { process.kill(holder.chromePid as number, 0); return true; } catch { return false; } };

    const first = await daemonOn(sock);
    const a = await mcpClient(`ws://127.0.0.1:${first.port}/cdp/pw-test?client=H1`, procs);
    expect(await a("browser_navigate", { url: "https://example.com/" })).toContain("Example Domain");
    expect(heapBytes(await a("browser_run_code_unsafe", { code: HEAP_SNAPSHOT_CODE }))).toBeGreaterThan(0);

    // The update path: the old daemon goes away, a new one (new code) comes up on the same holder.
    for (const p of procs.splice(0)) p.kill();
    await first.close();
    await new Promise((r) => setTimeout(r, 500));
    expect(alive(), "Chrome must survive the daemon exiting").toBe(true);

    const second = await daemonOn(sock);
    const b = await mcpClient(`ws://127.0.0.1:${second.port}/cdp/pw-test?client=H2`, procs);
    expect(await b("browser_navigate", { url: "https://example.com/?after" })).toContain("Example Domain");
    expect(heapBytes(await b("browser_run_code_unsafe", { code: HEAP_SNAPSHOT_CODE }))).toBeGreaterThan(0);
    expect(alive()).toBe(true);
    await second.close();
  }, 120_000);

  // A new background tab is refused while the user is in another profile, so the quiet clear keeps one parked tab;
  // a daemon restart (every code update) lost track of it and had to make a new one (11-30).
  it("after a daemon restart, knows the profile's context and reuses the quiet clear's parked tab", async () => {
    const sock = path.join(home, "chrome.sock");
    const site = http.createServer((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end("<title>Plain page</title>ok"));
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
    const clearOn = async (port: number, key: string) => {
      const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${port}/cdp/pw-test?client=${key}`);
      const cdp = await browser.newBrowserCDPSession();
      const result = await cdp.send("Bridge.clearChallenge" as "Browser.getVersion", { url, timeoutMs: 20_000, settleMs: 1_500 } as object);
      const { tabs } = (await cdp.send("Bridge.listAllTabs" as "Browser.getVersion")) as unknown as { tabs: Array<{ url: string }> };
      await browser.close();
      return { result, parked: tabs.filter((t) => t.url === "data:text/plain,cbb-quiet").length };
    };
    // The daemon's log, to see how the restarted daemon found the profile.
    const logged: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      logged.push(String(chunk));
      return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    try {
      const first = await daemonOn(sock);
      expect(await clearOn(first.port, "Q1")).toMatchObject({ result: { cleared: true }, parked: 1 });
      await first.close();
      logged.length = 0;
      const second = await daemonOn(sock);
      expect(await clearOn(second.port, "Q2"), "the same parked tab, not a second one").toMatchObject({ result: { cleared: true }, parked: 1 });
      // From the saved map: with no cache a non-last-used profile could only be found by a launch that raises Chrome.
      expect(logged.join(""), "the restarted daemon knew the profile's context").toMatch(/Default: resolved via cache/);
      await second.close();
    } finally {
      process.stderr.write = write;
      site.close();
    }
  }, 120_000);

  it("leaves a quit Chrome closed until a chat needs a profile, then starts it again", async () => {
    const sock = path.join(home, "chrome.sock");
    const first = holder.chromePid as number;
    for (const p of procs.splice(0)) p.kill();
    await quitChrome();
    expect(fs.existsSync(sock), "the Chrome socket goes with Chrome").toBe(false);
    await new Promise((r) => setTimeout(r, 2_000));
    expect(holder.chromePid, "nothing reopens a quit Chrome on its own").toBeUndefined();

    const daemon = await daemonOn(sock); // a daemon (re)start with Chrome closed must not open it
    await new Promise((r) => setTimeout(r, 1_000));
    expect(holder.chromePid).toBeUndefined();

    const c = await mcpClient(`ws://127.0.0.1:${daemon.port}/cdp/pw-test?client=H3`, procs);
    expect(await c("browser_navigate", { url: "https://example.com/?reopened" })).toContain("Example Domain");
    expect(holder.chromePid).toBeGreaterThan(0);
    expect(holder.chromePid).not.toBe(first);
    await daemon.close();
  }, 120_000);

  it("quits a Chrome started without the pipe and reopens it through the holder", async () => {
    const sock = path.join(home, "chrome.sock");
    for (const p of procs.splice(0)) p.kill();
    await quitChrome();
    expect(holder.chromePid).toBeUndefined();

    // Stands in for Chrome opened from the Dock: same binary and data dir, no pipe.
    const stray = spawn(chromium.executablePath(), [`--user-data-dir=${udd}`, "--headless=new", "--no-first-run", "about:blank"], { stdio: "ignore" });
    const strayExit = new Promise((r) => stray.on("exit", r));
    for (let i = 0; i < 80 && !holder.chromePid; i++) await new Promise((r) => setTimeout(r, 250));
    await strayExit;
    expect(holder.chromePid, "the holder reopened Chrome on the pipe").toBeGreaterThan(0);
    expect(holder.chromePid).not.toBe(stray.pid);
    for (let i = 0; i < 20 && !fs.existsSync(sock); i++) await new Promise((r) => setTimeout(r, 250));
    expect(fs.existsSync(sock)).toBe(true);
  }, 60_000);

  // Until 11-27 a Chrome opened from the Dock ran on the real profile for a second and was then quit
  // and reopened. On 11-24 Chrome's account sign-ins were lost after one such start.
  it("starts Chrome itself when one is opened without the pipe, before that one holds the profile", async () => {
    for (const p of procs.splice(0)) p.kill();
    await quitChrome();
    expect(holder.chromePid).toBeUndefined();
    // A person reopens Chrome seconds after quitting it; by then the holder answers for the data dir.
    const answering = () => { try { return fs.readlinkSync(path.join(udd, "SingletonSocket")).includes("cbb-singleton-"); } catch { return false; } };
    for (let i = 0; i < 40 && !answering(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(answering(), "the holder answers Chrome's start check while Chrome is closed").toBe(true);

    // Stands in for the Dock icon: a normal Chrome on the same data dir, asked to open a page. A
    // Chrome that holds a data dir links SingletonLock to its own pid.
    const url = "data:text/html,<title>from-the-dock</title>";
    const fromDock = spawn(chromium.executablePath(), [`--user-data-dir=${udd}`, "--no-first-run", url], { stdio: "ignore" });
    let heldTheProfile = false;
    const watch = setInterval(() => {
      try {
        if (fs.readlinkSync(path.join(udd, "SingletonLock")).endsWith(`-${fromDock.pid}`)) heldTheProfile = true;
      } catch {}
    }, 10);
    await new Promise((r) => fromDock.on("exit", r));
    clearInterval(watch);
    expect(heldTheProfile, "the Chrome from the Dock left before it held the data dir").toBe(false);

    for (let i = 0; i < 40 && !holder.chromePid; i++) await new Promise((r) => setTimeout(r, 250));
    expect(holder.chromePid, "the holder opened Chrome on the pipe").toBeGreaterThan(0);
    const args = execFileSync("ps", ["-o", "args=", "-p", String(holder.chromePid)], { encoding: "utf8" });
    expect(args).toContain("--remote-debugging-pipe");
    expect(args, "on Chrome's one Keychain key, so a profile's first load keeps its cookies").toContain("--disable-features=KeychainKeyProviderUserDataDirProtection");
    expect(args, "with the page the Dock's Chrome was asked to open").toContain(url);
    const pid = holder.chromePid as number;
    await new Promise((r) => setTimeout(r, 1_500));
    expect(holder.chromePid, "and that Chrome keeps running").toBe(pid);
  }, 60_000);
});
