/**
 * Verification-box clicker with strict captcha stop:
 * - If a verification checkbox appears (Cloudflare Turnstile, reCAPTCHA anchor, hCaptcha checkbox),
 *   scroll it into view and click it.
 * - If an actual captcha challenge appears (image grid, puzzle, audio, text, /sorry/), STOP immediately and
 *   never attempt to solve it.
 *
 * Used automatically by the bridge on every agent tab (src/relay-bridge.ts) and as a standalone CLI (bin/cbb-box).
 */
import { chromium, type CDPSession, type Page } from "patchright-core";

export type CdpExec = (method: string, params?: unknown) => Promise<unknown>;

type DomNode = {
  nodeId: number;
  nodeName?: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
  contentDocument?: DomNode;
};

export type Rect = { x: number; y: number; w: number; h: number };

export type GateDetection =
  | { state: "captcha"; kind: string }
  | { state: "box"; kind: string; nodeId: number; box: Rect }
  | { state: "clear" };

export type BoxGateStatus = "ok" | "captcha" | "stopped" | "timeout";

export type BoxGateResult = {
  status: BoxGateStatus;
  kind?: string;
  url: string;
  title: string;
  clicks: number;
  ms: number;
  reason?: string;
};

export type WatchBoxGateOptions = {
  timeoutMs?: number;
  maxClicks?: number;
  pollMs?: number;
  settleMs?: number;
  clickCooldownMs?: number;
};

export type RunBoxGateOptions = WatchBoxGateOptions & {
  profile: string;
  url: string;
  host?: string;
  port?: number;
  keep?: boolean;
  notify?: boolean;
  clientKey?: string;
};

export const CHALLENGE_TITLE =
  /^(just a moment|attention required|one moment|please wait|checking (your )?browser|verifying|performing security verification|security check)/i;

const CAPTCHA_IFRAMES: Array<{ kind: string; re: RegExp }> = [
  { kind: "recaptcha-challenge", re: /(?:google\.com|recaptcha\.net)\/recaptcha\/.*bframe/i },
  { kind: "hcaptcha-challenge", re: /hcaptcha\.com.*(?:frame=challenge|hcaptcha-challenge)/i },
  { kind: "arkose", re: /arkoselabs\.com|funcaptcha\.com/i },
  { kind: "datadome", re: /captcha-delivery\.com|datadome\.co/i },
  { kind: "geetest", re: /geetest\.com/i },
  { kind: "aws-waf-captcha", re: /awswaf\.com.*captcha/i },
];

const BOX_IFRAMES: Array<{ kind: string; re: RegExp }> = [
  { kind: "turnstile", re: /challenges\.cloudflare\.com|challenge-platform|turnstile/i },
  { kind: "recaptcha-box", re: /(?:google\.com|recaptcha\.net)\/recaptcha\/.*anchor/i },
  { kind: "hcaptcha-box", re: /hcaptcha\.com.*frame=checkbox/i },
];

function attr(node: DomNode, name: string): string {
  const attrs = node.attributes;
  if (!attrs) return "";
  for (let i = 0; i < attrs.length; i += 2) {
    if (attrs[i].toLowerCase() === name) return attrs[i + 1] ?? "";
  }
  return "";
}

function walk(node: DomNode | undefined, ancestors: number[], visit: (n: DomNode, ancestors: number[]) => void): void {
  if (!node) return;
  visit(node, ancestors);
  const tag = (node.nodeName ?? "").toUpperCase();
  const nextAncestors =
    tag && !tag.startsWith("#") && tag !== "HTML" ? [...ancestors, node.nodeId] : ancestors;
  for (const child of node.children ?? []) walk(child, nextAncestors, visit);
  for (const sr of node.shadowRoots ?? []) walk(sr, nextAncestors, visit);
  if (node.contentDocument) walk(node.contentDocument, nextAncestors, visit);
}

async function isNodeStyleVisible(exec: CdpExec, nodeId: number): Promise<boolean> {
  const styles = (await exec("CSS.getComputedStyleForNode", { nodeId }).catch(() => null)) as {
    computedStyle?: Array<{ name: string; value: string }>;
  } | null;
  // Fail closed: if CSS style cannot be read (detached node or CSS agent not ready), do not treat as visible.
  if (!styles?.computedStyle?.length) return false;
  let display = "";
  let visibility = "";
  let opacity = "1";
  for (const s of styles.computedStyle) {
    if (s.name === "display") display = s.value;
    else if (s.name === "visibility") visibility = s.value;
    else if (s.name === "opacity") opacity = s.value;
  }
  if (display === "none" || visibility === "hidden" || visibility === "collapse") return false;
  if (Number(opacity) === 0) return false;
  return true;
}

/** Return the node's layout box if both the node and its ancestors are visible, else null. */
async function visibleBox(
  exec: CdpExec,
  nodeId: number,
  ancestors: number[],
  minW: number,
  minH: number,
): Promise<Rect | null> {
  const box = (await exec("DOM.getBoxModel", { nodeId }).catch(() => null)) as {
    model?: { content?: number[] };
  } | null;
  const q = box?.model?.content;
  if (!q || q.length < 6) return null;
  const x = q[0];
  const y = q[1];
  const w = q[4] - q[0];
  const h = q[5] - q[1];
  if (w < minW || h < minH || x + w <= 0 || y + h <= 0) return null;
  if (!(await isNodeStyleVisible(exec, nodeId))) return null;
  // Opacity is not inherited in CSS: reCAPTCHA hides bframe wrappers with opacity: 0 on a parent <div>.
  // Check nearest ancestors up to 8 levels.
  const checkAncestors = ancestors.slice(-8).reverse();
  for (const ancId of checkAncestors) {
    if (!(await isNodeStyleVisible(exec, ancId))) return null;
  }
  return { x, y, w, h };
}

/** Pure-CDP detection (no Runtime.enable): checks real captchas first, then clickable verification boxes. */
export async function detectGate(exec: CdpExec, href: string): Promise<GateDetection> {
  if (/google\.[^/]+\/sorry/i.test(href)) return { state: "captcha", kind: "google-sorry" };

  const doc = (await exec("DOM.getDocument", { depth: -1, pierce: true }).catch(() => null)) as {
    root?: DomNode;
  } | null;
  if (!doc?.root) return { state: "clear" };

  const captchaCandidates: Array<{ nodeId: number; ancestors: number[]; kind: string; minW: number; minH: number }> = [];
  const boxCandidates: Array<{ nodeId: number; ancestors: number[]; kind: string }> = [];

  walk(doc.root, [], (n, ancestors) => {
    const tag = (n.nodeName ?? "").toUpperCase();
    if (tag === "IFRAME") {
      const src = attr(n, "src");
      if (!src) return;
      for (const rule of CAPTCHA_IFRAMES) {
        if (rule.re.test(src)) {
          captchaCandidates.push({ nodeId: n.nodeId, ancestors, kind: rule.kind, minW: 40, minH: 40 });
          return;
        }
      }
      for (const rule of BOX_IFRAMES) {
        if (rule.re.test(src)) {
          boxCandidates.push({ nodeId: n.nodeId, ancestors, kind: rule.kind });
          return;
        }
      }
      return;
    }
    if (tag === "DIV" && attr(n, "id").toLowerCase() === "px-captcha") {
      captchaCandidates.push({ nodeId: n.nodeId, ancestors, kind: "perimeterx", minW: 40, minH: 20 });
      return;
    }
    if (tag === "IMG") {
      const sig = `${attr(n, "src")} ${attr(n, "alt")} ${attr(n, "id")} ${attr(n, "class")}`;
      if (/captcha/i.test(sig)) {
        captchaCandidates.push({ nodeId: n.nodeId, ancestors, kind: "image-captcha", minW: 40, minH: 20 });
      }
      return;
    }
    if (tag === "INPUT") {
      const type = (attr(n, "type") || "text").toLowerCase();
      if (type !== "hidden" && type !== "checkbox" && type !== "submit" && type !== "button") {
        const sig = `${attr(n, "name")} ${attr(n, "id")} ${attr(n, "placeholder")}`;
        if (/captcha/i.test(sig)) {
          captchaCandidates.push({ nodeId: n.nodeId, ancestors, kind: "text-captcha", minW: 40, minH: 15 });
        }
      }
    }
  });

  // Always check real captchas FIRST so we stop immediately instead of clicking anything.
  for (const cand of captchaCandidates) {
    if (await visibleBox(exec, cand.nodeId, cand.ancestors, cand.minW, cand.minH)) {
      return { state: "captcha", kind: cand.kind };
    }
  }

  for (const cand of boxCandidates) {
    const box = await visibleBox(exec, cand.nodeId, cand.ancestors, 20, 20);
    if (box) return { state: "box", kind: cand.kind, nodeId: cand.nodeId, box };
  }

  return { state: "clear" };
}

/** Checkbox click target: left edge of Turnstile / reCAPTCHA / hCaptcha iframes, with slight jitter. */
export function boxClickPoint(box: Rect): { x: number; y: number } {
  return {
    x: box.x + Math.min(30, box.w / 2) + (Math.random() * 6 - 3),
    y: box.y + box.h / 2 + (Math.random() * 4 - 2),
  };
}

/**
 * Scroll a verification box iframe into the viewport, re-read its fresh viewport coordinates,
 * and dispatch a left click on the checkbox. Returns false if the node disappeared.
 */
export async function scrollAndClickBox(
  exec: CdpExec,
  nodeId: number,
  fallbackBox: Rect,
  beforeMouse?: (params: Record<string, unknown>) => Promise<void>,
): Promise<boolean> {
  await exec("DOM.scrollIntoViewIfNeeded", { nodeId }).catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
  const fresh = (await exec("DOM.getBoxModel", { nodeId }).catch(() => null)) as {
    model?: { content?: number[] };
  } | null;
  const q = fresh?.model?.content;
  const box: Rect =
    q && q.length >= 6 && q[4] - q[0] >= 20 && q[5] - q[1] >= 20
      ? { x: q[0], y: q[1], w: q[4] - q[0], h: q[5] - q[1] }
      : fallbackBox;
  if (box.x + box.w <= 0 || box.y + box.h <= 0) return false;
  const { x, y } = boxClickPoint(box);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"] as const) {
    const params: Record<string, unknown> = {
      type,
      x,
      y,
      ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }),
    };
    if (beforeMouse) await beforeMouse(params);
    await exec("Input.dispatchMouseEvent", params);
  }
  return true;
}

async function hasSolvedToken(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const els = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
        '[name="cf-turnstile-response"],[name="g-recaptcha-response"],[name="h-captcha-response"]',
      );
      for (const el of els) {
        if ((el.value ?? "").trim().length > 0) return true;
      }
      return false;
    })
    .catch(() => false);
}

/**
 * Watch an already-open page: click verification checkboxes if they appear, stop immediately on any real captcha.
 */
export async function watchBoxGate(
  page: Page,
  cdp: CDPSession,
  opts: WatchBoxGateOptions = {},
): Promise<BoxGateResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const maxClicks = opts.maxClicks ?? 3;
  const pollMs = opts.pollMs ?? 500;
  const settleMs = opts.settleMs ?? 1_500;
  const clickCooldownMs = opts.clickCooldownMs ?? 4_000;
  const exec: CdpExec = (m, p) => cdp.send(m as "DOM.enable", p as object);

  await exec("DOM.enable").catch(() => {});
  await exec("CSS.enable").catch(() => {});

  const started = Date.now();
  let clicks = 0;
  let nextClickAt = started + settleMs;
  let clearSince = 0;

  while (Date.now() - started < timeoutMs) {
    const title = await page.title().catch(() => "");
    const url = page.url();
    const state = await detectGate(exec, url);

    if (state.state === "captcha") {
      return {
        status: "captcha",
        kind: state.kind,
        url,
        title,
        clicks,
        ms: Date.now() - started,
        reason: `stopped on captcha (${state.kind}); will not solve`,
      };
    }

    const isChallengeTitle = CHALLENGE_TITLE.test(title.trim());

    if (state.state === "box") {
      if (!isChallengeTitle && (await hasSolvedToken(page))) {
        return { status: "ok", kind: state.kind, url, title, clicks, ms: Date.now() - started };
      }
      clearSince = 0;
      if (Date.now() >= nextClickAt) {
        if (clicks >= maxClicks) {
          return {
            status: "stopped",
            kind: state.kind,
            url,
            title,
            clicks,
            ms: Date.now() - started,
            reason: `box (${state.kind}) still present after ${clicks} clicks`,
          };
        }
        if (await scrollAndClickBox(exec, state.nodeId, state.box)) {
          clicks++;
        }
        nextClickAt = Date.now() + clickCooldownMs;
      }
    } else if (!isChallengeTitle) {
      if (!clearSince) clearSince = Date.now();
      if (Date.now() - clearSince >= settleMs) {
        return { status: "ok", url, title, clicks, ms: Date.now() - started };
      }
    } else {
      clearSince = 0;
    }

    await new Promise((r) => setTimeout(r, pollMs));
  }

  return {
    status: "timeout",
    url: page.url(),
    title: await page.title().catch(() => ""),
    clicks,
    ms: Date.now() - started,
    reason: `timed out after ${timeoutMs} ms`,
  };
}

/**
 * Connect to the bridge daemon, open `url` in `profile`, click verification boxes if shown, stop on any captcha.
 */
export async function runBoxGate(opts: RunBoxGateOptions): Promise<BoxGateResult> {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? (opts.profile === "pw-brave" ? 18766 : 18765);
  const clientKey = opts.clientKey ?? `cbb-box-${opts.profile}`;
  let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | null = null;
  let page: Page | null = null;

  try {
    browser = await chromium.connectOverCDP(
      `ws://${host}:${port}/cdp/${encodeURIComponent(opts.profile)}?client=${encodeURIComponent(clientKey)}`,
    );
    page = await browser.contexts()[0].newPage();
    const cdp = await page.context().newCDPSession(page);
    // Avoid racing the bridge's own automatic box-clicker while this explicit watcher drives the tab.
    await cdp.send("Bridge.setAutoBox" as "Browser.getVersion", { enabled: false } as object).catch(() => {});
    await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: opts.timeoutMs ?? 60_000 }).catch(() => {});
    const res = await watchBoxGate(page, cdp, opts);
    if (opts.notify && res.status === "captcha") {
      await cdp
        .send("Bridge.requestHuman" as "Browser.getVersion", {
          reason: `captcha (${res.kind}) on ${res.url}`,
        } as object)
        .catch(() => {});
    }
    return res;
  } finally {
    if (!opts.keep) await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
