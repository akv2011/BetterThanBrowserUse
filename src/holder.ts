/**
 * The Chrome holder: owns Chrome's --remote-debugging-pipe and serves it to the bridge daemon on an
 * owner-only unix socket.
 *
 * Chrome closes when the process holding its pipe exits, so the holder is kept tiny and is never
 * restarted for an update. The daemon, which changes often, connects here and can restart (to
 * update itself, or after a crash) without closing the user's browser.
 *
 * Messages are NUL-delimited CDP JSON both ways. The holder forwards only whole messages, so a
 * daemon that drops mid-message never corrupts the stream. When a daemon disconnects, the holder
 * detaches the debug sessions that daemon left attached, so the next daemon starts clean.
 *
 * Quitting Chrome leaves it closed: the holder stays up, removes the Chrome socket, and starts Chrome
 * again only when something connects to the launch socket (the daemon, when a chat needs a profile).
 * The holder outlives Chrome, so launchd never relaunches it. A Chrome opened any other way while
 * ours is closed (its Dock icon, a link from another app) finds the holder answering for Chrome on the
 * data dir, hands over its command line and exits, and Chrome starts here. One that gets past that is
 * quit cleanly and reopened here.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createLogger } from "./log.ts";
import { NulFramer } from "./nul-frames.ts";

const log = createLogger("holder");

/** Command ids the holder uses for its own cleanup; the daemon's ids stay far below. */
const OWN_ID_BASE = 2_100_000_000;

export type HolderOptions = {
  chromeBinary: string;
  userDataDir: string;
  socketPath: string;
  extraArgs?: string[];
  /** Start Chrome right away (default). Otherwise it waits for the first launch request. */
  launchAtStart?: boolean;
};

/** The browser's own data dir on macOS (Chrome's unless CBB_DEFAULT_DIR names another, e.g. Brave's); in full-CDP
 *  mode a symlink to the holder's dir. */
const DEFAULT_DIR = process.env.CBB_DEFAULT_DIR || path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");
const realpath = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Any connection here starts Chrome if it is not running. Lives next to the Chrome socket. */
export const launchSocketFor = (socketPath: string): string => path.join(path.dirname(socketPath), "chrome-launch.sock");

export function startHolder(opts: HolderOptions): {
  readonly chromePid: number | undefined;
  /** No Chrome of ours and none being taken over: a holder restart would close nothing. */
  readonly idle: boolean;
  launch: () => void;
  close: () => void;
} {
  let chrome: ChildProcess | null = null;
  let toChrome: NodeJS.WritableStream | null = null;
  let server: net.Server | null = null;
  let client: net.Socket | null = null;
  const sessions = new Set<string>(); // debug sessions attached through the current client
  let ownId = OWN_ID_BASE;
  let closing = false;
  let adopting = false; // quitting a Chrome that started without the pipe, to reopen it here
  let failedLaunches = 0; // in a row; reset once a Chrome runs

  /** Watch for sessions opening and closing, without parsing every (possibly huge) message. */
  const track = (raw: string): void => {
    if (raw.length > 4096) return;
    if (raw.includes('"Target.attachedToTarget"') || raw.includes('"result":{"sessionId"')) {
      try {
        const m = JSON.parse(raw) as { params?: { sessionId?: string }; result?: { sessionId?: string } };
        const id = m.params?.sessionId ?? m.result?.sessionId;
        if (id) sessions.add(id);
      } catch {}
    } else if (raw.includes('"Target.detachedFromTarget"')) {
      try {
        const id = (JSON.parse(raw) as { params?: { sessionId?: string } }).params?.sessionId;
        if (id) sessions.delete(id);
      } catch {}
    }
  };

  const cleanup = (): void => {
    for (const sessionId of sessions) {
      toChrome?.write(`${JSON.stringify({ id: ownId++, method: "Target.detachFromTarget", params: { sessionId } })}\0`);
    }
    sessions.clear();
  };

  const NUL = Buffer.from([0]);
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

  // Chrome's own check for a browser already running on a data dir (ProcessSingleton, Chromium
  // chrome/browser/process_singleton_posix.cc): a starting Chrome connects to <dir>/SingletonSocket,
  // sends "START\0<cwd>\0<argv...>" and exits when it reads "ACK". While our Chrome is closed the holder
  // answers that check, so a Chrome opened from the Dock hands over its command line and exits before
  // it opens the profile, and Chrome starts here at once. Until 11-27 that Chrome ran on the real
  // profile for a second and was then quit and reopened (0.3 to 21 s; on 11-24 Chrome's account
  // sign-ins were lost after one such start, the first on Chrome 158).
  // No SingletonLock is written: with one, macOS Chrome sends a link's Apple event to the lock's pid
  // in place of START. A link another app opens while Chrome is closed starts Chrome without the link,
  // because the URL travels only in that Apple event.
  const inDataDir = (name: string): string => path.join(opts.userDataDir, name);
  let standIn: { server: net.Server; dir: string } | null = null;
  const dropStandIn = (): void => {
    if (!standIn) return;
    const { server, dir } = standIn;
    standIn = null;
    server.close();
    try {
      // Only our own links: a Chrome that got past us has replaced them with its own.
      if (fs.readlinkSync(inDataDir("SingletonSocket")) === path.join(dir, "SingletonSocket")) {
        for (const name of ["SingletonSocket", "SingletonCookie"]) fs.unlinkSync(inDataDir(name));
      }
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  };
  const standInForChrome = (): void => {
    if (standIn || chrome || adopting || closing) return;
    try {
      // A lock whose process lives belongs to a running browser; leave its files alone.
      if (alive(Number(/-(\d+)$/.exec(fs.readlinkSync(inDataDir("SingletonLock")))?.[1]))) return;
    } catch {}
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cbb-singleton-"));
    const cookie = crypto.randomBytes(8).readBigUInt64BE().toString();
    const server = net.createServer({ allowHalfOpen: true }, (sock) => {
      const chunks: Buffer[] = [];
      sock.on("error", () => {});
      sock.on("data", (chunk: Buffer) => chunks.push(chunk));
      sock.on("end", () => {
        const [token, , , ...args] = Buffer.concat(chunks).toString("utf8").split("\0");
        if (token !== "START" || standIn?.server !== server) return void sock.destroy();
        sock.end("ACK");
        log.info("a Chrome started without the pipe handed over its start; opening Chrome through the holder");
        dropStandIn();
        launch(["--restore-last-session", ...args.filter((arg) => !arg.startsWith("-") || arg.startsWith("--profile-directory="))]);
      });
    });
    standIn = { server, dir };
    fs.symlinkSync(cookie, path.join(dir, "SingletonCookie"));
    server.on("error", (err) => {
      log.warn(`cannot answer for Chrome on the data dir: ${String(err)}`);
      if (standIn?.server === server) dropStandIn();
    });
    server.listen(path.join(dir, "SingletonSocket"), () => {
      if (standIn?.server !== server) return; // dropped while it was starting
      try {
        for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) fs.rmSync(inDataDir(name), { force: true });
        fs.symlinkSync(cookie, inDataDir("SingletonCookie"));
        fs.symlinkSync(path.join(dir, "SingletonSocket"), inDataDir("SingletonSocket"));
      } catch (err) {
        log.warn(`cannot answer for Chrome on the data dir: ${String(err)}`);
        dropStandIn();
      }
    });
  };

  /** Start Chrome on the pipe and serve it on socketPath while it runs. No-op while it runs. */
  const launch = (extra: string[] = []): void => {
    if (chrome || adopting || closing) return; // an adoption launches as soon as the other Chrome is gone
    dropStandIn();
    const startedAt = Date.now();
    // Unique: a handed-over start can repeat a URL of extraArgs, and headless Chrome exits 13
    // (unsupported parameter) on a second URL.
    const args = new Set(["--remote-debugging-pipe", `--user-data-dir=${opts.userDataDir}`, "--no-first-run", "--no-default-browser-check", ...extra, ...(opts.extraArgs ?? [])]);
    // Chrome 158 on macOS gives a non-default --user-data-dir its own encryption key
    // (KeychainKeyProviderUserDataDirProtection), so each profile's first load under the holder deleted
    // every cookie, saved password and Chrome sign-in stored under the old key (seen on 8
    // profiles in one install). Keep Chrome on its one Keychain key. Chrome reads only the last --disable-features.
    const disabled = [...args].filter((a) => a.startsWith("--disable-features=")).flatMap((a) => a.slice(19).split(","));
    for (const a of [...args]) if (a.startsWith("--disable-features=")) args.delete(a);
    args.add(`--disable-features=${[...new Set([...disabled, "KeychainKeyProviderUserDataDirProtection"])].join(",")}`);
    const proc = spawn(opts.chromeBinary, [...args], { stdio: ["ignore", "ignore", "inherit", "pipe", "pipe"] });
    chrome = proc;
    toChrome = proc.stdio[3] as NodeJS.WritableStream;

    // Chrome -> daemon. Read always: a full pipe would stall Chrome while no daemon is connected.
    // Linear framing, and only small frames are decoded (a heap-snapshot chunk can be tens of MB).
    const fromChromeFrames = new NulFramer();
    (proc.stdio[4] as NodeJS.ReadableStream).on("data", (chunk: Buffer) => {
      fromChromeFrames.push(chunk, (frame) => {
        const head = frame.subarray(0, 40).toString("utf8");
        if (Number(/^\{"id":(\d+)/.exec(head)?.[1] ?? 0) >= OWN_ID_BASE) return; // answer to our own cleanup
        if (frame.length <= 4096) track(frame.toString("utf8"));
        if (client) {
          client.write(frame);
          client.write(NUL);
        }
      });
    });

    try { fs.unlinkSync(opts.socketPath); } catch {}
    const srv = net.createServer((sock) => {
      if (client) {
        log.warn("a new daemon connected; dropping the previous one");
        client.destroy();
      }
      client = sock;
      const toChromeFrames = new NulFramer();
      sock.on("data", (chunk: Buffer) => {
        // Forward whole frames only, so a daemon dropping mid-message never corrupts Chrome's stream.
        toChromeFrames.push(chunk, (frame) => {
          toChrome?.write(frame);
          toChrome?.write(NUL);
        });
      });
      sock.on("close", () => {
        if (client !== sock) return;
        client = null;
        cleanup();
        log.info("daemon disconnected; Chrome stays up");
      });
      sock.on("error", () => {});
      log.info("daemon connected");
    });
    srv.listen(opts.socketPath, () => fs.chmodSync(opts.socketPath, 0o600));
    server = srv;

    // A launch can fail outright (11-29 12:14Z: "spawn EAGAIN", macOS out of processes). Unhandled, that error crashed
    // the holder; launchd restarted it, the next Dock click handed over again and it crashed again, 7 times in 8 minutes
    // while the user's clicks opened nothing. Log it, stay up, and try again a little later.
    proc.on("error", (err) => {
      log.warn(`Chrome did not start: ${String(err)}`);
      if (chrome !== proc) return;
      chrome = null;
      toChrome = null;
      server = null;
      srv.close();
      failedLaunches++;
      if (failedLaunches <= 5 && !closing) setTimeout(() => !chrome && !closing && launch(extra), 2_000 * failedLaunches).unref();
      else whileClosed();
    });
    proc.on("spawn", () => (failedLaunches = 0));
    proc.on("exit", (code, signal) => {
      // A Chrome that quits within seconds of launch handed its window to a Chrome already running
      // on the same data dir without the pipe (opened from the Dock), which the bridge cannot drive.
      const why = !closing && Date.now() - startedAt < 5_000 ? "; another Chrome without the pipe holds the data dir (opened from the Dock?): quit it" : "";
      log.warn(`Chrome exited (${signal ?? code}); it stays closed until a chat or the launcher asks for it${why}`);
      client?.destroy();
      client = null;
      sessions.clear();
      srv.close(); // also removes the socket file, so the daemon sees Chrome is closed
      if (chrome === proc) {
        chrome = null;
        toChrome = null;
        server = null;
        whileClosed(); // answer for Chrome at once: an update relaunch follows the exit within a second
      }
    });
    log.info(`Chrome ${proc.pid} on the pipe (${opts.userDataDir}); serving ${opts.socketPath}`);
  };

  const launchSocket = launchSocketFor(opts.socketPath);
  try { fs.unlinkSync(launchSocket); } catch {}
  const launcher = net.createServer((sock) => {
    sock.on("error", () => {});
    launch();
    sock.end();
  });
  launcher.listen(launchSocket, () => fs.chmodSync(launchSocket, 0o600));

  // A Chrome that got past the stand-in (it was already starting when the holder began to answer)
  // has no pipe, so no agent could drive it, and it holds the data dir so ours cannot start. While ours
  // is closed, look for one each second; quit it cleanly (SIGTERM saves the session, like Cmd+Q) and
  // reopen Chrome here with its tabs brought back: its window closes and reopens within seconds.
  const ourDir = realpath(opts.userDataDir);
  const defaultIsOurs = realpath(DEFAULT_DIR) === ourDir;
  const binaryPattern = `^${opts.chromeBinary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`;
  const otherBrowsers = (): number[] =>
    (spawnSync("pgrep", ["-f", binaryPattern], { encoding: "utf8" }).stdout ?? "")
      .split("\n")
      .map(Number)
      .filter((pid) => {
        if (!pid) return false;
        const args = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "";
        if (!args || args.includes("--type=")) return false; // gone, or a helper rather than a browser
        const dir = /--user-data-dir=(\S+)/.exec(args)?.[1];
        return dir ? realpath(dir) === ourDir : defaultIsOurs; // never touch another data dir's Chrome
      });
  function whileClosed(): void {
    if (chrome || adopting || closing) return;
    // While the stand-in answers, a pipe-less Chrome that is still starting is about to hand over; quit only one that
    // took the data dir's lock (it got past). Under load a Dock start was seen before its hand-over and killed.
    const holdsLock = (pid: number) => { try { return fs.readlinkSync(inDataDir("SingletonLock")).endsWith(`-${pid}`); } catch { return false; } };
    const pids = otherBrowsers().filter((pid) => !standIn || holdsLock(pid));
    if (!pids.length) return standInForChrome();
    adopting = true;
    dropStandIn();
    log.warn(`Chrome ${pids.join(",")} started without the pipe; quitting it to reopen it through the holder`);
    for (const pid of pids) try { process.kill(pid, "SIGTERM"); } catch {}
    const since = Date.now();
    const gone = setInterval(() => {
      if (pids.some(alive) && Date.now() - since < 20_000) return;
      clearInterval(gone);
      adopting = false;
      launch(["--restore-last-session"]);
    }, 250);
  }
  const watcher = setInterval(whileClosed, 1_000);
  watcher.unref();
  if (opts.launchAtStart ?? true) launch();
  else whileClosed();
  process.once("exit", dropStandIn);

  return {
    get chromePid() {
      return chrome?.pid;
    },
    get idle() {
      return !chrome && !adopting;
    },
    launch,
    close: () => {
      closing = true;
      clearInterval(watcher);
      dropStandIn();
      launcher.close();
      server?.close();
      chrome?.kill();
    },
  };
}

if (import.meta.main) {
  const home = process.env.CBB_HOME || path.join(process.env.HOME ?? "", ".claude-browser-bridge");
  const udd = process.env.CBB_CHROME_UDD;
  if (!udd) throw new Error("holder: CBB_CHROME_UDD (a non-default Chrome data dir) is required");
  const holder = startHolder({
    chromeBinary: process.env.CBB_CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    userDataDir: udd,
    socketPath: process.env.CBB_CHROME_SOCKET || path.join(home, "chrome.sock"),
    extraArgs: process.env.CBB_CHROME_EXTRA ? process.env.CBB_CHROME_EXTRA.split(" ") : [],
    // Open Chrome at login, before macOS reopens it without the pipe. Any later holder start (a
    // crash, an update that replaced a holder which exited with Chrome) leaves a quit Chrome closed.
    // ponytail: uptime stands in for "this is login"; a login long after boot just starts on demand.
    launchAtStart: os.uptime() < 600,
  });
  // The launch socket keeps this process alive with Chrome closed; launchd restarts it only on a crash.
  // ship.sh never restarts the holder (that would close Chrome), so take new code once Chrome is
  // closed, when a restart closes nothing: exit, and launchd's KeepAlive starts the new code.
  const versionFile = path.join(path.dirname(import.meta.dirname), "VERSION");
  const readVersion = () => { try { return fs.readFileSync(versionFile, "utf8").trim(); } catch { return ""; } };
  const running = readVersion();
  setInterval(() => {
    const next = readVersion();
    if (!holder.idle || !next || next === running) return;
    log.info(`new code ${next.slice(0, 7)}; restarting while Chrome is closed`);
    process.exit(0);
  }, 5_000);
}
