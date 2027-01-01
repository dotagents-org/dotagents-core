// The profiles module, through its interface, with a temporary home and state folder.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { writeGenerated } from "../../core/common.ts";
import { dropProfile, installProfiles, launcherFile, setUpProfile, verifyProfiles } from "../../core/accounts/profiles.ts";
import { loadCurrent, loadProfiles, profilesFile, saveProfile } from "../../core/machine/machine-state.ts";
import { state } from "../../core/state.ts";
import { loginProfile } from "../../core/accounts/login.ts";
import { REPO, quiet } from "../helpers.ts";

function tempHome(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-home-"));
  const keys = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "DOTAGENTS_STATE_DIR", "ANTHROPIC_API_KEY"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  // APPDATA and LOCALAPPDATA too: on Windows the Desktop step must never touch the real Start menu.
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    DOTAGENTS_STATE_DIR: path.join(home, "state"),
  });
  delete process.env.ANTHROPIC_API_KEY;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

// A profile's login in its folder, as Claude Code leaves it. Fake credentials.
function signIn(dir: string, accountUuid: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".credentials.json"), "{}");
  const stateFile = path.basename(dir) === ".claude" ? `${dir}.json` : path.join(dir, ".claude.json");
  fs.writeFileSync(stateFile, JSON.stringify({ oauthAccount: { accountUuid, emailAddress: `${accountUuid}@example.com` } }));
}

test("the first profile keeps ~/.claude and each other has a folder of its own, configured alike and sharing the conversations", async (t) => {
  const home = tempHome(t);
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, mcpServers: { docs: { command: "docs" } }, projects: { "/ws": { hasTrustDialogAccepted: true } }, oauthAccount: { accountUuid: "uuid-a" } }));
  quiet();
  setUpProfile(REPO, { name: "work", isDefault: true });
  setUpProfile(REPO, { name: "personal" });
  assert.equal(state.problems, 0);
  const base = path.join(home, ".claude");
  const own = path.join(home, "state", "accounts", "personal", "claude");
  assert.deepEqual(
    loadProfiles().map((a) => [a.name, a.configDir, a.color, Boolean(a.default)]),
    [["work", base, "#D77655", true], ["personal", own, "#376B80", false]]
  );
  for (const dir of [base, own]) for (const file of ["CLAUDE.md", "settings.json"]) assert.ok(fs.existsSync(path.join(dir, file)), `${dir} ${file}`);
  assert.ok(!fs.existsSync(launcherFile("personal")), "no launcher");
  fs.writeFileSync(path.join(own, "projects", "conversation.jsonl"), "{}");
  assert.ok(fs.existsSync(path.join(base, "projects", "conversation.jsonl")), "one account's conversation is in the other's list");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(own, ".claude.json"), "utf8")), { hasCompletedOnboarding: true, mcpServers: { docs: { command: "docs" } } }, "neither the login nor the trust in a project goes along");

  // Once install configured Codex too, a second run changes nothing.
  await installProfiles(REPO);
  quiet();
  setUpProfile(REPO, { name: "personal" });
  await installProfiles(REPO);
  assert.equal(state.counts.created, undefined);
  assert.equal(state.counts.updated, undefined);
  quiet();
  verifyProfiles();
  assert.equal(state.problems, 0);
});

test("a profile with a folder of its own keeps what is in it; its launcher goes", async (t) => {
  const home = tempHome(t);
  const own = path.join(home, "state", "accounts", "personal", "claude");
  quiet();
  saveProfile({ name: "work", configDir: path.join(home, ".claude"), color: "#D77655", default: true });
  saveProfile({ name: "personal", configDir: own, color: "#376B80" });
  fs.mkdirSync(path.join(own, "projects"), { recursive: true });
  fs.writeFileSync(path.join(own, "projects", "old.jsonl"), "{}");
  writeGenerated(launcherFile("personal"), "#!/bin/sh\nexec claude\n", { comment: "#" });
  quiet();
  await installProfiles(REPO);
  assert.deepEqual(loadProfiles().map((a) => a.configDir), [path.join(home, ".claude"), own]);
  assert.ok(!fs.existsSync(launcherFile("personal")));
  assert.ok(fs.existsSync(path.join(own, "projects", "old.jsonl")), "its conversations are never replaced by the link");
  const events = quiet();
  verifyProfiles();
  assert.ok(events.some((e) => e.kind === "check" && !e.passed), "and the checklist says they aren't shared");
  assert.match(JSON.stringify(events), /not shared: projects;/);
});

test("a dry run writes no record or configuration", (t) => {
  const home = tempHome(t);
  quiet({ dryRun: true });
  setUpProfile(REPO, { name: "personal" });
  assert.ok(!fs.existsSync(path.join(home, ".claude", "CLAUDE.md")));
  assert.deepEqual(loadProfiles(), []);
});

test("only one profile is the default, and names are checked", (t) => {
  tempHome(t);
  quiet();
  setUpProfile(REPO, { name: "work", isDefault: true });
  assert.throws(() => setUpProfile(REPO, { name: "personal", isDefault: true }), /already the default/);
  assert.throws(() => setUpProfile(REPO, { name: "Not OK" }), /not a valid profile name/);
  assert.throws(() => setUpProfile(REPO, { name: "personal", color: "blue" }), /#RRGGBB/);
});

test("removing a profile drops its record, never its folder nor its login", (t) => {
  const home = tempHome(t);
  quiet();
  setUpProfile(REPO, { name: "personal" });
  signIn(path.join(home, ".claude"), "uuid-b");
  dropProfile("personal");
  assert.deepEqual(loadProfiles().map((p) => p.name), ["claude"], "the account there goes on, under no name of its own");
  assert.ok(fs.existsSync(path.join(home, ".claude", ".credentials.json")));
  assert.throws(() => dropProfile("personal"), /no profile named/);
});

test("the checklist fails when two profiles hold the same account, warns about a profile without a login and about credential variables", (t) => {
  const home = tempHome(t);
  quiet();
  setUpProfile(REPO, { name: "work", isDefault: true });
  setUpProfile(REPO, { name: "personal" });
  signIn(path.join(home, ".claude"), "uuid-a");
  signIn(path.join(home, "state", "accounts", "personal", "claude"), "uuid-b");
  quiet();
  verifyProfiles();
  assert.equal(state.problems, 0);

  signIn(path.join(home, "state", "accounts", "personal", "claude"), "uuid-a");
  process.env.ANTHROPIC_API_KEY = "x";
  quiet();
  verifyProfiles();
  assert.equal(state.counts.failed, 1);
  assert.equal(state.counts.warnings, 1);

  fs.rmSync(path.join(home, "state", "accounts", "personal", "claude", ".credentials.json"));
  delete process.env.ANTHROPIC_API_KEY;
  quiet();
  verifyProfiles();
  assert.equal(state.counts.warnings, 1, "personal isn't signed in");
});

// A ChatGPT login in a Codex folder. Fake tokens.
function signInToCodex(home: string, user: string) {
  const claims = Buffer.from(JSON.stringify({ email: `${user}@example.com`, "https://api.openai.com/auth": { chatgpt_user_id: user } })).toString("base64url");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ tokens: { id_token: `e30.${claims}.sig`, refresh_token: "rt" } }));
}

test("the accounts signed in in the agents' own folders need no profile: listed, configured and current, with nothing recorded", async (t) => {
  const home = tempHome(t);
  quiet();
  assert.deepEqual(loadProfiles(), [], "nobody signed in");
  signIn(path.join(home, ".claude"), "uuid-a");
  signInToCodex(path.join(home, ".codex"), "user-a");
  assert.deepEqual(loadProfiles().map((p) => [p.name, p.configDir, p.provider]), [["claude", path.join(home, ".claude"), undefined], ["chatgpt", path.join(home, ".codex"), "chatgpt"]]);
  await installProfiles(REPO);
  assert.ok(!fs.existsSync(profilesFile()), "no profiles file");
  assert.ok(!fs.existsSync(path.join(home, "state", "accounts")), "no folder apart");
  assert.deepEqual(loadCurrent(), { claude: { profile: "claude", env: { CLAUDE_CONFIG_DIR: null } }, chatgpt: { profile: "chatgpt", env: { CODEX_HOME: null } } });
  quiet();
  await installProfiles(REPO);
  assert.equal(state.counts.updated, undefined, "a second run changes nothing");
  quiet();
  verifyProfiles();
  assert.equal(state.problems, 0);
  assert.throws(() => dropProfile("claude"), /nothing to remove/);
  // An API key is no account
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk" }));
  assert.deepEqual(loadProfiles().map((p) => p.name), ["claude"]);
});

test("a profile added beside the agent's own account gets a folder of its own; the default names the one there", (t) => {
  const home = tempHome(t);
  quiet();
  signIn(path.join(home, ".claude"), "uuid-a");
  assert.throws(() => setUpProfile(REPO, { name: "claude" }), /choose another/);
  setUpProfile(REPO, { name: "work" });
  const own = path.join(home, "state", "accounts", "work", "claude");
  assert.deepEqual(loadProfiles().map((p) => [p.name, p.configDir, p.color]), [["claude", path.join(home, ".claude"), "#D77655"], ["work", own, "#376B80"]]);
  assert.equal(loadCurrent().claude?.profile, "claude", "new sessions stay in it");
  setUpProfile(REPO, { name: "home", isDefault: true });
  assert.deepEqual(loadProfiles().map((p) => [p.name, p.configDir]), [["work", own], ["home", path.join(home, ".claude")]]);
});

test("the agent's own account is signed in by its provider's name, before any login", async (t) => {
  const home = tempHome(t);
  quiet();
  const claude = (dir: string) => (signIn(dir, "uuid-a"), fs.writeFileSync(path.join(dir, ".claude.json"), fs.readFileSync(path.basename(dir) === ".claude" ? `${dir}.json` : path.join(dir, ".claude.json"))), fs.writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "at", refreshToken: "rt", expiresAt: 1 } })), { ok: true, detail: "" });
  await loginProfile({ name: "claude", run: { claude } });
  assert.deepEqual(loadProfiles().map((p) => p.name), ["claude"]);
  assert.ok(fs.existsSync(path.join(home, ".claude", ".credentials.json")));
});

test("the agents' own accounts open in the normal apps: no Desktop shortcut is made or asked for", async (t) => {
  const home = tempHome(t);
  quiet();
  signIn(path.join(home, ".claude"), "uuid-a");
  const exe = path.join(home, "AppData", "Local", "Microsoft", "WindowsApps", "claude-desktop.exe");
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, "");
  const written: string[] = [];
  const desktop = { shortcuts: { read: () => null, write: (lnk: string) => void written.push(path.basename(lnk)) } };
  await installProfiles(REPO, { desktop });
  assert.deepEqual(written, []);
  const events = quiet();
  verifyProfiles({ desktop });
  assert.doesNotMatch(JSON.stringify(events), /Desktop|shortcut|lnk/i);
  setUpProfile(REPO, { name: "work", desktop });
  assert.deepEqual(written, ["Claude Work.lnk"], "an added account has one");
});
