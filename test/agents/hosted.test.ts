// `dotagents agent` inside a session of the sidebar: a real host on a real socket, the command as a
// process, and a fake terminal that plays Claude Code and Codex as they were seen to behave.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { PROTOCOL, connect, createHost, writeEndpoint } from "../../core/host/host.ts";
import { REPO, tempWorkspace } from "../helpers.ts";

const CODEX_ID = "11111111-2222-3333-4444-555555555555";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async <T>(what: string, look: () => T | undefined | false) => {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await wait(20)) {
    const found = look();
    if (found) return found;
  }
  throw new Error(`no ${what}`);
};

async function setup(t: TestContext) {
  const ws = fs.realpathSync(tempWorkspace(t));
  const root = path.dirname(ws);
  const dir = (name: string) => path.join(root, name);
  const [bin, state, codexHome] = [dir("bin"), dir("state"), dir("codex")];
  for (const d of [bin, state, codexHome]) fs.mkdirSync(d);
  for (const name of ["claude", "codex"]) fs.writeFileSync(path.join(bin, process.platform === "win32" ? `${name}.exe` : name), "", { mode: 0o755 });

  // Every terminal the host opened, with what was typed into it
  const terminals: any[] = [];
  const pty = {
    spawn(file: string, args: string[], options: any) {
      const exits: any[] = [];
      const term: any = { file, args, env: options.env, cwd: options.cwd, typed: "" };
      term.write = (d: string) => (term.typed += d);
      term.resize = () => {};
      term.exit = (exitCode: number) => exits.forEach((f) => f({ exitCode }));
      term.kill = () => term.exit(0);
      term.onData = () => {};
      term.onExit = (f: any) => exits.push(f);
      terminals.push(term);
      return term;
    },
  };
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\dotagents-hosted-${process.pid}-${Date.now()}` : path.join(dir("k"), "s");
  const host = await createHost({ pty, socketPath, grace: 5000 });
  t.after(() => host.close());
  writeEndpoint(state, { socket: socketPath, pid: process.pid, protocol: PROTOCOL, version: "0" });

  // The window, with the session that asks open in it
  const got: any[] = [];
  const window = await connect(socketPath, (msg) => got.push(msg));
  window.send({ type: "hello", protocol: PROTOCOL, owner: "w" });
  window.send({ type: "create", id: "s1", file: "x", args: [], cwd: ws, env: {}, cols: 80, rows: 24, scrollback: 0 });
  await until("mother", () => terminals.length === 1);

  const env: NodeJS.ProcessEnv = { ...process.env, DOTAGENTS_STATE_DIR: state, CODEX_HOME: codexHome, DOTAGENTS_HOST_OWNER: "w", DOTAGENTS_HOST_SESSION: "s1", DOTAGENTS_SESSION_FILE: "mine" };
  delete env.DOTAGENTS_AGENT;
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH")!;
  env[key] = `${bin}${path.delimiter}${env[key]}`;
  const run = (...args: string[]) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, [path.join(REPO, "cli.ts"), "agent", ...args], { cwd: ws, env });
      let [out, err] = ["", ""];
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    });
  const start = async (...args: string[]) => {
    const { code, out, err } = await run("start", ...args);
    assert.equal(code, 0, err);
    return { id: out, term: await until("child", () => terminals[1]) };
  };
  const children = (id: string) => got.filter((m) => m.type === "child" && m.id === `agent-${id}`).map((m) => m.child);
  return { ws, state, codexHome, terminals, window, got, run, start, children };
}

// Claude Code's Stop hook, as the command in the settings writes it
const stops = (term: any, told: object) => fs.writeFileSync(term.env.DOTAGENTS_STOP_FILE, JSON.stringify({ hook_event_name: "Stop", background_tasks: [], ...told }));

test("claude: the task opens a session beside the one that asked, and the next message is typed there", async (t) => {
  const { ws, window, terminals, got, run, start, children } = await setup(t);
  const task = "- say \"it's\"\n- $HOME";
  const { id, term } = await start("claude", task);
  assert.equal(path.basename(term.file).replace(".exe", ""), "claude");
  assert.equal(term.cwd, ws);
  assert.deepEqual(term.args.slice(-2), ["--", task], "whole, and never read as options");
  assert.equal(term.env.DOTAGENTS_AGENT, id);
  assert.equal(term.env.DOTAGENTS_SESSION_FILE, undefined, "it is not the session that asked");
  const conversation = term.args[term.args.indexOf("--session-id") + 1];
  await until("the child", () => children(id).length);
  assert.deepEqual(children(id), [{ parent: "s1", agent: "claude", state: "working", conversation }]);
  assert.ok(JSON.parse(fs.readFileSync(term.args[term.args.indexOf("--settings") + 1], "utf8")).hooks.Stop);

  // Stopped with a subagent still at work: it goes on by itself, so this is not the answer
  stops(term, { last_assistant_message: "waiting", background_tasks: [{ type: "subagent", status: "running" }] });
  assert.equal((await run("wait", id, "--timeout", "0.8")).code, 124);
  stops(term, { last_assistant_message: "first", background_tasks: [{ type: "shell", status: "running" }] });
  assert.deepEqual(await run("wait", id), { code: 0, out: "first", err: "" });
  assert.equal(children(id).at(-1).state, "done");

  await run("send", id, "and\nnow \x1b[201~this");
  await until("Enter", () => term.typed.endsWith("\r"));
  assert.equal(term.typed, "\x1b[200~and\rnow [201~this\x1b[201~\r", "one paste, which the text can't end");
  assert.equal(children(id).at(-1).state, "working");
  stops(term, { last_assistant_message: "second" });
  assert.equal((await run("wait", id)).out, "second");
  assert.equal(terminals.length, 2, "the same terminal");

  assert.equal((await run("stop", id)).out, `Stopped ${id}.`, "stop closes it, also when it is done");
  await until("closed", () => got.some((m) => m.type === "closed" && m.id === `agent-${id}`));
  assert.equal((await run("stop", id)).out, `${id} is not working.`);

  // Closed, the next message opens the conversation again
  await run("send", id, "more");
  const again = await until("a new terminal", () => terminals[2]);
  assert.equal(again.args[again.args.indexOf("--resume") + 1], conversation);
  stops(again, { hook_event_name: "StopFailure", error: "rate_limit", last_assistant_message: "limit reached" });
  assert.match((await run("wait", id)).err, /failed: limit reached/);
  assert.equal(children(id).at(-1).state, "error");
  window.close();
});

test("codex: its rollout says which conversation it is and when each turn ends", async (t) => {
  const { ws, codexHome, run, start, children } = await setup(t);
  const { id, term } = await start("codex", "--read-only", "look at it");
  assert.deepEqual(term.args, ["-c", "sandbox_mode=read-only", "-c", "approval_policy=never", "--", "look at it"]);
  const day = path.join(codexHome, "sessions", "2026", "12", "28");
  fs.mkdirSync(day, { recursive: true });
  const write = (thread: string, prompt: string, cwd = ws) => {
    const file = path.join(day, `rollout-2026-12-28T00-00-00-${thread}.jsonl`);
    const now = new Date().toISOString();
    const add = (type: string, payload: object) => fs.appendFileSync(file, JSON.stringify({ timestamp: now, type, payload }) + "\n");
    add("session_meta", { id: thread, cwd, timestamp: now });
    add("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] });
    return (answer: string | null) => add("event_msg", { type: "task_complete", last_agent_message: answer });
  };
  // Somebody else's, in the same folder and with the same task elsewhere: neither is this one
  write(CODEX_ID.replace(/1/g, "9"), "another task")("not me");
  write(CODEX_ID.replace(/1/g, "8"), "look at it", path.dirname(ws))("nor me");
  await wait(600);
  assert.ok(children(id).every((c) => !c.conversation));
  const complete = write(CODEX_ID, "look at it");
  await until("the conversation", () => children(id).some((c) => c.conversation === CODEX_ID));
  complete("found it");
  assert.equal((await run("wait", id)).out, "found it");
  await run("send", id, "again");
  await until("Enter", () => term.typed.endsWith("\r"));
  assert.equal((await run("wait", id, "--timeout", "0.6")).code, 124, "the end of the turn before is not this one's");
  complete(null);
  assert.match((await run("wait", id)).err, /ended without an answer/);
});

test("closing the session that asked closes its children, and their turns say so", async (t) => {
  const { window, got, run, start } = await setup(t);
  const { id } = await start("claude", "slow");
  window.send({ type: "kill", id: "s1" });
  assert.match((await run("wait", id)).err, /its session was closed/);
  assert.ok(got.some((m) => m.type === "closed" && m.id === `agent-${id}`));
});

test("an agent that exits, or whose session the person restarts, ends its turn with the reason", async (t) => {
  const { window, terminals, run, start } = await setup(t);
  const { id, term } = await start("claude", "slow");
  term.exit(3);
  assert.match((await run("wait", id)).err, /claude exited with 3/);
  await run("send", id, "again");
  await until("a new terminal", () => terminals[2]);
  window.send({ type: "create", id: `agent-${id}`, file: "x", args: [], cwd: ".", env: {}, cols: 80, rows: 24, scrollback: 0 });
  assert.match((await run("wait", id)).err, /the person restarted its session/);
  await run("send", id, "still there?");
  assert.match((await run("wait", id)).err, /the person took over its session/);
  assert.equal(terminals[3].typed, "", "nothing is typed into the person's session");
});
