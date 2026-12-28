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
  // Called before the task is given; the function it returns says how the turn ended, once it has.
  watch(turn: Turn): () => Outcome;
};

// Claude Code adds the hooks of --settings to the user's; Stop and StopFailure say how a turn ended. The
// file is written whole beside it, then put in place. On Windows the hook runs in PowerShell.
const STOP_VARIABLE = "DOTAGENTS_STOP_FILE";
const STOP_HOOK = isWindows
  ? {
      type: "command",
      shell: "powershell",
      command: `[Console]::InputEncoding = [Text.Encoding]::UTF8; $next = $env:${STOP_VARIABLE} + '~'; [IO.File]::WriteAllText($next, [Console]::In.ReadToEnd()); Move-Item -Force -LiteralPath $next -Destination $env:${STOP_VARIABLE}; exit 0`,
    }
  : { type: "command", command: `cat > "$${STOP_VARIABLE}~" && mv -f "$${STOP_VARIABLE}~" "$${STOP_VARIABLE}"; exit 0` };
const stopFile = (dir: string) => path.join(dir, "stop.json");

const SCREENED: Record<AgentId, Screened> = {
  claude: {
    args({ agent, dir, conversation, task }, resume) {
      const settings = path.join(dir, "settings.json");
      fs.writeFileSync(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [STOP_HOOK] }], StopFailure: [{ hooks: [STOP_HOOK] }] } }));
      // In plan mode it would end by asking the person to approve the plan, and not answer
      const readOnly = agent.readOnly ? ["--permission-mode", "plan", "--disallowedTools", "ExitPlanMode"] : [];
      return ["--settings", settings, ...readOnly, resume ? "--resume" : "--session-id", conversation, "--", task];
    },
    watch({ dir }) {
      fs.rmSync(stopFile(dir), { force: true });
      return () => {
        let told: any;
        try {
          told = JSON.parse(fs.readFileSync(stopFile(dir), "utf8"));
        } catch {
          return {}; // not over yet
        }
        // It goes on by itself when the subagents it left in the background finish, and stops again
        if ((told.background_tasks ?? []).some((t: any) => ["subagent", "workflow"].includes(t.type) && t.status === "running")) return {};
        const text = typeof told.last_assistant_message === "string" ? told.last_assistant_message : "";
        return told.hook_event_name === "StopFailure" ? { error: text || String(told.error_details || told.error || "the turn failed") } : { answer: text };
      };
    },
  },
  // Codex's rollout says when a turn is over. A new conversation's is found by its folder and task.
  codex: {
    picksId: true,
    args: ({ agent, conversation, task }, resume) => [...(resume ? ["resume"] : []), ...(agent.readOnly ? ["-c", "sandbox_mode=read-only", "-c", "approval_policy=never"] : []), ...(resume ? [conversation] : []), "--", task],
    watch({ agent, first, conversation, task }) {
      const since = Date.now();
      let rollout = first ? undefined : startedRollout({ id: conversation });
      const from = rollout ? fs.statSync(rollout.file).size : 0;
      return () => {
        rollout ??= startedRollout(first ? { cwd: agent.cwd, prompt: task.trim(), since } : { id: conversation });
        if (!rollout) return {};
        const outcome: Outcome = { conversation: rollout.id };
        for (const line of fs.readFileSync(rollout.file).subarray(from).toString("utf8").split("\n")) {
          if (!line.includes('"task_complete"')) continue;
          let event: any;
          try {
            event = JSON.parse(line);
          } catch {
            continue; // being written
          }
          if (event.type !== "event_msg" || event.payload?.type !== "task_complete") continue;
          const answer = event.payload.last_agent_message;
          return { ...outcome, ...(answer ? { answer } : { error: "the turn ended without an answer" }) };
        }
        return outcome;
      };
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
  let snapshot: (sessions: Record<string, any>) => void = () => {};
  const link = await reach(
    agent.host,
    (msg) => {
      if (msg.type === "snapshot") snapshot(msg.sessions);
      if (msg.id !== id) return;
      if (msg.type === "closed") ended = "its session was closed";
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
      outcome = screened.watch(turn);
      tell({ state: "working" });
      // As a paste, so its lines are not sent one by one; nothing in it may end the paste
      link.send({ type: "input", id, data: `\x1b[200~${task.replace(/\x1b/g, "").replace(/\r?\n/g, "\r")}\x1b[201~` });
      await sleep(PASTE_MS);
      link.send({ type: "input", id, data: "\r" });
    } else {
      const file = onPath(agent.agent);
      if (!file || !sessions[agent.host.parent] || Buffer.byteLength(task) > MAX_TASK) return undefined;
      outcome = screened.watch(turn);
      const child: Child = { parent: agent.host.parent, agent: agent.agent, state: "working", ...(first && screened.picksId ? {} : { conversation: turn.conversation }) };
      const env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "vscode", [STOP_VARIABLE]: stopFile(turn.dir) };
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
