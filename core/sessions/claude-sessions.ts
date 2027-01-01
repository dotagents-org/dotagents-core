// Claude Code's sessions, for the sessions list and the delete: one transcript each, in
// <config folder>/projects/<project>/<id>.jsonl, and the files Claude Code keeps beside it. Every
// side's ~/.claude is read, this one's and the other's (core/machine/peer.ts): the accounts of a side
// share their conversations there. What depends on the other side
// (translating its paths, asking what it runs) comes in through the options, as in codex-sessions.ts.
//
// Running means: on this side, its sessions/<pid>.json names it while the process lives; on the
// other side, whose processes can't be probed from here, the caller's adapter asks that side's
// dotagents. Only when that side can't say does a transcript written in the last RECENT_MS count as
// running: a session just closed can be resumed at once.

import fs from "node:fs";
import path from "node:path";
import { promptText } from "../../skills/archive/scripts/archive-session.ts";
import { type ProcessProbe, type StartProbe, defaultConfigDir, processStart, runningProcess } from "../claude-code.ts";
import { type Peer, claudeProfiles, loadMachine } from "../machine/machine-state.ts";
import { report } from "../output/output.ts";
import { state } from "../state.ts";
import { HEAD_BYTES, clip, inside, parseLine } from "./jsonl.ts";
import { type PeerRunning } from "./session-peer.ts";
import { RECENT_MS, type Session, writtenRecently } from "./session.ts";
import type { SessionSource } from "./session-source.ts";

// A config folder and the side it belongs to. peer: set for the other side's, whose paths have to
// be translated to be reached from here.
export type ConfigDir = { side: string; dir: string; peer?: Peer };

// This side's config folder and, when the other side has one, its folder.
export function claudeDirs(side: (peer?: Peer) => string): ConfigDir[] {
  const peer = loadMachine().peer;
  const dirs: ConfigDir[] = [{ side: side(peer), dir: defaultConfigDir() }];
  if (peer) {
    const dir = path.join(peer.home, ".claude");
    if (fs.existsSync(dir)) dirs.push({ side: peer.name, dir, peer });
  }
  return dirs;
}

// This side's account folders share their conversations with ~/.claude, but each says what runs in it.
const runningDirs = () => [...new Set([defaultConfigDir(), ...claudeProfiles().map((p) => p.configDir)])];

// The sessions this side's Claude Code processes are running: session id -> process id.
export const runningPids = (configDirs: string[] = runningDirs(), running: ProcessProbe = runningProcess) => new Map(configDirs.flatMap((dir) => [...pidsIn(dir, running)]));

function pidsIn(configDir: string, running: ProcessProbe) {
  const ids = new Map<string, number>();
  let names: string[];
  try {
    names = fs.readdirSync(path.join(configDir, "sessions")).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return ids;
  }
  for (const name of names) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(configDir, "sessions", name), "utf8"));
      if (typeof s?.sessionId === "string" && typeof s.pid === "number" && running(s.pid, typeof s.procStart === "string" ? s.procStart : undefined)) ids.set(s.sessionId, s.pid);
    } catch {
      // Being rewritten: skipped.
    }
  }
  return ids;
}

// The sessions this side's Claude Code processes are running, by id.
export const runningIds = (configDirs?: string[], running?: ProcessProbe) => new Set(runningPids(configDirs, running).keys());

// What the list needs from a transcript, without the full parse: only the lines that carry it are
// read as JSON, so hundreds of long sessions list quickly.
const NL = 0x0a;

// Every line of buf holding marker, parsed. A byte search: the transcript is never decoded whole.
function linesWith(buf: Buffer, marker: string) {
  const needle = Buffer.from(marker);
  const found: Record<string, any>[] = [];
  for (let from = 0, at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, from)) {
    const start = buf.lastIndexOf(NL, at) + 1;
    const end = buf.indexOf(NL, at);
    const obj = parseLine(buf.subarray(start, end < 0 ? buf.length : end).toString("utf8"));
    if (obj) found.push(obj);
    if (end < 0) break;
    from = end + 1;
  }
  return found;
}

function summary(file: string) {
  const buf = fs.readFileSync(file);
  let cwd: string | null = null;
  let started: string | null = null;
  let prompt: string | null = null;
  // The working directory, the start and the first prompt are near the top.
  for (const line of buf.subarray(0, HEAD_BYTES).toString("utf8").split("\n")) {
    if (cwd && started && prompt) break;
    const obj = parseLine(line);
    if (!obj) continue;
    if (!cwd && typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
    if (!started && typeof obj.timestamp === "string") started = obj.timestamp;
    if (!prompt && obj.type === "user" && !obj.isMeta && !obj.isSidechain && !("toolUseResult" in obj)) {
      const content = obj.message?.content;
      const isToolResult = Array.isArray(content) && content.some((b: any) => b?.type === "tool_result");
      prompt = (isToolResult ? "" : promptText(content)) || null;
    }
  }
  // The name given with /rename wins over the generated titles, which keep coming after it.
  const named = linesWith(buf, '"type":"custom-title"').map((o) => o.customTitle).filter((t) => typeof t === "string" && t);
  const titles = linesWith(buf, '"type":"ai-title"').map((o) => o.aiTitle).filter((t) => typeof t === "string" && t);
  const accounts: string[] = [];
  for (const o of linesWith(buf, '"type":"session-owner"')) if (typeof o.accountUuid === "string" && !accounts.includes(o.accountUuid)) accounts.push(o.accountUuid);
  // The last activity: the last timestamp, searched from the end.
  const key = Buffer.from('"timestamp":"');
  const tail = buf.lastIndexOf(key);
  const ended = tail >= 0 ? buf.subarray(tail + key.length, buf.indexOf(0x22, tail + key.length)).toString("utf8") : null;
  return { cwd, started, ended, accounts, title: clip(named.at(-1) ?? titles.at(-1) ?? prompt ?? "(no messages)", 80) };
}

// The name of the folder Claude Code keeps a project's transcripts in: its path, with everything
// but letters and digits written as "-".
export const projectSlug = (dir: string) => path.resolve(dir).replace(/[^A-Za-z0-9]/g, "-");

export type ClaudeScanOptions = { under?: string; id?: string; now: number; running: ProcessProbe; peerRunning?: PeerRunning; fromPeer: (p: string, peer: Peer) => string | null };

// Every Claude Code session of the config folders, in no particular order.
export function listClaudeSessions(dirs: ConfigDir[], options: ClaudeScanOptions): Session[] {
  return dirs.flatMap((cd) => listConfigDir(cd, options));
}

function listConfigDir(cd: ConfigDir, options: ClaudeScanOptions): Session[] {
  const liveness = livenessOf(cd, options);
  const projects = path.join(cd.dir, "projects");
  const sessions: Session[] = [];
  const wanted = options.id && `${options.id}.jsonl`.toLowerCase();
  for (const slug of readNames(projects)) {
    for (const name of readNames(path.join(projects, slug)).filter((n) => (wanted ? n.toLowerCase() === wanted : n.endsWith(".jsonl")))) {
      const session = readSession(cd, path.join(projects, slug, name), slug, liveness, options);
      if (session) sessions.push(session);
    }
  }
  return sessions;
}

// The names in a folder; none when it can't be read (no projects yet, or one removed meanwhile).
function readNames(dir: string) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

// What is running in a config folder: this side's processes are read at once; the other side is
// asked once, and only when it has a session to ask about. known() is null when it can't say.
function livenessOf(cd: ConfigDir, { running, peerRunning: askPeer }: ClaudeScanOptions) {
  const pids = cd.peer ? null : runningPids(cd.dir === defaultConfigDir() ? runningDirs() : [cd.dir], running);
  const live = pids && new Set(pids.keys());
  let asked = false;
  let peerLive: Set<string> | null = null;
  const known = () => {
    if (live) return live;
    if (!asked && cd.peer && askPeer) peerLive = askPeer(cd.peer);
    asked = true;
    return peerLive;
  };
  return { pids, known };
}

function readSession(cd: ConfigDir, file: string, slug: string, { pids, known }: ReturnType<typeof livenessOf>, { under, now, fromPeer }: ClaudeScanOptions): Session | null {
  let st: fs.Stats;
  let info: ReturnType<typeof summary>;
  try {
    st = fs.statSync(file);
    info = summary(file);
  } catch {
    return null;
  }
  let localCwd = info.cwd && cd.peer ? fromPeer(info.cwd, cd.peer) : info.cwd;
  // A transcript with no record of its folder (Claude Code leaves a title-only stub when a
  // session opens and closes with no message) still sits in its project's folder, whose
  // name is that folder's path.
  if (under && !info.cwd && slug === projectSlug(under)) localCwd = under;
  if (under && !(localCwd && inside(localCwd, under))) return null;
  const id = path.basename(file, ".jsonl");
  const live = known();
  return {
    id,
    agent: "claude",
    side: cd.side,
    configDir: cd.dir,
    file,
    cwd: info.cwd,
    localCwd,
    title: info.title,
    started: info.started,
    ended: info.ended,
    bytes: st.size,
    mtime: st.mtimeMs,
    accounts: info.accounts,
    running: live ? live.has(id) : writtenRecently({ mtime: st.mtimeMs }, now),
    pid: pids?.get(id) ?? null,
    checked: live !== null,
  };
}

// What Claude Code keeps for a session: the transcript, its folder (subagents, tool results), its
// file history and its shell environment.
export const sessionFiles = (s: Pick<Session, "id" | "file" | "configDir">) => [
  s.file,
  path.join(path.dirname(s.file), s.id),
  path.join(s.configDir, "file-history", s.id),
  path.join(s.configDir, "session-env", s.id),
];

// Ends a Claude Code process: asks it to stop, waits up to 5 seconds for it to go (it writes its
// transcript as it closes), then kills it. "gone" when the session's process had already ended, its id
// perhaps another program's by now; "unsure" when that can't be told, and then nothing is ended.
export type ProcessStopper = (pid: number, sessionId: string) => "stopped" | "gone" | "unsure";
export const stopProcess = (pid: number, sessionId: string, dirs = runningDirs(), startOf: StartProbe = processStart): ReturnType<ProcessStopper> => {
  const records = dirs.map((dir) => path.join(dir, "sessions", `${pid}.json`)).filter((file) => fs.existsSync(file)).map(readRecord);
  const record = records.find((r) => r?.sessionId === sessionId);
  if (!record) return records.includes(null) ? "unsure" : "gone";
  const procStart = typeof record.procStart === "string" ? record.procStart : undefined;
  const alive = () => runningProcess(pid, procStart);
  if (!alive()) return "gone";
  // Only Linux checks procStart: elsewhere, a process that started after the session did isn't its own
  if (process.platform !== "linux" || !procStart) {
    const at = startOf(pid);
    if (at === null || typeof record.startedAt !== "number") return "unsure";
    if (at > record.startedAt) return "gone";
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return alive() ? "unsure" : "gone";
  }
  const tick = new Int32Array(new SharedArrayBuffer(4));
  for (let waited = 0; waited < 5_000 && alive(); waited += 100) Atomics.wait(tick, 0, 0, 100);
  if (alive()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone meanwhile.
    }
  }
  return "stopped";
};

// What a sessions/<pid>.json says of its process; null while it is being rewritten.
function readRecord(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// Deletes a Claude Code session's files, and its project folder when nothing else is left in it.
// A running session, or one written in the last RECENT_MS, is refused unless evenRunning: then its
// Claude Code process on this side is ended first, or the session would write its transcript again.
// One on the other side has only its files deleted. Honors --dry-run; files already gone are left alone, so it can run again.
export function deleteClaudeSession(s: Session, evenRunning: boolean, stop: ProcessStopper) {
  if ((s.running || writtenRecently(s)) && !evenRunning) {
    report("skipped", s.file, s.running ? "still running; close it first" : "written in the last 10 minutes; it may still be open");
    return false;
  }
  if (s.running && s.pid !== null) {
    if (state.dryRun) report("would update", s.file, `would end its Claude Code (process ${s.pid})`);
    else {
      const ended = stop(s.pid, s.id);
      if (ended === "unsure") {
        report("skipped", s.file, `can't tell whether process ${s.pid} is still its Claude Code; close it first`);
        return false;
      }
      if (ended === "stopped") report("updated", s.file, `ended its Claude Code (process ${s.pid})`);
    }
  }
  for (const target of sessionFiles(s)) {
    if (!fs.existsSync(target)) continue;
    report(state.dryRun ? "would update" : "updated", target, "removed");
    if (!state.dryRun) fs.rmSync(target, { recursive: true, force: true });
  }
  const project = path.dirname(s.file);
  if (!state.dryRun && fs.existsSync(project) && !fs.readdirSync(project).length) {
    fs.rmdirSync(project);
    report("updated", project, "removed, now empty");
  }
  return true;
}

// dirs is asked only when the sessions are listed, so a list that skips this agent reads nothing of it.
export type ClaudeSourceConfig = { dirs: () => ConfigDir[]; running: ProcessProbe; peerRunning?: PeerRunning; fromPeer: ClaudeScanOptions["fromPeer"]; stop?: ProcessStopper };

export const claudeSource = ({ dirs, running, peerRunning, fromPeer, stop = stopProcess }: ClaudeSourceConfig): SessionSource => ({
  agent: "claude",
  name: "Claude Code",
  list: ({ under, id, now }) => listClaudeSessions(dirs(), { under, id, now, running, peerRunning, fromPeer }),
  delete: (s, evenRunning) => deleteClaudeSession(s, evenRunning, stop),
  // Its processes are asked of, here and (when its dotagents answers) on the other side, and a
  // session that can't be asked about falls back on the time. One just written is asked about too
  unsure: (s) => writtenRecently(s),
  confirmable: () => true,
  // Its process is closed first on this side; the other side's can't be reached from here
  consequence(askable) {
    if (!askable.length) return "";
    const here = askable.filter((s) => s.pid !== null).length;
    if (here === askable.length) return "Claude Code is closed first";
    return here ? "Claude Code is closed first on this side, and on the other only its files go" : "Claude Code on the other side can't be closed from here: only its files go, close it there";
  },
  uncheckedNotice: (side) => ({
    message: `couldn't ask ${side} which sessions run there`,
    hint: `a session idle there for over ${RECENT_MS / 60_000} minutes counts as stopped; close it there first, and update dotagents there with: dotagents update`,
  }),
});
