// The process behind one turn of an agent (agents.ts starts it, detached): runs the CLI in the
// agent's folder, gives it the task, and writes down the answer and how it ended.
//
//   node turn.ts <agent's folder> <turn>

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isWindows } from "../common.ts";
import { type Agent, conversationFile, endTurn, turnFile } from "./agents.ts";
import { CLIS } from "./clis.ts";

const dir = process.argv[2];
const turn = Number(process.argv[3]);
const { agent, readOnly }: Agent = JSON.parse(fs.readFileSync(path.join(dir, "agent.json"), "utf8"));
const cli = CLIS[agent];
const args = cli.args({ first: turn === 1, conversation: fs.readFileSync(conversationFile(dir), "utf8"), readOnly });

// On Windows the command may be a .cmd shim, which only a shell runs; every argument is ours, with
// nothing to quote.
const options = { windowsHide: true, stdio: "pipe" as const };
const child = isWindows ? spawn(`${agent} ${args.join(" ")}`, { ...options, shell: true }) : spawn(agent, args, options);

let output = "";
let errors = "";
let conversation: string | undefined;
child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
  output += chunk;
  // Written as soon as it is known, so an agent stopped midway can still be sent a message
  if (!conversation && chunk.includes("\n") && (conversation = cli.read(output).conversation)) fs.writeFileSync(conversationFile(dir), conversation);
});
child.stderr.setEncoding("utf8").on("data", (chunk: string) => (errors = (errors + chunk).slice(-4096)));
child.stdin.on("error", () => {}); // it ended without reading the task; "close" says how
child.stdin.end(fs.readFileSync(turnFile(dir, turn, "task.md"), "utf8"));

child.on("error", (err: NodeJS.ErrnoException) => endTurn(dir, turn, { state: "error", detail: err.code === "ENOENT" ? `${agent} is not installed on this side` : err.message }));
child.on("close", (code) => {
  const { answer, error } = cli.read(output);
  if (code === 0 && !error && answer !== undefined) {
    fs.writeFileSync(turnFile(dir, turn, "answer.md"), answer, { mode: 0o600 });
    endTurn(dir, turn, { state: "done" });
  } else endTurn(dir, turn, { state: "error", detail: error || errors.trim() || `${agent} exited with ${code} and no answer` });
});
