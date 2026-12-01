# Bugs and fixes

A running log of real bugs found driving the bridge and how they were fixed. Newest first. The
recurring theme in the full-CDP (pipe) path is Chrome's browser-context lifecycle: a context id is
not durable, it dies when a profile's last window closes, and the daemon must never treat a cached
or in-use context id as permanent.

## Site permissions were "wasn't found" (2026-12-01)

| Symptom | Cause | Fix |
|---|---|---|
| A chat's `context.grantPermissions` failed with "Protocol error (Browser.grantPermissions): 'Browser.grantPermissions' wasn't found" | The bridge forwarded no Browser.* permission method | Forward `Browser.grantPermissions`, `setPermission` and `resetPermissions` over the pipe with the chat's profile context. Chromium resolves a browserContextId only for the last-used profile (content/browser/devtools/protocol/browser_handler.cc FindBrowserContext calls DevToolsBrowserContextManager::GetProfileById), so in any other profile the call fails with that reason instead. Test: profiles.e2e grants geolocation in a just-launched profile (query reads "granted", then "prompt" after clearPermissions), then expects the reason once another profile opened; red on the old code with the same "wasn't found" |

## A profile window closed mid-crawl: the quiet clear hung, then was refused (2026-12-01)

| Symptom | Cause | Fix |
|---|---|---|
| A `Bridge.clearChallenge` returned "timed out on the challenge" after 151 s with 0 clicks; the next one was refused "no background tab in this profile right now (Error: Failed to find browser context ...)", and the crawler fell back to a plain tab, which raised Chrome | The profile's whole browser context died (its window closed; Chrome kept running), taking the crawler's tab and the parked quiet tab with it. The clear kept polling the dead tab until its timeout. The crawler's reconnect reopened the profile by launch (raising Chrome once); the new context had no parked tab, and Chrome makes a background tab only in the last-used profile | A launch opens a second marker tab and keeps it as the profile's hidden spare, so the next new tab or quiet tab takes it with no second launch. A clear whose tab is gone (3 failed `Target.getTargetInfo` polls) answers at once: "the quiet tab closed during the clear (its profile's window was closed?); try again". Tests: profiles.e2e "gives the next quiet clear a tab after a launch reopened the profile" (red on the old code with the same refusal) and "answers at once when the quiet tab closes during a clear" (the test closes the tab in Chrome through its debugging port; red on the old code at the full 60 s timeout) |

## A Chrome opened from the Dock ran on the profile before the holder quit it (2026-11-27)

| Symptom | Cause | Fix |
|---|---|---|
| Chrome's own account sign-ins were lost in several profiles ("Verify it's you"; website cookies survived) after Chrome was reopened from the Dock on its first start after an auto-update; Chrome logged `token_service_table.cc Failed to decrypt token` | Not proven. The holder let a Chrome opened from the Dock run on the real profile for up to a second, then SIGTERMed it and relaunched. That killed start was the new Chrome version's first run | While its Chrome is closed the holder answers Chrome's own ProcessSingleton check (`SingletonSocket` and `SingletonCookie` in the data dir; Chromium `chrome/browser/process_singleton_posix.cc`). A Chrome opened any way sends `START\0cwd\0argv`, reads `ACK` and exits before it opens the profile, and the holder starts Chrome on the pipe at once. No `SingletonLock` is written: on macOS a lock makes Chrome forward a link's Apple event to that pid instead, so a link clicked in another app while Chrome is closed is not opened. The kill-and-relaunch path stays as a fallback, and Chrome's exit line now logs the signal. Test: `holder.e2e.test.ts` "starts Chrome itself when one is opened without the pipe" |

- Corrected 2026-11-27: the holder's kill did not cause the sign-in loss. The same `Failed to decrypt token`
  error hit every profile the first time it loaded under the new Chrome version, in Chrome runs the holder
  started normally and never killed. The new version could not read account tokens the old one stored,
  once per profile; re-verifying the account in each profile fixes it. The holder change still stands.

## Tabs left their chat's group (2026-10-25)

| Symptom | Cause | Fix | Commit |
|---|---|---|---|
| A tab a chat's page opened showed up in `Bridge.listAllTabs` with groupId -1, and that chat could not list, attach or close it ("No target with given id found"): an ad script's popup, a search results page opened in a new tab | The tab was a popup (`window.open` or a `target=_blank` link) of the chat's page, a new target. The extension puts a popup in its opener's group (`chrome.tabs.onCreated`); the full-CDP driver gave every new target a tabId and no group, so it belonged to no chat and Playwright never emitted `popup`. A prerender activation and a cross-site redirect keep the target and its group (checked) | The driver puts a new target whose `openerId` is one of its tabs into that tab's group and reports `openerTabId`, so the chat auto-attaches it and Playwright emits `popup` (CDP reports the opener even for noopener `_blank` links). `pipe.e2e` "gives a chat the popups its pages open": timed out waiting for `popup` on the old code, passes in 0.6 s now | driver |
| A chat's first tab on a profile whose window had closed loaded its page but sat in groupId -1, and the chat never got `domcontentloaded`. In tests, `profiles.e2e` sometimes read `about:blank` after a chat's first `browser_navigate` | A profile opened by launch hands the chat the daemon's marker tab. For its first few hundred ms Chrome lists that tab's URL as marker, `""` and marker again at times, so the marker filter misses it on a `""` moment, and any tab listing then (the attach's own events trigger one) gave it a groupless id. `createTab` gave the same target a second id; the next sync listed only the first, so the bridge dropped the chat's id mid-load. A probe showed exactly this on each lost chat | `createTab` reuses the id a listing already gave the target, so one target never has two ids. No deterministic seam: the order is Chrome's. Proof by repetition (playwright-mcp, 24 launched profiles per run, all kept open): old code lost 4 first pages in 96 chats (2 of 4 runs), new code 0 in 96 | driver |

## Only the last-used profile takes new tabs (2026-10-23)

| Symptom | Cause | Fix | Commit |
|---|---|---|---|
| Connects return 500 "could not find or open its profile window" while the profile has open tabs; most connects take 8-10 s and pop a new window | Chrome resolves a `browserContextId` for `Target.createTarget` only for the last-used profile (the one whose window was active last) or a CDP-made context (`DevToolsBrowserContextManager::GetProfileById`). Any other profile's window opening or being clicked makes every other profile's createTarget fail "Failed to find browser context", which the daemon read as a dead context: validate failed, it relaunched `--profile-directory`, waited 8 s for a new context that never came, then re-read; when the launch did not make the profile last-used (another window took focus first) the re-read failed too. Reproduced under Xvfb: a fresh launch of Profile 2 makes createTarget into Default fail, and back | Validate a cached context by attaching to one of its pages, which works for any profile. Open tabs that createTarget refuses through Chrome's command line with a unique `data:` marker URL (`--profile-directory=X data:text/html,<title>cbb-<uuid></title>`): the tab lands in that profile whatever window is active, and its context is known exactly from the marker, so launch-correlation and the 8 s wait are gone. The marker tab becomes the chat's first tab. `src/profiles.e2e.test.ts` (headful, Xvfb): the second Default chat took 9.0 s on the old code and fails its 5 s bound; the whole test passes in 4.3 s now | daemon + driver |

| Two live chats lost their tabs mid-task | A debug probe looped over `Bridge.listAllTabs` calling `Bridge.adoptTab` on each; adopt moves any tab, including one in another connected chat's group, and that chat's page silently detaches | `Bridge.adoptTab` refuses a tab in another chat's group unless the caller names it (`fromChat: "<key>"`), so a hand-off stays possible but never happens by accident. `pipe.e2e`: on the old code chat B took chat A's tab | bridge |

| After a profile's window closed and reopened, a new chat's `newPage` failed "Cannot read properties of undefined (reading '_page')" and each try left a blank tab | The driver's tab and group counters lived in each driver and restarted at 1 when Chrome unloaded the profile and the daemon rebuilt its driver, while the bridge kept its chats' group ids. A new chat got a group an older chat still held, so `ownerOfGroup` sent the new tab's `attachedToTarget` to the older chat | Tab and group ids are per daemon (module scope), so a rebuilt driver never reuses one. `profiles.e2e`: close the profile's only tab, reconnect, `newPage`: failed with the exact error before, passes now | driver |

Earlier rows that blamed "Failed to find browser context" on a closed window were probably this in part:
the profile was alive, just not the last-used one.

## Full-CDP context lifecycle (2026-10-22)

Surfaced when driving several real signed-in profiles, with more than one chat per profile, over a
long-lived daemon. The unit suite (one clean throwaway profile per test, fresh daemon) never
modelled this, so it stayed green while the live fleet was flaky. Lesson: verify multi-profile,
multi-session behaviour with repeated live runs, not one lucky run.

| Symptom | Cause | Fix | Commit |
|---|---|---|---|
| Daemon reconnects to the holder every few minutes | Self-update restarting the daemon on each commit while catching up through the build's commit history | Expected during an active build; settles once VERSION == running | — |
| A connect hangs ~120s, or a chat is cut off | Self-update restarted the daemon while a connect's profile-open (~20s) was in flight but not yet counted as a client | Self-update waits for `pendingSetups()==0` and a sustained idle window (2 ticks) | daemon |
| "Failed to find browser context" on reconnect | Driver + cache held a context id that died when the profile's window closed | Resolve the profile's LIVE context on every connect; rebuild the driver if the context changed | daemon |
| "could not open its profile window" for many profiles | `chrome://version`-per-context resolution read every open context on every connect (10 x ~3s, past the timeout); slow renders returned empty and a try-count cached that as "not a profile", poisoning real profiles | Launch-correlation: a profile opened by our own `--profile-directory` is mapped from the new-context-after-launch with zero reads (launches serialized); cache warmed in the background at startup; reads cache only on a real load, never on a transient failure | daemon |
| "tab closed during attach" | `Target.getTargets` lags `Target.createTarget`, so a just-created tab was missing from the driver snapshot and `syncTabs` dropped it mid-attach; a `pushTabs` right after `createTab` also re-created the tab object mid-attach | Driver keeps a created tab for a 10s grace window and reports it before `getTargets` lists it; the bridge never drops an attaching tab; the redundant `createTab` push removed | driver + bridge |
| Context dies seconds after the driver is ready | A cache-hit on a pre-existing window had no keepalive, so the window could close between validate and first use | Ensure a hidden keepalive new-tab in every resolved context so its window stays open; validate a cached context before reuse | daemon |
| "Failed to find browser context" while another session holds the same profile | An existing chat's driver stayed bound to a context that died when another chat's window closed; `ensurePipeProfile` only runs on a new connection, so the dead context was never re-resolved for the live one | Self-heal: the driver re-resolves the profile's live context and retries once when Chrome reports the context is gone, so a chat recovers without `/mcp reconnect` | driver + daemon |
| 64 idle blank windows piled up (window space, RAM) | The keepalive new-tab held every used profile's window open forever | Keepalive removed. The daemon closes the blank new-tab of a window it opened itself once the chat has a real tab, so a window lives exactly as long as the chat's tabs; a later connect reopens the profile (self-heal covers a mid-session close). Windows the daemon did not open are never touched | daemon + driver |
| After removing the keepalive, one blank window per already-open profile per run (10 -> 34 windows) | With a cold cache right after a daemon restart, the daemon launched `--profile-directory` for profiles already open in the user's windows; that opens a second window in the same context, correlation times out, and the read fallback found the context without recording the blank tab the launch made | Read already-open windows before launching (cached once each), and a launch records every `chrome://newtab` tab that appeared since the spawn whether or not correlation found a new context, so the driver closes it | daemon |
| A resolve stalled 9 minutes; every profile queued behind it failed at 90s | `pipe.send` had no timeout and Chrome can leave a command unanswered (a `chrome://version` page stuck loading); launches are serialized, so one hung read blocked all of them | Optional per-call timeout in `pipe.send`; the daemon's identity calls (read, validate, target listing) and the driver's createTarget/getTargets are bounded, each read capped at a 10s deadline; client-forwarded commands stay unbounded (heap snapshots can be long) | pipe + daemon + driver |
| `Target.getTargets` unanswered for minutes after a few verify runs; every profile lookup timed out at 10s | Both pipe readers (daemon and holder) appended each 64 KB chunk to a growing buffer and rescanned it from the start: one 40 MB heap snapshot cost gigabytes of copying, so the pipe backed up and every other answer waited. (This, not a Chrome crash, was the earlier "9-minute stall"; Chrome's exits that day were code 0, clean quits.) | `NulFramer`: linear framing, each byte scanned and copied once; the holder decodes only small frames. Live: a 168 MB heap snapshot streams in 2.7s and the next `getTargets` answers in 1 ms | pipe + holder |
| Open profiles mis-resolved via a needless launch | An empty `chrome://version` read (slow render under load) was cached as 'not a profile', hiding that context from the next read | Cache only a real profile path; an empty read is retried | daemon |

### What makes the full-CDP path robust now
- Context ids are never trusted as durable: re-resolved live per connect, validated before reuse,
  pruned when their window closes, and self-healed mid-session when Chrome says one is gone.
- No idle windows: a profile's window stays open only while a chat has tabs in it (plus the
  reconnect grace), so unused profiles cost no window space or RAM. An already-open profile is
  never launched again, so it never gets a second window.
- No hangs: every CDP call the daemon makes for its own bookkeeping has a timeout, so a stuck page
  can slow one resolve by seconds, never stall the rest.
- Profiles are identified by a marker tab opened by launch (no per-context reads in the hot path, no
  correlation); the cache is warmed once and a transient read failure is never cached.
- A just-created tab survives the `getTargets` lag; an attaching tab is never dropped by a sync.
- The self-update never restarts the daemon while a connect is setting up or a chat is connected.

## Earlier (extension path)
See the memory `claude-browser-bridge` and the git history: the Microsoft Playwright extension path
needed an approval click per connection, dropped connections, and could not reach seven DevTools
domains (untrusted `chrome.debugger`). The full-CDP path replaced it.
