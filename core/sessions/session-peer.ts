// The other side of the machine, for the sessions of either agent: translating the paths it wrote
// to the ones this side reaches them by, and asking its dotagents which sessions it is running.
// Asking runs a command there (core/machine/peer.ts), so it goes through an adapter; the tests
// pass a fake one.

import { execFile, spawnSync } from "node:child_process";
import path from "node:path";
import { isWindows } from "../common.ts";
import { logChange } from "../machine/log.ts";
import { type Peer } from "../machine/machine-state.ts";
import { peerInvocation } from "../machine/peer.ts";

export const thisSide = (peer?: Peer) => (isWindows ? "Windows" : peer?.name === "Windows" ? "WSL" : process.platform === "darwin" ? "macOS" : "Linux");

// A path written on the other side, as this side reaches it: C:\x is /mnt/c/x from WSL, and /x is
// \\wsl.localhost\<distro>\x from Windows (peer.home is $HOME through that share). Null when there
// is no way there.
export function fromPeer(p: string, peer: Peer, here: "posix" | "win32" = isWindows ? "win32" : "posix"): string | null {
  if (here === "posix") {
    const drive = /^([A-Za-z]):[\\/]?(.*)$/.exec(p);
    if (drive) return path.posix.join("/mnt", drive[1].toLowerCase(), drive[2].replace(/\\/g, "/"));
    const share = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)$/i.exec(p);
    return share ? share[1].replace(/\\/g, "/") : null;
  }
  const mnt = /^\/mnt\/([a-z])(?:\/(.*))?$/.exec(p);
  if (mnt) return `${mnt[1].toUpperCase()}:\\${(mnt[2] ?? "").replace(/\//g, "\\")}`;
  if (!p.startsWith("/")) return null;
  const nativeHome = peer.nativeHome.replace(/\//g, "\\");
  if (!peer.home.endsWith(nativeHome)) return null;
  return peer.home.slice(0, peer.home.length - nativeHome.length) + p.replace(/\//g, "\\");
}

// Asks the other side's dotagents which sessions its Claude Code is running; null when it can't
// say (no dotagents there, one older than `sessions --running`, or no answer in time). Runs a
// command there, so it goes through this adapter; the tests pass a fake one.
export type PeerRunning = (peer: Peer) => Set<string> | null;

export const parseRunningIds = (stdout: string) => new Set(stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^[0-9a-f-]{36}$/i.test(line)));

const sessionsRunning = () => peerInvocation("dotagents sessions --running");

export const peerRunning: PeerRunning = () => {
  const { command, args, cwd } = sessionsRunning();
  const run = spawnSync(command, args, { encoding: "utf8", timeout: 30_000, windowsHide: true, cwd });
  logChange("core", "error", "peer sessions", run.status === 0 ? null : `dotagents sessions --running on the other side: exit ${run.status}${run.error ? `, ${run.error.message}` : ""}\n${run.stderr ?? ""}`);
  if (run.status !== 0) return null;
  return parseRunningIds(run.stdout ?? "");
};

// The same question without blocking: a server that answers every 2 s can't wait the second or two
// powershell.exe or wsl.exe takes to start.
export const peerRunningLater = (): Promise<Set<string> | null> =>
  new Promise((resolve) => {
    const { command, args, cwd } = sessionsRunning();
    execFile(command, args, { encoding: "utf8", timeout: 30_000, windowsHide: true, cwd }, (err, stdout, stderr) => {
      logChange("core", "error", "peer sessions", err ? `dotagents sessions --running on the other side: ${err.message}\n${stderr}` : null);
      resolve(err ? null : parseRunningIds(stdout));
    });
  });
