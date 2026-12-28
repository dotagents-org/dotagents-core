// The move from the logins of earlier versions, switched in and out of one folder and kept in a vault, to
// a folder per account (ADR 0010). Fake logins only.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { requireFolders, withEnv } from "../../core/accounts/folders.ts";
import { installProfiles, verifyProfiles } from "../../core/accounts/profiles.ts";
import { currentProfile, providerById } from "../../core/accounts/providers.ts";
import { loadCurrent, loadProfiles, profilesFile, saveProfile } from "../../core/machine/machine-state.ts";
import { state } from "../../core/state.ts";
import { REPO, quiet } from "../helpers.ts";

const put = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text, { mode: 0o600 }));
const creds = (token: string, expiresAt = 1) => JSON.stringify({ claudeAiOauth: { accessToken: `at-${token}`, refreshToken: `rt-${token}`, expiresAt } });
const account = (uuid: string) => ({ accountUuid: uuid, emailAddress: `${uuid}@example.com` });
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const auth = (user: string, token: string, refreshed = "2026-11-15T10:00:00Z") =>
  JSON.stringify({ auth_mode: "chatgpt", last_refresh: refreshed, tokens: { id_token: `${b64({ alg: "none" })}.${b64({ email: `${user}@example.com`, "https://api.openai.com/auth": { chatgpt_user_id: user } })}.sig`, access_token: `at-${token}`, refresh_token: `rt-${token}` } });

// As an earlier version left it: work and personal on ~/.claude, hopper and dijkstra on ~/.codex, each
// login in the vault, and inSlot's also in the folder, renewed since.
function before(t: TestContext, { inSlot = "personal" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-folders-"));
  const keys = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "DOTAGENTS_STATE_DIR", "CODEX_HOME"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), DOTAGENTS_STATE_DIR: path.join(home, "state") });
  delete process.env.CODEX_HOME;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    state.dryRun = false;
    fs.rmSync(home, { recursive: true, force: true });
  });
  quiet();
  const vault = path.join(home, "state", "vault");
  for (const [name, color] of [["work", "#D77655"], ["personal", "#376B80"]]) {
    saveProfile({ name, configDir: path.join(home, ".claude"), color, ...(name === "work" ? { default: true } : {}) });
    put(path.join(vault, name, "credentials.json"), creds(`${name}1`));
    put(path.join(vault, name, "account.json"), JSON.stringify(account(`uuid-${name}`)));
  }
  put(path.join(home, ".claude", ".credentials.json"), creds(`${inSlot}2`, 2));
  put(path.join(home, ".claude.json"), JSON.stringify({ numStartups: 7, oauthAccount: account(`uuid-${inSlot}`) }));
  for (const name of ["hopper", "dijkstra"]) {
    saveProfile({ name, configDir: path.join(home, ".codex"), color: "#7B61A8", provider: "chatgpt" });
    put(path.join(vault, `${name}.chatgpt`, "auth.json"), auth(`user-${name}`, `${name}1`));
  }
  put(path.join(home, ".codex", "auth.json"), auth("user-dijkstra", "dijkstra2", "2026-11-15T11:00:00Z"));
  return home;
}

const claudeToken = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, ".credentials.json"), "utf8")).claudeAiOauth.refreshToken;
const codexToken = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8")).tokens.refresh_token;
const folders = () => Object.fromEntries(loadProfiles().map((p) => [p.name, path.basename(p.configDir).startsWith(".") ? path.basename(p.configDir) : p.configDir.split(path.sep).slice(-2).join("/")]));
const install = () => installProfiles(REPO, { desktop: null });
// Everything under the home folder, to tell whether a run changed something.
const everything = (home: string) => (fs.readdirSync(home, { recursive: true }) as string[]).sort().map((f) => (fs.lstatSync(path.join(home, f)).isFile() ? `${f}: ${fs.readFileSync(path.join(home, f), "utf8")}` : f));

function checkMoved(home: string) {
  assert.deepEqual(folders(), { work: ".claude", personal: "personal/claude", dijkstra: ".codex", hopper: "hopper/codex" });
  assert.deepEqual([claudeToken(path.join(home, ".claude")), claudeToken(path.join(home, "state", "accounts", "personal", "claude"))], ["rt-work1", "rt-personal2"], "each login in its folder, the renewed one kept");
  assert.deepEqual([codexToken(path.join(home, ".codex")), codexToken(path.join(home, "state", "accounts", "hopper", "codex"))], ["rt-dijkstra2", "rt-hopper1"]);
  const stateFile = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
  assert.deepEqual([stateFile.numStartups, stateFile.oauthAccount.accountUuid], [7, "uuid-work"]);
  assert.deepEqual(fs.readdirSync(path.join(home, "state", "vault")), [], "nothing is left in the vault");
  assert.deepEqual([currentProfile(providerById("claude"))?.name, currentProfile(providerById("chatgpt"))?.name], ["personal", "dijkstra"], "the accounts in use stay the current ones");
  if (process.platform !== "win32") for (const file of [".claude/.credentials.json", "state/accounts/personal/claude/.credentials.json", "state/accounts/personal/claude/.claude.json", "state/accounts/hopper/codex/auth.json"]) assert.equal(fs.statSync(path.join(home, file)).mode & 0o777, 0o600, file);
}

test("install gives each account its folder, moves its login there and keeps the one in use current", async (t) => {
  const home = before(t);
  assert.throws(() => requireFolders(), /dotagents install/);
  const events = quiet();
  await install();
  assert.equal(state.problems, 0);
  assert.doesNotMatch(JSON.stringify(events), /rt-|at-work|example\.com/, "no token or e-mail in the output");
  checkMoved(home);
  requireFolders();
  quiet();
  verifyProfiles({ desktop: null });
  assert.equal(state.problems, 0);
  // Again: nothing
  const after = everything(home);
  quiet();
  await install();
  assert.deepEqual([state.counts.created, state.counts.updated], [undefined, undefined]);
  assert.deepEqual(everything(home), after);
});

test("a dry run says what would move and changes nothing", async (t) => {
  const home = before(t);
  const was = everything(home);
  const events = quiet({ dryRun: true });
  await install();
  assert.deepEqual(everything(home), was);
  const would = events.filter((e) => e.kind === "result" && e.status === "would update").map((e) => JSON.stringify(e)).join("\n");
  assert.match(would, /personal.{1,2}claude[^\n]*personal's login/);
  assert.match(would, /hopper.{1,2}codex[^\n]*hopper's login/);
});

// A run stopped at any write goes on where it stopped: no login is ever only in memory.
for (let stop = 1; stop <= 12; stop++) {
  test(`a move interrupted at its write ${stop} is finished by the next install, with no login lost`, async (t) => {
    const home = before(t);
    const rename = fs.renameSync;
    let writes = 0;
    let stopped = false;
    const failing = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (/credentials|auth\.json|\.claude\.json|current\.json|profiles\.json/.test(String(to)) && ++writes === stop) {
        stopped = true;
        throw new Error("the machine stopped");
      }
      return rename(from, to);
    });
    quiet();
    await install().catch((err) => assert.match(String(err), /the machine stopped/));
    failing.mock.restore();
    if (!stopped) t.diagnostic(`the move has only ${writes} writes`);
    quiet();
    await install();
    checkMoved(home);
  });
}

test("a login its agent renews in the middle of the move is the one kept", async (t) => {
  const home = before(t);
  const rename = fs.renameSync;
  const renewing = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    // personal was just copied to its folder: a session still open renews it in ~/.claude
    if (String(to).endsWith(path.join("personal", "claude", ".claude.json")) && /uuid-personal/.test(fs.readFileSync(to, "utf8"))) {
      renewing.mock.restore();
      put(path.join(home, ".claude", ".credentials.json"), creds("personal3", 3));
    }
  });
  quiet();
  await install();
  assert.equal(claudeToken(path.join(home, "state", "accounts", "personal", "claude")), "rt-personal3");
  assert.equal(claudeToken(path.join(home, ".claude")), "rt-work1");
});

test("a login of an account no profile has is kept aside before its folder goes to its owner", async (t) => {
  const home = before(t);
  put(path.join(home, ".claude", ".credentials.json"), creds("stranger1"));
  put(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: account("uuid-stranger") }));
  quiet();
  await install();
  assert.deepEqual([claudeToken(path.join(home, ".claude")), claudeToken(path.join(home, "state", "accounts", "personal", "claude"))], ["rt-work1", "rt-personal1"]);
  const [kept] = fs.readdirSync(path.join(home, "state", "vault"));
  assert.match(kept, /^unknown-/);
  const file = path.join(home, "state", "vault", kept, "login.json");
  assert.match(fs.readFileSync(file, "utf8"), /rt-stranger1/);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("a default profile with no login doesn't take the folder from the account signed in there", async (t) => {
  const home = before(t);
  fs.rmSync(path.join(home, "state", "vault", "work"), { recursive: true });
  quiet();
  await install();
  assert.deepEqual(folders(), { work: "work/claude", personal: ".claude", dijkstra: ".codex", hopper: "hopper/codex" });
  assert.equal(claudeToken(path.join(home, ".claude")), "rt-personal2");
});

test("the current account goes with its profile: dropped, the one in the agent's own folder takes its place", async (t) => {
  before(t);
  quiet();
  await install();
  const { dropProfile } = await import("../../core/accounts/profiles.ts");
  dropProfile("personal", { desktop: null });
  assert.deepEqual(loadCurrent().claude, { profile: "work", env: { CLAUDE_CONFIG_DIR: null } });
});

test("the variables of a folder are set or taken away, the rest of the environment stays", () => {
  assert.deepEqual(withEnv({ A: "1", CODEX_HOME: "/x" }, { CODEX_HOME: null, CLAUDE_CONFIG_DIR: "/y" }), { A: "1", CLAUDE_CONFIG_DIR: "/y" });
});

test("run opens the agent in the profile's folder, with what comes after --, and exits as it did", async (t) => {
  if (process.platform === "win32") return t.skip("a shell script stands in for claude");
  const home = before(t);
  quiet();
  await install();
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), '#!/bin/sh\necho "dir=${CLAUDE_CONFIG_DIR-none}"\nfor a in "$@"; do echo "[$a]"; done\nexit 3\n', { mode: 0o755 });
  const run = (...args: string[]) => spawnSync(process.execPath, [path.join(REPO, "cli.ts"), "run", ...args], { encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CLAUDE_CONFIG_DIR: "/from/the/session" } });
  const personal = run("personal", "--", "--resume", "a b");
  assert.deepEqual([personal.status, personal.stdout], [3, `dir=${path.join(home, "state", "accounts", "personal", "claude")}\n[--resume]\n[a b]\n`], personal.stderr);
  assert.match(run("work").stdout, /^dir=none\n/, "~/.claude is opened with the variable away");
  assert.match(run("nobody").stderr, /There is no profile named nobody/);
  fs.writeFileSync(profilesFile(), JSON.stringify({ version: 4, profiles: loadProfiles().map((p) => (p.name === "personal" ? { ...p, configDir: path.join(home, ".claude") } : p)) }));
  assert.match(run("personal").stderr, /dotagents install/);
});
