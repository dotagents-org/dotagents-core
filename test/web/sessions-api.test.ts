// The sessions routes of the start API (GET /api/sessions, POST /api/sessions/archive and
// /delete), against fake Claude Code and Codex sessions in temporary folders: the real ones are
// never read, and Codex's own delete is a fake.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { ConfigDir } from "../../core/sessions/sessions.ts";
import { sessionRecords } from "../../core/sessions/session-view.ts";
import type { Action } from "../../surfaces/web/server.ts";
import { startServer } from "../../surfaces/web/server.ts";
import { type SessionsOptions, perform } from "../../surfaces/web/session-work.ts";
import { type SessionRunner, archiveSession, childRunner, removeSession, sessionsList } from "../../surfaces/web/sessions.ts";
import { startActions } from "../../surfaces/web/actions.ts";
import { quiet } from "../helpers.ts";

const CLAUDE_OLD = "aaaaaaaa-0000-0000-0000-000000000001";
const CLAUDE_BUSY = "bbbbbbbb-0000-0000-0000-000000000002";
const CLAUDE_ELSEWHERE = "cccccccc-0000-0000-0000-000000000003";
const CODEX = "019a0000-0000-7000-8000-00000000000c";
const HOUR = 3_600_000;

async function setup(t: TestContext) {
  quiet();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-web-sessions-"));
  const ws = path.join(root, "ws");
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(ws);
  fs.mkdirSync(elsewhere);
  const here: ConfigDir = { side: "Here", dir: path.join(root, "claude") };
  const project = path.join(here.dir, "projects", "slug");
  const claude = (id: string, cwd: string, age: number, project = path.join(here.dir, "projects", "slug")) => {
    fs.mkdirSync(path.join(project, id), { recursive: true });
    const file = path.join(project, `${id}.jsonl`);
    fs.writeFileSync(file, [
      { type: "user", sessionId: id, cwd, timestamp: "2026-01-02T10:00:00.000Z", message: { role: "user", content: "Plan the release" } },
      { type: "assistant", sessionId: id, cwd, timestamp: "2026-01-02T10:05:00.000Z", message: { id: "m1", content: [{ type: "text", text: "Sure." }] } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");
    const at = new Date(Date.now() - age);
    fs.utimesSync(file, at, at);
    return file;
  };
  const files = { old: claude(CLAUDE_OLD, ws, HOUR), busy: claude(CLAUDE_BUSY, ws, 0), elsewhere: claude(CLAUDE_ELSEWHERE, elsewhere, HOUR) };
  const codexHome = path.join(root, "codex");
  const day = path.join(codexHome, "sessions", "2026", "11", "18");
  fs.mkdirSync(day, { recursive: true });
  const rollout = path.join(day, `rollout-2026-11-18T10-00-00-${CODEX}.jsonl`);
  fs.writeFileSync(rollout, [
    { timestamp: "2026-11-18T10:00:00Z", type: "session_meta", payload: { id: CODEX, cwd: ws, creator_user_id: "user-hopper" } },
    { timestamp: "2026-11-18T10:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "add the cart" }] } },
    { timestamp: "2026-11-18T10:05:00Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  // An hour old: a rollout written a minute ago counts as running
  fs.utimesSync(rollout, new Date(Date.now() - HOUR), new Date(Date.now() - HOUR));
  const deleted: string[] = [];
  const options: SessionsOptions = {
    list: { dirs: [here], codex: [{ side: "Here", home: codexHome }], running: () => new Set() as never, peerRunning: () => null },
    labels: () => new Map([["user-hopper", "hopper"]]),
    delete: {
      codex: (id) => (deleted.push(id), true),
      probe: () => ({ open: new Set(), complete: true }),
    },
  };
  // The work in this process, on the fake folders; the real server hands it to a child process
  const runner: SessionRunner = (op, args) => perform(op, args, options);
  const server = await startServer({
    port: 0,
    token: "secret",
    read: () => ({ usage: true }),
    reads: { sessions: sessionsList(runner) },
    actions: { "sessions/archive": archiveSession(runner), "sessions/delete": removeSession(runner) },
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const call = async (method: string, route: string, body?: object, token: string | null = "secret") => {
    const res = await fetch(`${server.url}${route}`, { method, headers: { ...(token ? { "x-dotagents-token": token } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : text };
  };
  return { root, ws, elsewhere, files, rollout, deleted, options, call, here, project, claude };
}

test("GET /api/sessions lists a workspace's or every project's sessions, both agents, as `sessions --json` shapes them", async (t) => {
  const s = await setup(t);
  const here = await s.call("GET", `sessions?under=${encodeURIComponent(s.ws)}`);
  assert.equal(here.status, 200);
  assert.equal(here.body.apiVersion, 3);
  assert.deepEqual(here.body.warnings, []);
  assert.deepEqual(here.body.sessions.map((x: { id: string }) => x.id).sort(), [CLAUDE_OLD, CLAUDE_BUSY, CODEX].sort());
  const codex = here.body.sessions.find((x: { id: string }) => x.id === CODEX);
  assert.deepEqual([codex.agent, codex.title, codex.accounts, codex.running, codex.file], ["codex", "add the cart", [{ uuid: "user-hopper", label: "hopper" }], false, s.rollout]);
  assert.equal(here.body.sessions.find((x: { id: string }) => x.id === CLAUDE_BUSY).running, false, "written a minute ago, but no process runs it");
  const all = await s.call("GET", "sessions?all=1");
  assert.equal(all.body.sessions.length, 4);
  // The same fields, in the same order, as the command prints
  assert.deepEqual(Object.keys(codex), ["id", "agent", "side", "title", "cwd", "started", "ended", "bytes", "accounts", "shared", "running", "file"]);
  assert.deepEqual(sessionRecords([], new Map()), []);
  assert.equal((await s.call("GET", `sessions?under=${encodeURIComponent(s.elsewhere)}`)).body.sessions.length, 1);
});

test("GET /api/sessions needs the token and an absolute existing folder or all=1", async (t) => {
  const s = await setup(t);
  assert.equal((await s.call("GET", "sessions?all=1", undefined, null)).status, 401);
  assert.equal((await s.call("GET", "sessions?all=1", undefined, "wrong")).status, 401);
  for (const query of ["", "?under=relative/dir", `?under=${encodeURIComponent(path.join(s.root, "missing"))}`, `?under=${encodeURIComponent(s.files.old)}`, "?all=0"]) {
    const res = await s.call("GET", `sessions${query}`);
    assert.equal(res.status, 400, query);
    assert.equal(res.body.ok, false);
  }
  assert.equal((await s.call("POST", "sessions", {})).status, 405);
});

test("the start actions carry both session actions, and a server without a sessions reader answers 404", async (t) => {
  assert.deepEqual(Object.keys(startActions().actions).filter((k) => k.startsWith("sessions/")).sort(), ["sessions/archive", "sessions/delete"]);
  const bare = await startServer({ port: 0, token: "secret", read: () => ({}) });
  t.after(() => bare.close());
  assert.equal((await fetch(`${bare.url}sessions?all=1`, { headers: { "x-dotagents-token": "secret" } })).status, 404);
});

test("POST /api/sessions/archive writes the archive into <under>/.artifacts/sessions/, for a Claude and a Codex session", async (t) => {
  const s = await setup(t);
  const claude = await s.call("POST", "sessions/archive", { id: CLAUDE_OLD, agent: "claude", under: s.ws });
  assert.equal(claude.status, 200, JSON.stringify(claude.body));
  assert.equal(claude.body.path, path.join(s.ws, ".artifacts", "sessions", `2026-01-02-${CLAUDE_OLD}.md`));
  assert.match(fs.readFileSync(claude.body.path, "utf8"), /Plan the release/);
  const codex = await s.call("POST", "sessions/archive", { id: CODEX, agent: "codex", under: s.ws });
  assert.equal(codex.status, 200, JSON.stringify(codex.body));
  assert.equal(codex.body.path, path.join(s.ws, ".artifacts", "sessions", `2026-11-18-${CODEX}.md`));
  assert.match(fs.readFileSync(codex.body.path, "utf8"), /add the cart/);
  // The conversation stays where it was, and archiving again overwrites
  assert.ok(fs.existsSync(s.files.old) && fs.existsSync(s.rollout));
  assert.equal((await s.call("POST", "sessions/archive", { id: CLAUDE_OLD, agent: "claude", under: s.ws })).status, 200);
});

test("the archive and delete routes refuse bad bodies, unknown sessions and a missing token", async (t) => {
  const s = await setup(t);
  const good = { id: CLAUDE_OLD, agent: "claude", under: s.ws };
  assert.equal((await s.call("POST", "sessions/archive", good, null)).status, 401);
  assert.equal((await s.call("POST", "sessions/delete", good, null)).status, 401);
  const bad: [string, object, number][] = [
    ["archive", { ...good, id: "../../etc/passwd" }, 400],
    ["archive", { ...good, id: "one" }, 400],
    ["archive", { ...good, id: 7 }, 400],
    ["archive", { ...good, agent: "opencode" }, 400],
    ["archive", { id: good.id, under: good.under }, 400],
    ["archive", { ...good, under: "relative" }, 400],
    ["archive", { ...good, under: path.join(s.root, "missing") }, 400],
    ["archive", { ...good, under: s.files.old }, 400],
    ["archive", { ...good, under: undefined }, 400],
    ["archive", { ...good, id: "dddddddd-0000-0000-0000-000000000004" }, 404],
    ["archive", { ...good, agent: "codex" }, 404],
    ["delete", { ...good, id: "../x" }, 400],
    ["delete", { ...good, agent: "gemini" }, 400],
    ["delete", { ...good, id: "dddddddd-0000-0000-0000-000000000004" }, 404],
    ["delete", { ...good, agent: "codex" }, 404],
  ];
  for (const [route, body, status] of bad) assert.equal((await s.call("POST", `sessions/${route}`, body)).status, status, `${route} ${JSON.stringify(body)}`);
  assert.deepEqual(fs.readdirSync(s.ws), [], "nothing was written into the folder");
  assert.ok(fs.existsSync(s.files.old));
  assert.equal((await s.call("POST", "sessions/archive", [1])).status, 400);
});

test("POST /api/sessions/delete deletes a session, and refuses one just written with the reason `sessions rm` gives", async (t) => {
  const s = await setup(t);
  const gone = await s.call("POST", "sessions/delete", { id: CLAUDE_OLD, agent: "claude" });
  assert.deepEqual([gone.status, gone.body.ok], [200, true]);
  assert.equal(fs.existsSync(s.files.old), false);
  assert.equal(fs.existsSync(path.join(path.dirname(s.files.old), CLAUDE_OLD)), false, "what Claude Code keeps beside it goes too");
  // Written a minute ago: it may still be open
  const busy = await s.call("POST", "sessions/delete", { id: CLAUDE_BUSY, agent: "claude" });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.detail, "bbbbbbbb may still be open; confirm in a terminal to delete it");
  assert.ok(fs.existsSync(s.files.busy));
  assert.deepEqual(s.deleted, []);
  const codex = await s.call("POST", "sessions/delete", { id: CODEX, agent: "codex" });
  if (process.platform === "linux") {
    assert.deepEqual([codex.status, codex.body.ok], [200, true]);
    assert.deepEqual(s.deleted, [CODEX], "through Codex's own delete");
  } else {
    // Without /proc, whether Codex has it open is unknown, and the API never gives a person's confirmation
    assert.equal(codex.status, 409);
    assert.equal(codex.body.detail, "019a0000 may still be open; confirm in a terminal to delete it");
    assert.deepEqual(s.deleted, []);
  }
  // Gone now
  assert.equal((await s.call("POST", "sessions/delete", { id: CLAUDE_OLD, agent: "claude" })).status, 404);
});

test("a Codex session written a minute ago is refused too, and Codex's delete is not asked", async (t) => {
  const s = await setup(t);
  fs.utimesSync(s.rollout, new Date(), new Date());
  const res = await s.call("POST", "sessions/delete", { id: CODEX, agent: "codex" });
  assert.equal(res.status, 409);
  assert.match(res.body.detail, process.platform === "linux" ? /^019a0000 may still be open; confirm in a terminal to delete it$/ : /^019a0000 is still running; confirm in a terminal to delete it$/);
  assert.deepEqual(s.deleted, []);
  assert.ok(fs.existsSync(s.rollout));
});

test("a confirmed deletion takes a session closed a moment ago, of either agent, and nothing of the others", async (t) => {
  const s = await setup(t);
  fs.utimesSync(s.rollout, new Date(), new Date());
  const claude = await s.call("POST", "sessions/delete", { id: CLAUDE_BUSY, agent: "claude", confirmed: true });
  assert.deepEqual([claude.status, claude.body.ok], [200, true], claude.body.detail);
  assert.equal(fs.existsSync(s.files.busy), false);
  assert.equal(fs.existsSync(path.join(s.project, CLAUDE_BUSY)), false);
  assert.ok(fs.existsSync(s.files.old) && fs.existsSync(s.files.elsewhere), "the other conversations stay");
  assert.deepEqual(s.deleted, []);
  const codex = await s.call("POST", "sessions/delete", { id: CODEX, agent: "codex", confirmed: true });
  assert.deepEqual([codex.status, codex.body.ok], [200, true], codex.body.detail);
  assert.deepEqual(s.deleted, [CODEX]);
  const listed = await s.call("GET", `sessions?under=${encodeURIComponent(s.ws)}`);
  assert.ok(!listed.body.sessions.some((x: { id: string }) => x.id === CLAUDE_BUSY), "it is out of the next listing");
});

test("a session seen running is kept even when confirmed, and its process is left alone", async (t) => {
  const s = await setup(t);
  fs.mkdirSync(path.join(s.here.dir, "sessions"));
  fs.writeFileSync(path.join(s.here.dir, "sessions", "100.json"), JSON.stringify({ pid: 100, sessionId: CLAUDE_OLD }));
  s.options.list!.running = () => true;
  s.options.delete!.stop = () => assert.fail("nothing is stopped");
  const res = await s.call("POST", "sessions/delete", { id: CLAUDE_OLD, agent: "claude", confirmed: true });
  assert.deepEqual([res.status, res.body.detail], [409, "aaaaaaaa is still running; close it first"]);
  assert.ok(fs.existsSync(s.files.old));
});

test("only `confirmed: true` confirms a deletion", async (t) => {
  const s = await setup(t);
  for (const confirmed of ["true", 1, null, {}]) {
    assert.equal((await s.call("POST", "sessions/delete", { id: CLAUDE_BUSY, agent: "claude", confirmed })).status, 400);
  }
  assert.equal((await s.call("POST", "sessions/delete", { id: CLAUDE_BUSY, agent: "claude", confirmed: false })).status, 409);
  assert.ok(fs.existsSync(s.files.busy));
});

test("archive and delete read only the transcript they were asked for", async (t) => {
  const s = await setup(t);
  const read = fs.readFileSync;
  const opened: string[] = [];
  t.mock.method(fs, "readFileSync", ((file: fs.PathOrFileDescriptor, ...rest: []) => {
    if (String(file).endsWith(".jsonl")) opened.push(path.basename(String(file), ".jsonl"));
    return read(file, ...rest);
  }) as typeof fs.readFileSync);
  assert.equal((await s.call("POST", "sessions/archive", { id: CLAUDE_OLD.toUpperCase(), agent: "claude", under: s.ws })).status, 200);
  assert.equal((await s.call("POST", "sessions/delete", { id: CLAUDE_OLD, agent: "claude" })).status, 200);
  assert.deepEqual([...new Set(opened)], [CLAUDE_OLD]);
});

// The other side's Claude Code folder, as the list reaches it: a ConfigDir with a peer, whose
// sessions carry the other side's own paths.
function otherSide(s: Awaited<ReturnType<typeof setup>>, id: string, age = HOUR) {
  const dir = path.join(s.root, "peer-claude");
  const peer = { name: "There", home: path.join(s.root, "peer"), nativeHome: "C:\\Users\\me" };
  s.options.list!.dirs = [s.here, { side: "There", dir, peer }];
  const project = path.join(dir, "projects", "slug");
  fs.mkdirSync(path.join(project, id), { recursive: true });
  const file = path.join(project, `${id}.jsonl`);
  fs.writeFileSync(file, [
    { type: "user", sessionId: id, cwd: "C:\\Users\\me\\app", timestamp: "2026-02-03T10:00:00.000Z", message: { role: "user", content: "Fix the other side" } },
    { type: "assistant", sessionId: id, cwd: "C:\\Users\\me\\app", timestamp: "2026-02-03T10:05:00.000Z", message: { id: "m1", content: [{ type: "text", text: "Fixed." }] } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  const at = new Date(Date.now() - age);
  fs.utimesSync(file, at, at);
  return file;
}

test("an other-side session is archived under `under`, from the file the peer path reaches", async (t) => {
  const s = await setup(t);
  const PEER = "eeeeeeee-0000-0000-0000-000000000005";
  const file = otherSide(s, PEER);
  const listed = await s.call("GET", "sessions?all=1");
  assert.deepEqual(listed.body.sessions.filter((x: { side: string }) => x.side === "There").map((x: { id: string; file: string }) => [x.id, x.file]), [[PEER, file]]);
  const res = await s.call("POST", "sessions/archive", { id: PEER, agent: "claude", side: "There", under: s.ws });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.path, path.join(s.ws, ".artifacts", "sessions", `2026-02-03-${PEER}.md`));
  assert.match(fs.readFileSync(res.body.path, "utf8"), /Fix the other side/);
  // On its own, without a side, it is the only one with that id
  assert.equal((await s.call("POST", "sessions/archive", { id: PEER, agent: "claude", under: s.ws })).status, 200);
  assert.equal((await s.call("POST", "sessions/archive", { id: PEER, agent: "claude", side: "Here", under: s.ws })).status, 404);
});

test("the same conversation on both sides asks for a side, in archive and in delete", async (t) => {
  const s = await setup(t);
  const copy = otherSide(s, CLAUDE_OLD);
  for (const [route, extra] of [["archive", { under: s.ws }], ["delete", {}]] as const) {
    const res = await s.call("POST", `sessions/${route}`, { id: CLAUDE_OLD, agent: "claude", ...extra });
    assert.equal(res.status, 409, route);
    assert.match(res.body.detail, /^aaaaaaaa is on both sides \((Here, There|There, Here)\); say which with "side"$/);
  }
  assert.ok(fs.existsSync(s.files.old) && fs.existsSync(copy), "nothing went");
  // With a side, only that one goes
  const gone = await s.call("POST", "sessions/delete", { id: CLAUDE_OLD, agent: "claude", side: "There" });
  assert.deepEqual([gone.status, gone.body.ok], [200, true]);
  assert.equal(fs.existsSync(copy), false);
  assert.ok(fs.existsSync(s.files.old), "the other side's copy stays");
  assert.equal((await s.call("POST", "sessions/archive", { id: CLAUDE_OLD, agent: "claude", under: s.ws })).status, 200, "one left, no side needed");
  assert.equal((await s.call("POST", "sessions/delete", { id: CLAUDE_OLD, agent: "claude", side: 7 })).status, 400);
});

test("an archive the script refuses answers 409 with its error", async (t) => {
  const s = await setup(t);
  // A /revert leaves two rollouts for one conversation, which no one file holds
  const twin = path.join(path.dirname(s.rollout), `rollout-2026-11-18T11-00-00-${CODEX}.jsonl`);
  fs.copyFileSync(s.rollout, twin);
  fs.utimesSync(twin, new Date(Date.now() - HOUR), new Date(Date.now() - HOUR));
  const res = await s.call("POST", "sessions/archive", { id: CODEX, agent: "codex", under: s.ws });
  assert.equal(res.status, 409);
  assert.match(res.body.detail, /2 rollouts carry the conversation/);
  assert.deepEqual(fs.readdirSync(s.ws), []);
});

test("a listing that throws answers 500 with its error, and the server goes on", async (t) => {
  const server = await startServer({
    port: 0,
    token: "secret",
    read: () => ({ usage: true }),
    reads: { sessions: sessionsList(async () => { throw new Error("the peer fell over"); }) },
    actions: { "sessions/delete": removeSession(async () => { throw new Error("the peer fell over"); }) },
  });
  t.after(() => server.close());
  const headers = { "x-dotagents-token": "secret" };
  const list = await fetch(`${server.url}sessions?all=1`, { headers });
  assert.equal(list.status, 500);
  assert.deepEqual(await list.json(), { apiVersion: 3, error: "the peer fell over" });
  const del = await fetch(`${server.url}sessions/delete`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ id: CLAUDE_OLD, agent: "claude" }) });
  assert.equal(del.status, 500);
  assert.equal((await fetch(`${server.url}usage`, { headers })).status, 200);
});

test("the usage read answers while a slow listing runs", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const slow: SessionRunner = async () => (await gate, { status: 200, body: { sessions: [], warnings: [] } });
  const server = await startServer({ port: 0, token: "secret", read: () => ({ usage: true }), reads: { sessions: sessionsList(slow) } });
  t.after(() => server.close());
  const headers = { "x-dotagents-token": "secret" };
  const listing = fetch(`${server.url}sessions?all=1`, { headers });
  const usage = await fetch(`${server.url}usage`, { headers });
  assert.equal(usage.status, 200);
  assert.equal(((await usage.json()) as { usage: boolean }).usage, true);
  release();
  assert.equal((await listing).status, 200);
});

test("the default runner works in a process of its own, on the folders Claude Code and Codex use", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-web-child-"));
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
    fs.rmSync(root, { recursive: true, force: true });
  });
  Object.assign(process.env, { HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, "codex") });
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws);
  const project = path.join(root, ".claude", "projects", "slug");
  fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, `${CLAUDE_OLD}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: "user", sessionId: CLAUDE_OLD, cwd: ws, timestamp: "2026-01-02T10:00:00.000Z", message: { role: "user", content: "Plan the release" } })}\n`);
  fs.utimesSync(file, new Date(Date.now() - HOUR), new Date(Date.now() - HOUR));
  const listed = await childRunner("list", { under: ws });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual((listed.body as { sessions: { id: string; title: string }[] }).sessions.map((x) => [x.id, x.title]), [[CLAUDE_OLD, "Plan the release"]]);
  const archived = await childRunner("archive", { id: CLAUDE_OLD, agent: "claude", under: ws });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.ok(fs.existsSync((archived.body as { path: string }).path));
  const gone: Action = await childRunner("delete", { id: CLAUDE_OLD, agent: "claude" });
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.equal(fs.existsSync(file), false);
  assert.equal((await childRunner("delete", { id: CLAUDE_OLD, agent: "claude" })).status, 404);
});
