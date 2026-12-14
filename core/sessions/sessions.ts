// Claude Code's and Codex's sessions on both sides of the machine: list them, and delete one with
// everything its agent keeps for it. The readers are one module per agent (claude-sessions.ts,
// codex-sessions.ts); this one composes them with the other side of the machine (core/machine/peer.ts)
// and is what the rest of the core and the surfaces import.
//
// A session still running is deleted only when the caller asks (the user confirmed), ending its
// Claude Code on this side first. Running means: on this side, its sessions/<pid>.json names it while the process lives; on the other side, whose processes can't be probed from here, dotagents asks
// that side's dotagents (`sessions --running`), when the caller passes that adapter. Either way a
// transcript written in the last RECENT_MS counts as running too.

import { execFile, spawnSync } from "node:child_process";
import { logChange } from "../machine/log.ts";
import path from "node:path";
import { type CodexDelete, type CodexDir, type RolloutProbe, codexDelete, codexDirs, codexNow, listCodexSessions } from "./codex-sessions.ts";
import { type ConfigDir, type PeerRunning, type ProcessStopper, claudeDirs, deleteClaudeSession, listClaudeSessions, projectSlug, runningIds, runningPids, sessionFiles, stopProcess } from "./claude-sessions.ts";
import { type ProcessProbe, runningProcess } from "../claude-code.ts";
import { isWindows } from "../common.ts";
import { type Peer } from "../machine/machine-state.ts";
import { peerInvocation } from "../machine/peer.ts";
import { report } from "../output/output.ts";
import { state } from "../state.ts";
import { RECENT_MS, type Session } from "./session.ts";

export { RECENT_MS, type Session, type ConfigDir, type PeerRunning, type ProcessStopper, projectSlug, runningIds, runningPids, sessionFiles, stopProcess };

const thisSide = (peer?: Peer) => (isWindows ? "Windows" : peer?.name === "Windows" ? "WSL" : process.platform === "darwin" ? "macOS" : "Linux");

export const configDirs = (): ConfigDir[] => claudeDirs(thisSide);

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

// peerRunning: how to ask the other side; without it, its sessions count as running only by RECENT_MS.
// codex: the Codex folders to read; by default both sides', unless dirs names the Claude ones (a test).
// agent: only that agent's sessions, the other's files never read.
export type ListOptions = { dirs?: ConfigDir[]; codex?: CodexDir[]; agent?: Session["agent"]; under?: string; now?: number; running?: ProcessProbe; peerRunning?: PeerRunning; warn?: (message: string) => void };

// Every session of the config folders, newest first; under: only those started inside that folder.
export function listSessions({ dirs, codex, agent, under, now = Date.now(), running = runningProcess, peerRunning: askPeer, warn }: ListOptions = {}): Session[] {
  const list: Session[] = agent === "claude" ? [] : listCodexSessions(codex ?? (dirs ? [] : codexDirs(thisSide, warn)), { under, now, fromPeer });
  if (agent !== "codex") list.push(...listClaudeSessions(dirs ?? configDirs(), { under, now, running, peerRunning: askPeer, fromPeer }));
  // By the last activity the transcript records: a session that closes writes a few records late
  // (its title, its cost), so the file's time is not when the work stopped.
  const last = (s: Session) => (s.ended && Date.parse(s.ended)) || s.mtime;
  return list.sort((a, b) => last(b) - last(a));
}

// A Codex conversation, through Codex, which deletes its subagents' rollouts and its own records too.
// Where dotagents can see the processes (Linux, WSL), one that is open is never deleted, and looked
// at again right before. Where it can't (the other side, Windows), whether Codex still has it open is
// unknown: only a person's confirmation (evenRunning, which --yes never gives) lets it go, since the
// delete may reach the thread a running Codex owns.
function deleteCodex(s: Session, evenRunning: boolean, codex: CodexDelete, probe?: RolloutProbe) {
  // Looked at again, every rollout of it, from where it was listed
  const current = codexNow(s, probe);
  if (!current) {
    report("skipped", s.file, s.origin ? `${s.side} or its Codex folder isn't what was listed, or the conversation is gone; list it again` : "it is gone; list the sessions again");
    return false;
  }
  if ("error" in current) {
    report("skipped", s.file, current.error);
    return false;
  }
  const { session: now, peer } = current;
  if (now.mtime !== s.mtime || now.bytes !== s.bytes) {
    report("skipped", s.file, "changed since it was listed (written, or a rollout added); list it again");
    return false;
  }
  // The conversation this very command runs in is never one to delete, whatever else is known
  if (process.env.CODEX_THREAD_ID === s.id || now.rolloutOpen || (now.checked && now.running)) {
    report("skipped", s.file, "still running; close it first");
    return false;
  }
  if (!now.checked && !evenRunning) {
    report("skipped", s.file, `can't tell whether Codex still has it open on ${s.side}; close it there, then confirm the deletion in a terminal`);
    return false;
  }
  if (state.dryRun) return report("would update", s.file, "would delete it with codex delete"), true;
  if (codex(s.id, peer, now.origin)) return report("updated", s.file, "deleted with codex delete"), true;
  report("failed", s.file, `codex delete ${s.id} failed${peer ? ` on ${peer.name}` : ""}; delete it there with: codex delete ${s.id}`);
  return false;
}

// Deletes a session's files through its agent. Honors --dry-run; what is already gone is left alone,
// so it can run again.
export function deleteSession(s: Session, { evenRunning = false, stop = stopProcess, codex = codexDelete, probe }: { evenRunning?: boolean; stop?: ProcessStopper; codex?: CodexDelete; probe?: RolloutProbe } = {}) {
  return s.agent === "codex" ? deleteCodex(s, evenRunning, codex, probe) : deleteClaudeSession(s, evenRunning, stop);
}
