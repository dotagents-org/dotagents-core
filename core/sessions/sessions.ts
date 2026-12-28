// Claude Code's and Codex's sessions on both sides of the machine: list them, and delete one with
// everything its agent keeps for it. The readers are one module per agent (claude-sessions.ts,
// codex-sessions.ts); this one composes them with the other side of the machine (session-peer.ts)
// and is what the rest of the core and the surfaces import.
//
// A session still running is deleted only when the caller asks (the user confirmed), ending its
// Claude Code on this side first. Running means: on this side, its sessions/<pid>.json names it while the process lives; on the other side, whose processes can't be probed from here, dotagents asks
// that side's dotagents (`sessions --running`), when the caller passes that adapter. When it
// can't say, a transcript written in the last RECENT_MS counts as running.

import { type CodexDelete, type CodexDir, type RolloutProbe, codexDirs, codexSource } from "./codex-sessions.ts";
import { type ConfigDir, type ProcessStopper, claudeDirs, claudeSource, projectSlug, runningIds, runningPids, sessionFiles, stopProcess } from "./claude-sessions.ts";
import { type ProcessProbe, runningProcess } from "../claude-code.ts";
import { type PeerRunning, fromPeer, parseRunningIds, peerRunning, peerRunningLater, thisSide } from "./session-peer.ts";
import { RECENT_MS, type Session } from "./session.ts";
import type { SessionSource } from "./session-source.ts";

export { RECENT_MS, type Session, type SessionSource, type ConfigDir, type ProcessStopper, type PeerRunning, fromPeer, parseRunningIds, peerRunning, peerRunningLater, projectSlug, runningIds, runningPids, sessionFiles, stopProcess };

export const configDirs = (): ConfigDir[] => claudeDirs(thisSide);

// peerRunning: how to ask the other side; without it, its sessions count as running only by RECENT_MS.
// codex: the Codex folders to read; by default both sides', unless dirs names the Claude ones (a test).
// agent: only that agent's sessions, the other's files never read. id: only that session, in any case.
export type ListOptions = { dirs?: ConfigDir[]; codex?: CodexDir[]; agent?: Session["agent"]; id?: string; under?: string; now?: number; running?: ProcessProbe; peerRunning?: PeerRunning; warn?: (message: string) => void };

export type DeleteOptions = { evenRunning?: boolean; stop?: ProcessStopper; codex?: CodexDelete; probe?: RolloutProbe };

// The sources of sessions, one per agent. A new one (the host's, say) is one more entry here.
function sources({ dirs, codex, running = runningProcess, peerRunning: askPeer, warn }: ListOptions = {}, { stop, codex: del, probe }: DeleteOptions = {}): SessionSource[] {
  return [
    claudeSource({ dirs: () => dirs ?? configDirs(), running, peerRunning: askPeer, fromPeer, stop }),
    codexSource({ dirs: () => codex ?? (dirs ? [] : codexDirs(thisSide, warn)), fromPeer, delete: del, probe }),
  ];
}

// The sources as the surfaces ask about them: what each is called, and what its deletion needs.
export const sessionSources = (): SessionSource[] => sources();
export const sessionSource = (agent: Session["agent"]): SessionSource => sources().find((source) => source.agent === agent)!;

// Every session of the config folders, newest first; under: only those started inside that folder.
export function listSessions(options: ListOptions = {}): Session[] {
  const { agent, id, under, now = Date.now() } = options;
  // Codex first, as the ties of the sort have always come out
  const list = [...sources(options)].reverse().filter((source) => !agent || source.agent === agent).flatMap((source) => source.list({ under, id, now })).filter((s) => !id || s.id.toLowerCase() === id.toLowerCase());
  // By the last activity the transcript records: a session that closes writes a few records late
  // (its title, its cost), so the file's time is not when the work stopped.
  const last = (s: Session) => (s.ended && Date.parse(s.ended)) || s.mtime;
  return list.sort((a, b) => last(b) - last(a));
}

// Deletes a session's files through its agent. Honors --dry-run; what is already gone is left alone,
// so it can run again.
export function deleteSession(s: Session, { evenRunning = false, ...options }: DeleteOptions = {}) {
  return sources({}, options).find((source) => source.agent === s.agent)!.delete(s, evenRunning);
}
