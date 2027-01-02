// `dotagents sessions rename`: a real host on a real socket, the command as a process, and a fake
// terminal that draws a prompt as Claude Code and Codex do.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { PROTOCOL, connect, createHost, writeEndpoint } from "../../core/host/host.ts";
import { REPO, tempWorkspace } from "../helpers.ts";

const ID = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER = "bbbbbbbb-0000-4000-8000-000000000002";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, look: () => unknown) => {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await wait(10)) if (look()) return;
  throw new Error(`no ${what}`);
};
const prompt = (text = "") => `\x1b[?2004h\x1b[H\x1b[2J❯ ${text}`;

async function setup(t: TestContext) {
  let close = () => {};
  t.after(() => close());
  const ws = fs.realpathSync.native(tempWorkspace(t));
  const dir = (name: string) => path.join(path.dirname(ws), name);
  const [state, home, codexHome] = [dir("state"), dir("home"), dir("codex")];
  for (const d of [state, codexHome]) fs.mkdirSync(d);
  const project = path.join(home, ".claude", "projects", "p");
  fs.mkdirSync(project, { recursive: true });
  for (const id of [ID, OTHER]) fs.writeFileSync(path.join(project, `${id}.jsonl`), JSON.stringify({ type: "user", sessionId: id, cwd: ws, timestamp: "2027-01-02T00:00:00.000Z", message: { content: "hi" } }) + "\n");

  // An agent that shows what is typed, and takes it with Enter; deaf: it shows nothing
  const terminals: any[] = [];
  const pty = {
    spawn(_file: string, _args: string[], options: any) {
      const exits: any[] = [];
      const term: any = { env: options.env, typed: [], taken: [], deaf: false, line: "" };
      term.write = (d: string) => {
        term.typed.push(d);
        if (d === "\r") [term.line] = ["", term.taken.push(term.line)];
        else term.line += d.replace(/\x1b\[20[01]~/g, "");
        if (!term.deaf) term.print(prompt(term.line));
      };
      term.resize = () => {};
      term.exit = (exitCode: number) => exits.forEach((f) => f({ exitCode }));
      term.kill = () => term.exit(0);
      term.onData = (f: any) => (term.print = f);
      term.onExit = (f: any) => exits.push(f);
      terminals.push(term);
      return term;
    },
  };
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\dotagents-rename-${process.pid}-${Date.now()}` : path.join(dir("k"), "s");
  const host = await createHost({ pty, socketPath, grace: 5000 });
  close = () => host.close();
  writeEndpoint(state, { socket: socketPath, pid: process.pid, protocol: PROTOCOL, version: "0" });

  const window = await connect(socketPath, () => {});
  window.send({ type: "hello", protocol: PROTOCOL, owner: "w" });
  // A session of the sidebar, its conversation told by the hook in a file of its own
  const open = async (id: string, conversation: string) => {
    const file = dir(`${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ session_id: conversation }));
    const before = terminals.length;
    window.send({ type: "create", id, file: "x", args: [], cwd: ws, env: { DOTAGENTS_SESSION_FILE: file }, cols: 60, rows: 10, scrollback: 0 });
    await until("session", () => terminals.length > before);
    terminals[before].print(prompt());
    return { term: terminals[before], file };
  };
  const env: NodeJS.ProcessEnv = { ...process.env, DOTAGENTS_STATE_DIR: state, CODEX_HOME: codexHome, HOME: home, USERPROFILE: home, DOTAGENTS_HOST_OWNER: "w" };
  delete env.CLAUDE_CONFIG_DIR;
  const run = (args: string[], more: NodeJS.ProcessEnv = {}) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, [path.join(REPO, "cli.ts"), "sessions", "rename", ...args], { cwd: ws, env: { ...env, ...more } });
      let [out, err] = ["", ""];
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    });
  return { ws, open, run };
}

test("a session is renamed with the agent's own /rename, typed in that session and no other", async (t) => {
  const { open, run } = await setup(t);
  const one = await open("s1", ID);
  const two = await open("s2", OTHER);
  const { code, out, err } = await run([ID.slice(0, 8), "fix", "the\n\x1b[201~login"]);
  assert.equal(code, 0, err);
  assert.equal(out, `Renamed ${ID} to "fix the [201~login".`);
  assert.deepEqual(one.term.taken, ["/rename fix the [201~login"], "one line, and nothing in it ends the paste");
  assert.deepEqual(two.term.typed, []);
});

test("the conversation is the one the agent told last, after a /clear", async (t) => {
  const { open, run } = await setup(t);
  const one = await open("s1", ID);
  fs.writeFileSync(one.file, JSON.stringify({ session_id: OTHER }));
  assert.match((await run([ID, "old"])).err, /isn't open in this workspace's sidebar/);
  assert.equal((await run([OTHER, "new"])).code, 0);
  assert.deepEqual(one.term.taken, ["/rename new"]);
});

test("a draft is left alone, a command the prompt never shows gets no Enter, and an ended agent says so", async (t) => {
  const { open, run } = await setup(t);
  const { term } = await open("s1", ID);
  term.print(prompt("my draft"));
  const busy = await run([ID, "name"]);
  assert.equal(busy.code, 1);
  assert.match(busy.err, /prompt has to be empty/);
  assert.deepEqual(term.typed, []);

  term.print(prompt());
  term.deaf = true;
  assert.match((await run([ID, "name"])).err, /didn't take the command/);
  assert.deepEqual(term.taken, []);

  term.exit(0);
  assert.match((await run([ID, "name"])).err, /isn't running/);
});

test("without a sidebar, a host, a name or a known session, the command says what is missing", async (t) => {
  const { ws, open, run } = await setup(t);
  const { term } = await open("s1", ID);
  const results = await Promise.all([run([ID, "name"], { DOTAGENTS_HOST_OWNER: "" }), run([ID, "name"], { DOTAGENTS_STATE_DIR: path.join(ws, "none") }), run([ID]), run(["cccc", "name"]), run([ID, "name", "--dry-run"]), run([ID, "name"], { DOTAGENTS_HOST_OWNER: "another" })]);
  assert.match(results[0].err, /inside a session of the dotagents sidebar/);
  assert.match(results[1].err, /host didn't answer/);
  assert.equal(results[2].code, 2);
  assert.match(results[3].err, /There is no session cccc/);
  assert.match(results[4].out, /^Would rename/);
  assert.match(results[5].err, /isn't open/, "another window's sessions are out of reach");
  assert.deepEqual(term.typed, []);
});
