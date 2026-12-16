import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBoxGate } from "./box-gate.ts";
import { startDaemon } from "./daemon.ts";

const execFileAsync = promisify(execFile);

let daemon: Awaited<ReturnType<typeof startDaemon>>;
let home = "";
let udd = "";
let port = 0;

const server = http.createServer((req, res) => {
  const url = req.url ?? "/";
  if (url === "/clean") {
    return void res.writeHead(200, { "Content-Type": "text/html" }).end("<title>Clean Page</title><h1>Hello</h1>");
  }
  if (url.startsWith("/turnstile-frame")) {
    return void res
      .writeHead(200, { "Content-Type": "text/html" })
      .end(
        `<body style="margin:0"><input type="checkbox" id="cb" style="position:absolute;left:18px;top:22px;width:24px;height:24px">
        <script>document.getElementById("cb").addEventListener("click", (e) => { if (e.isTrusted) parent.postMessage("turnstile-ok", "*"); });</script></body>`,
      );
  }
  if (url === "/turnstile") {
    // Closed shadow root with a Turnstile-like iframe; trusted click unlocks the page.
    return void res.writeHead(200, { "Content-Type": "text/html" }).end(
      `<title>Just a moment...</title><div id="host"></div><script>
        const sr = document.getElementById("host").attachShadow({ mode: "closed" });
        sr.innerHTML = '<iframe src="http://127.0.0.1:${port}/turnstile-frame?turnstile=1" style="width:300px;height:65px;border:0"></iframe>';
        addEventListener("message", (e) => {
          if (e.data === "turnstile-ok") {
            document.title = "Unlocked Page";
            document.getElementById("host").remove();
          }
        });
      </script>`,
    );
  }
  if (url.startsWith("/google.com/recaptcha/api2/anchor")) {
    return void res
      .writeHead(200, { "Content-Type": "text/html" })
      .end(
        `<body style="margin:0"><input type="checkbox" id="cb" style="position:absolute;left:18px;top:22px;width:24px;height:24px">
        <script>document.getElementById("cb").addEventListener("click", (e) => { if (e.isTrusted) parent.postMessage("show-bframe", "*"); });</script></body>`,
      );
  }
  if (url.startsWith("/google.com/recaptcha/api2/bframe")) {
    return void res
      .writeHead(200, { "Content-Type": "text/html" })
      .end(`<body style="margin:0"><div id="puzzle" style="width:300px;height:300px" onclick="parent.postMessage('puzzle-clicked','*')">Select all traffic lights</div></body>`);
  }
  if (url === "/box-then-captcha") {
    // Anchor checkbox is visible; bframe exists in DOM but starts hidden off-screen like real reCAPTCHA.
    // Clicking the box reveals the bframe puzzle -> tool must STOP immediately without clicking the puzzle.
    return void res.writeHead(200, { "Content-Type": "text/html" }).end(
      `<title>Form</title>
      <iframe id="anchor" src="http://127.0.0.1:${port}/google.com/recaptcha/api2/anchor?k=1" style="width:304px;height:78px;border:0"></iframe>
      <div id="wrap" style="visibility:hidden;position:absolute;top:-10000px;left:0">
        <iframe id="bframe" src="http://127.0.0.1:${port}/google.com/recaptcha/api2/bframe?k=1" style="width:320px;height:400px;border:0"></iframe>
      </div>
      <script>
        window.__puzzleClicks = 0;
        addEventListener("message", (e) => {
          if (e.data === "show-bframe") {
            const w = document.getElementById("wrap");
            w.style.visibility = "visible";
            w.style.top = "100px";
          } else if (e.data === "puzzle-clicked") {
            window.__puzzleClicks++;
          }
        });
      </script>`,
    );
  }
  if (url === "/direct-captcha") {
    return void res.writeHead(200, { "Content-Type": "text/html" }).end(
      `<title>Verify</title>
      <img src="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='50'><rect width='160' height='50' fill='gray'/></svg>" alt="captcha image" style="width:160px;height:50px">
      <input type="text" name="captcha_code" placeholder="Enter captcha" style="width:160px;height:28px">`,
    );
  }
  if (url === "/spa-below-fold") {
    // Models BambooHR/Ashby: page loads clean with an "Apply" button; clicking it dynamically mounts a
    // reCAPTCHA anchor 2000px below the fold AND a hidden bframe inside an opacity:0 parent wrapper at y=1.
    return void res.writeHead(200, { "Content-Type": "text/html" }).end(
      `<title>Career Page</title>
      <button id="apply" style="width:180px;height:40px">Apply for This Job</button>
      <div id="mount"></div>
      <script>
        window.__boxClicks = 0;
        document.getElementById("apply").onclick = () => {
          document.getElementById("mount").innerHTML =
            '<div style="height:2000px">long form fields</div>' +
            '<iframe id="anchor" src="http://127.0.0.1:${port}/google.com/recaptcha/api2/anchor?k=spa" style="width:304px;height:78px;border:0"></iframe>' +
            '<div style="opacity:0;position:fixed;top:1px;left:1px;pointer-events:none">' +
              '<iframe id="hidden-bframe" src="http://127.0.0.1:${port}/google.com/recaptcha/api2/bframe?k=spa" style="width:320px;height:400px;border:0;visibility:visible;opacity:1"></iframe>' +
            '</div>';
        };
        addEventListener("message", (e) => {
          if (e.data === "show-bframe") window.__boxClicks++;
        });
      </script>`,
    );
  }
  res.writeHead(404).end("not found");
});

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cbb-box-home-"));
  udd = fs.mkdtempSync(path.join(os.tmpdir(), "cbb-box-udd-"));
  fs.writeFileSync(path.join(home, "profiles.json"), JSON.stringify({ "pw-box": "Default" }));
  daemon = await startDaemon({
    port: 0,
    extensionDir: path.join(import.meta.dirname, "..", "extension"),
    env: { ...process.env, CBB_HOME: home, CBB_CHROME_DIR: udd, CBB_AUTO_BOX_DELAY_MS: "300", CBB_AUTO_BOX_COOLDOWN_MS: "1500" },
    pipe: { chromeBinary: chromium.executablePath(), userDataDir: udd, extraArgs: ["--headless=new", "--no-first-run", "about:blank"] },
  });
}, 60_000);

afterAll(async () => {
  server.close();
  await daemon?.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(udd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe("cbb-box (click verification box, stop on captcha)", () => {
  it("returns ok with 0 clicks on a clean page", async () => {
    const res = await runBoxGate({
      profile: "pw-box",
      url: `http://127.0.0.1:${port}/clean`,
      port: daemon.port,
      settleMs: 400,
      pollMs: 150,
    });
    expect(res.status).toBe("ok");
    expect(res.clicks).toBe(0);
    expect(res.title).toBe("Clean Page");
  }, 30_000);

  it("clicks a Turnstile box inside a closed shadow root and returns ok", async () => {
    const res = await runBoxGate({
      profile: "pw-box",
      url: `http://127.0.0.1:${port}/turnstile`,
      port: daemon.port,
      settleMs: 400,
      pollMs: 150,
    });
    expect(res.status).toBe("ok");
    expect(res.clicks).toBe(1);
    expect(res.title).toBe("Unlocked Page");
  }, 30_000);

  it("clicks the checkbox, then stops immediately when a captcha puzzle appears", async () => {
    const res = await runBoxGate({
      profile: "pw-box",
      url: `http://127.0.0.1:${port}/box-then-captcha`,
      port: daemon.port,
      settleMs: 400,
      pollMs: 150,
      clickCooldownMs: 2_000,
    });
    expect(res.status).toBe("captcha");
    expect(res.kind).toBe("recaptcha-challenge");
    expect(res.clicks).toBe(1);
  }, 30_000);

  it("stops immediately with 0 clicks on a direct image/text captcha (CLI exit code 2)", async () => {
    const cli = path.join(import.meta.dirname, "..", "bin", "cbb-box");
    const err = await execFileAsync(
      process.execPath,
      [cli, "pw-box", `http://127.0.0.1:${port}/direct-captcha`, "--port", String(daemon.port), "--timeout", "20"],
    ).then(
      () => null,
      (e: { code?: number; stdout?: string }) => e,
    );
    expect(err?.code).toBe(2);
    const parsed = JSON.parse(err?.stdout ?? "{}") as { status?: string; clicks?: number; kind?: string };
    expect(parsed.status).toBe("captcha");
    expect(parsed.clicks).toBe(0);
    expect(parsed.kind).toBe("image-captcha");
  }, 30_000);
});

describe("automatic bridge box-gate (any bridge client, zero caller changes)", () => {
  it("automatically clicks a Turnstile box on a plain page.goto without any caller action", async () => {
    const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-box?client=auto-turnstile`);
    try {
      const page = await browser.contexts()[0].newPage();
      await page.goto(`http://127.0.0.1:${port}/turnstile`);
      // Caller does nothing — bridge auto-clicks the box in the background.
      await expect.poll(async () => page.title(), { timeout: 10_000 }).toBe("Unlocked Page");
      const cdp = await page.context().newCDPSession(page);
      const gate = (await cdp.send("Bridge.gateStatus" as "Browser.getVersion")) as Record<string, unknown>;
      expect(gate).toMatchObject({ status: "ok", clicks: 1 });
      await page.close();
    } finally {
      await browser.close();
    }
  }, 30_000);

  it("automatically clicks a checkbox once, then stops immediately when a captcha puzzle appears", async () => {
    const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-box?client=auto-escalate`);
    try {
      const page = await browser.contexts()[0].newPage();
      const cdp = await page.context().newCDPSession(page);
      await page.goto(`http://127.0.0.1:${port}/box-then-captcha`);
      await expect
        .poll(
          async () => ((await cdp.send("Bridge.gateStatus" as "Browser.getVersion")) as { status?: string }).status,
          { timeout: 10_000 },
        )
        .toBe("captcha");
      const gate = (await cdp.send("Bridge.gateStatus" as "Browser.getVersion")) as Record<string, unknown>;
      expect(gate).toMatchObject({ status: "captcha", kind: "recaptcha-challenge", clicks: 1 });
      // Wait past one cooldown to verify it stays stopped and never clicks the puzzle.
      await page.waitForTimeout(2_000);
      expect(await page.evaluate(() => (window as unknown as { __puzzleClicks: number }).__puzzleClicks)).toBe(0);
      await page.close();
    } finally {
      await browser.close();
    }
  }, 30_000);

  it("automatically stops with 0 clicks when a page shows a direct captcha", async () => {
    const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-box?client=auto-direct`);
    try {
      const page = await browser.contexts()[0].newPage();
      const cdp = await page.context().newCDPSession(page);
      await page.goto(`http://127.0.0.1:${port}/direct-captcha`);
      await expect
        .poll(
          async () => ((await cdp.send("Bridge.gateStatus" as "Browser.getVersion")) as { status?: string }).status,
          { timeout: 10_000 },
        )
        .toBe("captcha");
      const gate = (await cdp.send("Bridge.gateStatus" as "Browser.getVersion")) as Record<string, unknown>;
      expect(gate).toMatchObject({ status: "captcha", kind: "image-captcha", clicks: 0 });
      await page.close();
    } finally {
      await browser.close();
    }
  }, 30_000);

  it("scrolls and clicks a dynamically mounted SPA checkbox below the fold, ignoring an opacity:0 hidden bframe", async () => {
    const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${daemon.port}/cdp/pw-box?client=auto-spa`);
    try {
      const page = await browser.contexts()[0].newPage();
      const cdp = await page.context().newCDPSession(page);
      await page.goto(`http://127.0.0.1:${port}/spa-below-fold`);
      // Let the initial load auto-box pass finish while the page is still clean.
      await page.waitForTimeout(800);
      // Clicking Apply mounts the reCAPTCHA iframe 2000px down + an opacity:0 hidden bframe, with no navigation.
      await page.click("#apply");
      await expect
        .poll(async () => page.evaluate(() => (window as unknown as { __boxClicks: number }).__boxClicks), {
          timeout: 10_000,
        })
        .toBe(1);
      const gate = (await cdp.send("Bridge.gateStatus" as "Browser.getVersion")) as Record<string, unknown>;
      expect(gate).toMatchObject({ status: "ok", kind: "recaptcha-box", clicks: 1 });
      // Wait past one cooldown to verify it never double-clicks / unchecks the embedded checkbox.
      await page.waitForTimeout(2_000);
      expect(await page.evaluate(() => (window as unknown as { __boxClicks: number }).__boxClicks)).toBe(1);
      await page.close();
    } finally {
      await browser.close();
    }
  }, 30_000);
});
