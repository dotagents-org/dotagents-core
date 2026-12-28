// The switch (ADR 0010): each account has a folder of its own, and the switch only writes down which one
// new sessions open in, on both sides. Fake credentials only.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { loadCurrent, saveMachine, saveProfile } from "../../core/machine/machine-state.ts";
import { loginProfile } from "../../core/accounts/login.ts";
import { type PeerSwitch, currentChanged, peerFailure, peerSwitch, switchProfile } from "../../core/accounts/switch.ts";
import { verifyLogins } from "../../core/accounts/profiles.ts";
import { type SignIn, currentProfile, providerById } from "../../core/accounts/providers.ts";
import { loginMark } from "../../core/accounts/providers/claude-store.ts";
import { state } from "../../core/state.ts";
import { REPO, quiet } from "../helpers.ts";

// work in ~/.claude and personal in its own folder, both signed in.
function machine(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-switch-"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DOTAGENTS_STATE_DIR: process.env.DOTAGENTS_STATE_DIR };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, DOTAGENTS_STATE_DIR: path.join(home, "state") });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    state.dryRun = false;
    fs.rmSync(home, { recursive: true, force: true });
  });
  quiet();
  saveProfile({ name: "work", configDir: path.join(home, ".claude"), color: "#D77655", default: true });
  saveProfile({ name: "personal", configDir: path.join(home, ".claude-personal"), color: "#376B80" });
  login(path.join(home, ".claude"), path.join(home, ".claude.json"), "uuid-work", "work1", { numStartups: 7 });
  login(path.join(home, ".claude-personal"), path.join(home, ".claude-personal", ".claude.json"), "uuid-personal", "personal1");
  return home;
}

const creds = (token: string) => JSON.stringify({ claudeAiOauth: { accessToken: `at-${token}`, refreshToken: `rt-${token}`, expiresAt: 1 } });
const account = (uuid: string) => ({ accountUuid: uuid, emailAddress: `${uuid}@example.com` });

// A login in a folder: its .credentials.json and the oauthAccount of its state file.
function login(dir: string, stateFile: string, uuid: string, token: string, extra: Record<string, unknown> = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".credentials.json"), creds(token));
  const current = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
  fs.writeFileSync(stateFile, JSON.stringify({ ...current, ...extra, oauthAccount: account(uuid) }));
}

const token = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, ".credentials.json"), "utf8")).claudeAiOauth.refreshToken;
const noPeer: PeerSwitch = () => null;
const current = () => currentProfile(providerById("claude"))?.name;

test("a switch writes down the account new sessions open in, with the variable that opens it, and touches no login", (t) => {
  const home = machine(t);
  const logins = () => [".claude/.credentials.json", ".claude.json", ".claude-personal/.credentials.json", ".claude-personal/.claude.json"].map((f) => fs.readFileSync(path.join(home, f), "utf8"));
  const before = logins();
  assert.equal(current(), "work", "with nothing chosen, the one in ~/.claude");
  assert.deepEqual(switchProfile({ name: "personal", peer: noPeer }), { changed: true, otherChanged: false });
  assert.equal(current(), "personal");
  assert.deepEqual(loadCurrent().claude, { profile: "personal", env: { CLAUDE_CONFIG_DIR: path.join(home, ".claude-personal") } });
  switchProfile({ name: "work", peer: noPeer });
  assert.deepEqual(loadCurrent().claude, { profile: "work", env: { CLAUDE_CONFIG_DIR: null } }, "~/.claude is opened with the variable away: set, Claude Code keeps its state in another file");
  assert.deepEqual(logins(), before);
});

test("the current account chosen again changes nothing, and a dry run writes nothing", (t) => {
  const home = machine(t);
  switchProfile({ name: "work", peer: noPeer });
  const events = quiet();
  assert.deepEqual(switchProfile({ name: "work", peer: noPeer }), { changed: false, otherChanged: false });
  assert.ok(events.every((e) => e.kind !== "result" || e.status === "ok"));
  const before = fs.readFileSync(path.join(home, "state", "current.json"), "utf8");
  quiet({ dryRun: true });
  switchProfile({ name: "personal", peer: () => assert.fail("the other side isn't asked in a dry run") });
  assert.equal(fs.readFileSync(path.join(home, "state", "current.json"), "utf8"), before);
});

test("a profile that isn't signed in can't be chosen, nor any while two share a folder", (t) => {
  const home = machine(t);
  fs.rmSync(path.join(home, ".claude-personal", ".credentials.json"));
  assert.throws(() => switchProfile({ name: "personal", peer: noPeer }), /personal isn't signed in on .*dotagents login personal/);
  assert.throws(() => switchProfile({ name: "nobody", peer: noPeer }), /There is no Claude profile named nobody/);
  saveProfile({ name: "personal", configDir: path.join(home, ".claude"), color: "#376B80" });
  assert.throws(() => switchProfile({ name: "personal", peer: noPeer }), /dotagents install/);
  assert.equal(current(), "work");
});

test("the switch reaches the other side too, unless --here", (t) => {
  machine(t);
  const calls: string[] = [];
  const peer: PeerSwitch = (name, expect) => (calls.push(`${name} ${expect}`), { ok: true, detail: "" });
  switchProfile({ name: "personal", peer });
  assert.deepEqual(calls, ["personal uuid-personal"], "the other side is told which account the profile holds here");
  switchProfile({ name: "work", peer, here: true });
  assert.deepEqual(calls, ["personal uuid-personal"]);
  // The other side's switch: a profile of that name holding another account is refused
  assert.throws(() => switchProfile({ name: "personal", here: true, expect: "uuid-someone-else" }), /personal on .* holds another Claude account than personal on the other side/);
  assert.equal(current(), "work");
  switchProfile({ name: "personal", here: true, expect: "uuid-personal" });
  assert.equal(current(), "personal");
});

test("a failure on the other side reads as one line: an older dotagents says how to update it", () => {
  const nodeTrace = "file:///D:/x/core/common.ts:268\n    throw new Error(`x`);\n\nError: Missing value for --here\n    at parseArgs (file:///D:/x)\n\nNode.js v24.20.0";
  assert.match(peerFailure(nodeTrace), /doesn't know switch yet.*dotagents update/);
  assert.match(peerFailure("dotagents: Unknown command 'switch'. Run: dotagents --help"), /doesn't know switch yet/);
  const tooOld = "file:///x/cli.ts:1\nTypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension \".ts\" for /x/cli.ts\n    at defaultLoad (node:internal)\n}\n\nNode.js v22.22.1";
  assert.equal(peerFailure(tooOld), 'Unknown file extension ".ts" for /x/cli.ts');
  assert.equal(peerFailure("✗ dotagents: There is no login saved for work: put it in the slot"), "There is no login saved for work: put it in the slot");
});

test("the checklist says when each profile's login expires, warning a week ahead and failing once it has", async (t) => {
  const home = machine(t);
  const day = 86_400_000;
  const now = new Date("2026-10-30T12:00:00Z");
  const withExpiry = (token: string, ms: number) => JSON.stringify({ claudeAiOauth: { accessToken: `at-${token}`, refreshToken: `rt-${token}`, expiresAt: 1, refreshTokenExpiresAt: ms } });
  login(path.join(home, ".claude"), path.join(home, ".claude.json"), "uuid-work", "work1");
  fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), withExpiry("work1", now.getTime() + 20 * day));
  login(path.join(home, ".claude-personal"), path.join(home, ".claude-personal", ".claude.json"), "uuid-personal", "p1");
  fs.writeFileSync(path.join(home, ".claude-personal", ".credentials.json"), withExpiry("p1", now.getTime() + 3 * day));
  let events = quiet();
  verifyLogins(now);
  const text = (k: string) => events.filter((e) => e.kind === k).map((e) => ("text" in e ? e.text : "")).join("\n");
  assert.match(text("check"), /work on [^:]*: login good, until Nov 19/, "the same shape as a ChatGPT login's line");
  assert.match(text("warning"), /personal.*expires in 3 days/);
  assert.equal(state.problems, 0);
  fs.writeFileSync(path.join(home, ".claude-personal", ".credentials.json"), withExpiry("p1", now.getTime() - day));
  events = quiet();
  verifyLogins(now);
  assert.equal(state.problems, 1);
  assert.match(text("check"), /personal.*expired/);
});

// The live usage marks the login Anthropic refused (core/accounts/providers/claude-usage.ts); the mark
// holds until a new sign-in or a renewal brings another.
const refuse = (home: string, name: string, token: string) => {
  fs.mkdirSync(path.join(home, "state", "usage"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "usage", `${name}.json`), JSON.stringify({ version: 1, refused: loginMark(creds(token)), error: "Anthropic refused the login (401); sign in again" }));
};

test("a login Anthropic refused fails the checklist and warns on a switch, until it is signed in again", (t) => {
  const home = machine(t);
  refuse(home, "personal", "personal1");
  let events = quiet();
  verifyLogins();
  const text = (k: string) => events.filter((e) => e.kind === k).map((e) => ("text" in e ? e.text : "")).join("\n");
  assert.equal(state.problems, 1);
  assert.match(text("check"), /personal on .*: Anthropic refused the login/);
  events = quiet();
  switchProfile({ name: "personal", peer: noPeer });
  assert.match(text("warning"), /personal.*refused/);
  assert.equal(current(), "personal", "it still switches");
  // Signed in again: a new refresh token.
  fs.writeFileSync(path.join(home, ".claude-personal", ".credentials.json"), creds("personal2"));
  quiet();
  verifyLogins();
  assert.equal(state.problems, 0);
});

test("a folder that names an account but has no credentials fails the checklist, on either side", (t) => {
  const home = machine(t);
  const peerHome = path.join(home, "peer");
  login(path.join(peerHome, ".claude-personal"), path.join(peerHome, ".claude-personal", ".claude.json"), "uuid-personal", "personal1");
  fs.mkdirSync(path.join(peerHome, ".config", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(peerHome, ".config", "dotagents", "profiles.json"), JSON.stringify({ version: 4, profiles: [{ name: "personal", configDir: "C:\\Users\\me\\.claude-personal", color: "#376B80" }] }));
  saveMachine({ peer: { name: "Windows", home: peerHome, nativeHome: "C:\\Users\\me" } });
  quiet();
  verifyLogins();
  assert.equal(state.problems, 0);
  fs.rmSync(path.join(peerHome, ".claude-personal", ".credentials.json"));
  const events = quiet();
  verifyLogins();
  assert.deepEqual(events.filter((e) => e.kind === "check" && !e.passed).map((e) => ("text" in e ? e.text : "")), ["personal on Windows: signed out"]);
  fs.rmSync(path.join(home, ".claude", ".credentials.json"));
  quiet();
  verifyLogins();
  assert.equal(state.problems, 2);
});

// Stands in for `claude auth login`: signs the folder it is given in to an account with a new token.
const signsIn = (uuid: string, token: string, seen: string[] = []): SignIn => (home) => {
  seen.push(home);
  login(home, path.join(home, ".claude.json"), uuid, token);
  return { ok: true, detail: "" };
};

test("login signs a profile in through a temporary folder, into its own, and leaves the others alone", async (t) => {
  const home = machine(t);
  const seen: string[] = [];
  await loginProfile({ name: "personal", run: { claude: signsIn("uuid-personal", "personal2", seen) } });
  assert.equal(token(path.join(home, ".claude-personal")), "rt-personal2");
  assert.equal(token(path.join(home, ".claude")), "rt-work1");
  assert.ok(!seen[0].startsWith(home) && !fs.existsSync(seen[0]), "the temporary folder is gone");
  await loginProfile({ name: "work", run: { claude: signsIn("uuid-work", "work2") } });
  assert.equal(token(path.join(home, ".claude")), "rt-work2");
  const stateFile = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
  assert.deepEqual([stateFile.numStartups, stateFile.oauthAccount.accountUuid], [7, "uuid-work"], "the rest of .claude.json stays");
  assert.ok(!fs.existsSync(path.join(home, ".claude", ".claude.json")), "the state of ~/.claude is next to it");
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(home, ".claude", ".credentials.json")).mode & 0o777, 0o600);
});

test("login refuses an account other than the profile's, or another profile's, and keeps nothing", async (t) => {
  const home = machine(t);
  for (const uuid of ["uuid-work", "uuid-stranger"]) await assert.rejects(loginProfile({ name: "personal", run: { claude: signsIn(uuid, "x") } }), /not personal's account/);
  await assert.rejects(loginProfile({ name: "personal", run: { claude: () => ({ ok: false, detail: "exit 1" }) } }), /didn't finish/);
  assert.equal(token(path.join(home, ".claude-personal")), "rt-personal1");
  // A profile with no login yet takes a new account, never one another profile has
  fs.rmSync(path.join(home, ".claude-personal"), { recursive: true });
  await assert.rejects(loginProfile({ name: "personal", run: { claude: signsIn("uuid-work", "x") } }), /not personal's account/);
  await loginProfile({ name: "personal", run: { claude: signsIn("uuid-stranger", "new1") } });
  assert.equal(token(path.join(home, ".claude-personal")), "rt-new1");
});

test("login --all signs in only the profiles whose login runs out within a week; a dry run signs in none", async (t) => {
  const home = machine(t);
  const day = 86_400_000;
  const now = new Date();
  const withExpiry = (token: string, ms: number) => JSON.stringify({ claudeAiOauth: { accessToken: `at-${token}`, refreshToken: `rt-${token}`, expiresAt: 1, refreshTokenExpiresAt: ms } });
  fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), withExpiry("work1", now.getTime() + 20 * day));
  fs.writeFileSync(path.join(home, ".claude-personal", ".credentials.json"), withExpiry("p1", now.getTime() + 3 * day));
  const seen: string[] = [];
  quiet({ dryRun: true });
  await loginProfile({ all: true, now, run: { claude: signsIn("uuid-personal", "p2", seen) } });
  assert.equal(seen.length, 0, "a dry run runs no sign-in");
  quiet();
  await loginProfile({ all: true, now, run: { claude: signsIn("uuid-personal", "p2", seen) } });
  assert.equal(seen.length, 1, "only personal, which runs out in 3 days");
  assert.deepEqual([token(path.join(home, ".claude")), token(path.join(home, ".claude-personal"))], ["rt-work1", "rt-p2"]);
});

test("the other side's switch is told to have changed by its report line, plain or drawn for a terminal", () => {
  assert.equal(currentChanged("updated      C:/Users/me/.config/dotagents/current.json  (now work)\n"), true);
  assert.equal(currentChanged("\x1b[32m  ✓ updated     \x1b[0m C:/Users/me/.config/dotagents/current.json  \x1b[2mnow work\x1b[0m\r\n"), true);
  assert.equal(currentChanged("ok           C:/Users/me/.config/dotagents/current.json  (work is already the current one)\n"), false);
});

test("the command line takes --expect, as the other side's switch is run", (t) => {
  const home = machine(t);
  const run = spawnSync(process.execPath, [path.join(REPO, "cli.ts"), "switch", "nobody", "--here", "--expect", "uuid-x"], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, DOTAGENTS_STATE_DIR: path.join(home, "state") } });
  assert.doesNotMatch(run.stderr, /Unknown option/);
  assert.match(run.stderr, /There is no Claude profile named nobody/);
});

test("the other side is never switched by name alone: an account to check it by is needed", (t) => {
  const home = machine(t);
  saveMachine({ peer: { name: "Windows", home: path.join(home, "peer"), nativeHome: "C:\\Users\\me" } });
  for (const expect of [undefined, "", "a b", "x;rm"]) {
    const answer = peerSwitch("work", expect);
    assert.deepEqual([answer?.ok, answer?.changed], [false, false], String(expect));
    assert.match(answer!.detail, /can't tell which account work holds here/);
  }
});

// Whether the current account is another now, on either side: what the start API tells the sessions.
type Peer = ReturnType<PeerSwitch>;
const cases: { label: string; name: string; peer: Peer; here?: boolean; dryRun?: boolean; next: boolean }[] = [
  { label: "changed here, no peer", name: "personal", peer: null, next: true },
  { label: "changed here, --here", name: "personal", peer: { ok: true, detail: "", changed: false }, here: true, next: true },
  { label: "already current, no peer", name: "work", peer: null, next: false },
  { label: "already current, --here", name: "work", peer: { ok: true, detail: "", changed: true }, here: true, next: false },
  { label: "already current, dry run", name: "work", peer: { ok: true, detail: "", changed: true }, dryRun: true, next: false },
  { label: "dry run of a change", name: "personal", peer: { ok: true, detail: "", changed: true }, dryRun: true, next: false },
  { label: "other side ok and changed", name: "work", peer: { ok: true, detail: "", changed: true }, next: true },
  { label: "other side ok and unchanged", name: "work", peer: { ok: true, detail: "", changed: false }, next: false },
  { label: "other side ok, changed unknown", name: "work", peer: { ok: true, detail: "" }, next: true },
  { label: "other side failed after it changed", name: "work", peer: { ok: false, detail: "x", changed: true }, next: true },
  { label: "other side failed, unchanged", name: "work", peer: { ok: false, detail: "x", changed: false }, next: false },
  { label: "other side failed, changed unknown", name: "work", peer: { ok: false, detail: "x" }, next: false },
];

for (const c of cases) {
  test(`the switch tells whether the current account changed: ${c.label}`, (t) => {
    machine(t);
    switchProfile({ name: "work", here: true });
    quiet({ dryRun: c.dryRun });
    const result = switchProfile({ name: c.name, here: c.here, peer: () => c.peer });
    assert.equal(result.changed || result.otherChanged, c.next);
  });
}

test("the switch command says what to do next only when the account changed, and lists which is the current one", (t) => {
  const home = machine(t);
  const cli = (...args: string[]) => spawnSync(process.execPath, [path.join(REPO, "cli.ts"), "switch", ...args], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, DOTAGENTS_STATE_DIR: path.join(home, "state") } });
  const personal = cli("personal", "--here");
  assert.equal(personal.status, 0, personal.stderr);
  assert.match(personal.stdout, /New Claude Code sessions open in it/);
  const again = cli("personal", "--here");
  assert.match(again.stdout, /already the current one/);
  assert.doesNotMatch(again.stdout, /New Claude Code sessions/);
  assert.equal(cli().stdout, "work\npersonal  (current)\n");
});
