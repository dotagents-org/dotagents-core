// An agent as a session of the sidebar (ADR 0009): its turns run in the agent's own screen, in a terminal
// of dotagents host, next to the session that asked for it. The person sees it work, and can type and
// answer its permissions there. The turn's process (turn.ts) opens it or types the message, then waits for
// the agent itself to say that the turn is over.

import fs from "node:fs";
import path from "node:path";
import { isWindows } from "../common.ts";
import { type Channel, type Child, type Message, PROTOCOL, connect, endpointFile } from "../host/host.ts";
import { stateDir } from "../machine/machine-state.ts";
import { startedRollout } from "../sessions/codex-sessions.ts";
import type { Agent } from "./agents.ts";
import type { AgentId, Outcome } from "./clis.ts";

const HELLO_MS = 3000;
const POLL_MS = 250;
const PASTE_MS = 500; // for the agent to take a pasted message before Enter sends it
// The first task goes on the command line, which holds this much; a longer one runs with no terminal
const MAX_TASK = isWindows ? 1 << 13 : 1 << 16;

const sessionId = (agent: Agent) => `agent-${agent.id}`;

type Turn = { agent: Agent; dir: string; first: boolean; conversation: string; task: string };
// How each agent is opened in a terminal, and how it says a turn is over.
type Screened = {
  picksId?: boolean; // the agent chooses a new conversation's id itself, and says it later
  args(turn: Turn, resume: boolean): string[];
  // Called before the task is given. busy: a turn goes on already, the person's own ("unless quiet": or was
  // interrupted with no record of it, and then its screen is still); outcome: how the
  // turn given from now on ended, once it has. idle: for how long its title has said it stopped, in ms.
  watch(turn: Turn, idle: () => number): { busy: boolean | "unless quiet"; outcome: () => Outcome };
};

const INTERRUPTED: Outcome = { error: "the person interrupted it" };

// The records a file of JSON lines gets, each once: whole lines only, so one being written waits.
function follow(file: () => string | undefined) {
  let from = 0;
  return () => {
    const records: any[] = [];
    let fd: number;
    try {
      fd = fs.openSync(file() ?? "", "r");
    } catch {
      return records; // not there yet
    }
    try {
      const data = Buffer.alloc(Math.max(0, fs.fstatSync(fd).size - from));
      const read = data.subarray(0, fs.readSync(fd, data, 0, data.length, from));
      const end = read.lastIndexOf(10) + 1;
      from += end;
      for (const line of read.subarray(0, end).toString("utf8").split("\n")) {
        try {
          if (line) records.push(JSON.parse(line));
        } catch {
          // not a record
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return records;
  };
}

// Claude Code adds the hooks of --settings to the user's. They write down when a prompt starts and how it
// stops, one line each; an interruption runs no hook, and is only in the transcript. On Windows the hook
// runs in PowerShell.
const EVENTS_VARIABLE = "DOTAGENTS_EVENTS_FILE";
const EVENT_HOOK = isWindows
  ? {
      type: "command",
      shell: "powershell",
      command: `[Console]::InputEncoding = [Text.Encoding]::UTF8; [IO.File]::AppendAllText($env:${EVENTS_VARIABLE}, ([Console]::In.ReadToEnd() -replace '[\\r\\n]+', ' ') + [char]10); exit 0`,
    }
  : { type: "command", command: `{ cat; echo; } >> "$${EVENTS_VARIABLE}"; exit 0` };
const eventsFile = (dir: string) => path.join(dir, "events.jsonl");
// It goes on by itself when the subagents it left in the background finish, and stops again
const waitsForItsOwn = (stop: any) => (stop.background_tasks ?? []).some((t: any) => ["subagent", "workflow"].includes(t.type) && t.status === "running");
const interruption = (record: any) => record.type === "user" && /^\[Request interrupted by user/.test(record.message?.content?.[0]?.text ?? "");

// Interrupted before it says anything, Claude Code puts the prompt back in its box and records nothing: only
// the terminal's title tells, a spinner while it works and ✳ once it stops. Any other end is on record by then.
const IDLE_MS = 1500;
const QUIET_MS = 2000; // its spinner draws several times a second
function titleWatch() {
  let [worked, since] = [false, 0];
  return {
    read(data: string) {
      for (const [, title] of data.matchAll(/\x1b\]0;([^\x07\x1b]*)/g)) {
        if (!title.startsWith("✳")) [worked, since] = [worked || /^[^\w\s]/.test(title), 0];
        else if (worked) since ||= Date.now();
      }
    },
    idle: () => (since ? Date.now() - since : 0),
  };
}

// Codex's rollout is found by this line at the end of the first task: two agents may get the same one.
const signature = (agent: Agent) => `[dotagents agent ${agent.id}]`;

const SCREENED: Record<AgentId, Screened> = {
  claude: {
    args({ agent, dir, conversation, task }, resume) {
      const settings = path.join(dir, "settings.json");
      const hook = [{ hooks: [EVENT_HOOK] }];
      fs.writeFileSync(settings, JSON.stringify({ hooks: { UserPromptSubmit: hook, Stop: hook, StopFailure: hook } }));
      // In plan mode it would end by asking the person to approve the plan, and not answer
      const readOnly = agent.readOnly ? ["--permission-mode", "plan", "--disallowedTools", "ExitPlanMode"] : [];
      return ["--settings", settings, ...readOnly, resume ? "--resume" : "--session-id", conversation, "--", task];
    },
    watch({ dir }, idle) {
      const events = follow(() => eventsFile(dir));
      let transcript: string | undefined;
      let said = follow(() => transcript);
      let [busy, answering, interrupted] = [false, false, false]; // answering: it said something to the prompt
      let ended: Outcome | undefined;
      // The first look is at what came before, where the last prompt counts; from then on, the first end does,
      // since the person may have asked something else right after it
      const look = (from?: number) => {
        if (ended) return ended;
        for (const event of events()) {
          // /clear and /resume take the session to another conversation
          if (event.transcript_path !== transcript) {
            const file = (transcript = event.transcript_path);
            said = follow(() => file);
          }
          if (event.hook_event_name === "UserPromptSubmit") {
            busy = true;
            if (!from) [answering, interrupted] = [false, false];
          } else if (!waitsForItsOwn(event)) {
            busy = false;
            const text = typeof event.last_assistant_message === "string" ? event.last_assistant_message : "";
            if (from) return (ended = event.hook_event_name === "StopFailure" ? { error: text || String(event.error_details || event.error || "the turn failed") } : { answer: text });
          }
        }
        for (const record of said()) {
          if (from && Date.parse(record.timestamp) < from) continue;
          if (interruption(record)) interrupted = true;
          else if (record.type === "assistant") answering = true;
          else if (!from && record.type === "user" && record.promptId && record.message?.content?.[0]?.type !== "tool_result") [answering, interrupted] = [false, false];
        }
        if (from && busy && (interrupted || (!answering && idle() > IDLE_MS))) ended = INTERRUPTED;
        return ended;
      };
      look();
      const before = busy && !interrupted && (answering || "unless quiet");
      const from = Date.now();
      [busy, answering, interrupted] = [false, false, false];
      return { busy: before, outcome: () => look(from) ?? {} };
    },
  },
  codex: {
    picksId: true,
    args: ({ agent, conversation, task }, resume) => [
      ...(resume ? ["resume"] : []),
      ...(agent.readOnly ? ["-c", "sandbox_mode=read-only", "-c", "approval_policy=never"] : []),
      ...(resume ? [conversation, "--", task] : ["--", `${task}\n\n${signature(agent)}`]),
    ],
    watch({ agent, first, conversation }) {
      const since = Date.now();
      let rollout = first ? undefined : startedRollout({ id: conversation });
      const events = follow(() => rollout?.file);
      let busy = false;
      let ended: Outcome | undefined;
      // As in Claude Code's: the last state before the task, the first end after it
      const look = (given: boolean) => {
        rollout ??= startedRollout(first ? { prompt: signature(agent), since } : { id: conversation });
        for (const { type, payload } of ended ? [] : events()) {
          if (type !== "event_msg") continue;
          if (payload?.type === "task_started") busy = true;
          else if (payload?.type === "turn_aborted" || payload?.type === "task_complete") {
            busy = false;
            if (!given) continue;
            const answer = payload.last_agent_message;
            ended = payload.type === "turn_aborted" ? INTERRUPTED : answer ? { answer } : { error: "the turn ended without an answer" };
            break;
          }
        }
        return { ...ended, ...(rollout ? { conversation: rollout.id } : {}) };
      };
      look(false);
      return { busy, outcome: () => look(true) };
    },
  },
};

// The host the agent's sidebar uses, greeted: undefined when none answers, or it knows no children.
async function reach({ owner }: { owner: string }, onMessage: (msg: Message) => void, onLost: () => void): Promise<Channel | undefined> {
  let socket: unknown;
  try {
    socket = JSON.parse(fs.readFileSync(endpointFile(stateDir()), "utf8")).socket;
  } catch {
    return undefined;
  }
  if (typeof socket !== "string") return undefined;
  let greeted: (msg?: Message) => void = () => {};
  const answer = new Promise<Message | undefined>((resolve) => (greeted = resolve));
  const timer = setTimeout(greeted, HELLO_MS);
  try {
    const link = await connect(socket, (msg) => (msg.type === "hello" || msg.type === "refused" ? greeted(msg) : onMessage(msg)), () => (greeted(), onLost()));
    link.send({ type: "hello", protocol: PROTOCOL, owner, watch: true });
    const hello = await answer;
    if (hello?.type === "hello" && hello.capabilities?.includes("children")) return link;
    link.destroy();
  } catch {
    // a file left by a host that is gone
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}

// The command's own file: a .exe on Windows, where a .cmd would read the task again as a command line.
function onPath(command: string) {
  const name = isWindows ? `${command}.exe` : command;
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH");
  return (key ? process.env[key]! : "")
    .split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir))
    .map((dir) => path.join(dir, name))
    .find((file) => {
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// One turn on the agent's screen. Undefined when it can't have one (no host, or the session that asked is
// closed): it then runs with no terminal, in the same conversation. told: the conversation, once known.
export async function hostedTurn(turn: Turn, told: (conversation: string) => void): Promise<Outcome | undefined> {
  const { agent, first, task } = turn;
  if (!agent.host) return undefined;
  const id = sessionId(agent);
  let ended: string | undefined; // why the session is gone, when it is
  const title = titleWatch();
  let drawn = false;
  let snapshot: (sessions: Record<string, any>) => void = () => {};
  const link = await reach(
    agent.host,
    (msg) => {
      if (msg.type === "snapshot") snapshot(msg.sessions);
      if (msg.id !== id) return;
      if (msg.type === "output") {
        drawn = true;
        title.read(msg.data);
      }
      else if (msg.type === "closed") ended = "its session was closed";
      else if (msg.type === "child" && !msg.child) ended = "the person restarted its session";
      else if (msg.type === "exit") ended = `${agent.agent} exited with ${msg.exitCode}`;
    },
    () => {
      ended = "dotagents host stopped";
      snapshot({});
    },
  );
  if (!link) return undefined;
  const tell = (child: Partial<Child>) => link.send({ type: "tell", id, child });
  try {
    const sessions = await new Promise<Record<string, any>>((resolve) => {
      snapshot = resolve;
      link.send({ type: "snapshot", scrollback: 0 });
    });
    const there = sessions[id];
    if (there?.running && !there.child) return { error: "the person took over its session: read it there" };
    const screened = SCREENED[agent.agent];
    let outcome: () => Outcome;
    if (there?.running) {
      const watched = screened.watch(turn, title.idle);
      // Typed now, it could answer a question on the screen, and the end of their turn would pass for this one's
      drawn = false;
      if (watched.busy === "unless quiet") await sleep(QUIET_MS);
      if (watched.busy === true || drawn) return { error: "it is busy with what the person asked it: send the message again once it is done" };
      outcome = watched.outcome;
      tell({ state: "working" });
      // As a paste, so its lines are not sent one by one; nothing in it may end the paste
      link.send({ type: "input", id, data: `\x1b[200~${task.replace(/\x1b/g, "").replace(/\r?\n/g, "\r")}\x1b[201~` });
      await sleep(PASTE_MS);
      link.send({ type: "input", id, data: "\r" });
    } else {
      const file = onPath(agent.agent);
      if (!file || !sessions[agent.host.parent] || Buffer.byteLength(task) > MAX_TASK) return undefined;
      outcome = screened.watch(turn, title.idle).outcome;
      const child: Child = { parent: agent.host.parent, agent: agent.agent, state: "working", cwd: agent.cwd, ...(first && screened.picksId ? {} : { conversation: turn.conversation }) };
      const env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "vscode", [EVENTS_VARIABLE]: eventsFile(turn.dir) };
      link.send({ type: "create", id, child, file, args: screened.args(turn, !first), cwd: agent.cwd, env, cols: 80, rows: 24, scrollback: 1000 });
    }
    for (let conversation = turn.conversation; ; await sleep(POLL_MS)) {
      const gone = ended; // before the last look, so an answer given on the way out counts
      const now = outcome();
      if (now.conversation && now.conversation !== conversation) {
        conversation = now.conversation;
        told(conversation);
        tell({ conversation });
      }
      if (now.answer === undefined && !now.error && !gone) continue;
      tell({ state: now.answer === undefined ? "error" : "done" });
      return now.answer !== undefined || now.error ? now : { error: gone };
    }
  } finally {
    link.close();
  }
}

// Closes the agent's session. False when it has none.
export async function closeHosted(agent: Agent) {
  if (!agent.host) return false;
  const id = sessionId(agent);
  let answer: (there: boolean) => void = () => {};
  const link = await reach(agent.host, (msg) => (msg.type === "snapshot" ? answer(Boolean(msg.sessions[id]?.child)) : msg.type === "stopped" && answer(true)), () => answer(false));
  if (!link) return false;
  const asked = (msg: object) =>
    new Promise<boolean>((resolve) => {
      answer = resolve;
      link.send(msg);
    });
  try {
    if (!(await asked({ type: "snapshot", scrollback: 0 }))) return false;
    return await Promise.race([asked({ type: "kill", id }), sleep(HELLO_MS).then(() => true)]);
  } finally {
    link.destroy();
  }
}
