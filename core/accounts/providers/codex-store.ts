// A Codex profile's login, and whose it is: the auth.json of its CODEX_HOME, where Codex itself keeps and
// renews it. The file is read only to tell whose login it is, and never printed.

import { hashMark } from "../usage-record.ts";

import fs from "node:fs";
import path from "node:path";
import type { Login } from "../providers.ts";
import { type Profile, loadProfiles, profileKey, providerOf } from "../../machine/machine-state.ts";
import { vaultDir } from "../vault.ts";

export const loginFile = (home: string) => path.join(home, "auth.json");
// A ChatGPT profile's files are kept under <name>.chatgpt (profileKey), apart from a Claude
// profile's of the same name.
export const codexKey = (name: string) => profileKey(name, "chatgpt");
export const vaultFile = (name: string) => path.join(vaultDir(codexKey(name)), "auth.json");

// A login: the file as Codex wrote it, and who it is. id: the person (chatgpt_user_id); the
// workspace's account_id is the same for every seat in it, so it can't tell two seats apart.
// grant: one completed sign-in (login_owner_id), which renewals keep. plan: the ChatGPT plan type
// ("team"). Read from the id_token, nothing else of it.
export function readLogin(file: string): Login | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const tokens = JSON.parse(text)?.tokens;
    const payload = JSON.parse(Buffer.from(String(tokens?.id_token).split(".")[1] ?? "", "base64url").toString("utf8"));
    const auth = payload?.["https://api.openai.com/auth"];
    const user = auth?.chatgpt_user_id;
    if (typeof user !== "string" || !user) return null;
    const refreshed = Date.parse(JSON.parse(text)?.last_refresh);
    return {
      text,
      file,
      id: user,
      grant: typeof tokens.login_owner_id === "string" ? tokens.login_owner_id : null,
      refreshed: Number.isNaN(refreshed) ? null : refreshed,
      email: typeof payload.email === "string" ? payload.email : "",
      name: typeof payload.name === "string" ? payload.name : "",
      plan: typeof auth.chatgpt_plan_type === "string" && auth.chatgpt_plan_type ? auth.chatgpt_plan_type : null,
    };
  } catch {
    return null;
  }
}

// The mark of a login's refresh token, as loginMark in core/accounts/providers/claude-store.ts does for Claude's: tells a
// login apart without keeping any of it.
export function codexLoginMark(text: string): string | null {
  try {
    const token = JSON.parse(text)?.tokens?.refresh_token;
    return typeof token === "string" && token ? hashMark(token) : null;
  } catch {
    return null;
  }
}

export const codexProfiles = () => loadProfiles().filter((p) => providerOf(p) === "chatgpt");
export const loginIn = (home: string) => readLogin(loginFile(home));
// The one earlier versions kept in the vault, until install moves it to its folder.
export const vaultLogin = (name: string) => readLogin(vaultFile(name));
