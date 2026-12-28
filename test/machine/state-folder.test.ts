// The move of what earlier versions left in ~/.config/dotagents, ~/.claude-<name> and ~/.codex-<name> to
// ~/.dotagents. Fake logins only.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { installProfiles, verifyProfiles } from "../../core/accounts/profiles.ts";
import { codexHome } from "../../core/accounts/providers/codex-config.ts";
import { loadCopies, loadCurrent, loadProfiles, peerStateDir, saveProfile, stateDir } from "../../core/machine/machine-state.ts";
import { state } from "../../core/state.ts";
import { REPO, quiet } from "../helpers.ts";

const put = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text, { mode: 0o600 }));
const install = () => installProfiles(REPO, { desktop: null });
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

// Two accounts of each provider, each in its folder, as install left them before
function before(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-state-folder-"));
  const keys = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "DOTAGENTS_STATE_DIR", "CODEX_HOME"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local") });
  for (const key of ["XDG_CONFIG_HOME", "DOTAGENTS_STATE_DIR", "CODEX_HOME"]) delete process.env[key];
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    state.dryRun = false;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const at = (...parts: string[]) => path.join(home, ...parts);
  put(at(".config", "dotagents", "workspaces.json"), JSON.stringify({ version: 1, workspaces: [] }));
  for (const [name, dir, provider] of [["work", ".claude", "claude"], ["personal", ".claude-personal", "claude"], ["hopper", ".codex", "chatgpt"], ["knuth", ".codex-knuth", "chatgpt"]] as const) {
    saveProfile({ name, configDir: at(dir), color: "#D77655", provider });
    if (provider === "claude") {
      put(at(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: `at-${name}`, refreshToken: `rt-${name}`, expiresAt: 1 } }));
      put(name === "work" ? at(".claude.json") : at(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: `uuid-${name}`, emailAddress: `${name}@example.com` } }));
    } else put(at(dir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: `x.${b64({ email: `${name}@example.com`, "https://api.openai.com/auth": { chatgpt_user_id: name } })}.x`, access_token: "at", refresh_token: `rt-${name}` } }));
  }
  put(at(".config", "dotagents", "current.json"), JSON.stringify({ version: 1, claude: { profile: "personal", env: { CLAUDE_CONFIG_DIR: at(".claude-personal") } } }));
  put(at(".config", "dotagents", "copies.json"), JSON.stringify({ version: 1, copies: { [at(".claude", "x")]: "1", [at(".claude-personal", "settings.json")]: "2", [at(".claude-personal2", "x")]: "3" } }));
  put(at(".config", "dotagents", "logs", "core.log"), "earlier\n");
  put(at(".dotagents", "logs", "core.log"), "new\n"); // the sidebar or a command wrote there already
  quiet();
  return at;
}

function checkMoved(at: (...parts: string[]) => string) {
  assert.equal(stateDir(), at(".dotagents"));
  const own = at(".dotagents", "accounts", "personal", "claude");
  const codex = at(".dotagents", "accounts", "knuth", "codex");
  assert.deepEqual(loadProfiles().map((p) => p.configDir), [at(".claude"), own, at(".codex"), codex]);
  assert.match(fs.readFileSync(path.join(own, ".credentials.json"), "utf8"), /rt-personal/);
  assert.match(fs.readFileSync(path.join(codex, "auth.json"), "utf8"), /rt-knuth/);
  assert.match(fs.readFileSync(at(".claude", ".credentials.json"), "utf8"), /rt-work/);
  assert.deepEqual(loadCurrent().claude, { profile: "personal", env: { CLAUDE_CONFIG_DIR: own } });
  for (const gone of [at(".config", "dotagents"), at(".claude-personal"), at(".codex-knuth")]) assert.ok(!fs.existsSync(gone), gone);
  const copies = loadCopies();
  assert.deepEqual([copies[at(".claude", "x")], copies[path.join(own, "settings.json")] !== undefined, copies[at(".claude-personal", "settings.json")], copies[at(".claude-personal2", "x")]], ["1", true, undefined, "3"]);
  if (process.platform !== "win32") assert.equal(fs.statSync(at(".dotagents")).mode & 0o777, 0o700);
  quiet();
  verifyProfiles({ desktop: null });
  assert.equal(state.problems, 0);
}

test("until install moves it, what earlier versions left is read where it is, and a dry run moves nothing", async (t) => {
  const at = before(t);
  assert.equal(stateDir(), at(".config", "dotagents"));
  assert.equal(peerStateDir({ home: at() }), at(".config", "dotagents"), "the other side's too");
  const events = quiet({ dryRun: true });
  await install();
  assert.match(JSON.stringify(events), /would update[^}]*\.dotagents/);
  assert.equal(stateDir(), at(".config", "dotagents"));
  assert.ok(fs.existsSync(at(".claude-personal", ".credentials.json")));
});

test("install moves the state and the accounts' folders, logins included, once", async (t) => {
  const at = before(t);
  await install();
  assert.equal(state.problems, 0);
  checkMoved(at);
  assert.deepEqual(["core.log", "core.log.old"].map((f) => fs.readFileSync(at(".dotagents", "logs", f), "utf8")), ["earlier\n", "new\n"], "no log is lost");
  quiet();
  await install();
  assert.deepEqual([state.counts.created, state.counts.updated], [undefined, undefined]);
  // In a session of an account, Codex's own folder is still the one its conversations are in
  process.env.CODEX_HOME = at(".dotagents", "accounts", "knuth", "codex");
  assert.equal(codexHome(), at(".codex"));
});

for (let stop = 1; stop <= 14; stop++) {
  test(`a move stopped at its step ${stop} is finished by the next install`, async (t) => {
    const at = before(t);
    const rename = fs.renameSync;
    let steps = 0;
    const failing = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (++steps === stop) throw new Error("the machine stopped");
      return rename(from, to);
    });
    await install().catch((err) => assert.match(String(err), /the machine stopped/));
    failing.mock.restore();
    assert.ok(steps >= stop, "the move has this step");
    quiet();
    await install();
    checkMoved(at);
  });
}

test("an account open in Claude Code, or a folder already in the new place, is left where it is", async (t) => {
  const at = before(t);
  const open = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  t.after(() => open.kill());
  put(at(".claude-personal", "sessions", `${open.pid}.json`), JSON.stringify({ pid: open.pid, sessionId: "s" }));
  put(at(".dotagents", "accounts", "knuth", "codex", "mine"), "x");
  const events = quiet();
  await install();
  assert.equal(state.counts.failed, 2);
  assert.match(JSON.stringify(events), /open in personal's account/);
  assert.deepEqual(loadProfiles().map((p) => p.configDir), [at(".claude"), at(".claude-personal"), at(".codex"), at(".codex-knuth")]);
  assert.match(fs.readFileSync(at(".claude-personal", ".credentials.json"), "utf8"), /rt-personal/);
});
