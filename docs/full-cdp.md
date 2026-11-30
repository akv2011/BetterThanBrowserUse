# Full CDP: the pipe path

The extension's `chrome.debugger` gets an untrusted V8 inspector session, so Chrome refuses
Profiler, HeapProfiler, Memory, DOMStorage, IndexedDB, Security and ServiceWorker. A real
remote-debugging connection is fully trusted and reaches all of them (verified: a multi-megabyte
heap snapshot and JS precise coverage both work over the pipe).

## Why it needs a one-time setup change

Since Chrome 136, `--remote-debugging-port` and `--remote-debugging-pipe` are ignored when the
`--user-data-dir` is the default one. From Chrome's blog: the switches "must now be accompanied by
the `--user-data-dir` switch to point to a non-standard directory." You cannot attach debugging to
an already-running Chrome, and you cannot run a second instance on the same data dir. So the real
browser must be launched, from the start, with a non-default data dir and the pipe.

A pipe is a local file descriptor, not a network port, so it is not reachable off-machine. The
daemon owns Chrome's launch, which is how it holds the pipe.

## How it works

`bin/full-cdp.sh` moves Chrome's data to `~/ChromeData` (a rename on the same disk) and symlinks
the default path back to it. The directory has to be physically non-default: Chrome 136 resolves a
symlink and refuses the pipe if it still points at the default location, so moving the data, not
just linking to it, is what satisfies the check. A holder (`src/holder.ts`) then launches Chrome
with `--remote-debugging-pipe --user-data-dir=~/ChromeData` and serves the pipe on an owner-only
unix socket; the daemon connects to that socket and drives real page targets over one trusted CDP
connection to the whole browser.

There is no extension. The daemon tells profiles apart by opening `chrome://version` in each
browser context and reading its profile path, and it opens a closed profile on demand with
`--profile-directory`. It tracks each client's own tabs for isolation. The `browser_*` tool
surface does not change; it only gains the domains Chrome otherwise blocks.

Because the holder owns Chrome and the pipe, the daemon can restart (to update itself, or after a
crash) without closing the browser: it just reconnects to the socket, and the holder detaches the
previous daemon's debug sessions so the new one starts clean. Chrome only restarts if Chrome itself
exits, and launchd brings the holder back.

On macOS your logins survive a non-default data dir because the cookie-encryption key lives in the
Keychain, not the path.

## Tradeoff

This changes how your daily Chrome launches (through the daemon, with the pipe) and points it at a
non-default data directory. It is reversible: stop launching with the flag and point back at the
default directory.

Lower-touch alternative: keep the extension-only path (it covers all signed-in browsing and most
DevTools) and only reach for a debugging copy of a profile when you need heap snapshots, JS
coverage or cert bypass.

## navigator.webdriver and Cloudflare

`--remote-debugging-pipe` turns on Blink's AutomationControlled, so `navigator.webdriver` is true in every tab
of the real Chrome. Cloudflare's managed check ("Just a moment...") then never clears, on any site, for you as
well as for agents.

- **Fix:** the holder launches Chrome with `--disable-blink-features=AutomationControlled` through
  `CBB_CHROME_EXTRA` (set in `bin/install.sh`). A pipe-launched Chromium reads `webdriver=true` without the flag,
  `false` with it. `Emulation.setAutomationOverride {enabled:false}` per tab does not override the launch
  switch. Changing the flag needs the holder reloaded while Chrome is closed (reloading it while Chrome runs
  closes the browser).
- **A tab with a CDP client attached can still be caught** with webdriver false. A challenge clears in a plain
  tab: open the URL through Chrome's singleton hand-off,
  `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir=$HOME/ChromeData --profile-directory="Profile N" <url>`,
  wait about 25 s, then read `cf_clearance` with `context.cookies(url)` without attaching to that tab.
  Automated tabs then load the site on that cookie.

### How a Cloudflare check clears by itself through the bridge, in order

0. **Keep both holder flags:** `--disable-blink-features=AutomationControlled`, and
   `--disable-features=KeychainKeyProviderUserDataDirProtection` (on Chrome 158+ without it each profile's first
   load under a non-default data dir deletes its cookies, `cf_clearance` and logins included). Use a real, aged,
   signed-in profile. Never put a second Chrome, a temp profile, a proxy or `--remote-debugging-port` in front of
   the challenge.
1. **The agent's own tab.** The relay turns on focus emulation in every agent tab, so a tab behind the user's is not
   hidden or throttled. In a test, 4 of 4 fresh challenges cleared in 8 to 38 s with no click and without moving
   the user's window. Wait up to about 45 s; do not reload. Where stock Playwright still loops (its Runtime.enable
   leak), a patchright-core client may clear.
2. **`Bridge.clearChallenge { url, timeoutMs? }`, when the agent tab loops.** The bridge opens the url in a background
   tab of the chat's profile that no client sees, attaches only to turn on focus emulation (no Runtime.enable, no
   Page.enable, no script), waits until that tab shows the real page, then stays on it `settleMs` (5 s by default) and
   until `cf_clearance` has not changed for 2 s, because Cloudflare's JavaScript detections write their result into it
   after an HTML page view (90 s in all by default),
   closes the tab and answers `{ cleared, newClearance, ms, title, reason? }`. Answering at the first changed
   `cf_clearance` was too early: the profile's cookie jar is shared with other tabs, and the challenge's last
   redirect may still be pending, so a caller's reload right after was blocked on about 9% of pages. After 6 s on a challenge it
   clicks Cloudflare's "Verify you are human" checkbox (found with `DOM.getDocument` pierce, through the closed shadow
   root, no script in the page) with the human pointer path, at most 3 times, then loads the page once more for a
   fresh check and clicks up to 3 times again; without the click 2 of 7 clears timed out. The
   tab is made once per profile, parked on about:blank and reused (Chrome creates a background tab only in the
   last-used profile, but navigating an existing tab works in any profile), and closed after 10 idle minutes. It never launches Chrome's command line, so Chrome stays behind
   the user's app.
2b. **A plain tab by command line, the older route.** It brings Chrome to the front every time. Run Chrome's command line with a marker on the URL
   (`"<url>?plainclear=1"`, with `--user-data-dir` and `--profile-directory`). A running Chrome opens it as a normal
   tab with no CDP attached; a closed one is started by the holder with that URL. The tab comes to the front, so use
   it only after step 1 fails. Never attach to it: poll `cf_clearance` with `context.cookies(url)` from your own
   tab and its title with `osascript`; on success, or after a 90 s budget, close only the tabs carrying the marker.
   One crawler using this cleared 234 checks with 2 failures in a day, most in about 4 s. `cf_clearance` is bound
   to the IP that earned it.
3. **Fallback after repeated failures:** search for the site's name, click the real result, and click the checkbox
   if one shows. Never a CAPTCHA-solving service.
