/**
 * The no-extension full-CDP driver. Stands in for the Chrome extension, in-process, for one
 * profile: it answers the bridge's tab and group commands by driving the real browser over the
 * trusted pipe, scoped to that profile's browser context. Identity (the profile's email) comes
 * from the daemon, which read it from chrome://version, so no extension has to load. The actual
 * CDP (attach/detach/commands) runs over the pipe through the bridge's CdpExecBackend, which is
 * fully trusted and reaches every DevTools domain.
 */
import { createLogger } from "./log.ts";
import type { ChromePipe, PipeTargetEvent } from "./pipe.ts";
import type { BridgeSocket, ExtensionRelayBridge } from "./relay-bridge.ts";
import type { RelayTabInfo } from "./relay-protocol.ts";

const log = createLogger("pipe-driver");

type PageTarget = { targetId: string; url: string; title: string; openerId?: string };

// Tab and group ids are per daemon, not per driver. A profile's driver is rebuilt whenever Chrome
// unloads and reopens the profile (its last window closed), while the bridge keeps its chats and their
// group ids; a rebuilt driver counting from 1 again gave a new chat a group an older chat still held,
// so the new tab's attach went to that chat and Playwright's newPage failed.
let nextTab = 1;
let nextGroup = 1;

/** URL prefix of the tab the daemon opens through Chrome's command line; hidden until a chat uses it. */
export const LAUNCH_MARKER = "data:text/html,<title>cbb-";

/** How long a profile's last agent tab stays open, blanked, as the next tab after an agent closes it.
 *  CBB_WARM_MS overrides it (tests set 0 to reach the unload-and-reopen path). */
// An hour: a new tab in a profile that is not Chrome's last-used one can be made only by a command-line launch, which
// raises Chrome over the user's app (12-01: a chat opening and closing tabs in another profile raised it 3 times in 2 minutes).
const warmMs = () => Number(process.env.CBB_WARM_MS ?? 60 * 60_000);
const navigateMs = () => Number(process.env.CBB_NAVIGATE_MS ?? 10_000);
// Popups a chat may hold at once; beyond it the oldest closes. A sign-in popup fits; a crawler's ad popups piled up as
// windows in the user's Chrome, 9 on one crawl (12-09).
const maxPopups = () => Number(process.env.CBB_MAX_POPUPS ?? 2);
export const WARM_URL = `${LAUNCH_MARKER}warm</title>`;

/** Attach one profile to the bridge, driven by the shared pipe and scoped to `contextId`. */
export function drivePipeProfile(opts: {
  bridge: ExtensionRelayBridge;
  pipe: ChromePipe;
  contextId: string;
  email: string;
  browserVersion: string;
  /** Tabs the daemon opened in this profile by launch. The first becomes the chat's first tab; the rest
   *  close once the chat has its own, so an idle profile's window can close (window space, RAM). */
  strayNewTabs?: string[];
  /** Open a tab in this profile through Chrome's command line, returning it and the profile's live
   *  context. Used when Target.createTarget refuses the context, so a chat never has to reconnect. */
  openTab?: () => Promise<{ targetId: string; contextId: string; spareId?: string } | null>;
}): {
  contextId: string;
  ready: Promise<void>;
  onTargetEvent: (e: PipeTargetEvent) => void;
  addStrays: (targetIds: string[]) => void;
  dispose: () => void;
} {
  const { bridge, pipe, email, browserVersion } = opts;
  let contextId = opts.contextId; // mutable: openTab may rebind it to a fresh context
  const strays = [...(opts.strayNewTabs ?? [])];
  const blanking = new Map<string, Promise<boolean>>(); // warm tab -> its blanking navigation
  const byTab = new Map<number, string>(); // tabId -> targetId
  const group = new Map<number, number>(); // tabId -> logical groupId
  const createdAt = new Map<number, number>(); // tabId -> ms, to spare a just-created tab from pruning
  const popupAt = new Map<number, number>(); // tabId -> ms it joined its opener's chat
  // A target=_blank link opens its tab without an opener (noopener), so Chrome reports no openerId and the tab sat
  // in no chat (12-14). The bridge says when an agent presses on such a link; the next new tab joins that chat.
  let expected: { opener: number; until: number } | undefined;
  const clickedFrom = new Map<number, number>(); // tabId -> the agent tab whose link opened it
  const targetId = (tabId: number) => byTab.get(tabId);
  const tabIdOf = (tid: string) => [...byTab].find(([, t]) => t === tid)?.[0];

  let toBridge: { onMessage: (raw: string) => void; onClose: () => void } | null = null;
  const socket: BridgeSocket = {
    send: (raw: string) => void handleCommand(JSON.parse(raw)),
    close: () => {},
  };

  /** Create a tab in this profile's context. Chrome's Target.createTarget finds a signed-in profile's
   *  context only while it is the last-used profile (DevToolsBrowserContextManager::GetProfileById), and
   *  any other profile's window becoming active changes that. So a tab the daemon already opened by
   *  launch goes first, and a refused createTarget opens one by launch, which works for any profile. */
  let createPath = ""; // how the last createTab got its tab, for the slow-tab log line
  async function createInContext(url: string, noLaunch = false): Promise<string> {
    const spare = strays.shift();
    createPath = spare ? "spare" : "";
    if (spare) {
      // A warm tab still blanking must finish first, or the blank page could land over the chat's URL.
      if ((await (blanking.get(spare) ?? true)) && (await navigate(spare, url))) return spare;
      closeQuietly(spare); // still open when its navigation timed out: left, such tabs piled up hidden (12-08)
      createPath = "spare failed, then ";
    }
    createPath += "createTarget";
    try {
      // background: a foreground tab switched the user's window to it and, on macOS, pulled Chrome in
      // front of the app the user was in, once per agent tab (11-10). Like the extension's active: false.
      return ((await pipe.send("Target.createTarget", { url, browserContextId: contextId, background: true }, undefined, 20_000)) as { targetId: string }).targetId;
    } catch (err) {
      // noLaunch: a command-line launch raises Chrome over the user's app, which a quiet tab must never do.
      if (noLaunch || !opts.openTab || !String(err).includes("Failed to find browser context")) throw err;
      createPath += " refused, then launch";
      const opened = await opts.openTab();
      if (!opened || !(await navigate(opened.targetId, url))) {
        // Left open, the launch's tabs sat as windows titled cbb-<uuid> in the user's Chrome (12-09).
        if (opened) for (const tid of [opened.targetId, opened.spareId]) if (tid) closeQuietly(tid);
        throw err;
      }
      if (opened.contextId !== contextId) log.info(`${email}: context was gone; rebound to a fresh one`);
      contextId = opened.contextId;
      if (opened.spareId) keepWarm(opened.spareId);
      return opened.targetId;
    }
  }

  // Closing a profile's last page makes Chrome unload the profile, so the next connect reopened it by
  // launch: 0.6-2.4 s, the whole slow tail of a browserbench run. The last tab is instead hidden
  // at once (the chat sees it close), blanked, and kept as the next tab for warmMs(), like a cloud
  // provider's warm pool. Any other page in the context, such as the user's own window, means closing
  // costs nothing later, so it closes.
  // Also kept when other pages are open, one spare per profile: the next tab reuses it instead of a launch that raises
  // Chrome (Target.createTarget works only in the last-used profile).
  async function closeTarget(tid: string): Promise<void> {
    if (strays.length) return void (await pipe.send("Target.closeTarget", { targetId: tid }).catch(() => {}));
    keepWarm(tid);
  }

  function keepWarm(tid: string): void {
    strays.push(tid);
    blanking.set(
      tid,
      navigate(tid, WARM_URL).then((ok) => {
        blanking.delete(tid);
        if (ok) return ok;
        // A busy or slow tab can miss the blanking deadline and stay open, out of the pool and so never
        // closed: 22 spinning cbb-warm tabs after a day of slow portals (12-08).
        if (strays.includes(tid)) strays.splice(strays.indexOf(tid), 1);
        closeQuietly(tid);
        return ok;
      }),
    );
    setTimeout(() => {
      const i = strays.indexOf(tid);
      if (i < 0) return; // a new tab took it
      strays.splice(i, 1);
      void pipe.send("Target.closeTarget", { targetId: tid }).catch(() => {});
    }, warmMs()).unref();
  }

  // Chrome answers Target.closeTarget and still keeps a tab whose navigation is committing at that moment: a failed
  // launch's tab outlived its close 1 run in 5 (12-09). So look again, and close again.
  const closeQuietly = (tid: string, tries = 3): void => {
    void pipe.send("Target.closeTarget", { targetId: tid }).catch(() => {});
    if (tries > 1) setTimeout(() => void pipe.pageTargets().then((all) => all.some((t) => t.targetId === tid) && closeQuietly(tid, tries - 1)).catch(() => {}), 1_000).unref();
  };

  /** Point a tab the daemon opened at the chat's URL. False if the tab is gone or did not start loading in time. */
  async function navigate(tid: string, url: string): Promise<boolean> {
    try {
      const sessionId = await pipe.attach(tid, 5_000);
      await pipe.send("Page.navigate", { url }, sessionId, navigateMs());
      void pipe.detach(sessionId);
      return true;
    } catch {
      return false;
    }
  }

  async function pageTargets(): Promise<PageTarget[]> {
    const { targetInfos } = (await pipe.send("Target.getTargets", {}, undefined, 10_000)) as {
      targetInfos: Array<{ targetId: string; type: string; url: string; title: string; browserContextId?: string; openerId?: string }>;
    };
    // Hide blank new-tab pages (the one a daemon-opened window starts with, until it is closed, and
    // any of the user's own); the agent should not see or drive them.
    return targetInfos
      .filter((t) => t.type === "page" && t.browserContextId === contextId && !/^chrome:\/\/(new-?tab|newtab)/.test(t.url) && !t.url.startsWith(LAUNCH_MARKER) && !strays.includes(t.targetId))
      .map((t) => ({ targetId: t.targetId, url: t.url, title: t.title, openerId: t.openerId }));
  }

  /** Current tabs the bridge should see: every page in this profile's context, with a stable tabId. */
  async function tabs(): Promise<RelayTabInfo[]> {
    const pages = await pageTargets();
    const live = new Set(pages.map((p) => p.targetId));
    // Target.getTargets lags Target.createTarget, so a just-created tab can be missing here; keep it
    // for a grace window, or syncTabs on the bridge would drop it while it is still being attached.
    for (const [tabId, tid] of byTab) {
      if (live.has(tid)) continue;
      if (Date.now() - (createdAt.get(tabId) ?? 0) < 10_000) continue;
      byTab.delete(tabId);
      group.delete(tabId);
      createdAt.delete(tabId);
      popupAt.delete(tabId);
      clickedFrom.delete(tabId);
    }
    const listed = new Set(pages.map((p) => p.targetId));
    const out = pages.map((p) => {
      let tabId = tabIdOf(p.targetId);
      let openerTabId = p.openerId ? tabIdOf(p.openerId) : tabId === undefined ? undefined : clickedFrom.get(tabId);
      if (tabId === undefined) {
        tabId = nextTab++;
        byTab.set(tabId, p.targetId);
        // A page's popup (window.open, target=_blank) joins its opener's chat, as in extension mode.
        // Without this a popup (an ad script's, or a results page opened in a new tab) sat in no group,
        // where the chat that opened it could not see, attach or close it.
        const openerGroup = openerTabId === undefined ? undefined : group.get(openerTabId);
        const claimed = openerGroup === undefined && expected && Date.now() < expected.until ? expected.opener : undefined;
        if (claimed !== undefined && group.has(claimed)) {
          // The agent's own click: its tab, not a popup the cap may close. Reported with the clicked tab as its
          // opener, as Chrome does for a link without noopener, so Playwright follows it as that page's popup.
          group.set(tabId, group.get(claimed) as number);
          clickedFrom.set(tabId, claimed);
          openerTabId = claimed;
          expected = undefined;
        } else if (openerGroup !== undefined) {
          group.set(tabId, openerGroup);
          popupAt.set(tabId, Date.now());
          const held = [...popupAt].filter(([t]) => group.get(t) === openerGroup).sort((a, b) => a[1] - b[1]);
          for (const [t] of held.slice(0, Math.max(0, held.length - maxPopups()))) {
            popupAt.delete(t);
            const tid = byTab.get(t);
            if (tid) closeQuietly(tid);
          }
        }
      }
      return { tabId, url: p.url, title: p.title, active: false, groupId: group.get(tabId) ?? -1, targetId: p.targetId, ...(openerTabId === undefined ? {} : { openerTabId }) };
    });
    // Include just-created tabs that Target.getTargets has not listed yet, so the bridge keeps them.
    for (const [tabId, tid] of byTab) {
      if (listed.has(tid)) continue;
      out.push({ tabId, url: "about:blank", title: "", active: false, groupId: group.get(tabId) ?? -1, targetId: tid });
    }
    return out;
  }

  function reply(seq: number, result: unknown) {
    toBridge?.onMessage(JSON.stringify({ type: "result", seq, result }));
  }
  function fail(seq: number, message: string) {
    toBridge?.onMessage(JSON.stringify({ type: "error", seq, message }));
  }
  function pushTabs() {
    void tabs().then((t) => toBridge?.onMessage(JSON.stringify({ type: "tabs", tabs: t }))).catch(() => {});
  }

  async function handleCommand(msg: { type: string; seq?: number } & Record<string, unknown>): Promise<void> {
    const seq = msg.seq as number;
    try {
      switch (msg.type) {
        case "ping":
          toBridge?.onMessage(JSON.stringify({ type: "pong" }));
          return;
        case "createTab": {
          const started = Date.now();
          const tid = await createInContext(String(msg.url ?? "about:blank"), msg.noLaunch === true);
          // The bridge gives up on createTab after 15 s and the late tab is lost to the chat (12-08).
          if (Date.now() - started > 5_000) log.warn(`${email}: new tab took ${Date.now() - started} ms (${createPath})`);
          // A tab listing may already have given this target an id: Chrome lists a just-launched tab with
          // an empty URL at times, which the marker filter misses. A second id for the same target vanished
          // on the next sync, so the chat lost its first page and the tab sat in no group.
          const tabId = tabIdOf(tid) ?? nextTab++;
          byTab.set(tabId, tid);
          createdAt.set(tabId, Date.now());
          const gid = typeof msg.groupId === "number" ? msg.groupId : nextGroup++;
          group.set(tabId, gid);
          reply(seq, { tabId, groupId: gid, targetId: tid });
          // The chat now has a real tab, so the blank new-tab of a window we opened can go; the window
          // then lives exactly as long as the chat's tabs. The attach is safe from the resulting
          // targetDestroyed resync (created-tab grace here, attaching guard in the bridge).
          // One stays as the profile's hidden spare for the next new tab (a launch raises Chrome); the rest close.
          const leftover = strays.splice(0);
          if (leftover.length) keepWarm(leftover[0]);
          for (const stray of leftover.slice(1)) void pipe.send("Target.closeTarget", { targetId: stray }).catch(() => {});
          return; // the reply conveys the new tab; a tabs push here would race the bridge's attach
        }
        case "groupTab": {
          const tabId = msg.tabId as number;
          if (!byTab.has(tabId)) return fail(seq, `no tab ${tabId}`);
          const gid = typeof msg.groupId === "number" ? msg.groupId : nextGroup++;
          group.set(tabId, gid);
          const tid = byTab.get(tabId) as string;
          reply(seq, { groupId: gid, tab: { tabId, url: "", title: "", active: false, groupId: gid, targetId: tid } });
          pushTabs();
          return;
        }
        case "expectTab": {
          expected = { opener: msg.tabId as number, until: Date.now() + 5_000 };
          reply(seq, {});
          return;
        }
        case "ungroupTab":
          group.delete(msg.tabId as number);
          reply(seq, {});
          pushTabs();
          return;
        case "closeGroup": {
          const gid = msg.groupId as number;
          for (const [tabId, g] of [...group]) {
            if (g !== gid) continue;
            const tid = byTab.get(tabId);
            byTab.delete(tabId);
            group.delete(tabId);
            if (tid) await closeTarget(tid);
          }
          reply(seq, {});
          pushTabs();
          return;
        }
        case "closeTab": {
          const tid = targetId(msg.tabId as number);
          byTab.delete(msg.tabId as number);
          group.delete(msg.tabId as number);
          if (tid) await closeTarget(tid);
          reply(seq, {});
          pushTabs();
          return;
        }
        case "listAllTabs":
          reply(seq, { tabs: await tabs() });
          return;
        case "permissions": {
          // Site permissions for this profile. Chrome resolves a browserContextId here only for the last-used profile
          // (DevToolsBrowserContextManager::GetProfileById), as for new tabs, so any other profile is refused with why.
          if (!/^Browser\.(grantPermissions|setPermission|resetPermissions)$/.test(String(msg.method))) return fail(seq, `not a permission method: ${String(msg.method)}`);
          try {
            reply(seq, await pipe.send(String(msg.method), { ...((msg.params as Record<string, unknown> | undefined) ?? {}), browserContextId: contextId }));
          } catch (err) {
            if (!String(err).includes("Failed to find browser context")) throw err;
            fail(seq, `Chrome sets site permissions only in the profile used last, and ${email} is not it right now; open the site and answer its permission prompt in the page instead, or retry after using this profile`);
          }
          return;
        }
        case "reloadExtension":
          reply(seq, {});
          return;
        default:
          // attach/detach/cdp go to the pipe CdpExecBackend, not here; anything else is a no-op.
          if (typeof seq === "number") fail(seq, `pipe driver does not handle ${msg.type}`);
      }
    } catch (err) {
      if (typeof seq === "number") fail(seq, err instanceof Error ? err.message : String(err));
    }
  }

  // A spare a previous daemon parked is still in Chrome (Chrome outlives the daemon): take it back, so it is reused and
  // closed in time rather than left open for good.
  void pipe.pageTargets().then((pages) => {
    for (const p of pages) {
      if (p.browserContextId !== contextId || p.url !== WARM_URL || strays.includes(p.targetId)) continue;
      if (strays.length) void pipe.send("Target.closeTarget", { targetId: p.targetId }).catch(() => {});
      else keepWarm(p.targetId);
    }
  }).catch(() => {});

  // Hand the bridge a synthetic extension connection and complete the hello handshake.
  toBridge = bridge.attachExtensionSocket(socket);
  const ready = tabs()
    .then((t) =>
      toBridge?.onMessage(JSON.stringify({ type: "hello", email, userAgent: `pipe/${browserVersion}`, browserVersion, extensionVersion: "pipe", tabs: t })),
    )
    .catch((err) => log.warn(`${email}: hello failed: ${String(err)}`));

  return {
    get contextId() {
      return contextId; // reflects an openTab rebind so the daemon compares against the live context
    },
    ready,
    addStrays: (targetIds) => void strays.push(...targetIds),
    onTargetEvent: (e) => {
      const ctx = (e.params.targetInfo as { browserContextId?: string } | undefined)?.browserContextId;
      // targetDestroyed carries only targetId; refresh on anything that could change this context's tabs.
      if (e.method === "Target.targetDestroyed" || ctx === contextId) pushTabs();
    },
    dispose: () => toBridge?.onClose(),
  };
}
