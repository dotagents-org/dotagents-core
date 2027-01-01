// A Claude profile's login, and whose it is: its config folder's .credentials.json and the oauthAccount
// block of its .claude.json, where Claude Code itself keeps and renews it. Copied whole, never printed.

import { hashMark } from "../usage-record.ts";

import fs from "node:fs";
import path from "node:path";
import type { Login } from "../providers.ts";
import { stateFile } from "../../claude-code.ts";
import type { Profile } from "../../machine/machine-state.ts";
import { vaultDir, writePrivate } from "../vault.ts";

// A Claude login: the .credentials.json as Claude Code wrote it, and the oauthAccount block.
export type StoredLogin = Login & { account: Record<string, unknown> };

export const credentialsIn = (dir: string) => path.join(dir, ".credentials.json");

export const readJson = (file: string): Record<string, unknown> | null => {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof data === "object" && data !== null && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
};

export const loginOf = (credentialsFile: string, account: unknown): StoredLogin | null => {
  const a = account as Record<string, unknown> | null;
  if (!a || typeof a.accountUuid !== "string") return null;
  let text: string;
  try {
    text = fs.readFileSync(credentialsFile, "utf8");
  } catch {
    return null;
  }
  return { text, file: credentialsFile, account: a, id: a.accountUuid, email: typeof a.emailAddress === "string" ? a.emailAddress : "", name: typeof a.displayName === "string" ? a.displayName : "", plan: null };
};

// The login in a config folder, or null. home: whose home it is in, for the other side's folders.
export const loginIn = (dir: string, home?: string) => loginOf(credentialsIn(dir), readJson(stateFile(dir, home))?.oauthAccount);
// The one earlier versions kept in the vault, until install moves it to its folder.
export const vaultLogin = (name: string) => loginOf(path.join(vaultDir(name), "credentials.json"), readJson(path.join(vaultDir(name), "account.json")));

// Puts a login in a folder: the credentials, and its block in Claude Code's state file, whose rest stays.
// Over another account's, that block goes first: stopped halfway, the folder reads as signed out, never as
// one account with the other's credentials.
export function placeLogin(dir: string, login: Login) {
  const file = stateFile(dir);
  const write = (account: unknown) => writePrivate(file, `${JSON.stringify({ ...(readJson(file) ?? {}), oauthAccount: account }, null, 2)}\n`);
  const there = loginIn(dir);
  if (there && there.id !== login.id) write(undefined);
  writePrivate(credentialsIn(dir), login.text);
  write(login.account);
  if (loginIn(dir)?.id !== login.id) throw new Error(`${dir} doesn't hold the login after writing it; run it again`);
}

// The plan in a .credentials.json ("max", "pro", "team"): the subscriptionType Claude Code keeps
// next to the tokens; only that field is read. Null when it isn't there (the macOS keychain, an
// older Claude Code).
export function subscriptionOf(text: string): string | null {
  try {
    const plan = JSON.parse(text)?.claudeAiOauth?.subscriptionType;
    return typeof plan === "string" && plan ? plan : null;
  } catch {
    return null;
  }
}

// The plan of a profile's login, and its seat (team_standard).
export function profilePlan(p: Profile): { plan: string | null; seat: string | null } {
  const login = loginIn(p.configDir);
  const seat = login?.account.seatTier;
  return { plan: login && subscriptionOf(login.text), seat: typeof seat === "string" && seat ? seat : null };
}

// The name of the organization a Team or Enterprise login belongs to. Null on a personal plan, whose
// "organization" is only the person's own account under another name.
export function organizationOf({ account }: StoredLogin): string | null {
  const { organizationName: name, organizationType: type } = account;
  return (type === "claude_team" || type === "claude_enterprise") && typeof name === "string" && name ? name : null;
}

// Names one login's refresh token without keeping it: a short hash, which tells the login a
// refusal was about from a new one (a sign-in or a renewal brings a new refresh token). Null for
// credentials without one.
export function loginMark(credentials: string): string | null {
  try {
    const token = JSON.parse(credentials)?.claudeAiOauth?.refreshToken;
    return typeof token === "string" && token ? hashMark(token) : null;
  } catch {
    return null;
  }
}
