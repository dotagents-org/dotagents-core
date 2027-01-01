// The sessions module on temporary Claude Code config folders: listing on both sides, archiving
// into a project's .artifacts/sessions/, and deleting everything a session leaves.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { type Peer, machineFile, saveMachine } from "../../core/machine/machine-state.ts";
import { codexRunning, openRollouts } from "../../core/sessions/codex-sessions.ts";
import { type ConfigDir, type Session, deleteSession, fromPeer, listSessions, parseRunningIds, projectSlug, sessionFiles, sessionSource, sessionSources, stopProcess } from "../../core/sessions/sessions.ts";

test("peer running ids ignore non-id lines and CRLF", () => {
  assert.deepEqual([...parseRunningIds("noise\r\nAAAAAAAA-0000-0000-0000-000000000001\r\n bbbbbbbb-0000-0000-0000-000000000002 \r\n")], ["AAAAAAAA-0000-0000-0000-000000000001", "bbbbbbbb-0000-0000-0000-000000000002"]);
});
import { classifyForRm } from "../../core/sessions/rm-policy.ts";
import { state } from "../../core/state.ts";
import { REPO, quiet } from "../helpers.ts";

const A = "aaaaaaaa-0000-0000-0000-000000000001";
const B = "bbbbbbbb-0000-0000-0000-000000000002";
const HOUR = 3_600_000;

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-sessions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const here: ConfigDir = { side: "Here", dir: path.join(root, "claude") };
  const ws = path.join(root, "ws");
  fs.mkdirSync(path.join(ws, ".artifacts", "sessions"), { recursive: true });
  fs.mkdirSync(path.join(ws, "repo", "src"), { recursive: true });
  return { root, here, ws };
}

type Line = Record<string, unknown>;
const lines = (cwd: string, id: string, extra: Line[] = []): Line[] => [
  { type: "user", sessionId: id, cwd, timestamp: "2026-01-02T10:00:00.000Z", message: { role: "user", content: "<system-reminder>x</system-reminder>Plan the release" } },
  { type: "assistant", sessionId: id, cwd, timestamp: "2026-01-02T10:05:00.000Z", message: { id: "m1", content: [{ type: "text", text: "Sure." }] } },
  ...extra,
];

// Writes a transcript and what Claude Code keeps beside it; an hour old unless told otherwise.
function session(dir: ConfigDir, id: string, body: Line[], { age = HOUR } = {}) {
  const project = path.join(dir.dir, "projects", "slug");
  fs.mkdirSync(path.join(project, id, "tool-results"), { recursive: true });
  fs.mkdirSync(path.join(dir.dir, "file-history", id), { recursive: true });
  fs.mkdirSync(path.join(dir.dir, "session-env", id), { recursive: true });
  const file = path.join(project, `${id}.jsonl`);
  fs.writeFileSync(file, `${body.map((l) => JSON.stringify(l)).join("\n")}\n`);
  const at = new Date(Date.now() - age);
  fs.utimesSync(file, at, at);
  return file;
}

test("a path from the other side is reached through /mnt from WSL and through the share from Windows", () => {
  const windows: Peer = { name: "Windows", home: "/mnt/c/Users/me", nativeHome: "C:\\Users\\me" };
  assert.equal(fromPeer("C:\\Users\\me\\app", windows, "posix"), "/mnt/c/Users/me/app");
  assert.equal(fromPeer("D:\\", windows, "posix"), "/mnt/d");
  assert.equal(fromPeer("\\\\wsl.localhost\\Ubuntu\\home\\me\\app", windows, "posix"), "/home/me/app");
  assert.equal(fromPeer("relative", windows, "posix"), null);
  const wsl: Peer = { name: "WSL", home: "\\\\wsl.localhost\\Ubuntu\\home\\me", nativeHome: "/home/me" };
  assert.equal(fromPeer("/home/me/app", wsl, "win32"), "\\\\wsl.localhost\\Ubuntu\\home\\me\\app");
  assert.equal(fromPeer("/mnt/c/work", wsl, "win32"), "C:\\work");
  assert.equal(fromPeer("C:\\x", wsl, "win32"), null);
});

test("sessions are listed from every config folder, newest first, with title and accounts", (t) => {
  const s = setup(t);
  const peer: ConfigDir = { side: "There", dir: path.join(s.root, "peer-claude"), peer: { name: "There", home: path.join(s.root, "peer"), nativeHome: "C:\\Users\\me" } };
  session(s.here, "one", [...lines(path.join(s.ws, "repo"), "one"), { type: "ai-title", aiTitle: "First title" }, { type: "ai-title", aiTitle: "Release plan" }, { type: "session-owner", accountUuid: A }, { type: "session-owner", accountUuid: B }, { type: "session-owner", accountUuid: A }]);
  session(s.here, "two", lines(path.join(s.root, "elsewhere"), "two").map((l) => ({ ...l, timestamp: "2026-01-01T09:00:00.000Z" })));
  session(peer, "three", lines("C:\\Users\\me\\app", "three").map((l) => ({ ...l, timestamp: "2025-12-31T09:00:00.000Z" })));

  const all = listSessions({ dirs: [s.here, peer] });
  assert.deepEqual(all.map((x) => x.id), ["one", "two", "three"]);
  const [one, two, three] = all;
  assert.equal(one.title, "Release plan", "the last title Claude Code gave it");
  assert.equal(two.title, "Plan the release", "else the first prompt, without injected context");
  assert.deepEqual(one.accounts, [A, B]);
  assert.deepEqual(two.accounts, []);
  assert.equal(one.ended, "2026-01-02T10:05:00.000Z");
  assert.equal(three.side, "There");
  assert.equal(three.cwd, "C:\\Users\\me\\app");
  assert.equal(three.localCwd, fromPeer("C:\\Users\\me\\app", peer.peer!));
  assert.ok(all.every((x) => !x.running));
  assert.deepEqual(all.map((x) => x.checked), [true, true, false], "the other side, not asked, is unchecked");

  assert.deepEqual(listSessions({ dirs: [s.here, peer], under: s.ws }).map((x) => x.id), ["one"], "only the ones started inside the folder");
});

test("a name given with /rename wins over the generated titles written after it", (t) => {
  const s = setup(t);
  session(s.here, "one", [...lines(s.ws, "one"), { type: "ai-title", aiTitle: "First title" }, { type: "custom-title", customTitle: "release-plan" }, { type: "ai-title", aiTitle: "Later title" }]);
  assert.equal(listSessions({ dirs: [s.here] })[0].title, "release-plan");
});

test("a title-only stub, with no folder recorded, is listed under the folder its project is named after", (t) => {
  const s = setup(t);
  const project = path.join(s.here.dir, "projects", projectSlug(s.ws));
  fs.mkdirSync(project, { recursive: true });
  const stub = path.join(project, "stub.jsonl");
  fs.writeFileSync(stub, `${JSON.stringify({ type: "ai-title", aiTitle: "empty-conversation", sessionId: "stub" })}\n`);
  const old = new Date(Date.now() - HOUR);
  fs.utimesSync(stub, old, old);
  session(s.here, "other", lines(s.ws, "other"));

  assert.deepEqual(listSessions({ dirs: [s.here], under: s.ws }).map((x) => x.id).sort(), ["other", "stub"]);
  assert.deepEqual(listSessions({ dirs: [s.here], under: path.join(s.root, "elsewhere") }), [], "not under another folder");
});

test("a session counts as running on this side only while its process lives, however recently it was written", (t) => {
  const s = setup(t);
  session(s.here, "live", lines(s.ws, "live"));
  session(s.here, "dead", lines(s.ws, "dead"));
  session(s.here, "fresh", lines(s.ws, "fresh"), { age: 60_000 });
  fs.mkdirSync(path.join(s.here.dir, "sessions"));
  fs.writeFileSync(path.join(s.here.dir, "sessions", "100.json"), JSON.stringify({ pid: 100, sessionId: "live", procStart: "7" }));
  fs.writeFileSync(path.join(s.here.dir, "sessions", "200.json"), JSON.stringify({ pid: 200, sessionId: "dead" }));
  const probe = (pid: number, start?: string) => pid === 100 && start === "7";
  const running = Object.fromEntries(listSessions({ dirs: [s.here], running: probe }).map((x) => [x.id, x.running]));
  assert.deepEqual(running, { live: true, dead: false, fresh: false });
});

test("a session is deleted with everything Claude Code kept for it", (t) => {
  quiet();
  const s = setup(t);
  const file = session(s.here, "one", [...lines(path.join(s.ws, "repo"), "one"), { type: "session-owner", accountUuid: A }]);
  const [one] = listSessions({ dirs: [s.here] });

  assert.ok(deleteSession(one));
  for (const target of [file, path.join(path.dirname(file), "one"), path.join(s.here.dir, "file-history", "one"), path.join(s.here.dir, "session-env", "one")]) {
    assert.ok(!fs.existsSync(target), `${target} is gone`);
  }
  assert.ok(!fs.existsSync(path.dirname(file)), "the project folder, now empty, is gone too");

  const events = quiet();
  assert.ok(deleteSession(one), "deleting it again changes nothing");
  assert.deepEqual(events, []);
});

test("a running session is never deleted, and a dry run touches nothing", (t) => {
  const s = setup(t);
  session(s.here, "fresh", lines(s.ws, "fresh"), { age: 1_000 });
  session(s.here, "old", lines(s.ws, "old"));
  const byId = Object.fromEntries(listSessions({ dirs: [s.here] }).map((x) => [x.id, x]));

  const events = quiet();
  assert.equal(deleteSession(byId.fresh), false);
  assert.ok(events.some((e) => e.kind === "result" && e.status === "skipped"));
  assert.ok(fs.existsSync(byId.fresh.file));

  quiet({ dryRun: true });
  assert.ok(deleteSession(byId.old));
  state.dryRun = false;
  for (const target of sessionFiles(byId.old)) assert.ok(fs.existsSync(target), `${target} is kept`);
});

test("a session closed a moment ago isn't running, and is still asked about before it is deleted", (t) => {
  const s = setup(t);
  session(s.here, "closed", lines(s.ws, "closed"), { age: 1_000 });
  fs.mkdirSync(path.join(s.here.dir, "sessions"));
  fs.writeFileSync(path.join(s.here.dir, "sessions", "100.json"), JSON.stringify({ pid: 100, sessionId: "closed" }));
  const of = (alive: boolean) => listSessions({ dirs: [s.here], running: () => alive })[0];
  assert.equal(of(true).running, true);
  const closed = of(false);
  assert.equal(closed.running, false, "its process is gone, so it can be resumed at once");
  assert.deepEqual(classifyForRm([closed]).askable, [closed]);
  quiet();
  assert.equal(deleteSession(closed), false);
  assert.ok(fs.existsSync(closed.file));

  const peer: ConfigDir = { side: "There", dir: path.join(s.root, "peer-claude"), peer: { name: "There", home: path.join(s.root, "peer"), nativeHome: "/home/me" } };
  session(peer, "there", lines("/home/me/app", "there"), { age: 1_000 });
  const there = (answer: Set<string> | null) => listSessions({ dirs: [peer], peerRunning: () => answer })[0].running;
  assert.equal(there(null), true, "a side that can't say: the time does");
  assert.equal(there(new Set()), false);
});

test("a running session, once confirmed, has its Claude Code ended and then its files deleted; a dry run ends nothing", (t) => {
  const s = setup(t);
  session(s.here, "live", lines(s.ws, "live"));
  fs.mkdirSync(path.join(s.here.dir, "sessions"));
  fs.writeFileSync(path.join(s.here.dir, "sessions", "100.json"), JSON.stringify({ pid: 100, sessionId: "live" }));
  const [live] = listSessions({ dirs: [s.here], running: (pid) => pid === 100 });
  assert.equal(live.running, true);
  assert.equal(live.pid, 100);

  const stopped: number[] = [];
  const stop = (pid: number) => (stopped.push(pid), "stopped" as const);
  quiet({ dryRun: true });
  assert.ok(deleteSession(live, { evenRunning: true, stop }));
  state.dryRun = false;
  assert.deepEqual(stopped, [], "a dry run ends nothing");
  assert.ok(fs.existsSync(live.file));

  quiet();
  assert.equal(deleteSession(live, { stop }), false, "not without being asked");
  assert.deepEqual(stopped, []);
  assert.ok(deleteSession(live, { evenRunning: true, stop }));
  assert.deepEqual(stopped, [100]);
  for (const target of sessionFiles(live)) assert.ok(!fs.existsSync(target), `${target} is gone`);
});

test("a session whose process can't be told for sure is kept whole", (t) => {
  const s = setup(t);
  session(s.here, "live", lines(s.ws, "live"));
  fs.mkdirSync(path.join(s.here.dir, "sessions"));
  fs.writeFileSync(path.join(s.here.dir, "sessions", "100.json"), JSON.stringify({ pid: 100, sessionId: "live" }));
  const [live] = listSessions({ dirs: [s.here], running: () => true });
  const events = quiet();
  assert.equal(deleteSession(live, { evenRunning: true, stop: () => "unsure" }), false);
  assert.ok(fs.existsSync(live.file));
  assert.match(JSON.stringify(events), /close it first/);
});

test("only the session's own process is ended, never another program that has its id now", async (t) => {
  const s = setup(t);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve) => child.once("spawn", resolve));
  const pid = child.pid!;
  const file = path.join(s.here.dir, "sessions", `${pid}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record = (fields: object) => fs.writeFileSync(file, JSON.stringify({ pid, sessionId: "live", ...fields }));
  const alive = () => child.exitCode === null && child.signalCode === null;

  // Without procStart (or off Linux) the system says when it started, compared with the session's start
  record({ startedAt: Date.now() - HOUR });
  assert.equal(stopProcess(pid, "live", [s.here.dir]), "gone", "it started after the session");
  record({ startedAt: Date.now() + HOUR });
  assert.equal(stopProcess(pid, "live", [s.here.dir], () => null), "unsure", "the system didn't say");
  assert.equal(stopProcess(pid, "other", [s.here.dir]), "gone", "the process runs another session now");
  fs.writeFileSync(file, "{");
  assert.equal(stopProcess(pid, "live", [s.here.dir]), "unsure", "the record is being rewritten");
  if (process.platform === "linux") {
    record({ startedAt: Date.now() + HOUR, procStart: "1" });
    assert.equal(stopProcess(pid, "live", [s.here.dir]), "gone", "another start time");
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(alive(), "nothing was ended so far");

  record({ startedAt: Date.now() });
  assert.equal(stopProcess(pid, "live", [s.here.dir]), "stopped");
  await exited;
  fs.rmSync(file);
  assert.equal(stopProcess(pid, "live", [s.here.dir]), "gone");
});

test("the other side is asked once which sessions it runs, and a side that can't say is marked unchecked", (t) => {
  const s = setup(t);
  const peer: ConfigDir = { side: "There", dir: path.join(s.root, "peer-claude"), peer: { name: "There", home: path.join(s.root, "peer"), nativeHome: "/home/me" } };
  session(peer, "idle", lines("/home/me/app", "idle"));
  session(peer, "gone", lines("/home/me/app", "gone"));
  session(s.here, "local", lines(s.ws, "local"));

  let asked = 0;
  const answer = (ids: string[] | null) => () => {
    asked++;
    return ids && new Set(ids);
  };
  const byId = (peerRunning: (p: unknown) => Set<string> | null) => Object.fromEntries(listSessions({ dirs: [s.here, peer], peerRunning }).map((x) => [x.id, x]));

  const told = byId(answer(["idle"]));
  assert.equal(asked, 1, "one question for the whole side");
  assert.equal(told.idle.running, true, "idle for an hour, but its process runs there");
  assert.equal(told.gone.running, false);
  assert.ok(told.idle.checked && told.local.checked);

  const silent = byId(answer(null));
  assert.equal(silent.idle.running, false);
  assert.equal(silent.idle.checked, false);

  asked = 0;
  listSessions({ dirs: [s.here, peer], under: s.ws, peerRunning: answer([]) });
  assert.equal(asked, 0, "not asked when none of its sessions is listed");
});

test("sessions --running prints the ids this side's Claude Code runs, for the other side to ask", (t) => {
  const s = setup(t);
  const home = path.join(s.root, "home");
  const sessionsDir = path.join(home, ".claude", "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: "11111111-2222-3333-4444-555555555555" }));
  fs.writeFileSync(path.join(sessionsDir, "999999999.json"), JSON.stringify({ pid: 999_999_999, sessionId: "99999999-2222-3333-4444-555555555555" }));
  const res = spawnSync(process.execPath, [path.join(REPO, "cli.ts"), "sessions", "--running"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, DOTAGENTS_STATE_DIR: path.join(s.root, "state") },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(res.stdout.trim().split(/\r?\n/), ["11111111-2222-3333-4444-555555555555"]);
});

test("sessions rm deletes what is picked, with no archive written, and an unknown id fails", (t) => {
  const s = setup(t);
  const home = path.join(s.root, "home");
  const dir: ConfigDir = { side: "Here", dir: path.join(home, ".claude") };
  const gone = session(dir, "11111111-0000-0000-0000-000000000001", lines(s.ws, "11111111-0000-0000-0000-000000000001"));
  const rm = (...args: string[]) =>
    spawnSync(process.execPath, [path.join(REPO, "cli.ts"), "sessions", "rm", ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home, DOTAGENTS_STATE_DIR: path.join(s.root, "state") },
    });
  // Without a terminal, --yes or --dry-run is needed
  assert.notEqual(rm("11111111").status, 0);
  assert.ok(fs.existsSync(gone));
  // --agent narrows what ids can name, and a wrong one is refused: nothing is deleted by naming it
  assert.notEqual(rm("11111111", "--agent", "codex", "--yes").status, 0);
  assert.notEqual(rm("11111111", "--agent", "nope", "--yes").status, 0);
  assert.ok(fs.existsSync(gone));
  const dry = rm("11111111", "--dry-run");
  assert.equal(dry.status, 0, dry.stderr + dry.stdout);
  assert.ok(fs.existsSync(gone), "a dry run deletes nothing");
  const res = rm("11111111", "--yes");
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.ok(!fs.existsSync(gone));
  assert.deepEqual(fs.readdirSync(path.join(s.ws, ".artifacts", "sessions")), [], "nothing archived");
  assert.notEqual(rm("33333333", "--yes").status, 0, "an unknown id fails");
});

test("the sessions list draws no glyphs between its parts, only spaces", (t) => {
  const s = setup(t);
  const home = path.join(s.root, "home");
  session({ side: "Here", dir: path.join(home, ".claude") }, "11111111-0000-0000-0000-000000000001", lines(s.ws, "11111111-0000-0000-0000-000000000001"));
  const res = spawnSync(process.execPath, [path.join(REPO, "cli.ts"), "sessions", "--all"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, DOTAGENTS_STATE_DIR: path.join(s.root, "state"), FORCE_COLOR: "1" },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Plan the release/, "the terminal view, not the piped one");
  assert.doesNotMatch(res.stdout, /[◇·⚠└●]/);
});

test("in the terminal, a session's account is painted in its profile's color", (t) => {
  const s = setup(t);
  const home = path.join(s.root, "home");
  const stateDir = path.join(s.root, "state");
  const dir: ConfigDir = { side: "Here", dir: path.join(home, ".claude") };
  session(dir, "11111111-0000-0000-0000-000000000001", [...lines(s.ws, "11111111-0000-0000-0000-000000000001"), { type: "session-owner", accountUuid: A }]);
  session(dir, "22222222-0000-0000-0000-000000000002", lines(s.root, "22222222-0000-0000-0000-000000000002"));
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "profiles.json"), JSON.stringify({ version: 1, profiles: [{ name: "work", configDir: dir.dir, color: "#D77655" }] }));
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: A, emailAddress: "w@example.com" } }));
  fs.writeFileSync(path.join(dir.dir, ".credentials.json"), "{}");
  const res = spawnSync(process.execPath, [path.join(REPO, "cli.ts"), "sessions", "--all"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, DOTAGENTS_STATE_DIR: stateDir, FORCE_COLOR: "3", DOTAGENTS_THEME: "dark" },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes("\x1b[38;2;215;118;85mwork\x1b[39m"), "the profile's color on its name");
});

// Codex's rollouts, made by hand: a conversation, a subagent's, and one in another folder.
function codexHome(root: string, ws: string) {
  const home = path.join(root, "codex");
  const day = path.join(home, "sessions", "2026", "11", "18");
  fs.mkdirSync(day, { recursive: true });
  const write = (id: string, cwd: string, extra: object = {}, text = "add the cart") => {
    const file = path.join(day, `rollout-2026-11-18T10-00-00-${id}.jsonl`);
    const lines = [
      { timestamp: "2026-11-18T10:00:00Z", type: "session_meta", payload: { id, cwd, creator_user_id: "user-hopper", ...extra } },
      { timestamp: "2026-11-18T10:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }] } },
      { timestamp: "2026-11-18T10:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
      { timestamp: "2026-11-18T10:05:00Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] } },
    ];
    fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    return file;
  };
  const C = "019a0000-0000-7000-8000-00000000000c";
  const D = "019a0000-0000-7000-8000-00000000000d";
  const S = "019a0000-0000-7000-8000-00000000000e";
  const main = write(C, ws);
  write(S, ws, { parent_thread_id: C, source: { subagent: { thread_spawn: {} } } });
  write(D, path.join(root, "elsewhere"), {}, "something else");
  fs.writeFileSync(path.join(home, "session_index.jsonl"), `${JSON.stringify({ id: C, thread_name: "Cart" })}\n`);
  return { home, C, D, S, main };
}

test("Codex's conversations join the list, without subagents', named as Codex names them, and are deleted through Codex", (t) => {
  const { root, ws } = setup(t);
  const { home, C, D, S, main } = codexHome(root, ws);
  const old = Date.parse("2026-11-18T12:00:00Z");
  fs.utimesSync(main, new Date(old), new Date(old));
  const codex = [{ side: "Here", home }];
  const now = old + HOUR;
  const all = listSessions({ dirs: [], codex, now });
  assert.deepEqual(all.map((s) => s.id).sort(), [C, D].sort(), "a subagent's rollout isn't listed");
  assert.ok(!all.some((s) => s.id === S));
  const cart = all.find((s) => s.id === C)!;
  assert.deepEqual([cart.agent, cart.title, cart.accounts, cart.running, cart.ended], ["codex", "Cart", ["user-hopper"], false, "2026-11-18T10:05:00Z"]);
  assert.equal(all.find((s) => s.id === D)!.title, "something else", "the first message the user wrote, not the injected context");
  assert.deepEqual(listSessions({ dirs: [], codex, under: ws, now }).map((s) => s.id), [C]);
  assert.deepEqual(listSessions({ dirs: [], codex, agent: "claude", now }), [], "the other agent's files are not read");
  // Written a minute ago: running only where the processes can't be seen
  const recent = listSessions({ dirs: [], codex, now: old + 60_000 }).find((s) => s.id === C)!;
  assert.equal(recent.running, !recent.checked);
  const asked: string[] = [];
  const fake = (id: string) => (asked.push(id), true);
  // What a process listing says: nothing open here (known), or nothing to look at (unknown), on any system
  const seen = { probe: () => ({ open: new Set<string>(), complete: true }) };
  const blind = { probe: () => ({ open: new Set<string>(), complete: false }) };
  quiet();
  // The file is written now (a conversation that came back to life since it was listed): looked at again, never deleted
  fs.utimesSync(main, new Date(), new Date());
  assert.equal(deleteSession(cart, { evenRunning: true, codex: fake, ...seen }), false);
  fs.utimesSync(main, new Date(old), new Date(old));
  // A rollout added since the list (a /revert): the whole conversation looked at again, so it is seen
  const added = path.join(path.dirname(main), "rollout-2026-11-18T11-00-00-019a0000-0000-7000-8000-0000000000ff.jsonl");
  const [first, ...rest] = fs.readFileSync(main, "utf8").split("\n");
  const meta = JSON.parse(first);
  meta.payload.history_base = { rollout: path.basename(main), line: 2 };
  meta.payload.instructions = "x".repeat(270 * 1024);
  fs.writeFileSync(added, [JSON.stringify(meta), ...rest].join("\n"));
  fs.utimesSync(added, new Date(old), new Date(old));
  assert.equal(listSessions({ dirs: [], codex }).find((s) => s.id === C)!.bytes, cart.bytes + fs.statSync(added).size);
  assert.equal(deleteSession(cart, { evenRunning: true, codex: fake, ...seen }), false);
  // A first record over the reader's limit leaves the inventory unknown, even with confirmation.
  meta.payload.instructions = "x".repeat(32 * 1024 * 1024);
  fs.writeFileSync(added, `${JSON.stringify(meta)}\n`);
  const events = quiet();
  assert.equal(deleteSession(cart, { evenRunning: true, codex: fake, ...seen }), false);
  assert.ok(events.some((event) => event.kind === "result" && /inventory is incomplete/.test(event.detail)));
  fs.rmSync(added);
  // A process holds it open: never, whatever is confirmed
  assert.equal(deleteSession(cart, { evenRunning: true, codex: fake, probe: () => ({ open: new Set([main]), complete: false }) }), false);
  const subagent = path.join(path.dirname(main), path.basename(main).replace(C, S));
  assert.equal(deleteSession(cart, { evenRunning: true, codex: fake, probe: () => ({ open: new Set([subagent]), complete: false }) }), false);
  // Where its processes can't be seen, nothing deletes it without a person's confirmation
  assert.equal(deleteSession(cart, { codex: fake, ...blind }), false);
  state.dryRun = true;
  quiet({ dryRun: true });
  assert.equal(deleteSession(cart, { codex: fake, ...seen }), true);
  state.dryRun = false;
  assert.deepEqual(asked, [], "neither a refused one nor --dry-run asks Codex");
  quiet();
  assert.equal(deleteSession(cart, { codex: fake, ...seen }), true);
  assert.equal(deleteSession(cart, { evenRunning: true, codex: fake, ...blind }), true, "confirmed, where it can't be seen");
  assert.deepEqual(asked, [C, C]);
  // This very command's own conversation, whatever else is known
  const saved = process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID = C;
  try {
    assert.equal(deleteSession(cart, { evenRunning: true, codex: fake, ...seen }), false);
  } finally {
    if (saved === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = saved;
  }
  assert.deepEqual(asked, [C, C]);
});

test("a remote Codex deletion uses the verified peer from a single machine read", (t) => {
  const { root, ws } = setup(t);
  const remote = codexHome(path.join(root, "peer"), ws);
  const local = codexHome(path.join(root, "local"), ws);
  const peer = { name: "There", home: path.dirname(remote.home), nativeHome: path.dirname(remote.home) };
  fs.renameSync(remote.home, path.join(peer.home, ".codex"));
  saveMachine({ peer });
  t.after(() => saveMachine({}));
  const origin = { home: peer.home, native: path.join(peer.nativeHome, ".codex") };
  const [listed] = listSessions({ dirs: [], codex: [{ side: peer.name, home: origin.native, peer, origin }] }).filter((s) => s.id === remote.C);
  const read = fs.readFileSync;
  let missingFirst = true;
  let reads = 0;
  const machine = machineFile();
  const mock = t.mock.method(fs, "readFileSync", (file: Parameters<typeof read>[0], options?: Parameters<typeof read>[1]) => {
    if (file === machine && ++reads === 1 && missingFirst) return '{"version":1}';
    return options === undefined ? read(file) : read(file, options);
  });
  const calls: unknown[] = [];
  const codex = (...args: unknown[]) => (calls.push(args), true);
  quiet();
  assert.equal(deleteSession(listed, { evenRunning: true, codex }), false, "an unconfirmed peer cannot fall back to the local executor");
  assert.equal(reads, 1);
  missingFirst = false;
  reads = 0;
  assert.equal(deleteSession(listed, { evenRunning: true, codex }), true);
  assert.equal(reads, 1);
  assert.deepEqual(calls, [[local.C, peer, origin]]);
  mock.mock.restore();
});

test("a partial /proc probe keeps open rollouts and flags unreadable process names", { skip: process.platform !== "linux" }, (t) => {
  const { root, ws } = setup(t);
  const { main } = codexHome(root, ws);
  const proc = path.join(root, "proc");
  fs.mkdirSync(path.join(proc, "101", "fd"), { recursive: true });
  fs.mkdirSync(path.join(proc, "102"), { recursive: true });
  fs.mkdirSync(path.join(proc, "103", "fd"), { recursive: true });
  const last = path.join(root, "rollout-last.jsonl");
  fs.writeFileSync(last, "");
  fs.symlinkSync(main, path.join(proc, "101", "fd", "4"));
  fs.symlinkSync(last, path.join(proc, "103", "fd", "4"));
  const denied = () => Object.assign(new Error("denied"), { code: "EACCES" });
  const readDir = fs.readdirSync;
  const readFile = fs.readFileSync;
  const readLink = fs.readlinkSync;
  let comm: string | null = null;
  t.mock.method(fs, "readdirSync", (file: string, options?: Parameters<typeof readDir>[1]) => {
    if (file === "/proc/102/fd") throw denied();
    const target = file.replace(/^\/proc(?=\/|$)/, proc);
    return options === undefined ? readDir(target) : readDir(target, options);
  });
  t.mock.method(fs, "readFileSync", (file: string, options?: Parameters<typeof readFile>[1]) => {
    if (file === "/proc/102/comm") {
      if (comm === null) throw denied();
      return comm;
    }
    return options === undefined ? readFile(file) : readFile(file, options);
  });
  t.mock.method(fs, "readlinkSync", (file: string) => readLink(file.replace(/^\/proc(?=\/|$)/, proc)));
  const open = new Set([main, last]);
  assert.deepEqual(openRollouts(), { open, complete: false });
  comm = "codex";
  assert.deepEqual(openRollouts(), { open, complete: false });
  comm = "bash";
  assert.deepEqual(openRollouts(), { open, complete: true });
});

test("a Codex conversation runs while a process here holds its rollout open, or it is the one a command runs in", () => {
  const s = { id: "019a0000-0000-7000-8000-00000000000c", file: "/h/.codex/sessions/rollout-x.jsonl", mtime: 0 };
  const now = 60 * 60_000;
  assert.equal(codexRunning(s, true, now, new Set()), false);
  assert.equal(codexRunning(s, true, now, new Set([s.file])), true);
  assert.equal(codexRunning(s, true, now, null), false, "no /proc to look at: only the time says");
  assert.equal(codexRunning(s, false, now, new Set([s.file])), false, "another side's processes can't be seen from here");
  assert.equal(codexRunning({ ...s, mtime: now - 60_000 }, false, now), true, "written a minute ago");
  assert.equal(codexRunning({ ...s, mtime: now - 60_000 }, true, now, null), true);
  assert.equal(codexRunning({ ...s, mtime: now - 60_000 }, true, now, new Set()), false, "written a minute ago, and closed since");
  const saved = process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID = s.id;
  try {
    assert.equal(codexRunning(s, true, now, new Set()), true, "the conversation this command runs in");
  } finally {
    if (saved === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = saved;
  }
});

test("a Codex conversation with several rollouts (after a /revert) is one entry: the newest rollout, the size of all", (t) => {
  const { root, ws } = setup(t);
  const { home, C, main } = codexHome(root, ws);
  const reverted = path.join(path.dirname(main), "rollout-2026-11-18T11-00-00-019a0000-0000-7000-8000-0000000000ff.jsonl");
  fs.copyFileSync(main, reverted);
  const [one] = listSessions({ dirs: [], codex: [{ side: "Here", home }] }).filter((x) => x.id === C);
  assert.equal(listSessions({ dirs: [], codex: [{ side: "Here", home }] }).filter((x) => x.id === C).length, 1);
  assert.equal(one.bytes, fs.statSync(main).size * 2);
});

test("sessions rm --yes deletes the idle ones and keeps the running ones, saying what each agent's user must do", (t) => {
  const s = setup(t);
  const home = path.join(s.root, "home");
  const dir: ConfigDir = { side: "Here", dir: path.join(home, ".claude") };
  const idle = "11111111-0000-0000-0000-000000000001";
  const busy = "22222222-0000-0000-0000-000000000002";
  const idleFile = session(dir, idle, lines(s.ws, idle));
  const busyFile = session(dir, busy, lines(s.ws, busy), { age: 0 });
  const codex = codexHome(s.root, s.ws); // written just now
  const res = spawnSync(process.execPath, [path.join(REPO, "cli.ts"), "sessions", "rm", "11111111", "22222222", codex.C, "--yes"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codex.home, DOTAGENTS_STATE_DIR: path.join(s.root, "state") },
  });
  const out = res.stdout + res.stderr;
  assert.ok(!fs.existsSync(idleFile), "the idle Claude Code session goes");
  assert.ok(fs.existsSync(busyFile) && fs.existsSync(codex.main), "one just written stays, with or without --yes");
  assert.match(out, /22222222 may still be open; confirm in a terminal to delete it/);
  // Only a person's confirmation lets one go that was just written, or that can't be seen
  if (process.platform === "linux") assert.match(out, /019a0000 may still be open; confirm in a terminal to delete it/);
  else assert.match(out, /019a0000 is still running; confirm in a terminal to delete it/);
});

test("each agent's source says what its sessions need before a deletion", () => {
  assert.deepEqual(sessionSources().map((x) => [x.agent, x.name]), [["claude", "Claude Code"], ["codex", "Codex"]]);
  const of = (extra: Partial<Session>) => ({ checked: true, pid: null, ...extra }) as Session;
  const claude = sessionSource("claude");
  const codex = sessionSource("codex");
  // Claude Code: running is told everywhere (or falls back on the time), and a person's word lets it go
  assert.deepEqual([claude.unsure(of({ checked: false })), claude.confirmable(of({ checked: false }))], [false, true]);
  assert.equal(claude.consequence([]), "");
  assert.equal(claude.consequence([of({ pid: 1 })]), "Claude Code is closed first");
  assert.match(claude.consequence([of({ pid: 1 }), of({})]), /first on this side, and on the other only its files go/);
  assert.match(claude.consequence([of({})]), /on the other side can't be closed from here/);
  // Codex: unsure where its processes can't be seen; seen open, no word lets it go
  assert.deepEqual([codex.unsure(of({ checked: false })), codex.confirmable(of({ checked: false }))], [true, true]);
  assert.deepEqual([codex.unsure(of({})), codex.confirmable(of({ running: true }))], [false, false]);
  assert.deepEqual([codex.unsure(of({ mtime: Date.now() })), codex.confirmable(of({ mtime: Date.now() }))], [true, true], "closed a moment ago");
  assert.equal(codex.confirmable(of({ checked: false, rolloutOpen: true })), false);
  assert.equal(codex.consequence([]), "");
  assert.match(codex.consequence([of({})]), /^Codex is not closed/);
  assert.match(claude.uncheckedNotice("Windows").message, /couldn't ask Windows/);
  assert.match(codex.uncheckedNotice("Windows").message, /can't see which Codex conversations are open on Windows/);
});

test("sessions rm sorts what is picked: idle ones go, running and unsure ones need a word, and Codex seen open is refused", () => {
  const of = (id: string, extra: Partial<Session>) => ({ id, agent: "claude", checked: true, running: false, pid: null, ...extra }) as Session;
  const idle = of("idle", {});
  const busy = of("busy", { running: true });
  const claudeUnchecked = of("claude-unchecked", { checked: false });
  const codexIdle = of("codex-idle", { agent: "codex" });
  const codexUnchecked = of("codex-unchecked", { agent: "codex", checked: false });
  const codexOpen = of("codex-open", { agent: "codex", running: true, rolloutOpen: true });
  const sorted = classifyForRm([idle, busy, claudeUnchecked, codexIdle, codexUnchecked, codexOpen]);
  const ids = (list: Session[]) => list.map((x) => x.id);
  assert.deepEqual(ids(sorted.doomed), ["idle", "claude-unchecked", "codex-idle"], "Claude Code is told everywhere, so an unchecked one is still idle");
  assert.deepEqual(ids(sorted.running), ["busy", "codex-unchecked", "codex-open"]);
  assert.deepEqual(ids(sorted.askable), ["busy", "codex-unchecked"], "a Codex conversation that can't be seen at all can be asked about");
  assert.deepEqual(ids(sorted.refused), ["codex-open"], "seen open: close it first");
});

test("a Codex and a Claude Code session of the same last activity are listed Codex first", (t) => {
  const { root, ws, here } = setup(t);
  const { home, C } = codexHome(root, ws);
  const id = "11111111-0000-0000-0000-000000000001";
  // Codex's conversation ends 2026-11-18T10:05:00Z
  session(here, id, lines(ws, id).map((l) => ({ ...l, timestamp: "2026-11-18T10:05:00.000Z" })));
  assert.deepEqual(listSessions({ dirs: [here], codex: [{ side: "Here", home }] }).map((x) => x.id).filter((x) => x === C || x === id), [C, id]);
});
