import { type ChildProcess, spawn } from "node:child_process";

/**
 * A display for headful Chrome on a Linux box that has none: Xvfb plus a window manager, so Chrome has
 * an active window as on a desktop (without one it sees no activated window and opens every new tab in
 * a new window, which hides focus bugs). Returns what to kill afterwards: nothing on macOS or where
 * DISPLAY is already set.
 */
export async function ensureDisplay(): Promise<ChildProcess[]> {
  if (process.platform !== "linux" || process.env.DISPLAY) return [];
  process.env.DISPLAY = `:${90 + Math.floor(Math.random() * 100)}`;
  const xvfb = spawn("Xvfb", [process.env.DISPLAY, "-screen", "0", "1280x800x24"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 1_000));
  const wm = spawn("openbox", [], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 500));
  return [wm, xvfb];
}
