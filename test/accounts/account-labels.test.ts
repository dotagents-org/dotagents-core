// How the sessions lists name and paint each account, from the profiles' saved logins on a
// temporary home folder. Fake logins only.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { accountColors, accountLabels } from "../../core/accounts/account-labels.ts";
import { saveProfile } from "../../core/machine/machine-state.ts";
import { state } from "../../core/state.ts";
import { quiet } from "../helpers.ts";

function machine(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-labels-"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DOTAGENTS_STATE_DIR: process.env.DOTAGENTS_STATE_DIR, CODEX_HOME: process.env.CODEX_HOME };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, DOTAGENTS_STATE_DIR: path.join(home, "state") });
  delete process.env.CODEX_HOME;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    state.dryRun = false;
    fs.rmSync(home, { recursive: true, force: true });
  });
  quiet();
  return home;
}

const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
const vault = (home: string, name: string, file: string, text: string) => write(path.join(home, "state", "vault", name, file), text);

// A Claude profile's saved login: the vault's credentials.json and account.json.
const claudeLogin = (home: string, name: string, uuid: string, email?: string) => {
  vault(home, name, "credentials.json", "{}");
  vault(home, name, "account.json", JSON.stringify({ accountUuid: uuid, ...(email ? { emailAddress: email } : {}) }));
};

// A Codex profile's saved login: the vault's auth.json, with the user and email in its id_token.
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const codexLogin = (home: string, name: string, user: string, email: string) => {
  const idToken = `${b64({ alg: "none" })}.${b64({ email, "https://api.openai.com/auth": { chatgpt_user_id: user } })}.sig`;
  vault(home, `${name}.chatgpt`, "auth.json", JSON.stringify({ tokens: { id_token: idToken, refresh_token: "rt" } }));
};

function profiles(home: string) {
  saveProfile({ name: "work", configDir: path.join(home, ".claude"), color: "#D77655", default: true });
  saveProfile({ name: "personal", configDir: path.join(home, ".claude-personal"), color: "#376B80" });
  saveProfile({ name: "hopper", configDir: path.join(home, ".codex"), color: "#7B61A8", provider: "chatgpt" });
  saveProfile({ name: "empty", configDir: path.join(home, ".codex"), color: "#B8862B", provider: "chatgpt" });
}

test("an account is named by its profile and email, and the slot's own login by its email", (t) => {
  const home = machine(t);
  profiles(home);
  claudeLogin(home, "work", "acc-work", "work@example.com");
  claudeLogin(home, "personal", "acc-personal");
  codexLogin(home, "hopper", "user-hopper", "hopper@example.com");
  // The slot holds an account no profile saved, and (second) the same one as the work profile
  write(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "acc-stranger", emailAddress: "stranger@example.com" } }));
  assert.deepEqual(Object.fromEntries(accountLabels()), {
    "acc-work": "work (work@example.com)",
    "acc-personal": "personal",
    "acc-stranger": "stranger@example.com",
    "user-hopper": "hopper (hopper@example.com)",
  });
  write(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "acc-work", emailAddress: "other@example.com" } }));
  assert.equal(accountLabels().get("acc-work"), "work (work@example.com)", "the profile's name wins over the slot's email");
});

test("an account is painted with its profile's color, and one no profile saved has none", (t) => {
  const home = machine(t);
  profiles(home);
  claudeLogin(home, "work", "acc-work", "work@example.com");
  codexLogin(home, "hopper", "user-hopper", "hopper@example.com");
  write(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "acc-stranger", emailAddress: "stranger@example.com" } }));
  assert.deepEqual(Object.fromEntries(accountColors()), { "acc-work": "#D77655", "user-hopper": "#7B61A8" });
});
