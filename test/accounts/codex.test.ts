// The Codex accounts (ADR 0007, ADR 0010): a CODEX_HOME per account, each with its auth.json; a login is
// written there under Codex's lock, and that folder's daemon restarted.
// Fake logins only.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { codexLoginMark } from "../../core/accounts/providers/codex-store.ts";
import { readCodexUsage as codexUsage } from "../../core/accounts/providers/codex-usage.ts";
import { findProfile, loadProfiles, saveMachine, saveProfile } from "../../core/machine/machine-state.ts";
import { dropProfile, setUpProfile, verifyLogins, verifyProfiles } from "../../core/accounts/profiles.ts";
import { currentProfile, providerById } from "../../core/accounts/providers.ts";
import { state } from "../../core/state.ts";
import { loginProfile } from "../../core/accounts/login.ts";
import { switchProfile } from "../../core/accounts/switch.ts";
import { REPO, quiet } from "../helpers.ts";

function machine(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-codex-"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DOTAGENTS_STATE_DIR: process.env.DOTAGENTS_STATE_DIR, CODEX_HOME: process.env.CODEX_HOME };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, DOTAGENTS_STATE_DIR: path.join(home, "state") });
  delete process.env.CODEX_HOME;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    state.dryRun = false;
    fs.rmSync(home, { recursive: true, force: true });
  });
  quiet();
  saveProfile({ name: "work", configDir: path.join(home, ".claude"), color: "#D77655", default: true });
  saveProfile({ name: "hopper", configDir: path.join(home, ".codex"), color: "#7B61A8", provider: "chatgpt" });
  saveProfile({ name: "dijkstra", configDir: path.join(home, ".codex-dijkstra"), color: "#B8862B", provider: "chatgpt" });
  return home;
}

// An auth.json as Codex writes it: both seats in one workspace (the same account_id), told apart
// by chatgpt_user_id; grant is the sign-in (login_owner_id).
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
function auth(user: string, token: string, { grant = `grant-${user}`, refreshed = "2026-11-15T10:00:00Z" } = {}) {
  const idToken = `${b64({ alg: "none" })}.${b64({ email: `${user}@example.com`, "https://api.openai.com/auth": { chatgpt_user_id: user, chatgpt_account_id: "workspace-1", chatgpt_plan_type: "team" } })}.sig`;
  return `${JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: refreshed, tokens: { id_token: idToken, access_token: `at-${token}`, refresh_token: `rt-${token}`, account_id: "workspace-1", login_owner_id: grant } }, null, 2)}\n`;
}

// hopper's CODEX_HOME is ~/.codex; the others have one of their own.
const dirOf = (home: string, name: string) => path.join(home, name === "hopper" ? ".codex" : `.codex-${name}`);
const fileOf = (home: string, name: string) => path.join(dirOf(home, name), "auth.json");
const tokenOf = (home: string, name: string) => JSON.parse(fs.readFileSync(fileOf(home, name), "utf8")).tokens.refresh_token;
const signIn = (home: string, name: string, text: string) => {
  fs.mkdirSync(dirOf(home, name), { recursive: true });
  fs.writeFileSync(fileOf(home, name), text);
};

// Both profiles signed in; the daemon calls are counted.
function twoSignedIn(home: string) {
  const restarts: string[] = [];
  signIn(home, "hopper", auth("user-hopper", "hopper1"));
  signIn(home, "dijkstra", auth("user-dijkstra", "dijkstra1"));
  return { restarts, place: { daemon: (dir: string) => (restarts.push(dir), "restarted") } };
}

test("profile add --provider chatgpt gives the profile a folder of its own, without touching Claude's files", (t) => {
  const home = machine(t);
  quiet();
  setUpProfile(REPO, { name: "lovelace", provider: "chatgpt", desktop: null });
  const profile = loadProfiles().find((p) => p.name === "lovelace");
  assert.deepEqual(profile && { provider: profile.provider, configDir: profile.configDir }, { provider: "chatgpt", configDir: path.join(home, "state", "accounts", "lovelace", "codex") });
  assert.equal(fs.existsSync(path.join(home, ".claude", "CLAUDE.md")), false, "no Claude configuration was written");
  assert.throws(() => setUpProfile(REPO, { name: "x", provider: "gemini", desktop: null }), /not a provider/);
});

test("each provider has its own default profile: a ChatGPT one leaves Claude's alone", (t) => {
  machine(t);
  quiet();
  // machine() has work, the default Claude profile.
  setUpProfile(REPO, { name: "hopper", provider: "chatgpt", isDefault: true, desktop: null });
  setUpProfile(REPO, { name: "dijkstra", provider: "chatgpt", desktop: null });
  const defaults = () => loadProfiles().filter((p) => p.default).map((p) => p.name);
  assert.deepEqual(defaults().sort(), ["hopper", "work"]);
  assert.throws(() => setUpProfile(REPO, { name: "dijkstra", provider: "chatgpt", isDefault: true, desktop: null }), /hopper is already the default ChatGPT profile/);
  assert.throws(() => setUpProfile(REPO, { name: "lovelace", isDefault: true, desktop: null }), /work is already the default Claude profile/);
  assert.deepEqual(defaults().sort(), ["hopper", "work"]);
});

test("a switch chooses the CODEX_HOME new sessions open in, and touches no login nor the Claude account", (t) => {
  const home = machine(t);
  twoSignedIn(home);
  const events = quiet();
  switchProfile({ name: "dijkstra", peer: () => null });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "state", "current.json"), "utf8")), { version: 1, chatgpt: { profile: "dijkstra", env: { CODEX_HOME: dirOf(home, "dijkstra") } } });
  assert.deepEqual([tokenOf(home, "hopper"), tokenOf(home, "dijkstra")], ["rt-hopper1", "rt-dijkstra1"]);
  assert.doesNotMatch(JSON.stringify(events), /rt-|at-|example\.com/, "no token or e-mail in the output");
  switchProfile({ name: "hopper", peer: () => null });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "state", "current.json"), "utf8")).chatgpt, { profile: "hopper", env: { CODEX_HOME: null } });
});

test("in a session of another account, whose CODEX_HOME is that account's folder, dotagents still finds Codex's own", (t) => {
  const home = machine(t);
  const provider = providerById("chatgpt");
  process.env.CODEX_HOME = dirOf(home, "dijkstra");
  assert.equal(provider.baseDir(), path.join(home, ".codex"));
  process.env.CODEX_HOME = path.join(home, "elsewhere");
  assert.equal(provider.baseDir(), path.join(home, "elsewhere"), "one the person set stays");
  assert.deepEqual(provider.env(path.join(home, "elsewhere")), { CODEX_HOME: path.join(home, "elsewhere") });
});

test("the checklist names a Codex profile without a login and two holding the same account", async (t) => {
  const home = machine(t);
  const events = quiet();
  verifyProfiles({ desktop: null });
  assert.match(JSON.stringify(events), /hopper isn't signed in/);
  signIn(home, "hopper", auth("user-hopper", "hopper1"));
  signIn(home, "dijkstra", auth("user-hopper", "copy"));
  const again = quiet();
  verifyProfiles({ desktop: null });
  assert.match(JSON.stringify(again), /dijkstra and hopper hold the same account|hopper and dijkstra hold the same account/);
});

const hasFlock = process.platform !== "win32" && spawnSync("flock", ["--version"]).status === 0;

// Stands in for codex login: writes the account's auth.json into the folder it is given, and
// keeps the folder to check it is never the live one.
function fakeSignIn(text: string, seen: string[] = []) {
  return (home: string) => {
    seen.push(home);
    assert.match(fs.readFileSync(path.join(home, "config.toml"), "utf8"), /cli_auth_credentials_store = "file"/);
    fs.writeFileSync(path.join(home, "auth.json"), text);
    return { ok: true, detail: "" };
  };
}

test("a login waits for Codex's commit lock and gives up after 5 s", { skip: !hasFlock && "no flock command here" }, async (t) => {
  const home = machine(t);
  const { place } = twoSignedIn(home);
  const holder = spawn("flock", ["-x", path.join(home, ".codex", "auth.json.lock"), "sleep", "10"]);
  t.after(() => holder.kill());
  await new Promise((resolve) => setTimeout(resolve, 300));
  quiet();
  const started = Date.now();
  await assert.rejects(loginProfile({ name: "hopper", place, run: { chatgpt: fakeSignIn(auth("user-hopper", "hopper2")) } }), /holds its login lock/);
  assert.ok(Date.now() - started >= 4500, "it waited for the lock");
  assert.equal(tokenOf(home, "hopper"), "rt-hopper1", "the login there is untouched");
});

test("login signs in in a folder of its own, puts the login in the profile's and restarts only its daemon", async (t) => {
  const home = machine(t);
  const { place, restarts } = twoSignedIn(home);
  const seen: string[] = [];
  await loginProfile({ name: "dijkstra", place, run: { chatgpt: fakeSignIn(auth("user-dijkstra", "dijkstra2", { grant: "grant-2" }), seen) } });
  assert.deepEqual([tokenOf(home, "hopper"), tokenOf(home, "dijkstra")], ["rt-hopper1", "rt-dijkstra2"]);
  assert.ok(!seen[0].startsWith(home) && !fs.existsSync(seen[0]), "the temporary folder is gone");
  assert.deepEqual(restarts, [dirOf(home, "dijkstra")]);
  if (process.platform !== "win32") assert.equal(fs.statSync(fileOf(home, "dijkstra")).mode & 0o777, 0o600);
});

test("login refuses another account than the profile's, and keeps nothing", async (t) => {
  const home = machine(t);
  const { place } = twoSignedIn(home);
  await assert.rejects(loginProfile({ name: "hopper", place, run: { chatgpt: fakeSignIn(auth("user-dijkstra", "dijkstra2")) } }), /not hopper's account/);
  assert.deepEqual([tokenOf(home, "hopper"), tokenOf(home, "dijkstra")], ["rt-hopper1", "rt-dijkstra1"]);
  await assert.rejects(loginProfile({ name: "hopper", place, run: { chatgpt: () => ({ ok: false, detail: "exit 1" }) } }), /didn't finish/);
});

test("login replaces a malformed or API-key auth.json, never one that is a link", async (t) => {
  const home = machine(t);
  const { place } = twoSignedIn(home);
  const run = { chatgpt: fakeSignIn(auth("user-hopper", "hopper2")) };
  for (const initial of ["{malformed", JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-fake-key" })]) {
    signIn(home, "hopper", initial);
    await loginProfile({ name: "hopper", place, run });
    assert.equal(tokenOf(home, "hopper"), "rt-hopper2");
  }
  if (process.platform === "win32") return;
  const real = path.join(home, "elsewhere.json");
  fs.renameSync(fileOf(home, "hopper"), real);
  fs.symlinkSync(real, fileOf(home, "hopper"));
  const before = fs.readFileSync(real, "utf8");
  await assert.rejects(loginProfile({ name: "hopper", place, run }), /is a link/);
  assert.equal(fs.readFileSync(real, "utf8"), before);
});

test("the start API lists the Codex profiles, without numbers", async (t) => {
  const home = machine(t);
  quiet();
  assert.deepEqual(codexUsage().map((p) => [p.name, p.provider, p.state]), [["hopper", "chatgpt", "not-signed-in"], ["dijkstra", "chatgpt", "not-signed-in"]]);
  twoSignedIn(home);
  assert.deepEqual(codexUsage().map((p) => [p.name, p.state, p.windows.length]), [["hopper", "no-data", 0], ["dijkstra", "no-data", 0]]);
});

// ── The checks of the logins ─────────────────────────────────────────────────────────────────
const refuse = (home: string, name: string, text: string) => {
  fs.mkdirSync(path.join(home, "state", "usage"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "usage", `${name}.chatgpt.json`), JSON.stringify({ version: 1, provider: "chatgpt", refused: codexLoginMark(text) }));
};
const checked = () => {
  const events = quiet();
  verifyProfiles({ desktop: null });
  verifyLogins();
  return JSON.stringify(events);
};

test("the checklist fails a login OpenAI refused until a new sign-in or a renewal changes it, and the switch warns", (t) => {
  const home = machine(t);
  twoSignedIn(home);
  assert.doesNotMatch(checked(), /refused/);
  // Each login in the Logins section, and each profile's folder, as Claude's are.
  assert.match(checked(), /"title":"Logins"[^]*hopper on [^"]*: login good[^]*dijkstra on [^"]*: login good/);
  assert.match(checked(), /hopper uses [^"]*\.codex/);
  refuse(home, "dijkstra", fs.readFileSync(fileOf(home, "dijkstra"), "utf8"));
  assert.match(checked(), /dijkstra on [^"]*: OpenAI refused the login[^]*dotagents login dijkstra/);
  const events = quiet();
  switchProfile({ name: "dijkstra", peer: () => null });
  assert.match(JSON.stringify(events), /dijkstra's login was refused by OpenAI/);
  // Codex renewed the token there: another mark, no refusal.
  signIn(home, "dijkstra", auth("user-dijkstra", "dijkstra2"));
  assert.doesNotMatch(checked(), /refused/);
});

test("the checklist warns about a credentials store other than file, only at the top level, and about key variables", async (t) => {
  const home = machine(t);
  twoSignedIn(home);
  const config = path.join(home, ".codex", "config.toml");
  assert.doesNotMatch(checked(), /cli_auth_credentials_store/);
  fs.writeFileSync(config, 'model = "x"\ncli_auth_credentials_store = "keyring"\n');
  assert.match(checked(), /cli_auth_credentials_store is \\"keyring\\"/);
  fs.writeFileSync(config, 'cli_auth_credentials_store = "file"\n');
  assert.doesNotMatch(checked(), /cli_auth_credentials_store/);
  fs.writeFileSync(config, '[other]\ncli_auth_credentials_store = "auto"\n');
  assert.doesNotMatch(checked(), /cli_auth_credentials_store/);
  assert.equal(fs.readFileSync(config, "utf8"), '[other]\ncli_auth_credentials_store = "auto"\n', "config.toml is never edited");
  t.after(() => { delete process.env.CODEX_API_KEY; delete process.env.OPENAI_API_KEY; });
  process.env.CODEX_API_KEY = "sk-fake-secret";
  const out = checked();
  assert.match(out, /CODEX_API_KEY set in this shell/);
  assert.doesNotMatch(out, /sk-fake-secret/);
});

test("the checklist fails an auth.json that is a link or has more than one name", async (t) => {
  const home = machine(t);
  twoSignedIn(home);
  assert.doesNotMatch(checked(), /a link|more than one name/);
  const real = path.join(home, "elsewhere.json");
  fs.copyFileSync(fileOf(home, "dijkstra"), real);
  fs.rmSync(fileOf(home, "dijkstra"));
  await t.test("symbolic link", (st) => {
    try {
      fs.symlinkSync(real, fileOf(home, "dijkstra"));
    } catch (err) {
      if (process.platform === "win32" && ["EPERM", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) return st.skip("creating a symbolic link requires Windows Developer Mode or elevation");
      throw err;
    }
    assert.match(checked(), /auth\.json is a link/);
    fs.rmSync(fileOf(home, "dijkstra"));
  });
  fs.copyFileSync(real, fileOf(home, "dijkstra"));
  fs.rmSync(real);
  fs.linkSync(fileOf(home, "dijkstra"), real);
  assert.match(checked(), /more than one name/);
});

test("a renewal while a login waits for the real agent lock aborts it, without losing the renewed login", { skip: !hasFlock && "no flock command here" }, async (t) => {
  const home = machine(t);
  const { place, restarts } = twoSignedIn(home);
  const next = path.join(home, "renewed.json");
  fs.writeFileSync(next, auth("user-hopper", "hopper-after-wait", { refreshed: "2026-11-15T11:00:00Z" }));
  const script = `
    const fs = require("node:fs");
    const [next, slot] = process.argv.slice(1);
    process.stdout.write("locked\\n");
    setTimeout(() => fs.copyFileSync(next, slot), 300);
  `;
  const holder = spawn("flock", ["-x", path.join(home, ".codex", "auth.json.lock"), process.execPath, "-e", script, next, fileOf(home, "hopper")], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => holder.kill());
  await new Promise<void>((resolve, reject) => {
    holder.stdout.once("data", () => resolve());
    holder.once("error", reject);
    holder.once("exit", (code) => { if (code !== 0) reject(new Error(`lock holder exited ${code}`)); });
  });
  const login = () => loginProfile({ name: "hopper", place, run: { chatgpt: fakeSignIn(auth("user-hopper", "hopper2")) } });
  await assert.rejects(login(), /changed this login while its lock was waited for; nothing was overwritten/);
  assert.equal(tokenOf(home, "hopper"), "rt-hopper-after-wait");
  assert.deepEqual(restarts, []);
  assert.equal(fs.existsSync(`${fileOf(home, "hopper")}.dotagents-${process.pid}`), false, "the uncommitted temporary file is removed");
  await login();
  assert.equal(tokenOf(home, "hopper"), "rt-hopper2");
});

test("a renewal while a login waits for Windows LockFileEx aborts it without overwriting it", { skip: process.platform !== "win32" && "requires Windows file locking" }, async (t) => {
  const home = machine(t);
  const { place, restarts } = twoSignedIn(home);
  const next = path.join(home, "renewed.json");
  fs.writeFileSync(next, auth("user-hopper", "hopper-after-wait", { refreshed: "2026-11-15T11:00:00Z" }));
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$f = [IO.File]::Open(${quote(path.join(home, ".codex", "auth.json.lock"))}, 'OpenOrCreate', 'ReadWrite', 'ReadWrite')`,
    "$f.Lock(0, [long]::MaxValue)",
    "try {",
    "  [Console]::WriteLine('locked')",
    "  Start-Sleep -Milliseconds 400",
    `  Copy-Item -LiteralPath ${quote(next)} -Destination ${quote(fileOf(home, "hopper"))} -Force`,
    "} finally { $f.Unlock(0, [long]::MaxValue); $f.Close() }",
  ].join("\n");
  const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  t.after(() => holder.kill());
  await new Promise<void>((resolve, reject) => {
    holder.stdout.once("data", () => resolve());
    holder.once("error", reject);
    holder.once("exit", (code) => { if (code !== 0) reject(new Error(`lock holder exited ${code}`)); });
  });
  const login = () => loginProfile({ name: "hopper", place, run: { chatgpt: fakeSignIn(auth("user-hopper", "hopper2")) } });
  await assert.rejects(login(), /changed this login while its lock was waited for; nothing was overwritten/);
  assert.equal(tokenOf(home, "hopper"), "rt-hopper-after-wait");
  assert.deepEqual(restarts, []);
  assert.equal(fs.existsSync(`${fileOf(home, "hopper")}.dotagents-${process.pid}`), false, "the uncommitted temporary file is removed");
  await login();
  assert.equal(tokenOf(home, "hopper"), "rt-hopper2");
});

test("login releases the login lock for the browser and cleans its temporary home after failure", async (t) => {
  const home = machine(t);
  const { place } = twoSignedIn(home);
  let temporary = "";
  t.after(() => { if (temporary) fs.rmSync(temporary, { recursive: true, force: true }); });
  await assert.rejects(loginProfile({ name: "hopper", place, run: { chatgpt(dir) {
    temporary = dir;
    assert.equal(fs.existsSync(path.join(home, "state", "logins.lock")), false, "browser sign-in never holds the login lock");
    return { ok: false, detail: "cancelled in browser" };
  } } }), /didn't finish/);
  assert.ok(temporary);
  assert.equal(fs.existsSync(temporary), false, "failed sign-in removes its temporary home");
  assert.equal(tokenOf(home, "hopper"), "rt-hopper1");
});

test("login --all takes the ChatGPT profiles not signed in or refused, never a good one", async (t) => {
  const home = machine(t);
  twoSignedIn(home);
  saveProfile({ name: "knuth", configDir: dirOf(home, "knuth"), color: "#2E7D6B", provider: "chatgpt" });
  const refusedText = fs.readFileSync(fileOf(home, "dijkstra"), "utf8");
  fs.mkdirSync(path.join(home, "state", "usage"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "usage", "dijkstra.chatgpt.json"), JSON.stringify({ version: 1, provider: "chatgpt", refused: codexLoginMark(refusedText) }));
  const events = quiet({ dryRun: true });
  let calls = 0;
  await loginProfile({ all: true, run: { chatgpt: () => { calls++; throw new Error("no browser in a dry run"); } } });
  const signed = events.filter((e) => e.kind === "result" && e.status === "would update").map((e) => path.basename((e as { target: string }).target));
  assert.deepEqual(signed.sort(), [".claude", ".codex-dijkstra", ".codex-knuth"]); // .claude: the Claude profile with no login, Claude's due one
  assert.equal(calls, 0);
});

test("the Logins section shows each ChatGPT login on the other side too, refused or renewed when", async (t) => {
  const home = machine(t);
  twoSignedIn(home);
  const peer = path.join(home, "peer");
  const peerName = process.platform === "win32" ? "WSL" : "Windows";
  saveMachine({ peer: { name: peerName, home: peer, nativeHome: peer } });
  const there = path.join(peer, ".codex");
  fs.mkdirSync(there, { recursive: true });
  fs.mkdirSync(path.join(peer, ".config", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(peer, ".config", "dotagents", "profiles.json"), JSON.stringify({ version: 4, profiles: [
    { name: "hopper", configDir: there, color: "#7B61A8", provider: "chatgpt" },
    { name: "dijkstra", configDir: `${there}-dijkstra`, color: "#B8862B", provider: "chatgpt" },
  ] }));
  const login = auth("user-hopper", "hopper-win", { refreshed: "2026-11-10T10:00:00Z" });
  fs.writeFileSync(path.join(there, "auth.json"), login);
  assert.match(checked(), new RegExp(`hopper on ${peerName}: login good, renewed Nov 10`));
  assert.doesNotMatch(checked(), new RegExp(`dijkstra on ${peerName}`), "a profile with no login there isn't listed");
  fs.mkdirSync(path.join(peer, ".config", "dotagents", "usage"), { recursive: true });
  fs.writeFileSync(path.join(peer, ".config", "dotagents", "usage", "hopper.chatgpt.json"), JSON.stringify({ version: 1, provider: "chatgpt", refused: codexLoginMark(login) }));
  assert.match(checked(), new RegExp(`hopper on ${peerName}: OpenAI refused the login`));
});

test("login --all goes on to ChatGPT when Claude's sign-in fails, and says so at the end", async (t) => {
  const home = machine(t);
  quiet();
  const seen: string[] = [];
  await assert.rejects(
    loginProfile({ all: true, place: { daemon: () => null }, run: { claude: () => { throw new Error("claude browser failed"); }, chatgpt: fakeSignIn(auth("user-hopper", "hopper1"), seen) } }),
    /logins? could not be signed in: .*claude browser failed/,
  );
  assert.equal(tokenOf(home, "hopper"), "rt-hopper1", "ChatGPT's login was still taken, after Claude's failure");
});

test("a Claude and a ChatGPT profile may share a name, kept apart on disk; a command that names both asks for the provider", async (t) => {
  const home = machine(t);
  twoSignedIn(home);
  setUpProfile(REPO, { name: "hopper", desktop: null });
  setUpProfile(REPO, { name: "hopper", provider: "chatgpt", desktop: null });
  const hoppers = loadProfiles().filter((p) => p.name === "hopper");
  assert.deepEqual(hoppers.map((p) => p.provider ?? "claude").sort(), ["chatgpt", "claude"]);
  assert.equal(hoppers.find((p) => !p.provider)?.color, "#7B61A8", "the new one takes the color of its namesake");

  assert.throws(() => findProfile("hopper"), /hopper is both a claude and a chatgpt profile; say which with --provider claude or --provider chatgpt/);
  assert.throws(() => switchProfile({ name: "hopper", peer: () => null }), /--provider/);
  await assert.rejects(loginProfile({ name: "hopper" }), /--provider/);
  assert.throws(() => dropProfile("hopper", { desktop: null }), /--provider/);

  switchProfile({ name: "hopper", provider: "chatgpt", peer: () => null });
  assert.equal(currentProfile(providerById("chatgpt"))?.name, "hopper");
  assert.equal(findProfile("hopper", "claude")!.configDir, path.join(home, "state", "accounts", "hopper", "claude"));
  assert.equal(providerById("claude").login(path.join(home, "state", "accounts", "hopper", "claude")), null, "the Claude hopper isn't signed in");

  dropProfile("hopper", { provider: "claude", desktop: null });
  assert.equal(findProfile("hopper")?.provider, "chatgpt");
});

test("install moves a ChatGPT profile's files from its bare name to <name>.chatgpt, once, and never a Claude profile's", (t) => {
  const home = machine(t);
  const state = path.join(home, "state");
  const put = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
  put(path.join(state, "vault", "hopper", "auth.json"), auth("user-hopper", "hopper1"));
  put(path.join(state, "usage", "hopper.json"), JSON.stringify({ version: 1, provider: "chatgpt" }));
  put(path.join(state, "usage", "hopper.history.jsonl"), "{}\n");
  // dijkstra is a Claude profile too, added before install ran: its usage files stay its own
  saveProfile({ name: "dijkstra", configDir: path.join(home, ".claude"), color: "#B8862B" });
  put(path.join(state, "vault", "dijkstra", "auth.json"), auth("user-dijkstra", "dijkstra1"));
  put(path.join(state, "vault", "dijkstra", "credentials.json"), "{}");
  put(path.join(state, "usage", "dijkstra.json"), JSON.stringify({ version: 1 }));
  const moved = (events: ReturnType<typeof quiet>) => events.filter((e) => e.kind === "result" && (e as { target: string }).target.startsWith(state)).map((e) => path.relative(state, (e as { target: string }).target)).sort();
  const install = () => providerById("chatgpt").beforeMove!();

  let events = quiet({ dryRun: true });
  install();
  assert.deepEqual(moved(events), [path.join("usage", "hopper.chatgpt.history.jsonl"), path.join("usage", "hopper.chatgpt.json"), path.join("vault", "dijkstra.chatgpt", "auth.json"), path.join("vault", "hopper.chatgpt", "auth.json")]);
  assert.ok(fs.existsSync(path.join(state, "vault", "hopper", "auth.json")), "a dry run moves nothing");

  quiet();
  install();
  assert.equal(providerById("chatgpt").vaultLogin("hopper")?.id, "user-hopper");
  assert.equal(providerById("chatgpt").vaultLogin("dijkstra")?.id, "user-dijkstra");
  assert.equal(fs.existsSync(path.join(state, "vault", "hopper")), false, "the emptied folder goes");
  assert.deepEqual(fs.readdirSync(path.join(state, "vault", "dijkstra")), ["credentials.json"], "the Claude dijkstra's login stays");
  assert.deepEqual(fs.readdirSync(path.join(state, "usage")).sort(), ["dijkstra.json", "hopper.chatgpt.history.jsonl", "hopper.chatgpt.json"]);

  events = quiet();
  install();
  assert.deepEqual(moved(events), [], "a second run changes nothing");
});

test("profile list, piped, names the provider after the name when both have profiles", async (t) => {
  const home = machine(t);
  twoSignedIn(home);
  setUpProfile(REPO, { name: "hopper", desktop: null });
  const run = spawnSync(process.execPath, [path.join(REPO, "cli.ts"), "profile", "list"], { env: process.env, encoding: "utf8" });
  const lines = run.stdout.split("\n").filter((l) => /^(work|hopper|dijkstra) /.test(l)).map((l) => l.replace(/\s+/g, " ").split(" ").slice(0, 2).join(" "));
  assert.deepEqual(lines, ["work Claude", "hopper Claude", "hopper ChatGPT", "dijkstra ChatGPT"]);
});
