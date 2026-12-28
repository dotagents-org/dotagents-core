// `dotagents agent` end to end, as a process, with a fake claude and a fake codex on the PATH that
// print what the real ones do and write down how they were called.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { CLIS } from "../../core/agents/clis.ts";
import { REPO, tempWorkspace } from "../helpers.ts";

// What the fake does comes from the task: "slow" never ends, "fail" ends badly, "env X" answers $X.
const FAKE = `
import fs from "node:fs";
import { spawn } from "node:child_process";
const [agent, log, ...args] = process.argv.slice(2);
const task = fs.readFileSync(0, "utf8");
fs.appendFileSync(log, JSON.stringify({ agent, args, task, cwd: process.cwd() }) + "\\n");
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (agent === "codex") say({ type: "thread.started", thread_id: "11111111-2222-3333-4444-555555555555" });
if (task.startsWith("slow")) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(log + ".tmp", process.pid + " " + child.pid);
  fs.renameSync(log + ".tmp", log + ".pids");
  setInterval(() => {}, 1000);
} else if (task.startsWith("fail")) {
  if (agent === "claude") say({ type: "result", subtype: "success", is_error: true, result: "limit reached" });
  else say({ type: "turn.failed", error: { message: "limit reached" } });
  process.exitCode = 1;
} else {
  const answer = task.startsWith("env ") ? String(process.env[task.slice(4)]) : "did: " + task;
  if (agent === "claude") say({ type: "result", subtype: "success", is_error: false, result: answer });
  else {
    say({ type: "item.completed", item: { type: "agent_message", text: "working on it" } });
    say({ type: "item.completed", item: { type: "agent_message", text: answer } });
    say({ type: "turn.completed", usage: {} });
  }
}
`;

function setup(t: TestContext) {
  const ws = tempWorkspace(t);
  const root = path.dirname(ws);
  const bin = path.join(root, "bin");
  const log = path.join(root, "calls.jsonl");
  const script = path.join(root, "fake.mjs");
  fs.mkdirSync(bin);
  fs.writeFileSync(script, FAKE);
  for (const agent of ["claude", "codex"]) {
    if (process.platform === "win32") fs.writeFileSync(path.join(bin, `${agent}.cmd`), `@"${process.execPath}" "${script}" ${agent} "${log}" %*\r\n`);
    else fs.writeFileSync(path.join(bin, agent), `#!/bin/sh\nexec "${process.execPath}" "${script}" ${agent} "${log}" "$@"\n`, { mode: 0o755 });
  }
  const env: NodeJS.ProcessEnv = { ...process.env, DOTAGENTS_STATE_DIR: path.join(root, "state") };
  for (const name of ["DOTAGENTS_AGENT", "DOTAGENTS_HOST_OWNER", "DOTAGENTS_HOST_SESSION"]) delete env[name]; // with no sidebar
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH")!;
  env[key] = `${bin}${path.delimiter}${env[key]}`;
  const run = (args: string[], { input, extra = {}, cwd = ws }: { input?: string; extra?: NodeJS.ProcessEnv; cwd?: string } = {}) => {
    const r = spawnSync(process.execPath, [path.join(REPO, "cli.ts"), "agent", ...args], { cwd, env: { ...env, ...extra }, input, encoding: "utf8", timeout: 60_000 });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  const start = (...args: string[]) => {
    const r = run(["start", ...args]);
    assert.equal(r.code, 0, r.err);
    return r.out;
  };
  const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { ws, root, log, state: env.DOTAGENTS_STATE_DIR!, run, start, calls };
}

for (const agent of ["claude", "codex"] as const) {
  test(`${agent}: a task is answered, and the next message goes to the same conversation`, (t) => {
    const { ws, run, start, calls } = setup(t);
    const id = start(agent, "say", "it's \"quoted\" & $HOME");
    assert.match(id, /^[0-9a-f]{8}$/);
    assert.deepEqual(run(["wait", id]), { code: 0, out: "did: say it's \"quoted\" & $HOME", err: "" });
    assert.equal(run(["wait", id]).out, "did: say it's \"quoted\" & $HOME", "asked again, the same answer");
    assert.equal(run(["send", id, "--file", "-"], { input: "and now this" }).code, 0);
    assert.equal(run(["wait", id]).out, "did: and now this");
    const [first, second] = calls();
    assert.equal(fs.realpathSync(first.cwd), fs.realpathSync(ws));
    const conversation = agent === "codex" ? "11111111-2222-3333-4444-555555555555" : first.args[first.args.indexOf("--session-id") + 1];
    assert.ok(second.args.includes(conversation));
    assert.ok(second.args.includes(agent === "codex" ? "resume" : "--resume"));
  });

  test(`${agent}: a failed turn says why, and exits 1`, (t) => {
    const { run, start } = setup(t);
    const id = start(agent, "fail");
    const { code, out, err } = run(["wait", id]);
    assert.equal(code, 1);
    assert.equal(out, "");
    assert.match(err, /failed: limit reached/);
    assert.match(run(["list"]).out, /error .*limit reached/);
  });
}

test("read-only reaches each agent, on every turn, and only when asked", () => {
  for (const first of [true, false]) {
    const turn = { first, conversation: "c", readOnly: true };
    assert.match(CLIS.claude.args(turn).join(" "), /--permission-mode plan/);
    assert.match(CLIS.codex.args(turn).join(" "), /-c sandbox_mode=read-only/);
    for (const cli of Object.values(CLIS)) assert.doesNotMatch(cli.args({ ...turn, readOnly: false }).join(" "), /plan|read-only/);
  }
});

test("a working agent: wait gives up at the timeout, send is refused, stop ends everything under it", async (t) => {
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const { log, run, start } = setup(t);
  const id = start("codex", "slow");
  for (const deadline = Date.now() + 20_000; !fs.existsSync(`${log}.pids`) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 50));
  const pids = fs.readFileSync(`${log}.pids`, "utf8").split(" ").map(Number);
  t.after(() => pids.filter(alive).forEach((pid) => process.kill(pid, "SIGKILL"))); // only when stop fails
  assert.equal(run(["wait", id, "--timeout", "0.3"]).code, 124);
  assert.match(run(["send", id, "more"]).err, /still working/);
  assert.equal(run(["stop", id]).out, `Stopped ${id}.`);
  for (const deadline = Date.now() + 5_000; pids.some(alive) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(pids.filter(alive), []);
  assert.match(run(["wait", id]).err, /was stopped/);
  assert.equal(run(["stop", id]).out, `${id} is not working.`);
  // Its conversation was known before it ended, so it can go on
  run(["send", id, "go on"]);
  assert.equal(run(["wait", id]).out, "did: go on");
});

test("an agent whose process is gone is an error, not working forever", (t) => {
  const { state, run, start } = setup(t);
  const id = start("claude", "hi");
  run(["wait", id]);
  const dir = path.join(state, "agents", id);
  fs.rmSync(path.join(dir, "turn-1.end.json"));
  assert.match(run(["wait", id]).err, /ended without an answer/);
  // After a restart of the machine, a process with the same pid is somebody else's
  fs.writeFileSync(path.join(dir, "turn-1.run.json"), JSON.stringify({ pid: process.pid, startedAt: "2000-01-01T00:00:00Z" }));
  assert.equal(run(["stop", id]).out, `${id} is not working.`);
});

test("an agent started here can't direct others, and is told who it is", (t) => {
  const { run, start } = setup(t);
  const id = start("claude", "env DOTAGENTS_AGENT");
  assert.equal(run(["wait", id]).out, id);
  for (const args of [["start", "codex", "x"], ["send", id, "x"], ["stop", id]]) {
    const { code, err } = run(args, { extra: { DOTAGENTS_AGENT: id } });
    assert.equal(code, 1);
    assert.match(err, /can't direct others/);
  }
});

test("an agent started from inside a session doesn't take itself for that session", (t) => {
  const { run } = setup(t);
  const ask = (name: string, extra: NodeJS.ProcessEnv) => run(["wait", run(["start", "claude", `env ${name}`], { extra }).out]).out;
  assert.equal(ask("CLAUDE_CODE_SESSION_ID", { CLAUDE_CODE_SESSION_ID: "mine" }), "undefined");
  assert.equal(ask("CLAUDE_CONFIG_DIR", { CLAUDE_CONFIG_DIR: "/kept" }), "/kept");
});

test("an agent opens in the account new sessions open in", (t) => {
  const { state, run, start } = setup(t);
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "current.json"), JSON.stringify({ version: 1, claude: { profile: "b", env: { CLAUDE_CONFIG_DIR: "/b" } }, chatgpt: { profile: "c", env: { CODEX_HOME: "/c" } } }));
  assert.equal(run(["wait", start("claude", "env CLAUDE_CONFIG_DIR")]).out, "/b");
  assert.equal(run(["wait", start("codex", "env CODEX_HOME")]).out, "/c");
});

test("asked for in a session with no host to open it in, an agent runs with no terminal", (t) => {
  const { run } = setup(t);
  const id = run(["start", "claude", "hi"], { extra: { DOTAGENTS_HOST_OWNER: "w", DOTAGENTS_HOST_SESSION: "s1" } }).out;
  assert.equal(run(["wait", id]).out, "did: hi");
});

test("list shows this folder's agents, --all every folder's", (t) => {
  const { root, run, start } = setup(t);
  const id = start("claude", "hi");
  run(["wait", id]);
  assert.match(run(["list"]).out, new RegExp(`^${id}  claude  done     turn 1`));
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  assert.equal(run(["list"], { cwd: other }).out, "No agents started here.");
  const { version, agents } = JSON.parse(run(["list", "--all", "--json"], { cwd: other }).out);
  assert.equal(version, 1);
  assert.equal(agents[0].id, id);
});

test("a wrong command line starts nothing, and neither does --dry-run", (t) => {
  const { state, run } = setup(t);
  assert.equal(run(["start", "gemini", "hi"]).code, 2);
  assert.equal(run(["start", "claude"]).code, 2);
  assert.equal(run(["start", "claude", "hi", "--file", "x"]).code, 2);
  assert.equal(run(["start", "claude", "hi", "--dry-run"]).code, 0);
  assert.match(run(["wait", "../../x"]).err, /No agent/);
  assert.ok(!fs.existsSync(path.join(state, "agents")));
});
