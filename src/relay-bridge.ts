/**
 * One profile's CDP bridge. Presents a CDP browser endpoint that Playwright's connectOverCDP
 * accepts on one side and the extension's chrome.debugger transport on the other. All Target.*
 * synthesis lives here so the extension stays a thin forwarder that is easy to keep alive.
 *
 * Many chats can drive one profile at once. Each CDP client has an owner (keyed by the chat's
 * name) that holds one Chrome tab group; a client sees and drives only the tabs in its group.
 *
 * Adapted from OpenClaw's extension relay (MIT, third_party/OPENCLAW-LICENSE).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLogger } from "./log.ts";
import {
  type ExtensionToRelayMessage,
  GROUP_COLORS,
  type GroupColor,
  parseExtensionMessage,
  type RelayCommandBody,
  type RelayTabInfo,
  type RelayToExtensionMessage,
} from "./relay-protocol.ts";
import { beforeInput, forgetTab } from "./human-input.ts";
import { CHALLENGE_TITLE, detectGate, scrollAndClickBox } from "./box-gate.ts";

const log = createLogger("bridge");

/** A local dev server's host: no login of the user's lives there, so an agent may reset it. */
const isLocalHost = (host: string): boolean => /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$|\.localhost$/.test(host.replace(/^\./, "").toLowerCase());
const hostOf = (urlOrDomain: unknown): string => {
  const v = String(urlOrDomain ?? "");
  try { return new URL(v).hostname; } catch { return v.replace(/^\./, "").split(/[/:]/)[0]; }
};
/** Cloudflare's own cookies: challenge and bot-score state, never a sign-in. Deleting them starts a fresh Cloudflare
 *  session on that site (a new check). cf_clearance is a partitioned cookie: Network.deleteCookies needs its name,
 *  domain, path and partitionKey together, or it silently deletes nothing. A hard block ("Sorry, you have been
 *  blocked") can also be on the IP address, which a fresh session does not change. */
const CLOUDFLARE_COOKIE = /^(cf_clearance|__cf_bm|_cfuvid|__cflb|cf_ob_info|cf_use_ob|cf_chl_.*)$/;
/** Storage types that hold a site's sign-in: cookies, and the stores Firebase, Supabase and Auth0 keep sessions in. */
const LOGIN_STORES = /\b(all|cookies|local_storage|indexeddb|storage_buckets|shared_storage|websql|file_systems)\b/;

/** Why a call would sign the user out of a site in their real profile, whatever the agent meant, or null. Every
 *  site's cookies; one site's sign-in stores; deleting a cookie, or overwriting it with a past expiry (how a
 *  cookie is deleted through setCookies; Playwright's clearCookies({ domain }) re-adds the matches with expires 0).
 *  Playwright's context.clearCookies() with no filter is Storage.clearCookies. A local dev server (localhost, 127.x) is fair game. Clearing cache stays allowed: it loses
 *  no login and is how a cached bad response gets fixed. */
const wipesLogins = (method: string, params: Record<string, unknown> = {}): string | null => {
  if (method === "Storage.clearCookies" || method === "Network.clearBrowserCookies") return "every site's cookies";
  if (method === "Storage.clearDataForOrigin" || method === "Storage.clearDataForStorageKey") {
    const where = hostOf(params.origin ?? params.storageKey);
    return LOGIN_STORES.test(String(params.storageTypes ?? "")) && !isLocalHost(where) ? `the sign-in data of ${where}` : null;
  }
  if (method === "Network.deleteCookies") {
    const where = hostOf(params.domain ?? params.url);
    return isLocalHost(where) || CLOUDFLARE_COOKIE.test(String(params.name)) ? null : `the cookie "${String(params.name)}" of ${where || "a site"}`;
  }
  if (method === "Storage.setCookies" || method === "Network.setCookies" || method === "Network.setCookie") {
    const cookies = (method === "Network.setCookie" ? [params] : ((params.cookies as Record<string, unknown>[] | undefined) ?? [])) as Record<string, unknown>[];
    const now = Date.now() / 1000;
    const expired = cookies.find((c) => typeof c.expires === "number" && c.expires >= 0 && c.expires < now && !isLocalHost(hostOf(c.domain ?? c.url)) && !CLOUDFLARE_COOKIE.test(String(c.name)));
    return expired ? `the cookie "${String(expired.name)}" of ${hostOf(expired.domain ?? expired.url)} (a past expiry deletes it)` : null;
  }
  return null;
};

/** Where Bridge.clearChallenge parks its tab between clears: a page a restarted daemon can recognize and reuse. */
const QUIET_PARK_URL = "data:text/plain,cbb-quiet";
/** Runs first in every agent tab: no page handler sees beforeunload, so no "Leave site?" prompt (see ensureTabAttached). */
const NO_LEAVE_PROMPT = `addEventListener("beforeunload", (e) => e.stopImmediatePropagation(), true)`;
/** Input modifier that opens a clicked link in a background tab: Cmd on macOS, Ctrl elsewhere. */
const BACKGROUND_CLICK = process.platform === "darwin" ? 4 : 2;

const EXTENSION_COMMAND_TIMEOUT_MS = 15_000;
/** Message traffic keeps the MV3 service worker alive; Chrome idles it after 30 s of silence. */
const EXTENSION_PING_INTERVAL_MS = 20_000;
/** How long a client's commands wait for a closed profile to open and its extension to connect. */
const EXTENSION_WAIT_MS = 20_000;
/** An ended chat's tabs close after this unless a client with the same key comes back. */
const ENDED_GROUP_TTL_MS = 10 * 60_000;

const BROWSER_TARGET_ID = "claude-browser-bridge";
/** Playwright requires every attached page target to identify its browser context. */
const BROWSER_CONTEXT_ID = "claude-browser-bridge-context";

/** Minimal socket seam so tests can drive the bridge without real WebSockets. */
export type BridgeSocket = {
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
};

type CdpRequest = {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
};

type PendingExtensionCommand = {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

type GateState = { status: "ok" | "captcha" | "stopped"; kind?: string; url: string; clicks: number; ts: number };

type TabState = {
  info: RelayTabInfo;
  /** Set while chrome.debugger is attached: real CDP targetId + synthetic root sessionId. */
  attached?: { targetId: string; sessionId: string };
  attaching?: Promise<{ targetId: string; sessionId: string }>;
  /** Last URL seen from a main-frame CDP navigation event (not overwritten by stale tabs pushes). */
  lastUrl?: string;
  /** Last automatic verification-box / captcha-stop outcome on this tab. */
  lastGate?: GateState;
  /** Embedded verification boxes already clicked on the current page (prevents double-clicking on SPA frame events). */
  autoBoxClicked?: Set<string>;
};

/**
 * A chat's claim on one Chrome tab group. It outlives its socket by the ended-group TTL, so a
 * chat that reconnects under the same key gets its tabs, logins and page state back.
 */
type Owner = {
  key: string;
  title: string;
  color: GroupColor;
  /** Chrome tab group id, set by the client's first createTab or adoptTab. */
  groupId: number | null;
  client: CdpClientState | null;
  closeTimer: NodeJS.Timeout | null;
  /** Fast-load: URL patterns blocked on every tab of this chat (Bridge.setFastLoad), or null. */
  fastLoad: string[] | null;
  /** Human-like pointer, key and scroll pacing on this chat's input (Bridge.setHumanInput); on by default. */
  humanInput: boolean;
  /** Automatically click verification checkboxes (Turnstile/reCAPTCHA/hCaptcha) and stop on real captchas (Bridge.setAutoBox); on by default. */
  autoBox: boolean;
  /** Last lean snapshot this chat took, for Bridge.snapshot{diff}. */
  lastSnapshot: LeanNode[] | null;
  /** Recent network requests on this chat's tabs (Bridge.har), newest last, capped. */
  har: HarEntry[];
  /** Where this chat's downloads land (Bridge.setDownloadDir), or null. */
  downloadDir: string | null;
  /** A flow being recorded (Bridge.record), or null. Replayed deterministically by role+name. */
  recording: { name: string; steps: FlowStep[] } | null;
};

type FlowStep = { type: "navigate"; url: string } | { type: "act"; action: string; text?: string; role?: string; name?: string };

type HarEntry = { requestId: string; method: string; url: string; type?: string; status: number | null; mimeType?: string; ts: number };
const HAR_CAP = 500;

/** One interactive element in a lean snapshot. `id` is the backend DOM node id for later action. */
export type LeanNode = { id: number; role: string; name: string; value?: string };

/** A profile is "signed in" when it reports a real account email, not the no-account placeholder. */
export function isSignedIn(email: string | undefined | null): boolean {
  return !!email && email.includes("@") && !email.endsWith("@profile.local");
}

const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "menuitem",
  "menuitemcheckbox", "menuitemradio", "tab", "switch", "slider", "option", "textarea", "spinbutton",
]);

type AxNode = { ignored?: boolean; role?: { value?: string }; name?: { value?: string }; value?: { value?: string }; backendDOMNodeId?: number };

/** Keep only named interactive elements from a full AX tree, the part an agent acts on. */
export function leanAxNodes(nodes: AxNode[]): LeanNode[] {
  const out: LeanNode[] = [];
  for (const n of nodes) {
    if (n.ignored) continue;
    const role = n.role?.value ?? "";
    const name = (n.name?.value ?? "").trim();
    if (!INTERACTIVE_ROLES.has(role) || !name || typeof n.backendDOMNodeId !== "number") continue;
    const value = n.value?.value;
    out.push({ id: n.backendDOMNodeId, role, name, ...(value ? { value: String(value) } : {}) });
  }
  return out;
}

/** What changed between two lean snapshots, keyed by DOM node id. */
export function diffSnapshots(prev: LeanNode[], next: LeanNode[]): { added: LeanNode[]; removed: LeanNode[]; changed: LeanNode[] } {
  const prevById = new Map(prev.map((n) => [n.id, n]));
  const nextIds = new Set(next.map((n) => n.id));
  const added: LeanNode[] = [];
  const changed: LeanNode[] = [];
  for (const n of next) {
    const was = prevById.get(n.id);
    if (!was) added.push(n);
    else if (was.name !== n.name || was.value !== n.value || was.role !== n.role) changed.push(n);
  }
  return { added, removed: prev.filter((n) => !nextIds.has(n.id)), changed };
}

/** Block-pattern groups for Bridge.setFastLoad; an agent asks for groups, not raw patterns. */
const FAST_LOAD_PATTERNS: Record<string, string[]> = {
  image: ["*.png", "*.jpg", "*.jpeg", "*.gif", "*.webp", "*.svg", "*.ico", "*.bmp", "*.avif"],
  font: ["*.woff", "*.woff2", "*.ttf", "*.otf", "*.eot"],
  media: ["*.mp4", "*.webm", "*.mp3", "*.m4a", "*.mov", "*.ogg"],
  ads: ["*doubleclick.net*", "*googlesyndication*", "*google-analytics*", "*googletagmanager*", "*adservice*", "*scorecardresearch*", "*/ads/*", "*facebook.com/tr*"],
};

/** Turn a Bridge.setFastLoad request into a de-duplicated URL-pattern list. */
export function fastLoadPatterns(params: { groups?: unknown; urls?: unknown }): string[] {
  const groups = Array.isArray(params.groups) ? params.groups : ["image", "font", "media", "ads"];
  const out = new Set<string>();
  for (const g of groups) for (const p of FAST_LOAD_PATTERNS[String(g)] ?? []) out.add(p);
  if (Array.isArray(params.urls)) for (const u of params.urls) if (typeof u === "string") out.add(u);
  return [...out];
}

type CdpClientState = {
  socket: BridgeSocket;
  owner: Owner;
  autoAttach: boolean;
  /** Session ids this client has been told about (root and child sessions). */
  announcedSessions: Set<string>;
};

type AuxiliaryTabSession = {
  tabId: number;
  parentSessionId: string;
  client: CdpClientState;
};

/** Browser identity reported by the extension; email is the Chrome profile's signed-in account. */
type ExtensionIdentity = {
  email: string;
  userAgent: string;
  browserVersion: string;
  extensionVersion: string;
};

export type BridgeOptions = {
  /** Profile name for error messages, e.g. "pw-example". */
  name?: string;
  onStateChange?: () => void;
  /** A client is waiting and no extension is connected: open the profile's Chrome window. */
  onNeedExtension?: () => void;
  extensionWaitMs?: number;
  endedGroupTtlMs?: number;
  /** Where Bridge.timelineCapture writes per-chat screenshots + a log; unset disables the timeline. */
  timelineDir?: string;
  /** Ping the user (Bridge.requestHuman). The daemon wires this to CBB_NOTIFY_CMD; tests pass a mock. */
  notify?: (message: string) => void;
  /** Fetch a secret for Bridge.typeSecret. The daemon reads macOS Keychain; the value never leaves here. */
  secretSource?: (service: string, account: string) => Promise<string | null>;
  /** Store a secret for Bridge.saveSecret. The daemon writes macOS Keychain. */
  secretSink?: (service: string, account: string, value: string) => Promise<boolean>;
};

/**
 * The trusted CDP execution path (the pipe). The bridge still owns tabs, groups and target
 * synthesis; this only runs the actual attach/detach/commands against the real browser.
 */
export type CdpExecBackend = {
  attach(tabId: number, targetId: string): Promise<void>;
  detach(tabId: number): Promise<void>;
  cdp(tabId: number, sessionId: string | undefined, method: string, params?: unknown): Promise<unknown>;
};

function toErrorPayload(id: number, sessionId: string | undefined, message: string, code = -32000) {
  return JSON.stringify({ id, ...(sessionId ? { sessionId } : {}), error: { code, message } });
}

export class ExtensionRelayBridge {
  private extension: { socket: BridgeSocket; identity: ExtensionIdentity } | null = null;
  private readonly clients = new Set<CdpClientState>();
  private readonly owners = new Map<string, Owner>();
  private readonly tabs = new Map<number, TabState>();
  /** Browser-level sessions created by Playwright for page-scoped CDP access. */
  private readonly browserSessions = new Map<string, CdpClientState>();
  /** Extra root-page sessions multiplexed over one chrome.debugger attachment. */
  private readonly auxiliaryTabSessions = new Map<string, AuxiliaryTabSession>();
  /** Child debugger sessions (iframes/workers) mapped to their owning tab. */
  private readonly childSessions = new Map<string, number>();
  private readonly pendingExtension = new Map<number, PendingExtensionCommand>();
  private extensionWaiters: Array<() => void> = [];
  private nextSeq = 1;
  private nextSessionOrdinal = 1;
  private blankLinkPress = new Set<number>(); // tabs whose agent pressed the mouse on a target=_blank link
  private autoBoxGen = new Map<number, number>(); // tabId -> generation counter so a new navigation cancels the old watcher
  private nextColor = 0;
  private pingTimer: NodeJS.Timeout | null = null;
  private readonly opts: BridgeOptions;

  constructor(opts: BridgeOptions = {}) {
    this.opts = opts;
  }

  /** True once an extension socket completed its hello handshake. */
  get extensionConnected(): boolean {
    return this.extension !== null;
  }

  get identity(): ExtensionIdentity | null {
    return this.extension?.identity ?? null;
  }

  /** Tabs in Claude groups, as last reported by the extension. */
  knownTabs(): RelayTabInfo[] {
    return [...this.tabs.values()].map((tab) => tab.info);
  }

  get cdpClientCount(): number {
    return this.clients.size;
  }

  /** Reload the extension onto newer files from disk; the daemon calls this only while no chat is connected. */
  requestExtensionReload(): void {
    if (this.extension) void this.callExtension({ type: "reloadExtension" }, 5_000).catch(() => {});
  }

  // ---------------------------------------------------------------------
  // CDP execution backend. Tab and group ops always go to the extension; the actual CDP
  // (attach/detach/command) goes to the pipe when one is wired, which is the fully trusted path.
  // ---------------------------------------------------------------------

  private cdpBackend: CdpExecBackend | null = null;
  /** Bridge.clearChallenge's parked tab: created once, reused for every clear, closed after an idle hour. */
  private quiet: { tabId: number | null; idle: NodeJS.Timeout | null; queue: Promise<unknown> } = { tabId: null, idle: null, queue: Promise.resolve() };

  /** Route attach/detach/CDP through the trusted pipe instead of the extension's chrome.debugger. */
  setCdpBackend(backend: CdpExecBackend): void {
    this.cdpBackend = backend;
  }

  /** The daemon calls this for every CDP event the pipe emits for one of this profile's tabs. */
  injectCdpEvent(tabId: number, childSessionId: string | undefined, method: string, params: unknown): void {
    this.forwardExtensionEvent(tabId, childSessionId, method, params);
  }

  /** Attach a tab for CDP. Pipe path uses the tab's real targetId; extension path uses chrome.debugger. */
  private async execAttach(tabId: number): Promise<{ targetId: string }> {
    if (this.cdpBackend) {
      const targetId = this.tabs.get(tabId)?.info.targetId;
      if (!targetId) throw new Error(`tab ${tabId} has no CDP targetId yet`);
      await this.cdpBackend.attach(tabId, targetId);
      return { targetId };
    }
    const result = (await this.callExtension({ type: "attach", tabId })) as { targetId?: unknown } | null;
    return { targetId: typeof result?.targetId === "string" ? result.targetId : `tab-${tabId}` };
  }

  private async execDetach(tabId: number): Promise<void> {
    if (this.cdpBackend) return void this.cdpBackend.detach(tabId).catch(() => {});
    if (this.extension) void this.callExtension({ type: "detach", tabId }).catch(() => {});
  }

  private async execCdp(tabId: number, sessionId: string | undefined, method: string, params?: unknown): Promise<unknown> {
    // Chrome opens a target=_blank link a click follows in a new tab in front: it switched the user's window to the
    // agent's tab and raised the browser over the app they typed in (12-14). With the platform's open-in-background
    // modifier on the press and release, the same click opens the tab behind.
    const mouse = method === "Input.dispatchMouseEvent" && !sessionId ? (params as { type?: string; x?: number; y?: number; button?: string; modifiers?: number }) : undefined;
    if (mouse?.button === "left" && !mouse.modifiers && (mouse.type === "mousePressed" || mouse.type === "mouseReleased")) {
      if (mouse.type === "mousePressed") {
        const hit = (await this.sendCdp(tabId, undefined, "Runtime.evaluate", { expression: `document.elementFromPoint(${Number(mouse.x)}, ${Number(mouse.y)})?.closest("a[href]")?.target.toLowerCase() === "_blank"`, returnByValue: true }).catch(() => null)) as { result?: { value?: unknown } } | null;
        if (hit?.result?.value === true) {
          this.blankLinkPress.add(tabId);
          await this.callExtension({ type: "expectTab", tabId }).catch(() => {}); // its tab has no opener to group it by
        } else this.blankLinkPress.delete(tabId);
      }
      if (this.blankLinkPress.has(tabId)) {
        if (mouse.type === "mouseReleased") this.blankLinkPress.delete(tabId);
        return this.sendCdp(tabId, undefined, method, { ...mouse, modifiers: BACKGROUND_CLICK });
      }
    }
    return this.sendCdp(tabId, sessionId, method, params);
  }

  private sendCdp(tabId: number, sessionId: string | undefined, method: string, params?: unknown): Promise<unknown> {
    if (this.cdpBackend) return this.cdpBackend.cdp(tabId, sessionId, method, params);
    return this.callExtension({ type: "cdp", tabId, ...(sessionId ? { sessionId } : {}), method, params });
  }

  /** Per-chat view for /status. */
  status() {
    const email = this.extension?.identity?.email ?? null;
    return {
      extension: this.extension?.identity ?? null,
      email,
      signedIn: isSignedIn(email),
      chats: [...this.owners.values()].map((owner) => ({
        key: owner.key,
        connected: owner.client !== null,
        groupId: owner.groupId,
        tabs: [...this.tabs.values()].filter((tab) => owner.groupId !== null && tab.info.groupId === owner.groupId).length,
        closing: owner.closeTimer !== null,
      })),
    };
  }

  // ---------------------------------------------------------------------
  // Ownership
  // ---------------------------------------------------------------------

  private ownerOfGroup(groupId: number): Owner | undefined {
    if (groupId < 0) return undefined;
    for (const owner of this.owners.values()) {
      if (owner.groupId === groupId) return owner;
    }
    return undefined;
  }

  private clientOfTab(tab: TabState): CdpClientState | null {
    return this.ownerOfGroup(tab.info.groupId)?.client ?? null;
  }

  private ownsTab(client: CdpClientState, tabId: number): boolean {
    const tab = this.tabs.get(tabId);
    return tab !== undefined && this.clientOfTab(tab) === client;
  }

  // ---------------------------------------------------------------------
  // Extension side
  // ---------------------------------------------------------------------

  attachExtensionSocket(socket: BridgeSocket): {
    onMessage: (raw: string) => void;
    onClose: () => void;
  } {
    if (this.extension) {
      // MV3 service workers restart and the stale socket may linger half-open. Newest wins.
      log.info(`${this.opts.name ?? "profile"}: extension reconnected; replacing the previous connection`);
      this.extension.socket.close(4000, "replaced by newer extension connection");
      this.handleExtensionGone();
    }
    let helloSeen = false;
    const onMessage = (raw: string) => {
      const msg = parseExtensionMessage(raw);
      if (!msg) {
        log.warn("dropping malformed extension frame");
        return;
      }
      if (!helloSeen) {
        if (msg.type !== "hello") {
          socket.close(4001, "expected hello");
          return;
        }
        helloSeen = true;
        this.extension = {
          socket,
          identity: {
            email: msg.email,
            userAgent: msg.userAgent,
            browserVersion: msg.browserVersion,
            extensionVersion: msg.extensionVersion,
          },
        };
        this.syncTabs(msg.tabs);
        this.startPing();
        const waiters = this.extensionWaiters;
        this.extensionWaiters = [];
        for (const wake of waiters) wake();
        this.opts.onStateChange?.();
        return;
      }
      this.handleExtensionMessage(msg);
    };
    const onClose = () => {
      if (this.extension?.socket === socket) {
        this.handleExtensionGone();
        this.opts.onStateChange?.();
      }
    };
    return { onMessage, onClose };
  }

  private handleExtensionMessage(msg: ExtensionToRelayMessage): void {
    switch (msg.type) {
      case "result":
      case "error": {
        const pending = this.pendingExtension.get(msg.seq);
        if (!pending) return;
        this.pendingExtension.delete(msg.seq);
        clearTimeout(pending.timer);
        if (msg.type === "result") pending.resolve(msg.result);
        else pending.reject(new Error(msg.message));
        return;
      }
      case "cdpEvent":
        this.forwardExtensionEvent(msg.tabId, msg.sessionId, msg.method, msg.params);
        return;
      case "tabs":
        this.syncTabs(msg.tabs);
        return;
      case "detached": {
        const tab = this.tabs.get(msg.tabId);
        if (tab?.attached) {
          const { sessionId, targetId } = tab.attached;
          tab.attached = undefined;
          this.emitDetachedFromTarget(msg.tabId, sessionId, targetId);
        }
        return;
      }
      case "pong":
      case "hello":
        return;
    }
  }

  private handleExtensionGone(): void {
    this.extension = null;
    this.stopPing();
    for (const pending of this.pendingExtension.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("extension disconnected"));
    }
    this.pendingExtension.clear();
    // Clients learn their pages are gone; the tab list survives so a reconnecting extension
    // re-exposes the same tabs to the same owners.
    for (const [tabId, tab] of this.tabs) {
      if (tab.attached) {
        const { sessionId, targetId } = tab.attached;
        tab.attached = undefined;
        this.emitDetachedFromTarget(tabId, sessionId, targetId);
      }
    }
    this.childSessions.clear();
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => this.sendToExtension({ type: "ping" }), EXTENSION_PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private sendToExtension(msg: RelayToExtensionMessage): void {
    if (!this.extension) {
      throw new Error(`${this.opts.name ?? "this profile"}: the Chrome Profile Bridge extension is not connected`);
    }
    this.extension.socket.send(JSON.stringify(msg));
  }

  private callExtension(command: RelayCommandBody, timeoutMs = EXTENSION_COMMAND_TIMEOUT_MS): Promise<unknown> {
    const seq = this.nextSeq++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingExtension.delete(seq);
        reject(new Error(`extension command timed out after ${timeoutMs / 1000} s: ${command.type}`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingExtension.set(seq, { resolve, reject, timer });
      try {
        this.sendToExtension({ ...command, seq });
      } catch (err) {
        this.pendingExtension.delete(seq);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Resolve once an extension is connected; asks the daemon to open the profile first. */
  private waitForExtension(): Promise<void> {
    if (this.extension) return Promise.resolve();
    this.opts.onNeedExtension?.();
    const waitMs = this.opts.extensionWaitMs ?? EXTENSION_WAIT_MS;
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.extensionWaiters = this.extensionWaiters.filter((w) => w !== wake);
        reject(
          new Error(
            `${this.opts.name ?? "this profile"}: Chrome did not connect within ${waitMs / 1000} s; is the profile open and the extension enabled?`,
          ),
        );
      }, waitMs);
      timer.unref?.();
      this.extensionWaiters.push(wake);
    });
  }

  private syncTabs(next: RelayTabInfo[]): void {
    const nextIds = new Set(next.map((tab) => tab.tabId));
    for (const tabId of [...this.tabs.keys()]) {
      // A tab mid-attach may be briefly absent from a sync (the backend's target list lags the
      // createTarget that made it); dropping it now would fail the attach. Keep it this pass.
      if (!nextIds.has(tabId) && !this.tabs.get(tabId)?.attaching) this.dropTab(tabId);
    }
    for (const info of next) this.applyTab(info);
  }

  /** A tab left every Claude group (closed, or dragged out): its client loses it. */
  private dropTab(tabId: number): void {
    forgetTab(tabId);
    this.autoBoxGen.delete(tabId);
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.tabs.delete(tabId);
    if (tab.attached) {
      const { sessionId, targetId } = tab.attached;
      tab.attached = undefined;
      this.emitDetachedFromTarget(tabId, sessionId, targetId);
      void this.execDetach(tabId).catch(() => {});
    }
  }

  private applyTab(info: RelayTabInfo): void {
    const existing = this.tabs.get(info.tabId);
    if (!existing) {
      this.tabs.set(info.tabId, { info });
      this.autoAttachForOwner(info.tabId);
      return;
    }
    const ownerChanged = existing.info.groupId !== info.groupId;
    existing.info = info;
    if (!ownerChanged) return;
    if (existing.attached) {
      // The new owner gets a fresh attachment: the old owner's enabled domains, bindings and child
      // sessions must not leak into another chat's session.
      const { sessionId, targetId } = existing.attached;
      existing.attached = undefined;
      this.emitDetachedFromTarget(info.tabId, sessionId, targetId);
      void this.execDetach(info.tabId)
        .catch(() => {})
        .finally(() => this.autoAttachForOwner(info.tabId));
      return;
    }
    this.autoAttachForOwner(info.tabId);
  }

  private autoAttachForOwner(tabId: number): void {
    const tab = this.tabs.get(tabId);
    const client = tab ? this.clientOfTab(tab) : null;
    if (!client?.autoAttach) return;
    void this.ensureTabAttached(tabId)
      .then(({ targetId, sessionId }) => this.announceAttachedTab(tabId, targetId, sessionId, client))
      .catch((err: unknown) => log.warn(`auto-attach of tab ${tabId} failed: ${String(err)}`));
  }

  private async ensureTabAttached(tabId: number): Promise<{ targetId: string; sessionId: string }> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`tab ${tabId} is not in a Claude tab group`);
    if (tab.attached) return tab.attached;
    if (tab.attaching) return await tab.attaching;
    const attaching = (async () => {
      const { targetId } = await this.execAttach(tabId);
      const attached = { targetId, sessionId: `cbb-tab-${tabId}-${this.nextSessionOrdinal++}` };
      // Identity check: the tab could have closed and a new one taken its id mid-attach.
      if (this.tabs.get(tabId) !== tab) {
        void this.execDetach(tabId).catch(() => {});
        throw new Error(`tab ${tabId} closed during attach`);
      }
      tab.attached = attached;
      void this.applyFastLoad(tabId); // new tab joins this chat's fast-load block list, if any
      // An agent tab opens behind the user's (background), where Chrome reports it hidden, stops its
      // animation frames and slows its timers to about one a second: Cloudflare challenges then spin
      // forever and clicks wait for a paint that never comes. Playwright turns on focus emulation per
      // page, but not with noDefaults, which playwright-mcp uses. One call makes the tab behave as if in
      // front without moving the user's window (11-27: 4 of 4 fresh challenges cleared after it).
      await this.execCdp(tabId, undefined, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
      // A page's "Leave site?" prompt (beforeunload) brings its tab to the front and raises the browser over the
      // user's app, even when the agent accepts it at once (12-14: an agent's goto off a Slate portal in Brave).
      // Stopping the event before the page's handlers lets the agent leave quietly. The user's own tabs are never
      // attached, so they keep their prompt.
      await this.execCdp(tabId, undefined, "Page.addScriptToEvaluateOnNewDocument", { source: NO_LEAVE_PROMPT, runImmediately: true }).catch(() => {});
      return attached;
    })();
    tab.attaching = attaching;
    try {
      return await attaching;
    } finally {
      tab.attaching = undefined;
    }
  }

  /** Record a network request/response on the owning chat's HAR log (capped). */
  private recordHar(tabId: number, method: string, params: unknown): void {
    const groupId = this.tabs.get(tabId)?.info.groupId;
    const owner = typeof groupId === "number" ? this.ownerOfGroup(groupId) : undefined;
    if (!owner) return;
    const p = params as { requestId?: string; request?: { method?: string; url?: string }; response?: { url?: string; status?: number; mimeType?: string }; type?: string };
    if (!p.requestId) return;
    if (method === "Network.requestWillBeSent") {
      owner.har.push({ requestId: p.requestId, method: p.request?.method ?? "", url: p.request?.url ?? "", type: p.type, status: null, ts: Date.now() });
      if (owner.har.length > HAR_CAP) owner.har.shift();
    } else {
      const entry = [...owner.har].reverse().find((e) => e.requestId === p.requestId);
      if (entry) { entry.status = p.response?.status ?? null; entry.mimeType = p.response?.mimeType; }
    }
  }

  /** Screenshot the chat's active tab and append a numbered timeline entry; null if disabled. */
  private async captureTimeline(client: CdpClientState, label: string): Promise<{ n: number; url: string } | null> {
    if (!this.opts.timelineDir) return null;
    const dir = path.join(this.opts.timelineDir, client.owner.key.replace(/[^a-z0-9_-]/gi, "-"));
    const logPath = path.join(dir, "log.jsonl");
    const tabId = await this.anyTabOf(client).catch(() => null);
    if (tabId === null) return null;
    let n = 1;
    try { n = fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).length + 1; } catch {} // restart-safe
    fs.mkdirSync(dir, { recursive: true });
    const shot = (await this.execCdp(tabId, undefined, "Page.captureScreenshot", { format: "png" }).catch(() => null)) as { data?: string } | null;
    if (shot?.data) fs.writeFileSync(path.join(dir, `${String(n).padStart(3, "0")}.png`), Buffer.from(shot.data, "base64"));
    const urlRes = (await this.execCdp(tabId, undefined, "Runtime.evaluate", { expression: "location.href", returnByValue: true }).catch(() => null)) as { result?: { value?: string } } | null;
    const url = urlRes?.result?.value ?? "";
    fs.appendFileSync(logPath, `${JSON.stringify({ n, ts: Date.now(), label, url, screenshot: shot?.data ? `${String(n).padStart(3, "0")}.png` : null })}\n`);
    return { n, url };
  }

  /** Scroll an element into view, wait until it has a box, act, and poll for a url/DOM change. */
  /** Type text into the focused element: key by key at a person's pace when `human`, else in one insertText
   *  (also for long or multi-line text, where key-by-key would take minutes). Never logs the text. */
  private async typeInto(tabId: number, text: string, human: boolean): Promise<void> {
    const exec = (method: string, params?: unknown) => this.execCdp(tabId, undefined, method, params);
    if (!human || text.length > 200 || /[\r\n\t]/.test(text)) return void (await exec("Input.insertText", { text }));
    for (const ch of text) {
      for (const type of ["keyDown", "keyUp"] as const) {
        const params = type === "keyDown" ? { type, text: ch, unmodifiedText: ch, key: ch } : { type, key: ch };
        await beforeInput(tabId, "Input.dispatchKeyEvent", params, true, (m, p) => this.execCdp(tabId, undefined, m, p));
        await exec("Input.dispatchKeyEvent", params);
      }
    }
  }

  private async performAct(tabId: number, id: number, action: string, text: string | undefined, human = true): Promise<{ changed: boolean; navigated: boolean; url: string }> {
    const exec = (method: string, params?: unknown) => this.execCdp(tabId, undefined, method, params);
    // Through the same human pacing as a Playwright click: a curved path in, a held press, paced keys.
    const input = async (method: string, params: Record<string, unknown>) => {
      if (human) await beforeInput(tabId, method, params, true, (m, p) => this.execCdp(tabId, undefined, m, p));
      return exec(method, params);
    };
    const read = async () =>
      ((await exec("Runtime.evaluate", { expression: "location.href + '\\u0000' + document.documentElement.outerHTML.length", returnByValue: true })) as { result?: { value?: string } }).result?.value ?? "";
    await exec("DOM.enable").catch(() => {});
    await input("DOM.scrollIntoViewIfNeeded", { backendNodeId: id }).catch(() => {});
    const before = await read();
    if (action === "type") {
      await exec("DOM.focus", { backendNodeId: id });
      await this.typeInto(tabId, String(text ?? ""), human);
    } else {
      let box: { model?: { content?: number[] } } | null = null;
      for (let i = 0; i < 10 && !box?.model?.content; i++) {
        box = (await exec("DOM.getBoxModel", { backendNodeId: id }).catch(() => null)) as typeof box;
        if (!box?.model?.content) await new Promise((r) => setTimeout(r, 150));
      }
      const q = box?.model?.content;
      if (!q) throw new Error(`element ${id} never became actionable (no box)`);
      const cx = (q[0] + q[4]) / 2;
      const cy = (q[1] + q[5]) / 2;
      await input("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
      if (action !== "hover") {
        await input("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
        await input("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });
      }
    }
    let after = before;
    for (let i = 0; i < 12 && after === before; i++) {
      await new Promise((r) => setTimeout(r, 150));
      after = await read();
    }
    const beforeUrl = before.split("\u0000")[0];
    const afterUrl = after.split("\u0000")[0];
    return { changed: after !== before, navigated: beforeUrl !== afterUrl, url: afterUrl };
  }

  /** The role+name of a snapshot id, from the chat's last snapshot, for recording a replayable step. */
  private describeNode(owner: Owner, id: number): { role?: string; name?: string } {
    const node = owner.lastSnapshot?.find((n) => n.id === id);
    return node ? { role: node.role, name: node.name } : {};
  }

  /** A fresh lean snapshot of a tab, for replay to find an element by role+name. */
  private async leanSnapshotOf(tabId: number): Promise<LeanNode[]> {
    await this.execCdp(tabId, undefined, "Accessibility.enable").catch(() => {});
    const { nodes } = (await this.execCdp(tabId, undefined, "Accessibility.getFullAXTree")) as { nodes: AxNode[] };
    return leanAxNodes(nodes);
  }

  /** Apply the owning chat's fast-load block list (if any) to one attached tab. */
  private async applyFastLoad(tabId: number): Promise<void> {
    const tab = this.tabs.get(tabId);
    const groupId = tab?.info.groupId;
    const owner = typeof groupId === "number" ? this.ownerOfGroup(groupId) : undefined;
    if (!owner?.fastLoad) return;
    await this.execCdp(tabId, undefined, "Network.enable").catch(() => {});
    await this.execCdp(tabId, undefined, "Network.setBlockedURLs", { urls: owner.fastLoad }).catch(() => {});
  }

  private targetInfoForTab(tab: TabState, targetId: string): Record<string, unknown> {
    const opener = tab.info.openerTabId !== undefined ? this.tabs.get(tab.info.openerTabId) : undefined;
    return {
      targetId,
      type: "page",
      title: tab.info.title,
      url: tab.info.url,
      // connectOverCDP owns this as a persistent default context, but still asserts that
      // attached page events carry a non-empty context id.
      browserContextId: BROWSER_CONTEXT_ID,
      attached: true,
      canAccessOpener: false,
      ...(opener?.attached ? { openerId: opener.attached.targetId } : {}),
    };
  }

  private announceAttachedTab(tabId: number, targetId: string, sessionId: string, client: CdpClientState): void {
    const tab = this.tabs.get(tabId);
    // Ownership can move while an attach is in flight; only the current owner hears about it.
    if (!tab || this.clientOfTab(tab) !== client || client.announcedSessions.has(sessionId)) return;
    client.announcedSessions.add(sessionId);
    client.socket.send(
      JSON.stringify({
        method: "Target.attachedToTarget",
        params: { sessionId, targetInfo: this.targetInfoForTab(tab, targetId), waitingForDebugger: false },
      }),
    );
  }

  private emitDetachedFromTarget(tabId: number, sessionId: string, targetId: string): void {
    const event = JSON.stringify({ method: "Target.detachedFromTarget", params: { sessionId, targetId } });
    for (const client of this.clients) {
      if (client.announcedSessions.delete(sessionId)) client.socket.send(event);
    }
    // Playwright's page-scoped sessions listen on their synthetic parent browser session.
    for (const [auxiliarySessionId, auxiliary] of this.auxiliaryTabSessions) {
      if (auxiliary.tabId !== tabId) continue;
      auxiliary.client.socket.send(
        JSON.stringify({
          sessionId: auxiliary.parentSessionId,
          method: "Target.detachedFromTarget",
          params: { sessionId: auxiliarySessionId, targetId },
        }),
      );
      this.auxiliaryTabSessions.delete(auxiliarySessionId);
    }
    // Reap child sessions (iframes/workers) by owner tab, so none can route to a reused tab id.
    for (const [childSessionId, ownerTabId] of this.childSessions) {
      if (ownerTabId !== tabId) continue;
      this.childSessions.delete(childSessionId);
      for (const client of this.clients) client.announcedSessions.delete(childSessionId);
    }
  }

  /**
   * Automatically watch an agent-owned tab after navigation:
   * - If a verification checkbox appears (Turnstile / reCAPTCHA / hCaptcha), click it with human pacing.
   * - If a real captcha appears (image grid, puzzle, text, /sorry/), STOP immediately and never solve it.
   * User tabs are never attached, so they are never touched.
   */
  private scheduleAutoBox(tabId: number): void {
    if (tabId === this.quiet.tabId) return;
    const tab = this.tabs.get(tabId);
    if (!tab?.attached) return;
    const owner = this.ownerOfGroup(tab.info.groupId);
    if (!owner?.autoBox) return;

    const gen = (this.autoBoxGen.get(tabId) ?? 0) + 1;
    this.autoBoxGen.set(tabId, gen);
    const alive = () => this.autoBoxGen.get(tabId) === gen && !!this.tabs.get(tabId)?.attached && !!this.ownerOfGroup(this.tabs.get(tabId)!.info.groupId)?.autoBox;
    const exec = (method: string, params?: unknown) => this.execCdp(tabId, undefined, method, params);

    void (async () => {
      const initialDelayMs = Number(process.env.CBB_AUTO_BOX_DELAY_MS ?? 1_500);
      const cooldownMs = Number(process.env.CBB_AUTO_BOX_COOLDOWN_MS ?? 4_000);
      const maxWindowMs = 25_000;
      const maxInterstitialClicks = 3;

      await new Promise((r) => setTimeout(r, initialDelayMs));
      if (!alive()) return;

      const firstInfo = ((await exec("Target.getTargetInfo").catch(() => null)) as { targetInfo?: { url?: string; title?: string } } | null)?.targetInfo;
      if (!firstInfo?.url || !/^https?:\/\//.test(firstInfo.url)) return;

      await exec("DOM.enable").catch(() => {});
      await exec("CSS.enable").catch(() => {});

      const started = Date.now();
      let clicks = 0;
      let nextClickAt = 0;
      let postEmbeddedWatchUntil = 0;

      while (alive() && Date.now() - started < maxWindowMs) {
        const info = ((await exec("Target.getTargetInfo").catch(() => null)) as { targetInfo?: { url?: string; title?: string } } | null)?.targetInfo;
        const url = info?.url ?? "";
        const title = info?.title ?? "";
        if (!/^https?:\/\//.test(url)) return;

        const state = await detectGate(exec, url);
        const curTab = this.tabs.get(tabId);
        if (!curTab || !alive()) return;

        if (state.state === "captcha") {
          const totalClicks = clicks || (curTab.lastGate?.url === url ? curTab.lastGate.clicks : 0);
          curTab.lastGate = { status: "captcha", kind: state.kind, url, clicks: totalClicks, ts: Date.now() };
          log.warn(`auto-box: tab ${tabId} stopped on captcha (${state.kind}) at ${url}; will not solve`);
          return;
        }

        const isInterstitial = CHALLENGE_TITLE.test(title.trim());
        const boxKey = state.state === "box" ? `${url}|${state.kind}` : "";

        if (state.state === "box") {
          const alreadyClickedEmbedded = !isInterstitial && (clicks >= 1 || curTab.autoBoxClicked?.has(boxKey));
          // On a normal (non-interstitial) page, click an embedded checkbox at most once, then watch briefly
          // for a captcha popup (to record & stop) without re-clicking the checkbox.
          if (alreadyClickedEmbedded) {
            if (clicks === 0) return;
            if (!postEmbeddedWatchUntil) postEmbeddedWatchUntil = Date.now() + 2_500;
            if (Date.now() >= postEmbeddedWatchUntil) {
              curTab.lastGate = { status: "ok", kind: state.kind, url, clicks, ts: Date.now() };
              log.info(`auto-box: tab ${tabId} clicked embedded box (${state.kind})`);
              return;
            }
          } else if (Date.now() >= nextClickAt) {
            if (clicks >= maxInterstitialClicks) {
              curTab.lastGate = { status: "stopped", kind: state.kind, url, clicks, ts: Date.now() };
              log.warn(`auto-box: tab ${tabId} box (${state.kind}) still present after ${clicks} clicks; stopping`);
              return;
            }
            const curOwner = this.ownerOfGroup(curTab.info.groupId);
            const clicked = await scrollAndClickBox(
              exec,
              state.nodeId,
              state.box,
              curOwner?.humanInput
                ? (params) => beforeInput(tabId, "Input.dispatchMouseEvent", params, true, (m, p) => this.execCdp(tabId, undefined, m, p))
                : undefined,
            );
            if (clicked) {
              clicks++;
              if (!isInterstitial) (curTab.autoBoxClicked ??= new Set()).add(boxKey);
              curTab.lastGate = { status: "ok", kind: state.kind, url, clicks, ts: Date.now() };
            }
            nextClickAt = Date.now() + cooldownMs;
          }
        } else if (!isInterstitial) {
          if (clicks > 0) {
            curTab.lastGate = { status: "ok", url, clicks, ts: Date.now() };
            log.info(`auto-box: tab ${tabId} cleared box in ${clicks} click(s)`);
          }
          return;
        }

        await new Promise((r) => setTimeout(r, 500));
      }
    })().catch(() => {});
  }

  private forwardExtensionEvent(tabId: number, childSessionId: string | undefined, method: string, params: unknown): void {
    if (method === "Network.requestWillBeSent" || method === "Network.responseReceived") this.recordHar(tabId, method, params);
    if (!childSessionId && method === "Page.frameNavigated") {
      const frame = (params as { frame?: { parentId?: string; url?: string } } | null)?.frame;
      if (frame && !frame.parentId && typeof frame.url === "string") {
        const t = this.tabs.get(tabId);
        if (t) {
          t.lastUrl = frame.url;
          t.autoBoxClicked?.clear();
        }
      }
    }
    if (!childSessionId && method === "Page.navigatedWithinDocument") {
      const url = (params as { url?: string } | null)?.url;
      if (typeof url === "string") {
        const t = this.tabs.get(tabId);
        if (t) {
          if (t.lastUrl !== url) t.autoBoxClicked?.clear();
          t.lastUrl = url;
        }
      }
    }
    // Run auto-box on main-frame load/navigation AND on dynamic iframe mounts (Page.frameAttached catches SPAs
    // like BambooHR where clicking "Apply" mounts the reCAPTCHA iframe without a page navigation).
    if (
      !childSessionId &&
      (method === "Page.loadEventFired" ||
        method === "Page.frameAttached" ||
        (method === "Page.frameNavigated" && !(params as { frame?: { parentId?: string } } | null)?.frame?.parentId))
    ) {
      this.scheduleAutoBox(tabId);
    }
    const rootSessionId = this.tabs.get(tabId)?.attached?.sessionId;
    if (!rootSessionId) return;
    const sessionId = childSessionId ?? rootSessionId;
    if (childSessionId) this.childSessions.set(childSessionId, tabId);
    // Child sessions announced through a parent's attachedToTarget stay routable for its client.
    if (method === "Target.attachedToTarget") {
      const announced = (params as { sessionId?: unknown } | null)?.sessionId;
      if (typeof announced === "string") {
        this.childSessions.set(announced, tabId);
        for (const client of this.clients) {
          if (client.announcedSessions.has(sessionId)) client.announcedSessions.add(announced);
        }
      }
    }
    // Sent after the replies Chrome sent before this event: a reply reaches its client through promise callbacks, an
    // event came straight through, so a page's replayed load event overtook the Page.getFrameTree reply Playwright
    // waits on before it listens, and page.waitForLoadState() hung on a tab attached after it loaded (12-14).
    setImmediate(() => {
      const frame = JSON.stringify({ sessionId, method, params });
      for (const client of this.clients) {
        if (client.announcedSessions.has(sessionId)) client.socket.send(frame);
      }
      if (!childSessionId) {
        // Page-scoped sessions multiplex the same root; mirror root events onto them.
        for (const [auxiliarySessionId, auxiliary] of this.auxiliaryTabSessions) {
          if (auxiliary.tabId === tabId) {
            auxiliary.client.socket.send(JSON.stringify({ sessionId: auxiliarySessionId, method, params }));
          }
        }
      }
    });
  }

  // ---------------------------------------------------------------------
  // CDP client side (Playwright connectOverCDP)
  // ---------------------------------------------------------------------

  /**
   * Wire up a CDP client. `key` names the chat; a client with the key of an ended chat takes its
   * tab group back, and a second live connection under one key replaces the first.
   */
  attachCdpClientSocket(
    socket: BridgeSocket,
    opts: { key?: string } = {},
  ): { onMessage: (raw: string) => void; onClose: () => void } {
    const key = opts.key?.trim() || `claude-${crypto.randomBytes(3).toString("hex")}`;
    let owner = this.owners.get(key);
    if (!owner) {
      owner = { key, title: key, color: GROUP_COLORS[this.nextColor++ % GROUP_COLORS.length], groupId: null, client: null, closeTimer: null, fastLoad: null, humanInput: true, autoBox: process.env.CBB_AUTO_BOX !== "0", lastSnapshot: null, har: [], downloadDir: null, recording: null };
      this.owners.set(key, owner);
    }
    if (owner.closeTimer) {
      clearTimeout(owner.closeTimer);
      owner.closeTimer = null;
    }
    if (owner.client) {
      const previous = owner.client;
      this.releaseClient(previous);
      previous.socket.close(4000, "replaced by a newer connection for this chat");
    }
    const client: CdpClientState = { socket, owner, autoAttach: false, announcedSessions: new Set() };
    owner.client = client;
    this.clients.add(client);
    this.opts.onStateChange?.();
    const onMessage = (raw: string) => {
      let request: CdpRequest;
      try {
        request = JSON.parse(raw) as CdpRequest;
      } catch {
        return;
      }
      if (typeof request?.id !== "number" || typeof request?.method !== "string") return;
      void this.handleCdpRequest(client, request);
    };
    const onClose = () => {
      if (!this.clients.has(client)) return;
      this.releaseClient(client);
      this.scheduleGroupClose(client.owner);
      this.opts.onStateChange?.();
    };
    return { onMessage, onClose };
  }

  /** Forget a client's sessions and detach its tabs so the debugging infobar goes away. */
  private releaseClient(client: CdpClientState): void {
    this.clients.delete(client);
    if (client.owner.client === client) client.owner.client = null;
    for (const [sessionId, owner] of this.browserSessions) {
      if (owner === client) this.browserSessions.delete(sessionId);
    }
    for (const [sessionId, auxiliary] of this.auxiliaryTabSessions) {
      if (auxiliary.client === client) this.auxiliaryTabSessions.delete(sessionId);
    }
    const groupId = client.owner.groupId;
    for (const [tabId, tab] of this.tabs) {
      if (groupId === null || tab.info.groupId !== groupId || !tab.attached) continue;
      const { sessionId, targetId } = tab.attached;
      tab.attached = undefined;
      this.emitDetachedFromTarget(tabId, sessionId, targetId);
      void this.execDetach(tabId).catch(() => {});
    }
  }

  private scheduleGroupClose(owner: Owner): void {
    if (owner.client || owner.closeTimer) return;
    // An about:blank tab holds no state; close it immediately on disconnect to free its renderer and keep
    // blank tabs out of the user's window instead of holding them for the 10-minute reconnect window.
    if (owner.groupId !== null && this.extension) {
      for (const [tabId, tab] of this.tabs) {
        if (tab.info.groupId !== owner.groupId) continue;
        const url = tab.lastUrl ?? tab.info.url;
        if (!url || url === "about:blank") {
          void this.callExtension({ type: "closeTab", tabId }).catch(() => {});
        }
      }
    }
    owner.closeTimer = setTimeout(() => {
      owner.closeTimer = null;
      if (owner.client) return;
      this.owners.delete(owner.key);
      if (owner.groupId !== null && this.extension) {
        void this.callExtension({ type: "closeGroup", groupId: owner.groupId }).catch((err: unknown) =>
          log.warn(`closing ${owner.key}'s tabs failed: ${String(err)}`),
        );
      }
      this.opts.onStateChange?.();
    }, this.opts.endedGroupTtlMs ?? ENDED_GROUP_TTL_MS);
    owner.closeTimer.unref?.();
  }

  private respond(client: CdpClientState, request: CdpRequest, result: unknown): void {
    client.socket.send(
      JSON.stringify({ id: request.id, ...(request.sessionId ? { sessionId: request.sessionId } : {}), result: result ?? {} }),
    );
  }

  private respondError(client: CdpClientState, request: CdpRequest, message: string, code = -32000): void {
    client.socket.send(toErrorPayload(request.id, request.sessionId, message, code));
  }

  /** The tab behind a session this client was told about (or its own page-scoped alias). */
  private tabForClientSession(client: CdpClientState, sessionId: string): { tabId: number; child: boolean } | null {
    const auxiliary = this.auxiliaryTabSessions.get(sessionId);
    if (auxiliary) return auxiliary.client === client ? { tabId: auxiliary.tabId, child: false } : null;
    if (!client.announcedSessions.has(sessionId)) return null;
    for (const [tabId, tab] of this.tabs) {
      if (tab.attached?.sessionId === sessionId) return { tabId, child: false };
    }
    const childOwner = this.childSessions.get(sessionId);
    return childOwner !== undefined ? { tabId: childOwner, child: true } : null;
  }

  /** A tab this client owns, found by its CDP targetId. */
  private ownedTabByTargetId(client: CdpClientState, targetId: string): { tabId: number; tab: TabState } | null {
    for (const [tabId, tab] of this.tabs) {
      if (tab.attached?.targetId === targetId && this.clientOfTab(tab) === client) return { tabId, tab };
    }
    return null;
  }

  private async handleCdpRequest(client: CdpClientState, request: CdpRequest): Promise<void> {
    try {
      await this.waitForExtension();
      const wiped = wipesLogins(request.method, request.params);
      if (wiped) {
        this.respondError(
          client,
          request,
          `${request.method} refused: it would delete ${wiped} and sign the user out in their real Chrome profile. To fix a cached ` +
            `response use Network.clearBrowserCache or Storage.clearDataForOrigin with storageTypes "cache_storage,service_workers"; ` +
            `a localhost dev server may be reset freely; Cloudflare's own cookies (cf_clearance, __cf_bm, _cfuvid) may be deleted ` +
            `to start a fresh Cloudflare session; to sign in as someone else, ask the user for another profile.`,
        );
        return;
      }
      if (request.sessionId && this.browserSessions.get(request.sessionId) !== client) {
        await this.handleSessionScopedRequest(client, request);
        return;
      }
      await this.handleBrowserScopedRequest(client, request);
    } catch (err) {
      this.respondError(client, request, err instanceof Error ? err.message : String(err));
    }
  }

  private async handleSessionScopedRequest(client: CdpClientState, request: CdpRequest): Promise<void> {
    // Bridge.* are the bridge's own methods, not Chrome's; serve them whether the agent calls them
    // from a page session or a browser session, rather than forwarding them to the tab.
    if (request.method.startsWith("Bridge.")) {
      // From a page's session, act on that page: a login popup's snapshot and typeSecret must not land in
      // the chat's first tab.
      await this.handleBrowserScopedRequest(client, request, this.tabForClientSession(client, request.sessionId as string)?.tabId);
      return;
    }
    if (client.owner.recording && request.method === "Page.navigate") {
      const url = (request.params as { url?: string } | undefined)?.url;
      if (url) client.owner.recording.steps.push({ type: "navigate", url });
    }
    const sessionId = request.sessionId as string;
    const route = this.tabForClientSession(client, sessionId);
    if (!route) {
      this.respondError(client, request, `Session not found: ${sessionId}`, -32001);
      return;
    }
    if (request.method === "Page.bringToFront") return this.respond(client, request, {}); // see Target.activateTarget
    const target = route.child ? sessionId : undefined;
    // Moves the pointer along a human path (and paces keys and scrolls) before Playwright's own event.
    if (client.owner.humanInput) await beforeInput(route.tabId, request.method, request.params ?? {}, !route.child, (method, params) => this.execCdp(route.tabId, target, method, params));
    const result = await this.execCdp(route.tabId, target, request.method, request.params);
    this.respond(client, request, result);
  }

  /** The tab a call should run in: the page whose session sent it, else an attached tab this chat owns. */
  private async anyTabOf(client: CdpClientState, sessionTab?: number): Promise<number> {
    if (sessionTab !== undefined && this.ownsTab(client, sessionTab)) {
      await this.ensureTabAttached(sessionTab);
      return sessionTab;
    }
    const owned = [...this.tabs.keys()].filter((tabId) => this.ownsTab(client, tabId));
    const attached = owned.find((tabId) => this.tabs.get(tabId)?.attached);
    if (attached !== undefined) return attached;
    if (owned.length === 0) throw new Error("this chat has no tab yet; open a page first");
    await this.ensureTabAttached(owned[0]);
    return owned[0];
  }

  private notFound(client: CdpClientState, request: CdpRequest, targetId: unknown): void {
    this.respondError(client, request, `No target with given id found: ${String(targetId)}`, -32602);
  }

  private async handleBrowserScopedRequest(client: CdpClientState, request: CdpRequest, sessionTab?: number): Promise<void> {
    const owner = client.owner;
    switch (request.method) {
      case "Browser.getVersion": {
        const identity = this.extension?.identity;
        this.respond(client, request, {
          protocolVersion: "1.3",
          product: identity?.browserVersion ?? "Chrome/unknown",
          revision: "claude-browser-bridge",
          userAgent: identity?.userAgent ?? "unknown",
          jsVersion: "",
        });
        return;
      }
      case "Browser.close": {
        // Never close the user's real browser; end this client only.
        this.respond(client, request, {});
        client.socket.close(1000, "Browser.close");
        return;
      }
      // Browser-level knobs chrome.debugger cannot reach; acknowledging keeps Playwright's
      // default-context bootstrap happy with browser defaults.
      case "Browser.setDownloadBehavior":
      case "Target.setDiscoverTargets":
        this.respond(client, request, {});
        return;
      case "Target.getTargetInfo": {
        const targetId = request.params?.targetId as string | undefined;
        if (!targetId || targetId === BROWSER_TARGET_ID) {
          this.respond(client, request, {
            targetInfo: { targetId: BROWSER_TARGET_ID, type: "browser", title: "Chrome Profile Bridge", url: "", attached: true, canAccessOpener: false },
          });
          return;
        }
        const found = this.ownedTabByTargetId(client, targetId);
        if (!found) return this.notFound(client, request, targetId);
        this.respond(client, request, { targetInfo: this.targetInfoForTab(found.tab, targetId) });
        return;
      }
      case "Target.getTargets": {
        const targetInfos = [...this.tabs.values()]
          .filter((tab) => tab.attached && this.clientOfTab(tab) === client)
          .map((tab) => this.targetInfoForTab(tab, tab.attached?.targetId ?? ""));
        this.respond(client, request, { targetInfos });
        return;
      }
      case "Target.attachToBrowserTarget": {
        const sessionId = `cbb-browser-${this.nextSessionOrdinal++}`;
        this.browserSessions.set(sessionId, client);
        this.respond(client, request, { sessionId });
        return;
      }
      case "Target.setAutoAttach": {
        client.autoAttach = request.params?.autoAttach !== false;
        if (client.autoAttach) {
          const owned = [...this.tabs.keys()].filter((tabId) => this.ownsTab(client, tabId));
          const results = await Promise.allSettled(
            owned.map(async (tabId) => ({ tabId, ...(await this.ensureTabAttached(tabId)) })),
          );
          for (const settled of results) {
            if (settled.status === "fulfilled") {
              this.announceAttachedTab(settled.value.tabId, settled.value.targetId, settled.value.sessionId, client);
            } else {
              log.warn(`setAutoAttach attach failed: ${String(settled.reason)}`);
            }
          }
        }
        this.respond(client, request, {});
        return;
      }
      case "Target.attachToTarget": {
        const targetId = request.params?.targetId as string | undefined;
        if (!targetId) {
          this.respondError(client, request, "targetId is required", -32602);
          return;
        }
        const found = this.ownedTabByTargetId(client, targetId);
        if (!found) return this.notFound(client, request, targetId);
        const attached = await this.ensureTabAttached(found.tabId);
        if (request.sessionId && this.browserSessions.get(request.sessionId) === client) {
          // Playwright opens a fresh page-scoped session for helpers; multiplex it onto the one
          // real chrome.debugger attachment.
          const sessionId = `cbb-tab-${found.tabId}-${this.nextSessionOrdinal++}`;
          this.auxiliaryTabSessions.set(sessionId, { tabId: found.tabId, parentSessionId: request.sessionId, client });
          this.respond(client, request, { sessionId });
          return;
        }
        this.announceAttachedTab(found.tabId, attached.targetId, attached.sessionId, client);
        this.respond(client, request, { sessionId: attached.sessionId });
        return;
      }
      case "Target.detachFromTarget": {
        const sessionId = request.params?.sessionId as string | undefined;
        if (sessionId && this.browserSessions.get(sessionId) === client) {
          this.browserSessions.delete(sessionId);
          for (const [auxiliarySessionId, auxiliary] of this.auxiliaryTabSessions) {
            if (auxiliary.parentSessionId === sessionId && auxiliary.client === client) {
              this.auxiliaryTabSessions.delete(auxiliarySessionId);
            }
          }
          this.respond(client, request, {});
          return;
        }
        const route = sessionId ? this.tabForClientSession(client, sessionId) : null;
        if (!route) {
          this.respondError(client, request, `Session not found: ${String(sessionId)}`, -32001);
          return;
        }
        if (this.auxiliaryTabSessions.has(sessionId as string)) {
          this.auxiliaryTabSessions.delete(sessionId as string);
        } else if (!route.child) {
          const tab = this.tabs.get(route.tabId);
          if (tab?.attached) {
            const { sessionId: rootSession, targetId } = tab.attached;
            tab.attached = undefined;
            this.emitDetachedFromTarget(route.tabId, rootSession, targetId);
            await this.execDetach(route.tabId).catch(() => {});
          }
        }
        this.respond(client, request, {});
        return;
      }
      case "Target.createTarget": {
        const url = typeof request.params?.url === "string" ? request.params.url : "about:blank";
        const created = (await this.callExtension({
          type: "createTab",
          url,
          ...(owner.groupId !== null ? { groupId: owner.groupId } : {}),
          title: owner.title,
          color: owner.color,
        })) as { tabId?: unknown; groupId?: unknown; targetId?: unknown } | null;
        if (typeof created?.tabId !== "number" || typeof created?.groupId !== "number") {
          this.respondError(client, request, "extension did not return a tabId and groupId for createTab");
          return;
        }
        const tabId = created.tabId;
        owner.groupId = created.groupId;
        // The pipe driver returns the real targetId so the trusted backend can attach at once; the
        // Chrome extension omits it and the attach command resolves it instead.
        const createdTargetId = typeof created.targetId === "string" ? created.targetId : undefined;
        const existing = this.tabs.get(tabId);
        if (existing) {
          existing.info.groupId = created.groupId;
          if (createdTargetId) existing.info.targetId = createdTargetId;
        } else {
          this.tabs.set(tabId, { info: { tabId, url, title: "", active: false, groupId: created.groupId, ...(createdTargetId ? { targetId: createdTargetId } : {}) } });
        }
        const attached = await this.ensureTabAttached(tabId);
        // Announce before responding, mirroring Chrome's event-then-result order.
        this.announceAttachedTab(tabId, attached.targetId, attached.sessionId, client);
        this.respond(client, request, { targetId: attached.targetId });
        return;
      }
      case "Target.closeTarget": {
        const found = this.ownedTabByTargetId(client, request.params?.targetId as string);
        if (!found) return this.notFound(client, request, request.params?.targetId);
        await this.callExtension({ type: "closeTab", tabId: found.tabId });
        this.respond(client, request, { success: true });
        return;
      }
      case "Target.activateTarget": {
        // Never focus: the user shares this browser, and activating raises its window over whatever
        // they are doing. An agent's tab works in the background (Page.bringToFront is the same).
        const found = this.ownedTabByTargetId(client, request.params?.targetId as string);
        if (!found) return this.notFound(client, request, request.params?.targetId);
        this.respond(client, request, {});
        return;
      }
      // context.cookies(), addCookies() and clearCookies() arrive at browser scope, which
      // chrome.debugger cannot reach; Network.* on one of this chat's tabs sees the same
      // profile-wide cookie jar.
      case "Storage.getCookies": {
        const tabId = await this.anyTabOf(client, sessionTab);
        const result = (await this.execCdp(tabId, undefined, "Network.getAllCookies")) as { cookies?: unknown };
        this.respond(client, request, { cookies: result?.cookies ?? [] });
        return;
      }
      case "Storage.setCookies": {
        const tabId = await this.anyTabOf(client, sessionTab);
        await this.execCdp(tabId, undefined, "Network.setCookies", { cookies: request.params?.cookies ?? [] });
        this.respond(client, request, {});
        return;
      }
      case "Target.createBrowserContext":
        this.respondError(client, request, "Chrome Profile Bridge drives a real signed-in profile; isolated browser contexts are not supported.");
        return;
      case "Bridge.setFastLoad": {
        // Block images/fonts/media/ads (or custom url patterns) on every tab of this chat, so pages
        // load faster and snapshots shrink. { groups?: ["image","font","media","ads"], urls?: [...] };
        // empty groups and urls turns it off.
        const patterns = fastLoadPatterns(request.params ?? {});
        owner.fastLoad = patterns.length ? patterns : null;
        const owned = [...this.tabs.keys()].filter((tabId) => this.ownsTab(client, tabId));
        await Promise.all(
          owned.map(async (tabId) => {
            await this.ensureTabAttached(tabId);
            await this.execCdp(tabId, undefined, "Network.enable").catch(() => {});
            await this.execCdp(tabId, undefined, "Network.setBlockedURLs", { urls: patterns }).catch(() => {}); // empty clears
          }),
        );
        this.respond(client, request, { blocked: patterns.length });
        return;
      }
      case "Bridge.setHumanInput": {
        // { enabled: boolean }. Off for this chat's tabs when speed matters more than looking human
        // (a local dev server, an admin console): about 0.5 s back per click. Bot-scored sites want it on.
        owner.humanInput = request.params?.enabled !== false;
        this.respond(client, request, { humanInput: owner.humanInput });
        return;
      }
      case "Bridge.setAutoBox": {
        // { enabled: boolean }. Automatically click verification checkboxes (Turnstile/reCAPTCHA/hCaptcha) and
        // stop immediately on real captchas without solving them. On by default for every chat.
        owner.autoBox = request.params?.enabled !== false;
        this.respond(client, request, { autoBox: owner.autoBox });
        return;
      }
      case "Bridge.gateStatus": {
        // Last automatic verification-box / captcha-stop outcome on this tab.
        const tabId = await this.anyTabOf(client, sessionTab);
        this.respond(client, request, this.tabs.get(tabId)?.lastGate ?? { status: "clear" });
        return;
      }
      case "Bridge.saveSecret": {
        // Save a credential to the Keychain for later auto-fill. { service, account, value? }. With
        // no value a strong one is generated and stored without the agent ever seeing it, so a
        // sign-up can set a password the agent then types into the form with Bridge.typeSecret.
        const service = String(request.params?.service ?? "");
        const account = String(request.params?.account ?? "");
        if (!service || !account) {
          this.respondError(client, request, "service and account are required", -32602);
          return;
        }
        if (!this.opts.secretSink) {
          this.respondError(client, request, "secret sink not configured");
          return;
        }
        const generated = typeof request.params?.value !== "string";
        const value = generated ? crypto.randomBytes(18).toString("base64url") : String(request.params?.value);
        const ok = await this.opts.secretSink(service, account, value).catch(() => false);
        if (!ok) {
          this.respondError(client, request, `could not save secret for service="${service}" account="${account}"`);
          return;
        }
        this.respond(client, request, { saved: true, generated }); // never the value
        return;
      }
      case "Bridge.typeSecret": {
        // Type a secret from the Keychain into an element without the agent ever seeing the value.
        // { id (from Bridge.snapshot), service, account }. The value is read here, typed over the
        // pipe, and never returned or logged; the agent gets only { typed: true }.
        const id = request.params?.id;
        const service = String(request.params?.service ?? "");
        const account = String(request.params?.account ?? "");
        if (typeof id !== "number" || !service || !account) {
          this.respondError(client, request, "id (number), service and account are required", -32602);
          return;
        }
        if (!this.opts.secretSource) {
          this.respondError(client, request, "secret source not configured");
          return;
        }
        const secret = await this.opts.secretSource(service, account).catch(() => null);
        if (!secret) {
          this.respondError(client, request, `no secret for service="${service}" account="${account}"`); // never echoes a value
          return;
        }
        const tabId = await this.anyTabOf(client, sessionTab);
        await this.execCdp(tabId, undefined, "DOM.focus", { backendNodeId: id });
        await this.typeInto(tabId, secret, owner.humanInput);
        this.respond(client, request, { typed: true });
        return;
      }
      case "Bridge.signIn": {
        // One call from a sign-in page back to signed in, with a saved secret. { account?, service? }: account
        // defaults to the profile's email, service to the page's host without "www.". On Google's account chooser
        // it picks the profile's account. Fills the username, types the saved password, presses Enter, and says
        // where it stopped: null, "no-secret", "otp" (a one-time code is asked) or "captcha". The value is never
        // returned or logged. Use Bridge.requestHuman only for "otp" or "captcha".
        const tabId = await this.anyTabOf(client, sessionTab);
        const evalValue = async (expression: string) =>
          ((await this.execCdp(tabId, undefined, "Runtime.evaluate", { expression, returnByValue: true })) as { result?: { value?: unknown } }).result?.value;
        const nodeOf = async (expression: string): Promise<number | null> => {
          const r = (await this.execCdp(tabId, undefined, "Runtime.evaluate", { expression })) as { result?: { objectId?: string } };
          if (!r.result?.objectId) return null;
          const d = (await this.execCdp(tabId, undefined, "DOM.describeNode", { objectId: r.result.objectId })) as { node?: { backendNodeId?: number } };
          return d.node?.backendNodeId ?? null;
        };
        const visible = "(e) => e.offsetParent !== null && !e.disabled";
        const find = {
          password: `[...document.querySelectorAll('input[type=password]')].find(${visible})`,
          username: `[...document.querySelectorAll('input')].find((e) => (${visible})(e) && /^(email|text|tel)$/.test(e.type) && (/username|email/.test(e.autocomplete) || /user|email|login|identifier/i.test(e.name + ' ' + e.id)))`,
          otp: `[...document.querySelectorAll('input')].find((e) => (${visible})(e) && (e.autocomplete === 'one-time-code' || /otp|totp|2fa|one.?time|verification.?code/i.test(e.name + ' ' + e.id + ' ' + (e.getAttribute('aria-label') || ''))))`,
          captcha: `document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"]')`,
        };
        const waitFor = async (expression: string, ms: number) => {
          for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) if (await evalValue(`!!(${expression})`)) return true;
          return false;
        };
        const enter = async (id: number) => {
          await this.execCdp(tabId, undefined, "DOM.focus", { backendNodeId: id });
          for (const type of ["keyDown", "keyUp"] as const) {
            const params = { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) };
            if (owner.humanInput) await beforeInput(tabId, "Input.dispatchKeyEvent", params, true, (m, p) => this.execCdp(tabId, undefined, m, p));
            await this.execCdp(tabId, undefined, "Input.dispatchKeyEvent", params);
          }
        };
        await this.execCdp(tabId, undefined, "DOM.enable").catch(() => {});
        const href = String(await evalValue("location.href"));
        const account = String(request.params?.account ?? this.identity?.email ?? "");
        const service = String(request.params?.service ?? new URL(href).hostname.replace(/^www\./, ""));
        const done = async (stopped: string | null) =>
          this.respond(client, request, { signedIn: stopped === null && !(await evalValue(`!!(${find.password})`)), stopped, url: String(await evalValue("location.href")), service, account });
        if (new URL(href).hostname === "accounts.google.com" && account) {
          const pick = await nodeOf(`[...document.querySelectorAll('[data-identifier],[data-email]')].find((e) => (e.dataset.identifier || e.dataset.email || '').toLowerCase() === ${JSON.stringify(account.toLowerCase())})`);
          if (pick !== null) {
            await this.performAct(tabId, pick, "click", undefined, owner.humanInput);
            await waitFor(`!location.href.includes('accountchooser')`, 8_000);
          }
        }
        if (await evalValue(`!!(${find.captcha})`)) return void (await done("captcha"));
        let password = await nodeOf(find.password);
        const username = await nodeOf(find.username);
        if (password === null && username === null) return void (await done(null)); // no sign-in form here
        if (username !== null && !(await evalValue(`(${find.username})?.value`))) await this.performAct(tabId, username, "type", account, owner.humanInput);
        if (password === null && username !== null) {
          await enter(username); // two-step forms ask for the password on the next screen
          if (await waitFor(find.password, 10_000)) password = await nodeOf(find.password);
        }
        if (password === null) return void (await done((await evalValue(`!!(${find.otp})`)) ? "otp" : (await evalValue(`!!(${find.captcha})`)) ? "captcha" : null));
        const secret = this.opts.secretSource ? await this.opts.secretSource(service, account).catch(() => null) : null;
        if (!secret) {
          this.respond(client, request, { signedIn: false, stopped: "no-secret", url: href, service, account, fix: `save it once with Bridge.saveSecret { service: "${service}", account: "${account}", value }` });
          return;
        }
        await this.execCdp(tabId, undefined, "DOM.focus", { backendNodeId: password });
        await this.typeInto(tabId, secret, owner.humanInput);
        await enter(password);
        await waitFor(`!(${find.password}) || (${find.otp})`, 10_000);
        await done((await evalValue(`!!(${find.otp})`)) ? "otp" : (await evalValue(`!!(${find.captcha})`)) ? "captcha" : null);
        return;
      }
      case "Bridge.clearChallenge": {
        // { url, timeoutMs? (90 s, at most 180 s) }. Clear a Cloudflare check without raising Chrome: open the url in
        // a background tab of this profile that no client sees or drives. The bridge attaches to it only to turn on
        // focus emulation (a hidden tab never runs the check) and sends nothing a page can see: no Runtime.enable, no
        // Page.enable, no script. Wait for a new cf_clearance (or for a page that is not a challenge), close the tab,
        // and answer { cleared, newClearance, ms, title, reason? }. The chat's own tabs then load on that cookie.
        // Replaces opening a plain tab by Chrome's command line, which brings Chrome in front every time (11-30).
        const url = String(request.params?.url ?? "");
        if (!/^https?:\/\//.test(url)) return void this.respondError(client, request, "url (http or https) is required", -32602);
        const timeoutMs = Math.min(Number(request.params?.timeoutMs) || 90_000, 180_000);
        // Time on the real page before leaving: Cloudflare's JavaScript detections run on an HTML page view and write
        // their result into cf_clearance, which it keeps refreshing (developers.cloudflare.com, JavaScript Detections).
        const settleMs = Math.min(Math.max(Number(request.params?.settleMs) || 5_000, 1_500), 15_000);
        const started = Date.now();
        // One clear at a time per profile: they share the parked tab.
        const turn = this.quiet.queue.then(() => undefined);
        let release: () => void = () => {};
        this.quiet.queue = turn.then(() => new Promise<void>((r) => (release = r)));
        await turn;
        if (this.quiet.idle) clearTimeout(this.quiet.idle);
        // Reuse the parked tab: navigating a tab works in any profile, but Chrome creates a background tab only in the
        // last-used profile, so while the user works in another profile a new one is refused (11-30, 2 refusals in 10 min).
        // After a daemon restart the parked tab is still in Chrome; find it by its page instead of making a new one.
        if (this.quiet.tabId === null || !this.tabs.has(this.quiet.tabId)) {
          this.quiet.tabId = [...this.tabs].find(([, t]) => t.info.url === QUIET_PARK_URL && !this.clientOfTab(t))?.[0] ?? null;
        }
        let tabId = this.quiet.tabId;
        if (tabId === null) {
          const created = (await this.callExtension({ type: "createTab", url: "about:blank", title: "cf-clear", color: "grey", noLaunch: true }).catch((err: unknown) => ({ error: String(err) }))) as
            | { tabId?: unknown; groupId?: unknown; targetId?: unknown; error?: string }
            | null;
          if (typeof created?.tabId !== "number") {
            release();
            // Chrome takes a background tab only into the last-used profile; the other way in raises Chrome.
            this.respond(client, request, { cleared: false, newClearance: false, ms: Date.now() - started, title: "", reason: `no background tab in this profile right now (${created?.error ?? "no tab"}); retry, or open it yourself` });
            return;
          }
          tabId = created.tabId;
          if (!this.tabs.has(tabId)) {
            this.tabs.set(tabId, { info: { tabId, url: "about:blank", title: "", active: false, groupId: typeof created.groupId === "number" ? created.groupId : -1, ...(typeof created.targetId === "string" ? { targetId: created.targetId } : {}) } });
          }
          this.quiet.tabId = tabId;
        }
        const quietTab = tabId;
        const challenge = /^(just a moment|attention required|one moment|please wait|checking (your )?browser|verifying|performing security verification|security check)/i;
        // Answered only after the tab is parked, so a caller (or the next daemon) finds it on its park page.
        let answer: Record<string, unknown> | undefined;
        try {
          await this.ensureTabAttached(quietTab);
          const exec = (method: string, params?: unknown) => this.execCdp(quietTab, undefined, method, params);
          const clearance = async () =>
            (((await exec("Network.getCookies", { urls: [url] }).catch(() => null)) as { cookies?: Array<{ name: string; value: string }> } | null)?.cookies ?? []).find((c) => c.name === "cf_clearance")?.value ?? null;
          let lost = 0; // polls in a row where Chrome no longer knows the tab
          const title = async () => {
            const info = ((await exec("Target.getTargetInfo").catch(() => null)) as { targetInfo?: { title?: string; url?: string } } | null)?.targetInfo;
            lost = info ? 0 : lost + 1;
            return info ?? {};
          };
          const before = await clearance();
          await exec("Page.navigate", { url });
          // Done only when this tab itself shows the real page for a moment, not when the cookie first changes: the
          // jar is the profile's, so another tab can change it, and the challenge's last redirect may still be on its
          // way (11-30: returning at the first new cf_clearance, 1 s in, left 9% of the crawler's reloads blocked).
          // Cloudflare's interactive check ("Verify you are human") waits for a click on the box in its iframe. After a
          // few seconds on the challenge, click it the way a person does, in this background tab; without the click,
          // quiet clears timed out on such checks. DOM.getDocument with pierce reaches the iframe through a closed
          // shadow root and runs no script in the page.
          const clickBox = async (): Promise<boolean> => {
            type DomNode = { nodeId: number; nodeName?: string; attributes?: string[]; children?: DomNode[]; shadowRoots?: DomNode[]; contentDocument?: DomNode };
            const { root } = (await exec("DOM.getDocument", { depth: -1, pierce: true })) as { root: DomNode };
            const find = (n: DomNode): DomNode | null => {
              const attrs = n.attributes ?? [];
              const src = attrs[attrs.indexOf("src") + 1] ?? "";
              if (n.nodeName === "IFRAME" && attrs.includes("src") && /challenges\.cloudflare\.com|challenge-platform|turnstile/.test(src)) return n;
              for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) {
                const hit = find(c);
                if (hit) return hit;
              }
              return null;
            };
            const frame = find(root);
            if (!frame) return false;
            const q = ((await exec("DOM.getBoxModel", { nodeId: frame.nodeId }).catch(() => null)) as { model?: { content?: number[] } } | null)?.model?.content;
            if (!q || q[4] - q[0] < 20) return false;
            const x = q[0] + Math.min(30, (q[4] - q[0]) / 2) + Math.random() * 6 - 3; // the box sits at the frame's left edge
            const y = (q[1] + q[5]) / 2 + Math.random() * 4 - 2;
            for (const type of ["mouseMoved", "mousePressed", "mouseReleased"] as const) {
              const params = { type, x, y, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) };
              await beforeInput(quietTab, "Input.dispatchMouseEvent", params, true, (m, p) => this.execCdp(quietTab, undefined, m, p));
              await exec("Input.dispatchMouseEvent", params);
            }
            return true;
          };
          let calmSince = 0;
          let challengeSince = 0;
          let nextClick = 0;
          let clicks = 0;
          let pageClicks = 0;
          let reloaded = false;
          let lastCookie: string | null = null;
          let cookieSince = 0;
          let last: { title?: string; url?: string } = {};
          while (Date.now() - started < timeoutMs) {
            await new Promise((r) => setTimeout(r, 500));
            last = await title();
            // The tab is gone, e.g. its profile's window was closed (12-01: a clear polled a dead tab for its full 151 s).
            // Answer now, so the caller's fallback runs at once; the next clear starts a fresh tab.
            if (lost >= 3) return void (answer = { cleared: false, newClearance: false, ms: Date.now() - started, title: "", clicks, reason: "the quiet tab closed during the clear (its profile's window was closed?); try again" });
            const calm = !!last.title && /^https?:/.test(last.url ?? "") && !challenge.test(last.title) && last.title !== new URL(url).host;
            challengeSince = !calm && !!last.title && challenge.test(last.title) ? challengeSince || Date.now() : 0;
            if (challengeSince && Date.now() - challengeSince > 6_000 && Date.now() > nextClick && pageClicks < 3) {
              nextClick = Date.now() + 15_000; // let one click play out before the next
              if (await clickBox().catch(() => false)) [clicks, pageClicks] = [clicks + 1, pageClicks + 1];
            } else if (pageClicks >= 3 && Date.now() > nextClick && !reloaded) {
              // Three clicks and the box still did not pass: load the page once more for a fresh check, as a person
              // would (11-30: 2 of 136 clears timed out after 3 clicks on one site).
              reloaded = true;
              [pageClicks, challengeSince, nextClick] = [0, 0, 0];
              await exec("Page.navigate", { url });
            }
            calmSince = calm ? calmSince || Date.now() : 0;
            if (!calmSince) continue;
            // On the real page: stay settleMs, and until cf_clearance has not changed for 2 s (at most 15 s more).
            const now = await clearance();
            if (now !== lastCookie) [lastCookie, cookieSince] = [now, Date.now()];
            const settled = Date.now() - calmSince >= settleMs && Date.now() - cookieSince >= 2_000;
            if (settled || Date.now() - calmSince >= settleMs + 15_000) {
              return void (answer = { cleared: true, newClearance: !!now && now !== before, ms: Date.now() - started, title: last.title ?? "", clicks });
            }
          }
          answer = { cleared: false, newClearance: false, ms: Date.now() - started, title: last.title ?? "", clicks, reason: clicks ? "timed out on the challenge after clicking its box" : "timed out on the challenge" };
        } finally {
          // Park it for the next clear; close it after an idle hour.
          await this.execCdp(quietTab, undefined, "Page.navigate", { url: QUIET_PARK_URL }).catch(() => {
            if (this.quiet.tabId === quietTab) this.quiet.tabId = null; // gone: the next clear makes a new one
          });
          // Page.navigate returns before Chrome lists the new URL; wait for it (up to 2 s) so the park page is findable.
          for (let i = 0; i < 20 && this.quiet.tabId === quietTab; i++) {
            const info = (await this.execCdp(quietTab, undefined, "Target.getTargetInfo").catch(() => null)) as { targetInfo?: { url?: string } } | null;
            if (info?.targetInfo?.url === QUIET_PARK_URL) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          this.quiet.idle = setTimeout(() => {
            if (this.quiet.tabId !== quietTab) return;
            this.quiet.tabId = null;
            void this.callExtension({ type: "closeTab", tabId: quietTab }).catch(() => {});
          }, 60 * 60_000); // a new one may be refused while the user is in another profile, so keep it an hour
          this.quiet.idle.unref?.();
          release();
          if (answer) this.respond(client, request, answer);
        }
        return;
      }
      case "Bridge.requestHuman": {
        // Last resort: the agent has TRIED the captcha / 2FA / login itself and is stuck. Ping the
        // user once, then poll `until` (a JS expression that becomes true once they solve it) on the
        // active tab until true or timeout, and resume. { reason, until?, timeoutMs? }.
        const reason = String(request.params?.reason ?? "needs you");
        const timeoutMs = Math.min(Number(request.params?.timeoutMs) || 180_000, 600_000);
        const until = typeof request.params?.until === "string" ? request.params.until : null;
        this.opts.notify?.(`Question: browser ${this.opts.name ?? "bridge"}: ${reason}`.slice(0, 94));
        const start = Date.now();
        let solved = false;
        if (until) {
          const tabId = await this.anyTabOf(client, sessionTab).catch(() => null);
          while (tabId !== null && Date.now() - start < timeoutMs) {
            await new Promise((r) => setTimeout(r, 500));
            const r = (await this.execCdp(tabId, undefined, "Runtime.evaluate", { expression: until, returnByValue: true }).catch(() => null)) as { result?: { value?: unknown } } | null;
            if (r?.result?.value) { solved = true; break; }
          }
          this.respond(client, request, { pinged: true, solved, waitedMs: Date.now() - start });
        } else {
          this.respond(client, request, { pinged: true, solved: false, note: "pinged; re-check the page yourself" });
        }
        return;
      }
      case "Bridge.har": {
        // The network requests seen on this chat's tabs (method, url, status, type). { clear?: true }
        // empties the log after returning it. Needs Network.enable on the tab, which Playwright does.
        const entries = client.owner.har.slice();
        if (request.params?.clear === true) client.owner.har.length = 0;
        this.respond(client, request, { entries });
        return;
      }
      case "Bridge.setDownloadDir": {
        // Downloads from this chat's tabs land in a per-chat directory under the bridge home.
        if (!this.opts.timelineDir) {
          this.respond(client, request, { disabled: true });
          return;
        }
        const dir = path.join(path.dirname(this.opts.timelineDir), "downloads", client.owner.key.replace(/[^a-z0-9_-]/gi, "-"));
        fs.mkdirSync(dir, { recursive: true });
        const tabId = await this.anyTabOf(client, sessionTab);
        await this.execCdp(tabId, undefined, "Page.setDownloadBehavior", { behavior: "allow", downloadPath: dir }).catch(() => {});
        client.owner.downloadDir = dir;
        this.respond(client, request, { dir });
        return;
      }
      case "Bridge.downloads": {
        let files: string[] = [];
        if (client.owner.downloadDir) {
          try { files = fs.readdirSync(client.owner.downloadDir).filter((f) => !f.endsWith(".crdownload")); } catch {}
        }
        this.respond(client, request, { dir: client.owner.downloadDir, files });
        return;
      }
      case "Browser.grantPermissions":
      case "Browser.setPermission":
      case "Browser.resetPermissions": {
        // Forwarded with this profile's context (the client's own browserContextId names the bridge's single context).
        const { browserContextId: _ignored, ...params } = (request.params ?? {}) as Record<string, unknown>;
        try {
          this.respond(client, request, await this.callExtension({ type: "permissions", method: request.method, params }));
        } catch (err) {
          this.respondError(client, request, err instanceof Error ? err.message : String(err));
        }
        return;
      }
      case "Bridge.health": {
        // Is this profile usable right now? email + signedIn tell an agent to stop before it wastes
        // a task on a logged-out profile. signedIn is false for a profile with no real account.
        const email = this.identity?.email ?? null;
        this.respond(client, request, { name: this.opts.name ?? null, email, signedIn: isSignedIn(email), browserVersion: this.identity?.browserVersion ?? null });
        return;
      }
      case "Bridge.timelineCapture": {
        // Screenshot + a numbered log line for this chat, under ~/.claude-browser-bridge/timeline/.
        const captured = await this.captureTimeline(client, String(request.params?.label ?? ""));
        this.respond(client, request, captured ?? { disabled: true });
        return;
      }
      case "Bridge.timeline": {
        const entries: unknown[] = [];
        if (this.opts.timelineDir) {
          const logPath = path.join(this.opts.timelineDir, client.owner.key.replace(/[^a-z0-9_-]/gi, "-"), "log.jsonl");
          try {
            for (const line of fs.readFileSync(logPath, "utf8").trim().split("\n")) if (line) entries.push(JSON.parse(line));
          } catch {}
        }
        this.respond(client, request, { entries });
        return;
      }
      case "Bridge.act": {
        // Act on an element by its Bridge.snapshot id (backend DOM node): scroll it into view, wait
        // until it has a box, click/type/hover, then poll for a url or DOM change and report it.
        // { id, action?: "click"|"type"|"hover", text? }. Kills "clicked a stale/hidden element".
        const tabId = await this.anyTabOf(client, sessionTab);
        const id = request.params?.id;
        const action = (request.params?.action as string) ?? "click";
        if (typeof id !== "number") {
          this.respondError(client, request, "id (number) from Bridge.snapshot is required", -32602);
          return;
        }
        let result: { changed: boolean; navigated: boolean; url: string };
        try {
          result = await this.performAct(tabId, id, action, request.params?.text as string | undefined, owner.humanInput);
        } catch (err) {
          this.respondError(client, request, `act failed: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        if (owner.recording) owner.recording.steps.push({ type: "act", action, text: request.params?.text as string | undefined, ...this.describeNode(owner, id) });
        void this.captureTimeline(client, action).catch(() => {}); // auto-record the step
        this.respond(client, request, result);
        return;
      }
      case "Bridge.record": {
        owner.recording = { name: String(request.params?.name ?? "flow"), steps: [] };
        this.respond(client, request, { recording: owner.recording.name });
        return;
      }
      case "Bridge.stopRecording": {
        if (!owner.recording || !this.opts.timelineDir) {
          this.respond(client, request, { saved: false });
          return;
        }
        const dir = path.join(path.dirname(this.opts.timelineDir), "recordings");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${owner.recording.name.replace(/[^a-z0-9_-]/gi, "-")}.json`);
        fs.writeFileSync(file, JSON.stringify(owner.recording.steps, null, 2));
        const steps = owner.recording.steps.length;
        owner.recording = null;
        this.respond(client, request, { saved: true, steps, file });
        return;
      }
      case "Bridge.replay": {
        if (!this.opts.timelineDir) {
          this.respondError(client, request, "recordings are disabled (no home dir)");
          return;
        }
        const name = String(request.params?.name ?? "flow").replace(/[^a-z0-9_-]/gi, "-");
        let steps: FlowStep[];
        try {
          steps = JSON.parse(fs.readFileSync(path.join(path.dirname(this.opts.timelineDir), "recordings", `${name}.json`), "utf8")) as FlowStep[];
        } catch {
          this.respondError(client, request, `no recording named "${name}"`);
          return;
        }
        const tabId = await this.anyTabOf(client, sessionTab);
        let done = 0;
        for (const step of steps) {
          if (step.type === "navigate") {
            await this.execCdp(tabId, undefined, "Page.navigate", { url: step.url });
            await new Promise((r) => setTimeout(r, 500));
          } else {
            const node = (await this.leanSnapshotOf(tabId)).find((n) => n.role === step.role && n.name === step.name);
            if (!node) {
              this.respondError(client, request, `replay stuck: no "${step.name}" (${step.role}) on the page after ${done} steps`);
              return;
            }
            await this.performAct(tabId, node.id, step.action, step.text, owner.humanInput);
          }
          done++;
        }
        this.respond(client, request, { replayed: done });
        return;
      }
      case "Bridge.snapshot": {
        // A lean, interactive-only accessibility tree for this chat's active tab. { diff?: bool }
        // returns only what changed since the chat's last Bridge.snapshot. Far smaller than a full
        // page snapshot, so an agent spends fewer tokens per step.
        const tabId = await this.anyTabOf(client, sessionTab);
        await this.execCdp(tabId, undefined, "Accessibility.enable").catch(() => {});
        const { nodes } = (await this.execCdp(tabId, undefined, "Accessibility.getFullAXTree")) as { nodes: AxNode[] };
        const lean = leanAxNodes(nodes);
        const prev = owner.lastSnapshot;
        owner.lastSnapshot = lean;
        if (request.params?.diff === true && prev) this.respond(client, request, diffSnapshots(prev, lean));
        else this.respond(client, request, { nodes: lean });
        return;
      }
      case "Bridge.extract": {
        // Run an in-page expression and return its JSON value (awaits a promise), so an agent pulls
        // structured data instead of reading a whole snapshot. { expression }.
        const tabId = await this.anyTabOf(client, sessionTab);
        const expression = String(request.params?.expression ?? "null");
        const r = (await this.execCdp(tabId, undefined, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as { result?: { value?: unknown }; exceptionDetails?: { exception?: { description?: string } } };
        if (r.exceptionDetails) {
          this.respondError(client, request, `extract threw: ${r.exceptionDetails.exception?.description ?? "error"}`);
          return;
        }
        this.respond(client, request, { value: r.result?.value ?? null });
        return;
      }
      case "Bridge.marks": {
        // Screenshot-friendly list of this tab's interactive elements with click coordinates, for
        // visual grounding when the AX names are thin. { screenshot?: true } adds a base64 png.
        const tabId = await this.anyTabOf(client, sessionTab);
        await this.execCdp(tabId, undefined, "Accessibility.enable").catch(() => {});
        const { nodes } = (await this.execCdp(tabId, undefined, "Accessibility.getFullAXTree")) as { nodes: AxNode[] };
        const marks: Array<{ n: number; id: number; role: string; name: string; x: number; y: number }> = [];
        let n = 1;
        for (const node of leanAxNodes(nodes)) {
          const box = (await this.execCdp(tabId, undefined, "DOM.getBoxModel", { backendNodeId: node.id }).catch(() => null)) as { model?: { content?: number[] } } | null;
          const q = box?.model?.content;
          if (!q) continue;
          marks.push({ n: n++, id: node.id, role: node.role, name: node.name, x: Math.round((q[0] + q[4]) / 2), y: Math.round((q[1] + q[5]) / 2) });
        }
        const out: Record<string, unknown> = { marks };
        if (request.params?.screenshot === true) {
          const shot = (await this.execCdp(tabId, undefined, "Page.captureScreenshot", { format: "png" }).catch(() => null)) as { data?: string } | null;
          if (shot?.data) out.screenshot = shot.data;
        }
        this.respond(client, request, out);
        return;
      }
      case "Bridge.listAllTabs":
        this.respond(client, request, await this.callExtension({ type: "listAllTabs" }));
        return;
      case "Bridge.adoptTab": {
        const tabId = request.params?.tabId;
        if (typeof tabId !== "number") {
          this.respondError(client, request, "tabId (number) is required; Bridge.listAllTabs lists them", -32602);
          return;
        }
        // Taking another chat's tab (connected, or within its reconnect grace) detaches that chat's page
        // mid-task, so it must be deliberate: name the chat. A loop over Bridge.listAllTabs adopting
        // everything (a debug probe did this once) is refused instead of silently breaking two agents.
        const groupId = this.tabs.get(tabId)?.info.groupId;
        const holder = [...this.owners.values()].find((o) => o !== owner && o.groupId !== null && o.groupId === groupId);
        if (holder && request.params?.fromChat !== holder.key) {
          this.respondError(client, request, `tab ${tabId} belongs to chat "${holder.key}"; pass fromChat: "${holder.key}" to take it from that chat`, -32602);
          return;
        }
        const moved = (await this.callExtension({
          type: "groupTab",
          tabId,
          ...(owner.groupId !== null ? { groupId: owner.groupId } : {}),
          title: owner.title,
          color: owner.color,
        })) as { groupId?: unknown; tab?: RelayTabInfo } | null;
        if (typeof moved?.groupId !== "number" || !moved.tab) {
          this.respondError(client, request, "extension did not return a groupId and tab for groupTab");
          return;
        }
        owner.groupId = moved.groupId;
        this.applyTab(moved.tab);
        this.respond(client, request, { groupId: moved.groupId });
        return;
      }
      case "Bridge.releaseTab": {
        const tabId = request.params?.tabId;
        if (typeof tabId !== "number" || !this.ownsTab(client, tabId)) {
          this.respondError(client, request, `tab ${String(tabId)} is not in this chat's group`, -32602);
          return;
        }
        await this.callExtension({ type: "ungroupTab", tabId });
        this.dropTab(tabId);
        this.respond(client, request, {});
        return;
      }
      default:
        this.respondError(client, request, `'${request.method}' wasn't found`, -32601);
    }
  }

  /** Close all sockets and reject pending work (daemon shutdown). */
  dispose(): void {
    this.stopPing();
    for (const pending of this.pendingExtension.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("bridge stopped"));
    }
    this.pendingExtension.clear();
    for (const owner of this.owners.values()) {
      if (owner.closeTimer) clearTimeout(owner.closeTimer);
    }
    this.owners.clear();
    this.extension?.socket.close(1001, "bridge stopped");
    this.extension = null;
    for (const client of this.clients) client.socket.close(1001, "bridge stopped");
    this.clients.clear();
    this.browserSessions.clear();
    this.auxiliaryTabSessions.clear();
    this.tabs.clear();
    this.childSessions.clear();
  }
}
