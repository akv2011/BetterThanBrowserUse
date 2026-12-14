/**
 * Two profiles in one headful Chrome, the way the bridge drives the user's browser. Chrome's
 * Target.createTarget finds a regular profile's context only while it is the last-used profile, so a
 * chat on the other profile must still get its tab, in the right profile, without a slow relaunch.
 * Headful because a headless Chrome never hands a second launch to the running one. On Linux without
 * a display it starts Xvfb and openbox (testing/display.ts).
 */
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDaemon } from "./daemon.ts";
import { ensureDisplay } from "./testing/display.ts";
import { mcpClient } from "./testing/mcp-client.ts";

let daemon: Awaited<ReturnType<typeof startDaemon>>;
let home = "";
let udd = "";
let display: ChildProcess[] = [];
const servers: ChildProcess[] = [];

// A stand-in for a Cloudflare check: it sets cf_clearance only in a tab that is visible, paints, and has no CDP
// Runtime enabled (the runtimeEnableLeak check bot vendors run: logging an Error then reads its name 3 times).
let stubbornLoads = 0;
const challenge = http.createServer((req, res) => {
  const port = (challenge.address() as { port: number }).port;
  if (req.url?.startsWith("/cdn-cgi/challenge-platform/box")) {
    // The interactive box, cross-origin like Cloudflare's: it passes only on a trusted click on the checkbox.
    return void res.writeHead(200, { "Content-Type": "text/html" }).end(`<body style="margin:0"><input type="checkbox" id="cb" style="position:absolute;left:18px;top:22px;width:24px;height:24px">
      <script>document.getElementById("cb").addEventListener("click", (e) => e.isTrusted && parent.postMessage("passed", "*"));</script></body>`);
  }
  if ((req.headers.cookie ?? "").includes("cf_clearance=")) {
    // The real page, with Cloudflare's JavaScript detections: 2.5 s after the page view they write their result into
    // cf_clearance, which a quiet clear that leaves too early cuts off.
    return void res.writeHead(200, { "Content-Type": "text/html" }).end(`<title>Real page</title>ok<script>
      setTimeout(() => (document.cookie = "cf_jsd=passed; path=/; max-age=600"), 2500);
    </script>`);
  }
  if (req.url?.startsWith("/never")) {
    return void res.writeHead(200, { "Content-Type": "text/html" }).end(`<title>Just a moment...</title>`); // a check that never passes
  }
  if (req.url?.startsWith("/stubborn")) {
    // A box that never passes on the first load of the page, whatever is clicked, and passes on a click after a reload.
    stubbornLoads++;
    const pass = stubbornLoads > 1;
    return void res.writeHead(200, { "Content-Type": "text/html" }).end(`<title>Just a moment...</title><div id="host"></div><script>
      const shadow = document.getElementById("host").attachShadow({ mode: "closed" });
      shadow.innerHTML = '<iframe src="http://localhost:${port}/cdn-cgi/challenge-platform/box" style="width:300px;height:65px;border:0"></iframe>';
      addEventListener("message", (e) => { if (e.data !== "passed" || !${pass}) return; document.cookie = "cf_clearance=s" + Date.now() + "; path=" + location.pathname + "; max-age=600"; setTimeout(() => location.reload(), 1000); });
    </script>`);
  }
  if (req.url?.startsWith("/popper")) {
    // Every click opens one more popup, the way an ad script on a crawled page does.
    return void res.writeHead(200, { "Content-Type": "text/html" }).end(`<title>popper</title><button id="b" style="width:200px;height:80px">go</button><script>
      let n = 0; document.getElementById("b").onclick = () => window.open("/popup-ad?" + ++n, "_blank", "popup");
    </script>`);
  }
  if (req.url?.startsWith("/guarded")) {
    // An application portal's form: it guards unsaved input with a "Leave site?" prompt, and a link opens a new tab.
    return void res.writeHead(200, { "Content-Type": "text/html" }).end(`<title>guarded</title><input id="i"> <a id="blank" href="/opened" target="_blank">preview</a><script>
      onbeforeunload = (e) => { e.preventDefault(); return "unsaved"; };
    </script>`);
  }
  if (req.url?.startsWith("/opened")) return void res.writeHead(200, { "Content-Type": "text/html" }).end("<title>opened</title>");
  if (req.url?.startsWith("/popup-ad")) return void res.writeHead(200, { "Content-Type": "text/html" }).end("<title>popup-ad</title>");
  if (req.url?.startsWith("/interactive")) {
    // "Verify you are human": the box sits in an iframe inside a closed shadow root, and nothing passes until it is clicked.
    return void res.writeHead(200, { "Content-Type": "text/html" }).end(`<title>Just a moment...</title><div id="host"></div><script>
      const shadow = document.getElementById("host").attachShadow({ mode: "closed" });
      shadow.innerHTML = '<iframe src="http://127.0.0.1:${port}/cdn-cgi/challenge-platform/box" style="width:300px;height:65px;border:0"></iframe>';
      addEventListener("message", (e) => { if (e.data !== "passed") return; document.cookie = "cf_clearance=i" + Date.now() + "; path=/; max-age=600"; setTimeout(() => location.reload(), 1000); });
    </script>`);
  }
  res.writeHead(200, { "Content-Type": "text/html" }).end(`<title>Just a moment...</title><script>
    let frames = 0; requestAnimationFrame(function f() { frames++; requestAnimationFrame(f); });
    let reads = 0; class Probe extends Error { get name() { reads++; return "Probe"; } }
    setTimeout(() => {
      for (let i = 0; i < 5; i++) console.debug(new Probe("x"));
      const why = document.visibilityState !== "visible" ? "hidden" : frames < 5 ? "no frames" : reads > 7 ? "devtools seen" : "";
      if (why) return void (document.title = "stuck: " + why);
      document.cookie = "cf_clearance=c" + Date.now() + "; path=" + location.pathname + "; max-age=600"; // per page: each path is a fresh check
      setTimeout(() => location.reload(), 1500); // Cloudflare sets the cookie, then redirects to the page a moment later
    }, 800);
  </script>`);
});

/** A raw CDP client on the bridge, as a script or playwright-mcp (noDefaults) sees it: it sends nothing extra. */
async function rawClient(url: string) {
  const ws = new WebSocket(url);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let seq = 0;
  const pending = new Map<number, (v: { result?: Record<string, unknown> }) => void>();
  let attached: (sessionId: string) => void = () => {};
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id) pending.get(m.id)?.(m);
    if (m.method === "Target.attachedToTarget" && m.params.targetInfo.type === "page") attached(m.params.sessionId);
  };
  const send = (method: string, params = {}, sessionId?: string) =>
    new Promise<{ result?: Record<string, unknown> }>((r) => {
      pending.set(++seq, r);
      ws.send(JSON.stringify({ id: seq, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  /** Open a tab and return its session. */
  const open = async (url: string) => {
    const session = new Promise<string>((r) => (attached = r));
    await send("Target.createTarget", { url });
    return session;
  };
  const evaluate = async (sessionId: string, expression: string) =>
    ((await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result as { result: { value: unknown } }).result.value;
  return { send, open, evaluate, close: () => ws.close() };
}

const mcp = (name: string, client: string) => mcpClient(`ws://127.0.0.1:${daemon.port}/cdp/${name}?client=${client}`, servers);

/** The profile directory the chat's current tab belongs to, read from chrome://version. */
const profileOf = async (call: Awaited<ReturnType<typeof mcp>>): Promise<string> => {
  await call("browser_navigate", { url: "chrome://version/" });
  return call("browser_evaluate", { function: "() => document.getElementById('profile_path')?.textContent" });
};

/** Close a tab the way the user does, in Chrome itself (its debugging port), not through the bridge. */
async function userClosesTab(urlPart: string): Promise<void> {
  const [port] = fs.readFileSync(path.join(udd, "DevToolsActivePort"), "utf8").split("\n");
  for (let i = 0; i < 40; i++) {
    const tabs = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ id: string; url: string }>;
    const tab = tabs.find((t) => t.url.includes(urlPart));
    if (tab) return void (await fetch(`http://127.0.0.1:${port}/json/close/${tab.id}`));
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no tab at ${urlPart}`);
}

/** Collect the daemon's log lines (it logs to this process's stderr) until restore(). */
function captureLog(): { logged: string[]; restore: () => void } {
  const logged: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    logged.push(String(chunk));
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  return { logged, restore: () => void (process.stderr.write = write) };
}

beforeAll(async () => {
  display = await ensureDisplay();
  await new Promise<void>((r) => challenge.listen(0, "127.0.0.1", r));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cbb-prof-home-"));
  udd = fs.mkdtempSync(path.join(os.tmpdir(), "cbb-prof-udd-"));
  fs.writeFileSync(path.join(home, "profiles.json"), JSON.stringify({ "pw-a": "Default", "pw-b": "Profile 2", "pw-c": "Profile 3", "pw-d": "Profile 4", "pw-e": "Profile 5", "pw-f": "Profile 6", "pw-g": "Profile 7", "pw-h": "Profile 8", "pw-i": "Profile 9", "pw-j": "Profile 10", "pw-k": "Profile 11", "pw-l": "Profile 12", "pw-m": "Profile 13", "pw-n": "Profile 14", "pw-o": "Profile 15" }));
  daemon = await startDaemon({
    port: 0,
    extensionDir: path.join(import.meta.dirname, "..", "extension"),
    env: { ...process.env, CBB_HOME: home, CBB_CHROME_DIR: udd },
    // The debugging port lets a test act as the user, straight in Chrome (userClosesTab).
    pipe: { chromeBinary: chromium.executablePath(), userDataDir: udd, extraArgs: ["--no-first-run", "--remote-debugging-port=0", "about:blank"] },
  });
}, 60_000);

afterAll(async () => {
  challenge.close();
  for (const p of servers) p.kill();
  await daemon?.close();
  for (const p of display) p.kill();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(udd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe("several profiles in one Chrome", () => {
  it("gives a chat its tab in its own profile while another profile is the last-used one", async () => {
    const a = await mcp("pw-a", "A1");
    expect(await profileOf(a)).toContain(path.join(udd, "Default"));
    const b = await mcp("pw-b", "B1");
    expect(await profileOf(b)).toContain(path.join(udd, "Profile 2"));

    // Profile 2 opened last, so Chrome now refuses Target.createTarget into Default's context.
    const a2 = await mcp("pw-a", "A2");
    const started = Date.now();
    expect(await profileOf(a2)).toContain(path.join(udd, "Default"));
    expect(Date.now() - started).toBeLessThan(5_000); // the old relaunch-and-guess took 8 s or more

    // And back the other way, on the chat that already has a tab.
    expect(await b("browser_tabs", { action: "new" })).not.toContain("ERROR");
    expect(await profileOf(b)).toContain(path.join(udd, "Profile 2"));
  }, 120_000);

  it("gives a new chat a working page after its profile's window closed and reopened", async () => {
    process.env.CBB_WARM_MS = "0"; // no warm spare, so closing the only tab unloads the profile
    const cdp = (client: string) => chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-c?client=${client}`);
    const first = await cdp("REOPEN_1");
    const page1 = await first.contexts()[0].newPage();
    await page1.goto("data:text/html,<title>first</title>");
    // Closing the profile's only tab closes its window, so Chrome unloads the profile; the next chat
    // reopens it in a new context and the daemon rebuilds the profile's driver. REOPEN_1 keeps its tab
    // group through the reconnect grace.
    await page1.close();
    await first.close();
    await new Promise((r) => setTimeout(r, 3_000));

    const second = await cdp("REOPEN_2");
    try {
      const page2 = await second.contexts()[0].newPage();
      await page2.goto("data:text/html,<title>second</title>");
      expect(await page2.title()).toBe("second");
    } finally {
      delete process.env.CBB_WARM_MS;
      await second.close();
    }
  }, 60_000);

  it("keeps a profile warm after an agent closes its only tab, so the next agent reuses it", async () => {
    const cdp = (client: string) => chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-d?client=${client}`);
    const first = await cdp("WARM_1");
    const page1 = await first.contexts()[0].newPage();
    await page1.goto("data:text/html,<title>first</title>");
    const { logged, restore } = captureLog();
    await page1.close(); // the profile's only tab: before the warm spare, Chrome unloaded the profile here
    expect(page1.isClosed()).toBe(true);
    await first.close();
    await new Promise((r) => setTimeout(r, 3_000)); // longer than an unload takes

    const second = await cdp("WARM_2");
    try {
      expect(second.contexts()[0].pages()).toHaveLength(0); // the spare is hidden from agents
      const page2 = await second.contexts()[0].newPage();
      await page2.goto("data:text/html,<title>second</title>");
      expect(await page2.title()).toBe("second");
      expect(logged.join(""), "a kept tab was reused: no relaunch of the profile").not.toMatch(/"Profile 4" by launch/);
    } finally {
      restore();
      await second.close();
    }
  }, 60_000);

  it("opens an agent's tab behind the user's, the agent can still click in it, and a check clears unseen", async () => {
    // The user's tab over raw CDP: the bridge (and Playwright) turn on focus emulation, which reports every
    // tab they drive as visible, so only a tab with emulation turned back off shows whether it is in front.
    // A profile no other test opened, so the user's tab is the front tab of a window of its own, not a hidden spare.
    const user = await rawClient(`ws://127.0.0.1:${daemon.port}/cdp/pw-g?client=USER_TAB`);
    const raw = await rawClient(`ws://127.0.0.1:${daemon.port}/cdp/pw-g?client=RAW_AGENT`);
    const agent = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-g?client=AGENT_TAB`);
    try {
      const userSession = await user.open("data:text/html,<title>user</title>");
      await user.send("Emulation.setFocusEmulationEnabled", { enabled: false }, userSession);
      const visible = () => user.evaluate(userSession, "document.visibilityState");
      expect(await visible()).toBe("visible");

      // Before 11-10 the agent's tab opened in front: Chrome switched the user's window to it and, on
      // macOS, pulled Chrome in front of the app the user was in, once per new agent tab.
      const page = await agent.contexts()[0].newPage();
      expect(await visible()).toBe("visible");
      await page.goto(`data:text/html,<button onclick="document.title='clicked'">b</button><input id=i>`);
      await page.click("button", { timeout: 5_000 });
      await page.fill("#i", "typed", { timeout: 5_000 });
      expect(await page.title()).toBe("clicked");
      expect(await page.inputValue("#i")).toBe("typed");
      // An agent's bringToFront would pull the window forward the same way, so it must not move the user.
      await page.bringToFront();
      expect(await visible()).toBe("visible");

      // playwright-mcp connects with noDefaults, so Playwright never turns on focus emulation, and a tab
      // behind the user's ran no animation frames and timers about once a second: Cloudflare spun 45 s
      // (11-27). The bridge runs the agent's tab as if it were in front, still behind the user's.
      const agentSession = await raw.open("data:text/html,<title>agent</title>");
      const state = (await raw.evaluate(agentSession, "new Promise((r) => { let n = 0; const f = () => { n++; requestAnimationFrame(f); }; requestAnimationFrame(f); setTimeout(() => r({ v: document.visibilityState, focus: document.hasFocus(), frames: n }), 500); })")) as { v: string; focus: boolean; frames: number };
      expect(state).toMatchObject({ v: "visible", focus: true });
      expect(state.frames).toBeGreaterThan(10); // a hidden tab runs none
      expect(await visible()).toBe("visible");

      // A Cloudflare check, cleared in a tab nobody sees. The plain tab opened by Chrome's command line passed the
      // check but brought Chrome in front each time, about 24 times in 10 minutes for one crawl.
      const url = `http://127.0.0.1:${(challenge.address() as { port: number }).port}/novel/1`;
      const cdp = await agent.newBrowserCDPSession();
      const pagesBefore = agent.contexts()[0].pages().length;
      const first = (await cdp.send("Bridge.clearChallenge" as "Browser.getVersion", { url, timeoutMs: 20_000 } as object)) as Record<string, unknown>;
      // Answered once the quiet tab shows the real page, not at the first new cookie (the redirect may still be pending).
      expect(first, JSON.stringify(first)).toMatchObject({ cleared: true, newClearance: true, title: "Real page" });
      // It stayed on the real page long enough for the page's own check to write its result (cf_jsd here).
      const jar = (await cdp.send("Storage.getCookies" as "Browser.getVersion")) as unknown as { cookies: Array<{ name: string }> };
      expect(jar.cookies.some((c) => c.name === "cf_jsd"), "the page's after-load check finished before the clear left").toBe(true);
      expect(await visible(), "the user's tab stayed in front").toBe("visible");
      expect(agent.contexts()[0].pages(), "the client never saw the quiet tab").toHaveLength(pagesBefore);
      const { tabs } = (await cdp.send("Bridge.listAllTabs" as "Browser.getVersion")) as unknown as { tabs: Array<{ url: string }> };
      expect(tabs.some((t) => t.url.includes("/novel/1")), "the quiet tab is closed").toBe(false);
      // The agent's own tab loads on that cookie, and a second clear finds nothing to do.
      await page.goto(url);
      expect(await page.title()).toBe("Real page");
      expect(await cdp.send("Bridge.clearChallenge" as "Browser.getVersion", { url, timeoutMs: 20_000 } as object)).toMatchObject({ cleared: true, newClearance: false });
      // Cloudflare's interactive box waits for a click: the bridge clicks it in the background tab, like a person.
      const boxUrl = `http://localhost:${(challenge.address() as { port: number }).port}/interactive/2`; // no clearance on this host yet
      const boxed = (await cdp.send("Bridge.clearChallenge" as "Browser.getVersion", { url: boxUrl, timeoutMs: 40_000 } as object)) as Record<string, unknown>;
      expect(boxed, JSON.stringify(boxed)).toMatchObject({ cleared: true, newClearance: true, title: "Real page", clicks: 1 });
      expect(await visible(), "still behind the user's tab").toBe("visible");
      // Three clicks that never pass: the bridge loads the page once more for a fresh check, then clicks again.
      const stubborn = `http://127.0.0.1:${(challenge.address() as { port: number }).port}/stubborn/1`; // no clearance on this path yet
      const retried = (await cdp.send("Bridge.clearChallenge" as "Browser.getVersion", { url: stubborn, timeoutMs: 120_000 } as object)) as Record<string, unknown>;
      expect(retried, JSON.stringify(retried)).toMatchObject({ cleared: true, newClearance: true, title: "Real page", clicks: 4 });

      // Chrome makes a background tab only in the last-used profile; with another profile in use, the clear reuses its
      // parked tab instead of being refused (11-30: refused twice in 10 minutes while the user worked in another profile).
      const other = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-h?client=OTHER_PROFILE`); // opened by launch: now the last-used one
      try {
        await (await other.contexts()[0].newPage()).goto("data:text/html,<title>other profile</title>");
        const fresh = `http://127.0.0.1:${(challenge.address() as { port: number }).port}/novel/3`;
        const again = (await cdp.send("Bridge.clearChallenge" as "Browser.getVersion", { url: fresh, timeoutMs: 20_000 } as object)) as Record<string, unknown>;
        expect(again, JSON.stringify(again)).toMatchObject({ cleared: true, newClearance: true, title: "Real page" });
      } finally {
        await other.close();
      }
    } finally {
      await agent.close();
      raw.close();
      user.close();
    }
  }, 240_000);
  // A new tab in a profile that is not the last-used one could only be made by a launch, which raises Chrome over the
  // user's app (12-01: a chat opening and closing tabs in another profile raised it 3 times in 2 minutes). A closed tab is
  // kept as that profile's spare, even with other tabs open, and the next tab reuses it.
  it("reuses a closed tab for the next one in a profile that is not the last-used one, without a launch", async () => {
    const { logged, restore } = captureLog();
    const cdp = (name: string, client: string) => chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/${name}?client=${client}`);
    const first = await cdp("pw-c", "SPARE_1");
    const other = await cdp("pw-b", "SPARE_OTHER");
    try {
      const keep = await first.contexts()[0].newPage();
      await keep.goto("data:text/html,<title>kept</title>");
      const done = await first.contexts()[0].newPage();
      await done.goto("data:text/html,<title>done</title>");
      // Another profile becomes the last-used one, so Chrome now refuses new tabs in pw-c's context.
      await (await other.contexts()[0].newPage()).goto("data:text/html,<title>other</title>");
      await done.close();
      logged.length = 0;
      const second = await cdp("pw-c", "SPARE_2");
      const page = await second.contexts()[0].newPage();
      await page.goto("data:text/html,<title>next</title>");
      expect(await page.title()).toBe("next");
      expect(logged.join(""), "no launch, so Chrome was not raised").not.toMatch(/"Profile 3" by launch/);
      await second.close();
    } finally {
      restore();
      await first.close();
      await other.close();
    }
  }, 90_000);
  // 12-01: a profile's window closed mid-crawl, the crawler's reconnect reopened it by launch, and the next quiet clear
  // was refused ("no background tab in this profile right now"), so the crawl fell back to a plain tab that raised
  // Chrome again. A launch now opens a hidden spare beside the chat's tab, and the quiet tab takes it.
  // 12-09: a crawler on manga sites held 9 ad popups for hours, each a separate window in the user's browser.
  it("keeps at most two popups per chat, closing the oldest", async () => {
    const [cdpPort] = fs.readFileSync(path.join(udd, "DevToolsActivePort"), "utf8").split("\n");
    const popups = async () =>
      ((await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as Array<{ url: string }>).filter((t) => t.url.includes("/popup-ad")).map((t) => t.url);
    const port = (challenge.address() as { port: number }).port;
    const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-l?client=POPUPS`);
    try {
      const page = await browser.contexts()[0].newPage();
      await page.goto(`http://127.0.0.1:${port}/popper`);
      for (let i = 0; i < 4; i++) {
        await page.click("#b");
        await expect.poll(async () => (await popups()).some((u) => u.endsWith(`?${i + 1}`)), { timeout: 10_000 }).toBe(true);
      }
      await expect.poll(async () => (await popups()).sort(), { timeout: 10_000, message: "the two newest popups stay" }).toEqual([`http://127.0.0.1:${port}/popup-ad?3`, `http://127.0.0.1:${port}/popup-ad?4`]);
    } finally {
      await browser.close();
    }
  }, 90_000);
  // 12-14: The user lost their tab while typing in Brave. A target=_blank link an agent clicked opened in front, and an
  // agent's goto off a portal page with unsaved input raised its "Leave site?" prompt in front (accepting it was too late).
  it("keeps the user's tab in front when an agent's click opens a new tab or its goto leaves a guarded page", async () => {
    const port = (challenge.address() as { port: number }).port;
    const user = await rawClient(`ws://127.0.0.1:${daemon.port}/cdp/pw-o?client=USER_TAB_O`);
    const agent = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-o?client=AGENT_O`);
    try {
      const userSession = await user.open("data:text/html,<title>user</title>");
      await user.send("Emulation.setFocusEmulationEnabled", { enabled: false }, userSession); // see the test above
      const visible = () => user.evaluate(userSession, "document.visibilityState");
      expect(await visible()).toBe("visible");
      const page = await agent.contexts()[0].newPage();
      const dialogs: string[] = [];
      page.on("dialog", (d) => {
        dialogs.push(d.type());
        void d.accept();
      });
      await page.goto(`http://127.0.0.1:${port}/guarded`);
      await page.click("#i");
      await page.keyboard.type("unsaved"); // a real key press: the page may now ask before it is left
      const [opened] = await Promise.all([agent.contexts()[0].waitForEvent("page"), page.click("#blank")]);
      await opened.waitForLoadState();
      expect(await opened.title()).toBe("opened");
      expect(await visible(), "the link opened its tab behind the user's").toBe("visible");
      await page.goto("data:text/html,<title>next</title>");
      expect(await page.title()).toBe("next");
      expect(dialogs, "no Leave site? prompt").toEqual([]);
      expect(await visible(), "the goto left the page without bringing it in front").toBe("visible");
    } finally {
      await agent.close();
      user.close();
    }
  }, 60_000);
  // 12-09: a launch whose navigation failed left its tabs open, as windows titled cbb-<uuid> in the user's browser.
  it("closes the tabs of a launch whose navigation fails", async () => {
    const [cdpPort] = fs.readFileSync(path.join(udd, "DevToolsActivePort"), "utf8").split("\n");
    // Every page by id, not only cbb-<uuid> ones: the failed navigation can still land, so a leftover may show about:blank.
    const pages = async () => ((await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as Array<{ id: string; type: string; url: string }>).filter((t) => t.type === "page");
    const cdp = (name: string, client: string) => chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/${name}?client=${client}`);
    const mine = await cdp("pw-m", "LAUNCH_FAIL");
    const other = await cdp("pw-n", "LAUNCH_OTHER"); // fresh, so its launch makes it the last-used profile
    try {
      await (await mine.contexts()[0].newPage()).goto("data:text/html,<title>first</title>"); // pw-m's window exists
      // Another profile becomes the last-used one, so a new pw-m tab needs a launch.
      await (await other.contexts()[0].newPage()).goto("data:text/html,<title>other</title>");
      const before = new Set((await pages()).map((t) => t.id));
      process.env.CBB_NAVIGATE_MS = "1";
      const made = await mine.contexts()[0].newPage().then(() => true, () => false);
      expect(made, "the new tab needed a launch, and its navigation timed out").toBe(false);
      delete process.env.CBB_NAVIGATE_MS;
      await new Promise((r) => setTimeout(r, 3_000));
      expect((await pages()).filter((t) => !before.has(t.id)).map((t) => t.url), "the launch's tabs were closed").toEqual([]);
    } finally {
      delete process.env.CBB_NAVIGATE_MS;
      await mine.close();
      await other.close();
    }
  }, 90_000);
  // 12-08: a day of slow portals left 22 spinning cbb-warm tabs, hidden from every chat: a spare whose
  // navigation missed its deadline left the pool but stayed open. Counted in Chrome itself, as the user sees them.
  it("closes a spare tab whose navigation times out instead of leaving it open and hidden", async () => {
    const [port] = fs.readFileSync(path.join(udd, "DevToolsActivePort"), "utf8").split("\n");
    const warmTabs = async () =>
      ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ url: string }>).filter((t) => t.url.includes("cbb-warm")).length;
    const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-i?client=LEAK_1`);
    try {
      const keep = await browser.contexts()[0].newPage();
      await keep.goto("data:text/html,<title>keep</title>");
      // 1) Parking a closed tab as the spare times out.
      const parked = await browser.contexts()[0].newPage();
      await parked.goto("data:text/html,<title>parked</title>");
      const before = await warmTabs();
      process.env.CBB_NAVIGATE_MS = "1";
      await parked.close();
      await new Promise((r) => setTimeout(r, 3_000));
      expect(await warmTabs(), "the spare that missed its deadline was closed").toBe(before);
      // 2) Reusing a parked spare for a new tab times out.
      delete process.env.CBB_NAVIGATE_MS;
      const spare = await browser.contexts()[0].newPage();
      await spare.goto("data:text/html,<title>spare</title>");
      await spare.close();
      await expect.poll(warmTabs, { timeout: 10_000 }).toBe(before + 1);
      process.env.CBB_NAVIGATE_MS = "1";
      const next = await browser.contexts()[0].newPage();
      delete process.env.CBB_NAVIGATE_MS;
      await next.goto("data:text/html,<title>next</title>");
      expect(await next.title()).toBe("next");
      await expect.poll(warmTabs, { timeout: 10_000, message: "the spare that missed its deadline was closed" }).toBe(before);
    } finally {
      delete process.env.CBB_NAVIGATE_MS;
      await browser.close();
    }
  }, 90_000);
  it("gives the next quiet clear a tab after a launch reopened the profile, without a second launch", async () => {
    const { logged, restore } = captureLog();
    const cdp = (name: string, client: string) => chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/${name}?client=${client}`);
    const crawler = await cdp("pw-e", "RELAUNCHED");
    const other = await cdp("pw-f", "RELAUNCH_OTHER");
    try {
      expect(logged.join(""), "the profile was opened by launch").toMatch(/"Profile 5" by launch/);
      await (await crawler.contexts()[0].newPage()).goto("data:text/html,<title>crawler</title>");
      // A launch in another profile makes it the last-used one, so Chrome now refuses new tabs in pw-e's context.
      await (await other.contexts()[0].newPage()).goto("data:text/html,<title>other</title>");
      logged.length = 0;
      const url = `http://127.0.0.1:${(challenge.address() as { port: number }).port}/relaunched/1`;
      const session = await crawler.newBrowserCDPSession();
      const cleared = (await session.send("Bridge.clearChallenge" as "Browser.getVersion", { url, timeoutMs: 20_000 } as object)) as Record<string, unknown>;
      expect(cleared, JSON.stringify(cleared)).toMatchObject({ cleared: true, newClearance: true, title: "Real page" });
      expect(logged.join(""), "no second launch, so Chrome was not raised").not.toMatch(/"Profile 5" by launch/);
    } finally {
      restore();
      await crawler.close();
      await other.close();
    }
  }, 90_000);
  // 12-01: the profile's window closed during a clear, and the clear polled its dead tab until its 151 s timeout before the
  // crawl could fall back. It now answers within seconds, and the next clear opens a fresh tab.
  it("answers at once when the quiet tab closes during a clear", async () => {
    const agent = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-i?client=CLOSED_QUIET`);
    try {
      await (await agent.contexts()[0].newPage()).goto("data:text/html,<title>agent</title>");
      const session = await agent.newBrowserCDPSession();
      const port = (challenge.address() as { port: number }).port;
      const clearing = session.send("Bridge.clearChallenge" as "Browser.getVersion", { url: `http://127.0.0.1:${port}/never/1`, timeoutMs: 60_000 } as object);
      await userClosesTab("/never/1");
      const gone = (await clearing) as Record<string, unknown>;
      expect(gone, JSON.stringify(gone)).toMatchObject({ cleared: false, reason: expect.stringMatching(/quiet tab closed/) });
      expect(gone.ms as number).toBeLessThan(15_000);
      const next = (await session.send("Bridge.clearChallenge" as "Browser.getVersion", { url: `http://127.0.0.1:${port}/novel/9`, timeoutMs: 20_000 } as object)) as Record<string, unknown>;
      expect(next, JSON.stringify(next)).toMatchObject({ cleared: true, newClearance: true, title: "Real page" });
    } finally {
      await agent.close();
    }
  }, 120_000);
  // A site asking for location, clipboard or notifications shows a prompt outside the page that an agent cannot press; one
  // chat failed on context.grantPermissions with "'Browser.grantPermissions' wasn't found" (audit 11-27).
  it("grants site permissions in the chat's profile, and says why when Chrome refuses", async () => {
    const chat = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-j?client=PERMS`);
    try {
      const origin = `http://127.0.0.1:${(challenge.address() as { port: number }).port}`;
      const page = await chat.contexts()[0].newPage();
      await page.goto(`${origin}/permissions`);
      const state = () => page.evaluate(async () => (await navigator.permissions.query({ name: "geolocation" })).state);
      expect(await state()).toBe("prompt");
      await chat.contexts()[0].grantPermissions(["geolocation"], { origin }); // opened by launch: the last-used profile
      expect(await state()).toBe("granted");
      await chat.contexts()[0].clearPermissions();
      expect(await state()).toBe("prompt");
      // Another profile opened since: Chrome finds this profile's context only while it is the last-used one.
      const other = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-k?client=PERMS_OTHER`);
      try {
        await (await other.contexts()[0].newPage()).goto("data:text/html,<title>other</title>");
        await expect(chat.contexts()[0].grantPermissions(["geolocation"], { origin })).rejects.toThrow(/only in the profile used last/);
      } finally {
        await other.close();
      }
    } finally {
      await chat.close();
    }
  }, 90_000);
});
