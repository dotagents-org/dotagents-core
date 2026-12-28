// Agents one agent (or a person) starts to do a task: each is a conversation of Claude Code or Codex
// that advances one turn at a time. A turn runs in a process of its own (turn.ts), so it goes on after
// the command that asked for it ends. Asked for in a session of the sidebar, the agent is a session too,
// in the host's terminals (hosted.ts); anywhere else it has no terminal.
//
// Everything is in files, in <state>/agents/<id>/: agent.json, the conversation's id, and for each
// turn its task, the process running it, its answer and how it ended.

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runningProcess } from "../claude-code.ts";
import { isWindows } from "../common.ts";
import { withEnv } from "../accounts/folders.ts";
import { loadCurrent, stateDir } from "../machine/machine-state.ts";
import { type AgentId, CLIS } from "./clis.ts";
import { closeHosted } from "./hosted.ts";

export type Agent = { id: string; agent: AgentId; cwd: string; readOnly: boolean; createdAt: string; host?: { owner: string; parent: string } };
export type End = { state: "done" | "error" | "stopped"; detail?: string; endedAt: string };
export type Status = Agent & { turn: number; state: "working" | End["state"]; detail?: string };
type Run = { pid: number; procStart?: string; startedAt: string };

// Set for the agents started here, which may not start others: they do the work or hand it back.
export const AGENT_VARIABLE = "DOTAGENTS_AGENT";

// What a Claude Code or Codex session tells its children about itself: an agent started from inside
// one is a session of its own.
const SESSION_VARIABLES = /^(DOTAGENTS_(HOST_OWNER|HOST_SESSION|SESSION_FILE)|CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_(CHILD_.*|ENTRYPOINT|EXECPATH|MESSAGING_.*|SESSION_.*|STARTER_.*)|CODEX_THREAD_ID)$/;

const STARTING_MS = 10_000; // a turn asked for this recently may not have its process written down yet
const KILL_MS = 3_000; // how long a stopped agent has to end by itself

const root = () => path.join(stateDir(), "agents");
export const agentDir = (id: string) => path.join(root(), id);
export const conversationFile = (dir: string) => path.join(dir, "conversation");
export const turnFile = (dir: string, turn: number, kind: "task.md" | "run.json" | "answer.md" | "end.json") => path.join(dir, `turn-${turn}.${kind}`);

function read<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined; // not there yet, or being written
  }
}

export function findAgent(id: string): Agent {
  const agent = /^[0-9a-f]{8}$/.test(id) ? read<Agent>(path.join(agentDir(id), "agent.json")) : undefined;
  if (!agent) throw new Error(`No agent ${id}. See: dotagents agent list --all`);
  return agent;
}

const lastTurn = (dir: string) => Math.max(0, ...fs.readdirSync(dir).map((name) => Number(/^turn-(\d+)\.task\.md$/.exec(name)?.[1] ?? 0)));

// The turn's end, written once: whoever comes second (the turn itself, or a stop) changes nothing.
export function endTurn(dir: string, turn: number, end: Omit<End, "endedAt">) {
  const file = turnFile(dir, turn, "end.json");
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ ...end, endedAt: new Date().toISOString() }));
  try {
    fs.linkSync(temp, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return false;
  } finally {
    fs.rmSync(temp);
  }
}

// Only the process we started: after a restart of the machine its pid may be somebody else's.
const alive = (run: Run) => Date.parse(run.startedAt) > Date.now() - os.uptime() * 1000 && runningProcess(run.pid, run.procStart);

export function statusOf(agent: Agent): Status {
  const dir = agentDir(agent.id);
  const turn = lastTurn(dir);
  const ended = () => read<End>(turnFile(dir, turn, "end.json"));
  const as = (end: Pick<Status, "state" | "detail">): Status => ({ ...agent, turn, state: end.state, ...(end.detail ? { detail: end.detail } : {}) });
  const end = ended();
  if (end) return as(end);
  const run = read<Run>(turnFile(dir, turn, "run.json"));
  const asked = fs.statSync(turnFile(dir, turn, "task.md"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (run ? alive(run) : Date.now() - asked < STARTING_MS) return as({ state: "working" });
  // It may have ended between the two reads
  return as(ended() ?? { state: "error", detail: "its process ended without an answer" });
}

export function listAgents(): Status[] {
  if (!fs.existsSync(root())) return [];
  return fs
    .readdirSync(root())
    .flatMap((id) => read<Agent>(path.join(root(), id, "agent.json")) ?? [])
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map(statusOf);
}

function runTurn(agent: Agent, turn: number, task: string) {
  const dir = agentDir(agent.id);
  try {
    fs.writeFileSync(turnFile(dir, turn, "task.md"), task, { flag: "wx", mode: 0o600 }); // two sends at once: one wins
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${agent.id} was just given another message`);
    throw err;
  }
  // In the account new sessions open in, not in the one of whoever asks
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SESSION_VARIABLES.test(name)));
  const env = withEnv(own, loadCurrent()[CLIS[agent.agent].provider]?.env ?? {});
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "turn.ts");
  const child = spawn(process.execPath, [script, dir, String(turn)], { cwd: agent.cwd, env: { ...env, [AGENT_VARIABLE]: agent.id }, detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", (err) => endTurn(dir, turn, { state: "error", detail: err.message }));
  if (child.pid) {
    const run: Run = { pid: child.pid, procStart: procStart(child.pid), startedAt: new Date().toISOString() };
    fs.writeFileSync(turnFile(dir, turn, "run.json"), JSON.stringify(run), { mode: 0o600 });
  }
  child.unref();
}

// Field 22 of /proc/<pid>/stat, which tells this process from a later one with the same pid.
function procStart(pid: number) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

export function startAgent({ agent, cwd, readOnly, task }: { agent: AgentId; cwd: string; readOnly: boolean; task: string }): Agent {
  // Which session of the sidebar asks, told by the sidebar in its environment
  const { DOTAGENTS_HOST_OWNER: owner, DOTAGENTS_HOST_SESSION: parent } = process.env;
  const created: Agent = { id: crypto.randomBytes(4).toString("hex"), agent, cwd, readOnly, createdAt: new Date().toISOString(), ...(owner && parent ? { host: { owner, parent } } : {}) };
  const dir = agentDir(created.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(conversationFile(dir), crypto.randomUUID()); // Codex replaces it with its own
  fs.writeFileSync(path.join(dir, "agent.json"), JSON.stringify(created, null, 2) + "\n", { mode: 0o600 });
  runTurn(created, 1, task);
  return created;
}

// The next turn of the same conversation, with all it already knows.
export function sendTo(agent: Agent, message: string) {
  const { state, turn } = statusOf(agent);
  if (state === "working") throw new Error(`${agent.id} is still working. Wait for it first: dotagents agent wait ${agent.id}`);
  runTurn(agent, turn + 1, message);
}

export const answerOf = ({ id, turn }: Status) => fs.readFileSync(turnFile(agentDir(id), turn, "answer.md"), "utf8");

// The status once the current turn ends, or null when the time is up and it goes on.
export async function waitFor(agent: Agent, timeoutMs = Infinity): Promise<Status | null> {
  for (const deadline = Date.now() + timeoutMs; ; ) {
    const status = statusOf(agent);
    if (status.state !== "working") return status;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// Ends the turn and every process under it, and closes its session in the sidebar, also one that is done.
// False when there was nothing to end.
export async function stopAgent(agent: Agent) {
  const ended = await stopTurn(agent);
  return (await closeHosted(agent)) || ended;
}

async function stopTurn(agent: Agent) {
  const { state, turn } = statusOf(agent);
  if (state !== "working") return false;
  const dir = agentDir(agent.id);
  const run = read<Run>(turnFile(dir, turn, "run.json"));
  if (!endTurn(dir, turn, { state: "stopped" })) return false;
  if (!run || !alive(run)) return true;
  if (isWindows) {
    spawnSync("taskkill", ["/PID", String(run.pid), "/T", "/F"], { windowsHide: true });
    return true;
  }
  // The turn leads a process group of its own, with the CLI and what the CLI started
  const signal = (name: NodeJS.Signals | 0) => {
    try {
      return process.kill(-run.pid, name);
    } catch {
      return false; // all gone
    }
  };
  signal("SIGTERM");
  for (const deadline = Date.now() + KILL_MS; signal(0); ) {
    if (Date.now() > deadline) {
      signal("SIGKILL");
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}
