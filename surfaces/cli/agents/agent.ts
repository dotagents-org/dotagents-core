// `agent`: one agent hands a task to another, Claude Code or Codex, and reads its answer.

import fs from "node:fs";
import path from "node:path";
import { AGENT_VARIABLE, answerOf, findAgent, listAgents, sendTo, startAgent, statusOf, stopAgent, waitFor } from "../../../core/agents/agents.ts";
import { CLIS, isAgent } from "../../../core/agents/clis.ts";
import { UsageError } from "../../../core/common.ts";
import { displayPath } from "../../../core/output/output.ts";
import { state } from "../../../core/state.ts";
import { type Command, type Context, expandHome } from "../shared.ts";

const TIMED_OUT = 124; // as timeout(1)

// The text on the command line, or --file's (- is stdin).
function textArg({ args, positional }: Context, usage: string) {
  const inline = positional.slice(1).join(" ");
  if (Boolean(inline) === Boolean(args.file)) throw new UsageError(`Usage: dotagents ${usage}`);
  const text = args.file ? fs.readFileSync(args.file === "-" ? 0 : expandHome(args.file), "utf8") : inline;
  if (!text.trim()) throw new UsageError("The text is empty");
  return text;
}

function idArg({ positional }: Context, usage: string) {
  if (!positional[0]) throw new UsageError(`Usage: dotagents ${usage}`);
  return findAgent(positional[0]);
}

function refuseFromAgent() {
  if (process.env[AGENT_VARIABLE]) throw new Error("An agent started by dotagents can't direct others: do the work yourself, or hand it back in your answer");
}

const START = "agent start <claude|codex> <task> | --file <path>";
export const agentStart: Command = {
  name: "agent start",
  usage: "<claude|codex> <task>",
  summary: "give a task to another agent, in this folder, and print its id",
  more: ["it runs in the background, with no terminal and your own settings;", "--file reads the task from a file (- is stdin);", "--read-only lets it read and answer, not change files"],
  group: "Agents",
  run(ctx) {
    refuseFromAgent();
    const agent = ctx.positional[0] ?? "";
    if (!isAgent(agent)) throw new UsageError(`Usage: dotagents ${START}   (agents: ${Object.keys(CLIS).join(", ")})`);
    const task = textArg(ctx, START);
    if (state.dryRun) return console.log(`Would start ${agent} in ${displayPath(process.cwd())}.`);
    console.log(startAgent({ agent, cwd: process.cwd(), readOnly: Boolean(ctx.args["read-only"]), task }).id);
  },
};

export const agentWait: Command = {
  name: "agent wait",
  usage: "<id>",
  summary: "wait for the agent to finish, and print its answer",
  more: ["again prints the same answer; --timeout <seconds> gives up, exit 124,", "and the agent goes on"],
  group: "Agents",
  async run(ctx) {
    const agent = idArg(ctx, "agent wait <id> [--timeout <seconds>]");
    const seconds = ctx.args.timeout === undefined ? Infinity : Number(ctx.args.timeout);
    if (!(seconds >= 0)) throw new UsageError(`--timeout takes seconds, not ${ctx.args.timeout}`);
    const status = await waitFor(agent, seconds * 1000);
    if (!status) {
      console.error(`${agent.id} is still working`);
      process.exitCode = TIMED_OUT;
    } else if (status.state === "done") console.log(answerOf(status));
    else throw new Error(`${agent.id} ${status.state === "stopped" ? "was stopped" : `failed: ${status.detail}`}`);
  },
};

const SEND = "agent send <id> <message> | --file <path>";
export const agentSend: Command = {
  name: "agent send",
  usage: "<id> <message>",
  summary: "give a finished agent its next message, in the same conversation",
  more: ["--file as in agent start; then agent wait for the answer"],
  group: "Agents",
  run(ctx) {
    refuseFromAgent();
    const agent = idArg(ctx, SEND);
    const message = textArg(ctx, SEND);
    if (state.dryRun) return console.log(`Would send the message to ${agent.id}.`);
    sendTo(agent, message);
  },
};

export const agentStop: Command = {
  name: "agent stop",
  usage: "<id>",
  summary: "stop a working agent",
  group: "Agents",
  async run(ctx) {
    refuseFromAgent();
    const agent = idArg(ctx, "agent stop <id>");
    if (state.dryRun) return console.log(statusOf(agent).state === "working" ? `Would stop ${agent.id}.` : `${agent.id} is not working.`);
    console.log((await stopAgent(agent)) ? `Stopped ${agent.id}.` : `${agent.id} is not working.`);
  },
};

export const agentList: Command = {
  name: "agent list",
  usage: "",
  summary: "list the agents started in this folder and how each one is",
  more: ["--all every folder's; --json for scripts"],
  group: "Agents",
  run({ args }) {
    const here = process.cwd();
    const agents = listAgents().filter((a) => args.all || a.cwd === here || a.cwd.startsWith(here + path.sep));
    if (args.json) return console.log(JSON.stringify({ version: 1, agents }, null, 2));
    if (!agents.length) return console.log("No agents started here.");
    for (const a of agents) console.log([a.id, a.agent.padEnd(6), a.state.padEnd(7), `turn ${a.turn}`, displayPath(a.cwd), a.detail?.split("\n")[0]].filter(Boolean).join("  "));
  },
};
