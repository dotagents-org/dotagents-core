// The agents' host (core/host/host.ts), on real sockets in temporary folders, with a fake pty playing
// the agent, and a real terminal through the pty package, to show it runs with no VS Code around.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import * as host from "../../core/host/host.ts";

const { connect, socketDir, PROTOCOL } = host;

// Every host a test starts is closed at the end, even when the test fails halfway
const started: { close(): Promise<void> }[] = [];
const createHost = async (options: Parameters<typeof host.createHost>[0]) => {
  const h = await host.createHost(options);
  started.push(h);
  return h;
};
after(() => Promise.all(started.map((h) => h.close())));

// A pty that records what it gets and lets the test play the agent
function fakePty() {
  const spawned: any[] = [];
  return {
    spawned,
    spawn(file: string, args: string[], options: any) {
      const proc: any = { file, args, options, written: [], killed: false, size: [options.cols, options.rows], data: [], exits: [] };
      proc.write = (d: string) => (proc.written.push(d), proc.onWrite && proc.onWrite(d));
      proc.resize = (c: number, r: number) => (proc.size = [c, r]);
      proc.kill = () => {
        proc.killed = true;
        proc.exits.forEach((f: any) => f({ exitCode: 0 }));
      };
      proc.onData = (f: any) => proc.data.push(f);
      proc.onExit = (f: any) => proc.exits.push(f);
      proc.emit = (d: string) => proc.data.forEach((f: any) => f(d));
      proc.exit = (code: number) => proc.exits.forEach((f: any) => f({ exitCode: code }));
      spawned.push(proc);
      return proc;
    },
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const folders: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-host-"));
  folders.push(dir);
  return dir;
};
after(() => folders.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
let pipes = 0;
const testSocket = (dir: string) => (process.platform === "win32" ? `\\\\.\\pipe\\dotagents-test-${process.pid}-${pipes++}` : path.join(dir, "s"));

// A client that collects what the host sends, greeted as `owner` unless told not to
async function client(socketPath: string, owner: string | null = "w1") {
  const got: any[] = [];
  const channel = await connect(socketPath, (msg) => got.push(msg));
  const next = async (type: string) => {
    for (let i = 0; i < 100; i++) {
      const at = got.findIndex((m) => m.type === type);
      if (at >= 0) return got.splice(at, 1)[0];
      await wait(10);
    }
    throw new Error(`no ${type}`);
  };
  const c = { got, channel, next, send: (m: object) => channel.send(m) };
  if (owner) {
    c.send({ type: "hello", protocol: PROTOCOL, owner });
    await next("hello");
  }
  return c;
}

const create = { type: "create", id: "s1", file: "bash", args: ["-ic", "agent"], cwd: "/work", env: { A: "1" }, cols: 80, rows: 24, scrollback: 0 };

test("the host greets a client with its version and capabilities, and refuses another protocol", async () => {
  const h = await createHost({ pty: fakePty(), socketPath: testSocket(tmp()), version: "1.2.3", grace: 1000 });
  const a = await client(h.socketPath, null);
  a.send({ type: "hello", protocol: PROTOCOL, owner: "w1" });
  assert.deepEqual(await a.next("hello"), { type: "hello", protocol: PROTOCOL, version: "1.2.3", capabilities: host.CAPABILITIES });
  const b = await client(h.socketPath, null);
  b.send({ type: "hello", protocol: 1, owner: "w1" });
  const refused = await b.next("refused");
  assert.equal(refused.protocol, PROTOCOL);
  assert.match(refused.reason, /protocol 2, not 1/);
  a.channel.close();
});

test("a start left behind by a host that crashed is taken over by one of two hosts, and goes away", { skip: process.platform === "win32" }, async () => {
  const socketPath = testSocket(tmp());
  fs.mkdirSync(socketPath + ".lock");
  const old = new Date(Date.now() - 20 * 1000);
  fs.utimesSync(socketPath + ".lock", old, old);
  const results = await Promise.allSettled([0, 1].map(() => createHost({ pty: fakePty(), socketPath, grace: 1000 })));
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(fs.existsSync(socketPath + ".lock"), false);
  assert.deepEqual(fs.readdirSync(path.dirname(socketPath)).filter((f) => f.includes(".lock")), []);
});

test("a connection greets once: a second greeting is refused, and its owner can't change under its sessions", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000 });
  const a = await client(h.socketPath, "w1");
  a.send({ type: "hello", protocol: PROTOCOL, owner: "w2" });
  assert.match((await a.next("refused")).reason, /already greeted/);
});

test("an owner and an id can't be put together to reach another owner's session", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000 });
  const a = await client(h.socketPath, "a");
  a.send({ ...create, id: "b\nc" });
  const b = await client(h.socketPath, "a\nb");
  b.send({ ...create, id: "c" });
  for (let i = 0; i < 100 && pty.spawned.length < 2; i++) await wait(10);
  assert.equal(pty.spawned.length, 2);
  assert.equal(pty.spawned[0].killed, false, "the second create did not stop the first owner's session");
  a.channel.close();
  b.channel.close();
});

test("a size no terminal can have is ignored, and an error in one message leaves the host running", async () => {
  const pty = fakePty();
  const logged: string[] = [];
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000, log: (_level, source, message) => logged.push(`${source}: ${message}`) });
  const a = await client(h.socketPath);
  a.send({ ...create, cols: -1 });
  a.send(create);
  for (let i = 0; i < 100 && !pty.spawned.length; i++) await wait(10);
  assert.equal(pty.spawned.length, 1, "only the create with a real size started");
  a.send({ type: "resize", id: "s1", cols: 0, rows: 10 });
  a.send({ type: "resize", id: "s1", cols: 1e9, rows: 10 });
  pty.spawned[0].resize = () => { throw new Error("the pty refused"); };
  a.send({ type: "resize", id: "s1", cols: 100, rows: 30 });
  a.send({ type: "snapshot" });
  assert.deepEqual((await a.next("snapshot")).sessions.s1.cols, 100);
  assert.ok(logged.some((l) => /^message: resize: .*the pty refused/s.test(l)));
  a.channel.close();
});

test("before the greeting a client can do nothing", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000 });
  const a = await client(h.socketPath, null);
  a.send(create);
  a.send({ type: "snapshot" });
  await wait(50);
  assert.equal(pty.spawned.length, 0);
  assert.deepEqual(a.got, []);
  a.channel.close();
});

test("the host runs the agent, relays input and output, and survives its client", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000 });
  const a = await client(h.socketPath);
  a.send(create);
  await wait(30);
  const proc = pty.spawned[0];
  assert.equal(proc.file, "bash");
  assert.deepEqual(proc.options.cwd, "/work");
  proc.emit("hello\r\n");
  assert.deepEqual(await a.next("output"), { type: "output", id: "s1", data: "hello\r\n" });
  a.send({ type: "input", id: "s1", data: "x" });
  a.send({ type: "resize", id: "s1", cols: 100, rows: 30 });
  await wait(30);
  assert.deepEqual(proc.written, ["x"]);
  assert.deepEqual(proc.size, [100, 30]);

  // The window reloads: the client goes away, the agent keeps running
  a.channel.close();
  await wait(50);
  proc.emit("while away\r\n");
  assert.equal(proc.killed, false);

  const b = await client(h.socketPath);
  b.send({ type: "snapshot" });
  const snap = await b.next("snapshot");
  assert.equal(snap.sessions.s1.running, true);
  assert.equal(snap.sessions.s1.cols, 100);
  assert.equal(snap.sessions.s1.rows, 30);
  assert.match(snap.sessions.s1.screen, /hello/);
  assert.match(snap.sessions.s1.screen, /while away/);
  b.channel.close();
});

test("each owner sees and stops only its own sessions, even under the same id", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000 });
  const a = await client(h.socketPath, "window-a");
  const b = await client(h.socketPath, "window-b");
  a.send(create);
  b.send(create);
  await wait(30);
  const [procA, procB] = pty.spawned;
  procA.emit("from a\r\n");
  await wait(30);
  assert.equal(b.got.some((m) => m.type === "output"), false);
  b.send({ type: "kill", id: "s1" });
  await b.next("stopped");
  assert.equal(procB.killed, true);
  assert.equal(procA.killed, false);
  a.send({ type: "snapshot" });
  assert.deepEqual(Object.keys((await a.next("snapshot")).sessions), ["s1"]);
  b.send({ type: "snapshot" });
  assert.deepEqual((await b.next("snapshot")).sessions, {});
  a.channel.close();
  b.channel.close();
});

test("every piece of output is in the snapshot or after it, never in both", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000 });
  const a = await client(h.socketPath);
  a.send({ ...create, scrollback: 1000 });
  await wait(30);
  const proc = pty.spawned[0];
  a.got.length = 0;
  // Output arrives before, and right after the host takes the request (the input that follows it
  // makes the fake agent print), while the screens are being serialized
  const tokens = Array.from({ length: 60 }, (_, i) => `t${i}x`);
  for (const token of tokens.slice(0, 20)) proc.emit(`${token}\r\n`);
  proc.onWrite = () => tokens.slice(20).forEach((token) => proc.emit(`${token}\r\n`));
  a.send({ type: "snapshot" });
  a.send({ type: "input", id: "s1", data: "go" });
  await wait(100);
  const at = a.got.findIndex((m: any) => m.type === "snapshot");
  assert.ok(at >= 0);
  const screen = a.got[at].sessions.s1.screen;
  const later = a.got.slice(at + 1).filter((m: any) => m.type === "output").map((m: any) => m.data).join("");
  for (const token of tokens) {
    const count = (screen.includes(token) ? 1 : 0) + (later.includes(token) ? 1 : 0);
    assert.equal(count, 1, token);
  }
  a.channel.close();
});

test("a snapshot can bring only the end of the history", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000 });
  const a = await client(h.socketPath);
  a.send({ ...create, rows: 5, scrollback: 1000 });
  await wait(30);
  for (let i = 0; i < 50; i++) pty.spawned[0].emit(`line${i}x\r\n`);
  a.send({ type: "snapshot", scrollback: 3 });
  const short = (await a.next("snapshot")).sessions.s1.screen;
  assert.match(short, /line49x/);
  assert.doesNotMatch(short, /line10x/);
  a.send({ type: "snapshot" });
  assert.match((await a.next("snapshot")).sessions.s1.screen, /line10x/);
  a.channel.close();
});

test("an agent that exits stays as a screen, with its exit code, until it is closed", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000 });
  const a = await client(h.socketPath);
  a.send(create);
  await wait(30);
  pty.spawned[0].exit(1);
  assert.deepEqual(await a.next("exit"), { type: "exit", id: "s1", exitCode: 1 });
  a.send({ type: "note", id: "s1", data: "[exited]" });
  a.send({ type: "snapshot" });
  const snap = await a.next("snapshot");
  assert.equal(snap.sessions.s1.running, false);
  assert.match(snap.sessions.s1.screen, /\[exited\]/);
  a.send({ type: "kill", id: "s1" });
  a.send({ type: "snapshot" });
  assert.deepEqual((await a.next("snapshot")).sessions, {});
  a.channel.close();
});

test("an owner gone for the grace period has its agents stopped; the host ends when nothing is left", async () => {
  const pty = fakePty();
  let exited = false;
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 100, onExit: () => (exited = true) });
  const a = await client(h.socketPath, "window-a");
  const b = await client(h.socketPath, "window-b");
  a.send(create);
  b.send(create);
  await wait(30);
  a.channel.close();
  await wait(250);
  assert.equal(pty.spawned[0].killed, true, "window-a's agent stops");
  assert.equal(pty.spawned[1].killed, false, "window-b's keeps running");
  assert.equal(exited, false);
  b.channel.close();
  await wait(400);
  assert.equal(pty.spawned[1].killed, true);
  assert.equal(exited, true);
  if (process.platform !== "win32") assert.equal(fs.existsSync(h.socketPath), false);
});

test("a client that comes back within the grace period keeps its agents", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 200 });
  const a = await client(h.socketPath);
  a.send(create);
  await wait(30);
  a.channel.close();
  await wait(80);
  const b = await client(h.socketPath);
  await wait(250);
  assert.equal(pty.spawned[0].killed, false);
  b.channel.close();
});

const status = (state: string) => `\x1b]7501;state=${state}:app=claude-code\x1b\\`;

test("the host answers an agent that asks whether its status is understood", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()) });
  const a = await client(h.socketPath);
  a.send(create);
  await wait(30);
  pty.spawned[0].emit("\x1b]7501;?\x1b\\");
  await wait(30);
  assert.deepEqual(pty.spawned[0].written, ["\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\"]);
  a.channel.close();
});

test("with no window, an agent that works or waits for an answer goes on; an idle one stops after the limit, a shell after the grace", async () => {
  const pty = fakePty();
  let exited = false;
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 50, idleLimit: 600, onExit: () => (exited = true) });
  const a = await client(h.socketPath);
  for (const id of ["working", "blocked", "done", "shell"]) a.send({ ...create, id });
  await wait(30);
  const [working, blocked, done, shell] = pty.spawned;
  working.emit(status("working") + "\x1b]7501;state=clear:id=task1\x1b\\"); // one of its background tasks ended
  blocked.emit(status("blocked:kind=permission"));
  done.emit(status("working") + status("done"));
  await wait(30);
  a.channel.close();
  await wait(300);
  assert.deepEqual([working, blocked, done, shell].map((p) => p.killed), [false, false, false, true]);
  await wait(600);
  assert.deepEqual([working, blocked, done].map((p) => p.killed), [false, false, true]);
  // The turn ends with nobody there: the limit counts from its end
  working.emit(status("done"));
  blocked.emit(status("failed"));
  await wait(300);
  assert.deepEqual([working.killed, blocked.killed, exited], [false, false, false]);
  await wait(700);
  assert.deepEqual([working.killed, blocked.killed, exited], [true, true, true]);
});

test("the parent of a child still at work is kept with it, and goes once the child is idle", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 50, idleLimit: 300 });
  const a = await client(h.socketPath);
  a.send({ ...create, id: "mother" });
  a.send({ ...create, id: "child", child: { parent: "mother", agent: "x", state: "working" } });
  await wait(30);
  const [mother, child] = pty.spawned;
  mother.emit(status("done"));
  child.emit(status("working"));
  await wait(30);
  a.channel.close();
  await wait(600);
  assert.deepEqual([mother.killed, child.killed], [false, false]);
  child.emit(status("done"));
  await wait(600);
  assert.deepEqual([mother.killed, child.killed], [true, true]);
});

test("an agent idle since long before its window closed is kept for the whole limit, and a window that comes back stops the count", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 50, idleLimit: 400 });
  const a = await client(h.socketPath);
  a.send(create);
  await wait(30);
  pty.spawned[0].emit(status("idle"));
  await wait(500);
  assert.equal(pty.spawned[0].killed, false, "with a window, time stops nothing");
  a.channel.close();
  await wait(200);
  assert.equal(pty.spawned[0].killed, false);
  const b = await client(h.socketPath);
  await wait(500);
  assert.equal(pty.spawned[0].killed, false);
  b.channel.close();
});

test("a second host on the same socket gives way to the first", async () => {
  const socketPath = testSocket(tmp());
  const first = await createHost({ pty: fakePty(), socketPath, grace: 1000 });
  await assert.rejects(createHost({ pty: fakePty(), socketPath, grace: 1000 }), host.HostRunning);
  await first.close();
  const second = await createHost({ pty: fakePty(), socketPath, grace: 1000 });
  await second.close();
});

test("a socket left by a host that crashed is replaced; a file that isn't a socket is never deleted", { skip: process.platform === "win32" }, async () => {
  const socketPath = testSocket(tmp());
  // A process that listens and is killed, so its socket stays behind
  const child = spawn(process.execPath, ["-e", "require('net').createServer().listen(process.argv[1], () => console.log('up'))", socketPath], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  assert.ok(fs.lstatSync(socketPath).isSocket());
  const h = await createHost({ pty: fakePty(), socketPath, grace: 1000 });
  await h.close();
  fs.writeFileSync(socketPath, "notes");
  await assert.rejects(createHost({ pty: fakePty(), socketPath, grace: 1000 }), /not a socket/);
  assert.equal(fs.readFileSync(socketPath, "utf8"), "notes");
});

test("two snapshots asked for at once both come back, in order, and the output after them once", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000 });
  const a = await client(h.socketPath);
  a.send(create);
  await wait(30);
  const proc = pty.spawned[0];
  proc.emit("before\r\n");
  a.send({ type: "snapshot" });
  a.send({ type: "snapshot" });
  a.send({ type: "input", id: "s1", data: "x" });
  await wait(30);
  proc.emit("after\r\n");
  await wait(100);
  const types = a.got.filter((m) => m.type !== "output" || m.data.includes("after")).map((m) => m.type);
  assert.deepEqual(types.slice(-3), ["snapshot", "snapshot", "output"]);
  a.channel.close();
});

test("the socket folder is the user's alone, made so only when a host listens", { skip: process.platform === "win32" }, async () => {
  const base = tmp();
  const dir = socketDir({ XDG_RUNTIME_DIR: base });
  assert.equal(host.hostSocket({ XDG_RUNTIME_DIR: base }), path.join(dir, "host.sock"));
  assert.equal(fs.existsSync(dir), false, "naming the socket makes nothing (dotagents host --dry-run)");
  await createHost({ pty: fakePty(), socketPath: host.hostSocket({ XDG_RUNTIME_DIR: base }), grace: 1000 });
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  fs.chmodSync(dir, 0o755);
  assert.throws(() => host.makePrivate(dir), /not private/);
});

test("two hosts starting at once on a dead host's socket: one listens, the other gives way, and the socket stays", { skip: process.platform === "win32" }, async () => {
  const socketPath = testSocket(tmp());
  // A process that listens and is killed, so its socket stays behind
  const child = spawn(process.execPath, ["-e", "require('net').createServer().listen(process.argv[1], () => console.log('up'))", socketPath], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  const results = await Promise.allSettled([0, 1].map(() => createHost({ pty: fakePty(), socketPath, grace: 1000 })));
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.ok((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason instanceof host.HostRunning);
  assert.ok(fs.existsSync(socketPath), "the socket of the one that listens is still there");
  const a = await client(socketPath);
  a.channel.close();
});

test("the endpoint file says where the host is, readable only by its user, and only its host removes it", { skip: process.platform === "win32" }, () => {
  const state = tmp();
  host.writeEndpoint(state, { socket: "/run/x/host.sock", pid: 4242, protocol: PROTOCOL, version: "1.0.0" });
  const file = host.endpointFile(state);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { socket: "/run/x/host.sock", pid: 4242, protocol: PROTOCOL, version: "1.0.0" });
  host.forgetEndpoint(state, 1);
  assert.ok(fs.existsSync(file), "another host's file stays");
  host.forgetEndpoint(state, 4242);
  assert.equal(fs.existsSync(file), false);
});

test("a session whose command can't start is written to the log, with the command and why", async () => {
  const logged: any[] = [];
  const pty = { spawn: (): never => { throw new Error("spawn nosuchagent ENOENT"); } };
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000, log: (...entry: unknown[]) => logged.push(entry) });
  const a = await client(h.socketPath);
  a.send({ ...create, file: "nosuchagent", args: ["--x"] });
  assert.deepEqual(await a.next("exit"), { type: "exit", id: "s1", exitCode: -1 });
  assert.equal(logged.length, 1);
  const [level, source, message] = logged[0];
  assert.equal(level, "error");
  assert.equal(source, "spawn");
  assert.match(message, /^nosuchagent --x in \/work: Error: spawn nosuchagent ENOENT/);
  a.channel.close();
});

test("a real terminal runs through the host, with no VS Code around", async () => {
  const h = await createHost({ pty: host.loadPty(), socketPath: testSocket(tmp()), grace: 1000 });
  const a = await client(h.socketPath);
  const [file, args] = process.platform === "win32" ? ["cmd.exe", ["/c", "echo from-the-host & exit 3"]] : ["sh", ["-c", "echo from-the-host; exit 3"]];
  a.send({ ...create, file, args, cwd: os.tmpdir(), env: process.env });
  let out = "";
  for (let i = 0; i < 100 && !a.got.some((m) => m.type === "exit"); i++) await wait(50);
  for (const m of a.got) if (m.type === "output") out += m.data;
  assert.match(out, /from-the-host/);
  assert.deepEqual(a.got.find((m) => m.type === "exit"), { type: "exit", id: "s1", exitCode: 3 });
  a.channel.close();
});

test("the command runs one host per side, leaves host.json while it runs and takes it away", { skip: process.platform === "win32" }, async () => {
  const runtime = tmp();
  const state = tmp();
  const env = { ...process.env, XDG_RUNTIME_DIR: runtime, DOTAGENTS_STATE_DIR: state };
  const cli = path.join(import.meta.dirname, "..", "..", "cli.ts");
  const first = spawn(process.execPath, [cli, "host"], { env, stdio: "ignore" });
  const file = host.endpointFile(state);
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await wait(50);
  const endpoint = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(endpoint.pid, first.pid);
  assert.equal(endpoint.protocol, PROTOCOL);
  assert.equal(endpoint.socket, host.hostSocket({ XDG_RUNTIME_DIR: runtime }));
  const second = spawn(process.execPath, [cli, "host"], { env, stdio: ["ignore", "pipe", "ignore"] });
  let said = "";
  second.stdout.on("data", (d) => (said += d));
  await new Promise((resolve) => second.once("exit", resolve));
  assert.match(said, /already running/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, first.pid);
  first.kill("SIGTERM");
  await new Promise((resolve) => first.once("exit", resolve));
  assert.equal(fs.existsSync(file), false);
});

test("a child is told to its owner's windows, now and in a snapshot, and only what is new changes", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 1000 });
  const a = await client(h.socketPath);
  const other = await client(h.socketPath, "w2");
  a.send(create);
  const child = { parent: "s1", agent: "codex", state: "working" };
  a.send({ ...create, id: "c1", child });
  assert.deepEqual(await a.next("child"), { type: "child", id: "c1", child, opened: true });
  a.send({ type: "tell", id: "c1", child: { conversation: "abc", parent: "s9", agent: "x" } });
  assert.deepEqual((await a.next("child")).child, { ...child, conversation: "abc" }, "neither its parent nor its agent changes");
  a.send({ type: "tell", id: "c1", child: { state: "bogus" } });
  a.send({ type: "tell", id: "s1", child });
  a.send({ type: "snapshot" });
  const { sessions } = await a.next("snapshot");
  assert.deepEqual([sessions.c1.child, sessions.s1.child], [{ ...child, conversation: "abc" }, undefined]);
  assert.deepEqual(a.got.filter((m) => m.type === "child"), []);
  a.send({ type: "kill", id: "s1" });
  assert.equal((await a.next("closed")).id, "c1", "closed with the session that opened it");
  assert.deepEqual(other.got, []);
  a.channel.close();
  other.channel.close();
});

test("a connection that only watches doesn't keep its owner's sessions running", async () => {
  const pty = fakePty();
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 100 });
  const window = await client(h.socketPath);
  window.send({ ...create, child: { parent: "s0", agent: "claude", state: "working" } });
  await window.next("child");
  const turn = await client(h.socketPath, null);
  turn.send({ type: "hello", protocol: PROTOCOL, owner: "w1", watch: true });
  await turn.next("hello");
  window.channel.close();
  assert.equal((await turn.next("closed")).id, "s1");
  assert.equal(pty.spawned[0].killed, true);
  turn.channel.close();
});

test("a failed status reply and a failed cleanup leave the other owner's agent running", async () => {
  const pty = fakePty();
  const errors: string[] = [];
  const h = await createHost({ pty, socketPath: testSocket(tmp()), grace: 30, log: (_, source) => errors.push(source) });
  const a = await client(h.socketPath);
  const b = await client(h.socketPath, "w2");
  a.send(create);
  a.send({ type: "snapshot" });
  await a.next("snapshot");
  b.send(create);
  b.send({ type: "snapshot" });
  await b.next("snapshot");
  const broken = pty.spawned[0];
  broken.onWrite = broken.kill = () => { throw new Error("pty gone"); };
  broken.emit("\x1b]7501;?\x1b\\");
  a.send({ type: "snapshot" });
  await a.next("snapshot");
  a.channel.close();
  for (let i = 0; i < 100 && errors.length < 2; i++) await wait(10);
  assert.deepEqual(errors, ["status", "kill"]);
  pty.spawned[1].emit("still working");
  assert.equal((await b.next("output")).data, "still working");
  b.channel.close();
});
