# BetterThanBrowserUse

Formerly `chrome-profile-bridge`; the install folder (`~/.chrome-profile-bridge`) and launchd labels keep that name, so existing installs need no change.

A local daemon that lets CDP clients (Playwright, Claude Code, any MCP that speaks
`--cdp-endpoint`) drive your real, signed-in Chrome profiles. No approval click per connection,
no dropped connections, and each client is isolated to its own tabs so several clients can share
one profile without colliding. In the recommended mode there is no extension at all: a holder
owns Chrome over the trusted debugging pipe and the daemon drives every profile through it.
macOS.

```
full-CDP:   holder ── --remote-debugging-pipe ──▶ Chrome (all profiles)
                └─ unix socket ─▶ daemon 127.0.0.1:18765 ◀──ws (CDP)── @playwright/mcp (cbb-mcp)
extension:  Chrome profile ── extension (chrome.debugger) ──ws──▶ daemon ◀──ws (CDP)── client
```

Why it exists: driving a signed-in profile usually means either copying the profile (fragile,
logs you out) or approving a debugger connection by hand every time. This keeps one always-on
daemon per machine that holds a single extension socket per profile and serves CDP clients over
`--cdp-endpoint`, so an agent connects instantly and acts as you, with your logins.

## For clients

- Use the normal `mcp__pw-<name>__browser_*` tools. Each client gets its own Chrome tab group
  named after it and sees only its own tabs. A reconnecting client gets its tabs back for 10
  minutes, then they close.
- Raw CDP for anything the tools don't cover, via `browser_run_code_unsafe`:

  ```js
  async (page) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    return (await cdp.send("Network.getAllCookies")).cookies.length;
  }
  ```
- Adopt or release one of your own tabs through a browser session: `Bridge.listAllTabs`,
  `Bridge.adoptTab { tabId }`, `Bridge.releaseTab { tabId }`. A tab in another chat's group is refused
  unless you name that chat: `{ tabId, fromChat: "<its key>" }`.
- A popup a chat's page opens (`window.open`, a `target=_blank` link) joins that chat, so
  `page.waitForEvent("popup")` gets it; no `Bridge.adoptTab` needed.
- Raw CDP clients (not Playwright): `Target.getTargets` lists only the tabs this chat has attached, so
  send `Target.setAutoAttach` first, as Playwright does.

### Signing in and staying signed in

- Sign in yourself; a login page is a step, not a blocker. Send these on the page's own CDP session
  (`page.context().newCDPSession(page)`), so they act on that page, a sign-in popup included.
- `Bridge.signIn { account?, service? }`: fills the username, types the saved password, presses Enter.
  `account` defaults to the profile's email and `service` to the page's host without `www.`; on Google's
  account chooser it picks the profile's account. It returns `{ signedIn, stopped }`, where `stopped` is
  `null`, `"no-secret"` (save one first), `"otp"` or `"captcha"`. Only the last two need
  `Bridge.requestHuman`.
- `Bridge.saveSecret { service, account, value? }` stores a password in the Keychain (no value: a strong one is
  generated for a sign-up); `Bridge.typeSecret { id, service, account }` types one into a snapshot element. Values
  are never returned or logged. Name the service by the site's host without `www.`.
- `bin/import-brave-logins HOST...` copies Brave's saved logins for those hosts into those Keychain items, so
  `Bridge.signIn` works from a background tab, where Brave's saved-login dropdown never opens (it opens only in a
  visible tab). No argument lists the hosts; values stay in memory and existing items are kept.
- Calls that would sign the user out of a site in their real profile are refused: clearing every cookie,
  deleting or expiring a site's cookies, clearing a site's `cookies`, `local_storage` or `indexeddb`. Cache
  clears are fine, a `localhost` dev server may be reset freely, and Cloudflare's own cookies (`cf_clearance`,
  `__cf_bm`, `_cfuvid`, `cf_chl_*`) may be deleted to start a fresh Cloudflare session. `cf_clearance` is a
  partitioned cookie: pass its name, domain, path and `partitionKey` (from `Network.getCookies`) to
  `Network.deleteCookies`, or nothing is deleted. A hard block ("Sorry, you have been blocked") can be on the
  IP address instead, which a fresh session does not fix.
- A Cloudflare check ("Just a moment", Turnstile) usually clears by itself in your tab within about 45 s: wait,
  do not reload. If it loops, send `Bridge.clearChallenge { url, timeoutMs? }`: the bridge opens the url in a
  background tab no client sees, with nothing attached that a page can detect, waits until that tab shows the
  real page (90 s by default) and closes it; it never brings Chrome in front. If Cloudflare shows its "Verify you
  are human" box, it clicks the box like a person, in that background tab. The tab is kept, parked on a blank page,
  and reused, so it works while the user is in another profile. Then reload your own tab.
- **Automatic verification-box clicker (stop on captcha):** on by default for every agent tab on the bridge
  (user tabs are never attached or touched). After a page loads, if a verification checkbox appears
  (Cloudflare Turnstile, reCAPTCHA anchor, hCaptcha checkbox), the bridge clicks it with human pacing. If a
  real captcha appears (reCAPTCHA/hCaptcha puzzle, Arkose, DataDome, GeeTest, AWS WAF, Google `/sorry/`,
  image/text captcha), the bridge stops immediately and never attempts to solve it. Read the last outcome
  with `Bridge.gateStatus`, turn it off per chat with `Bridge.setAutoBox { enabled: false }` (or globally
  with `CBB_AUTO_BOX=0`), or run it standalone with `cbb-box <profile> <url> [--keep] [--notify]`.
- Input looks human by default (a curved pointer path, held presses and keys). `Bridge.setHumanInput
  { enabled: false }` turns it off for your chat when speed matters more, about 0.5 s back per click.

### Without MCP (a script or a shell)

The pw-* tools are one client of the daemon. Any CDP client on the same machine can drive a profile
directly at `ws://127.0.0.1:18765/cdp/<pw-name>?client=<key>`: same signed-in profile, full CDP,
`Bridge.*` included. The key names your tab group, and connecting again with it gets your tabs back.
Close every tab you open: a disconnect alone leaves it in the profile for 10 minutes.

```js
// playwright-core is installed in the app copy by bin/ship.sh; replace <you> with your user name.
import { chromium } from "/Users/<you>/.claude-browser-bridge/app/node_modules/playwright-core/index.mjs";
const browser = await chromium.connectOverCDP("ws://127.0.0.1:18765/cdp/pw-work?client=my-script");
const page = await browser.contexts()[0].newPage();
await page.goto("https://example.com");
const cdp = await page.context().newCDPSession(page); // Bridge.* methods work here too
console.log(await page.title(), await cdp.send("Bridge.health"));
await page.close();
await browser.close();
```

Python Playwright works the same way: `p.chromium.connect_over_cdp("ws://127.0.0.1:18765/cdp/pw-work?client=my-script")`.

**Bot-checked sites: use [Patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright) instead of Playwright**
(same API). Stock Playwright turns on CDP `Runtime`, which pages detect (rebrowser's `runtimeEnableLeak`), and
runs `evaluate` where the page can watch it. JS: import `chromium` from the app's
`node_modules/patchright-core/index.mjs`. Python: `pip install patchright`, `from patchright.async_api import
async_playwright`. `evaluate` then runs in an isolated world (DOM yes, page JS globals no); for the page's own
globals pass the main world: JS `page.evaluate(fn, arg, undefined, false)`, Python `page.evaluate(js,
isolated_context=False)`. Console events are off under Patchright, so the pw-* MCP stays on stock Playwright.

Every client gets human-like input from the relay (curved pointer paths, held presses, paced keys, gliding
scroll; ported from [anomalyco/browse](https://github.com/anomalyco/browse), MIT). `CBB_HUMAN_INPUT=0` in the
daemon's environment turns it off.

## Agent methods (`Bridge.*`)

Call these over the page's CDP session (`page.context().newCDPSession(page).send("Bridge.x", …)`). They add the agent layer on top of raw CDP:

| Method | What it does |
|---|---|
| `Bridge.snapshot { diff? }` | Interactive-only accessibility tree (role, name, value, id). `diff` returns only what changed since the last call. Small, so a step costs fewer tokens. |
| `Bridge.act { id, action, text? }` | Scroll an element in, wait until it's actionable, click/type/hover, then poll and report `{ changed, navigated, url }`. |
| `Bridge.marks { screenshot? }` | Interactive elements with click coordinates, for visual grounding when names are thin. |
| `Bridge.extract { expression }` | Run an in-page expression and return its JSON value. |
| `Bridge.setFastLoad { groups?, urls? }` | Block images/fonts/media/ads (or custom patterns) on this chat's tabs. Faster loads, smaller snapshots. |
| `Bridge.har { clear? }` | The network requests on this chat's tabs (method, url, status, type). |
| `Bridge.setDownloadDir` / `Bridge.downloads` | Point downloads at a per-chat directory and list what landed. |
| `Bridge.timelineCapture { label }` / `Bridge.timeline` | A numbered screenshot + log per step, so a run can be reviewed. `Bridge.act` records automatically. |
| `Bridge.health` | `{ name, email, signedIn }` so an agent stops before using a logged-out profile. |
| `Bridge.requestHuman { reason, until?, timeoutMs? }` | Last resort after the agent tries a captcha/2FA/login itself: ping the user once (`CBB_NOTIFY_CMD`), poll `until` until solved, resume. |
| `Bridge.saveSecret { service, account, value? }` / `Bridge.typeSecret { id, service, account }` | Save a credential (or generate one the agent never sees) and type it into a field, for sign-up and auto-fill. The value never crosses the wire. |
| `Bridge.record { name }` / `Bridge.stopRecording` / `Bridge.replay { name }` | Capture a flow (navigations + acts by role+name) and rerun it deterministically. |

Across profiles: `cbb-fanout <name…> [--url <url>] -- "<expression>"` runs one snippet on several profiles at once and prints one result each (bin/ship.sh links it into `~/.local/bin`).

## Two modes

- **Full-CDP (recommended), no extension.** A tiny holder owns Chrome over
  `--remote-debugging-pipe` on a non-default `--user-data-dir` (required since Chrome 136), a
  fully trusted connection, and the daemon drives every profile through it. It tells profiles
  apart by reading each one's path from `chrome://version`, so no extension is installed and
  nothing to approve. Every DevTools domain works, including heap snapshots, CPU and JS-coverage
  profiling, `Memory`, `DOMStorage`, `IndexedDB`, `ServiceWorker` and `Security`. Switch to it
  with `bin/full-cdp.sh` (moves Chrome's data to `~/ChromeData` and symlinks the default path
  back, reversible with `--undo`). Because the holder owns Chrome separately from the daemon, a
  daemon update or crash never closes your browser. Quitting Chrome leaves it closed; the next
  client that needs a profile starts it again. Open it any way you like (Dock, Spotlight): while
  the holder's Chrome is closed, the holder answers Chrome's own "is a browser already running
  here?" check, so the Chrome you opened hands over and exits before it touches the profile, and
  the holder starts Chrome on the pipe with your tabs restored. A link clicked in another app while
  Chrome is closed opens Chrome without that link. See
  [`docs/full-cdp.md`](docs/full-cdp.md).
- **Extension.** Each profile loads the unpacked extension, which uses `chrome.debugger`. Chrome
  gives that an untrusted CDP session and refuses seven domains (DOMStorage, IndexedDB,
  ServiceWorker, Security, Profiler, Memory, HeapProfiler); most have a workaround (page JS for
  storage, Tracing for CPU profiles, Performance metrics for DOM counts). Use this if you cannot
  move the Chrome data directory.
  Chrome launches with `--disable-blink-features=AutomationControlled` (`CBB_CHROME_EXTRA`, set by
  `bin/install.sh`): the pipe alone makes `navigator.webdriver` true and Cloudflare checks never clear.
  Keep it; see `docs/full-cdp.md`.

## Setup

1. `bin/install.sh` installs the daemon under launchd (`local.chrome-profile-bridge`) and
   `cbb-mcp`. It picks full-CDP or extension mode from disk and is safe to run again. A
   post-commit hook ships every later commit into the running install, which restarts itself on
   the new code once no client is connected (the holder, and so your browser, is left alone).
2. For full-CDP mode (recommended): `bin/full-cdp.sh`. It restarts Chrome once; your tabs come
   back. Undo any time with `bin/full-cdp.sh --undo`.
3. Map profile names to Chrome profile directories in `~/.chrome-profile-bridge/profiles.json`
   (see `profiles.json.example`; the directory is the last part of "Profile Path" at
   `chrome://version`), or run `bin/sync-profiles.sh` to list the signed-in profiles that have none and
   `bin/sync-profiles.sh "Profile 5"` to add a `pw-*` entry for the ones you name. In extension mode only, also Load unpacked
   `~/.chrome-profile-bridge/extension` in each profile.
4. `bin/use-bridge.sh` points your `pw-*` MCP entries at the bridge.
   Clients already running keep their old command; with a global `@playwright/mcp`, install.sh
   puts a shim at its `playwright-mcp` path that sends `--extension --profile-dir-name X` calls to
   the bridge, so a `/mcp reconnect` fixes them without a restart.
5. Status: `curl -s http://127.0.0.1:18765/status`. Log: `~/.chrome-profile-bridge/daemon.log`.

- Brave: `CBB_BROWSER=brave bin/full-cdp.sh` sets up a second, separate instance for Brave (Chromium-based)
  next to Chrome's: Brave's data moves to `~/BraveData` (its default path becomes a link to it, so the Dock
  still opens the same profile), its own holder and daemon on port 18766, state in the install folder's
  `brave/` subfolder, the same installed code. Brave closes once and reopens with its tabs. Its profile is
  `pw-brave` (`profiles.json` in that folder); `CBB_BROWSER=brave bin/use-bridge.sh pw-brave` adds the MCP
  entry with `CBB_PORT=18766`. Brave's own remote-debugging switch (chrome://inspect) asks for a click on every
  connection; the holder's pipe does not. Status: `curl -s http://127.0.0.1:18766/status`.

## Limits

- Chrome shows "started debugging this browser" while a client drives a tab. Every extension
  debugger does; only the `--silent-debugger-extension-api` launch flag hides it.
- `chrome://` pages and the Chrome Web Store cannot be driven by any extension.
- A profile not signed in to Chrome cannot be identified by email; the popup says so.
- Site permissions (`context.grantPermissions`, `Browser.setPermission`, `Browser.resetPermissions`) apply to the chat's
  profile only while it is the profile Chrome used last (Chromium resolves a context id only for that one, as for new tabs);
  otherwise the call fails with that reason, and the agent answers the site's prompt in the page instead.

## Tests

`npm install && npx vitest run`: the bridge unit tests, plus end-to-end runs of real
`playwright-core` and `@playwright/mcp` against a headless Chromium behind a CDP-backed stand-in
for the extension (`src/testing/`).

The CDP extension relay is adapted from [OpenClaw](https://github.com/) (MIT); see
`third_party/OPENCLAW-LICENSE`.
