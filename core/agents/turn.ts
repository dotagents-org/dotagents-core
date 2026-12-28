// The process behind one turn of an agent (agents.ts starts it, detached): gives the agent the task, in
// its session of the sidebar (hosted.ts) or, without one, to the CLI with no terminal, in the agent's
// folder, and writes down the answer and how it ended.
//
//   node turn.ts <agent's folder> <turn>

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isWindows } from "../common.ts";
import { type Agent, conversationFile, endTurn, turnFile } from "./agents.ts";
import { CLIS, type Outcome } from "./clis.ts";
import { hostedTurn } from "./hosted.ts";

const dir = process.argv[2];
const turn = Number(process.argv[3]);
const agent: Agent = JSON.parse(fs.readFileSync(path.join(dir, "agent.json"), "utf8"));
const task = fs.readFileSync(turnFile(dir, turn, "task.md"), "utf8");
const conversation = fs.readFileSync(conversationFile(dir), "utf8");
const told = (id: string) => fs.writeFileSync(conversationFile(dir), id);

function end({ answer, error }: Outcome) {
  if (answer === undefined || error) return endTurn(dir, turn, { state: "error", detail: error });
  fs.writeFileSync(turnFile(dir, turn, "answer.md"), answer, { mode: 0o600 });
  endTurn(dir, turn, { state: "done" });
}

function headlessTurn() {
  const cli = CLIS[agent.agent];
  const args = cli.args({ first: turn === 1, conversation, readOnly: agent.readOnly });

  // On Windows the command may be a .cmd shim, which only a shell runs; every argument is ours, with
  // nothing to quote.
  const options = { windowsHide: true, stdio: "pipe" as const };
  const child = isWindows ? spawn(`${agent.agent} ${args.join(" ")}`, { ...options, shell: true }) : spawn(agent.agent, args, options);

  let output = "";
  let errors = "";
  let known = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    // Written as soon as it is known, so an agent stopped midway can still be sent a message
    const id = !known && chunk.includes("\n") && cli.read(output).conversation;
    if (id) told(id);
    known ||= Boolean(id);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (errors = (errors + chunk).slice(-4096)));
  child.stdin.on("error", () => {}); // it ended without reading the task; "close" says how
  child.stdin.end(task);

  child.on("error", (err: NodeJS.ErrnoException) => end({ error: err.code === "ENOENT" ? `${agent.agent} is not installed on this side` : err.message }));
  child.on("close", (code) => {
    const { answer, error } = cli.read(output);
    end(code === 0 && !error && answer !== undefined ? { answer } : { error: error || errors.trim() || `${agent.agent} exited with ${code} and no answer` });
  });
}

try {
  const outcome = await hostedTurn({ agent, dir, first: turn === 1, conversation, task }, told);
  if (outcome) end(outcome);
  else headlessTurn();
} catch (err) {
  end({ error: (err as Error).message });
}
