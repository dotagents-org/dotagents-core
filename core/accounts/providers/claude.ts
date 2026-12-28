// Claude, the accounts of Claude Code: each in a config folder of its own (ADR 0010), ~/.claude for
// one of them, where Claude Code keeps and renews its login. What dotagents knows of those folders is
// here: what they share, the variable that opens one, the sign-in and the checks.

import { CLAUDE_DESKTOP } from "../../machine/desktop.ts";
import { installGlobal } from "../../machine/global.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CREDENTIAL_VARIABLES, defaultConfigDir, stateFile } from "../../claude-code.ts";
import { samePath } from "../../common.ts";
import { LABELS } from "../provider-labels.ts";
import { claudeProfiles, loadMachine, peerPath, peerProfiles, peerStateDir, profileArg, providerOf, sideName } from "../../machine/machine-state.ts";
import { checkItem, checkWarn } from "../../output/output.ts";
import type { Provider, SignIn } from "../providers.ts";
import { readClaudeUsage } from "./claude-snapshot.ts";
import { askClaude, sideProfiles } from "./claude-usage.ts";
import { ASK_EVERY_MS } from "../usage-record.ts";
import { readRecord } from "../usage-record.ts";
import { writePrivate } from "../vault.ts";
import { type StoredLogin, credentialsIn, loginIn, loginMark, placeLogin, profilePlan, readJson, vaultLogin } from "./claude-store.ts";

// ── When the saved logins expire ─────────────────────────────────────────────────────────────
// A login lasts a few weeks; Claude Code renews the access token but not past the refresh token's
// own expiry (refreshTokenExpiresAt). The checklist names that date for each profile on each side,
// so a login is renewed calmly instead of failing in the middle of work.

const WARN_DAYS = 7;
const DAY = 86_400_000;

const expiryOf = (login: StoredLogin | null) => {
  try {
    const value = JSON.parse(login?.text ?? "")?.claudeAiOauth?.refreshTokenExpiresAt;
    return typeof value === "number" ? value : null;
  } catch {
    return null;
  }
};

// Each side signs in on its own, so the hint names the side to run it on.
const renewHint = (name: string, side: string) => `renew it, on ${side}: dotagents login ${profileArg(name, "claude")}`;

// Whether Anthropic refused this login: the live usage marks the profile with the login it was
// refused (refused in <state>/usage/<profile>.json, core/accounts/providers/claude-usage.ts). A token revoked
// on the server still has a good date, so the date alone can't tell.
function refusedLogin(name: string, login: StoredLogin | null, dir?: string) {
  const mark = login && loginMark(login.text);
  return mark !== null && readRecord(name, dir).refused === mark;
}

// A folder whose .claude.json names an account but that has no .credentials.json: signed out (a
// logout elsewhere deletes the file), though every date still looks good.
function checkSignedOut(name: string, side: string, dir: string, home?: string) {
  const account = readJson(stateFile(dir, home))?.oauthAccount as Record<string, unknown> | undefined;
  if (typeof account?.accountUuid === "string" && !fs.existsSync(credentialsIn(dir))) checkItem(false, `${name} on ${side}: signed out`, renewHint(name, side));
}

function checkExpiry(name: string, side: string, login: StoredLogin | null, now: Date, stateHome?: string) {
  if (refusedLogin(name, login, stateHome)) return checkItem(false, `${name} on ${side}: Anthropic refused the login`, renewHint(name, side));
  const expires = expiryOf(login);
  if (expires === null) return;
  const date = new Date(expires).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const days = Math.floor((expires - now.getTime()) / DAY);
  const renew = renewHint(name, side);
  if (expires <= now.getTime()) return checkItem(false, `${name} on ${side}: login expired on ${date}`, renew);
  if (days < WARN_DAYS) return checkWarn(`${name} on ${side}: login expires in ${days} day${days === 1 ? "" : "s"} (${date})`, renew);
  // The same line as a ChatGPT login's ("login good, renewed <date>"), with what Anthropic tells: the end
  checkItem(true, `${name} on ${side}: login good, until ${date}`);
}

function verifyLogins(now: Date) {
  // In WSL ~/.claude must be a folder: Windows reaches it through \\wsl.localhost, which doesn't
  // follow a Linux link, so the Desktop's Code tab in WSL mode couldn't install its server there.
  if (sideName() === "WSL" && fs.lstatSync(defaultConfigDir(), { throwIfNoEntry: false })?.isSymbolicLink()) {
    const real = fs.realpathSync(defaultConfigDir());
    checkItem(false, `${defaultConfigDir()} is a folder, not a link (to ${real})`, `with every Claude Code closed: rm ${defaultConfigDir()} && mv ${real} ${defaultConfigDir()} && ln -s ${path.basename(defaultConfigDir())} ${real}`);
  }
  for (const p of claudeProfiles()) {
    checkExpiry(p.name, sideName(), loginIn(p.configDir), now);
    checkSignedOut(p.name, sideName(), p.configDir);
  }
  const peer = loadMachine().peer;
  const remote = peer && peerProfiles(peer);
  if (!peer || !remote || "error" in remote) return;
  for (const p of remote.profiles.filter((p) => providerOf(p) === "claude")) {
    const dir = peerPath(p.configDir, peer);
    if (!dir) continue;
    checkExpiry(p.name, peer.name, loginIn(dir, peer.home), now, peerStateDir(peer));
    checkSignedOut(p.name, peer.name, dir, peer.home);
  }
}

// ── Signing a profile in ─────────────────────────────────────────────────────────────────────

const claudeSignIn: SignIn = (home) => {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home };
  // On Windows claude may be a .cmd, which only a shell runs: the command goes as one line, since
  // Node warns about arguments passed apart to a shell
  const run = process.platform === "win32" ? spawnSync("claude auth login", { stdio: "inherit", shell: true, env }) : spawnSync("claude", ["auth", "login"], { stdio: "inherit", env });
  return { ok: run.status === 0, detail: run.error?.message ?? `exit ${run.status}` };
};

// The profiles of this side whose login needs a new sign-in: none, refused by Anthropic, or running out
// within WARN_DAYS.
function dueLogins(now: Date) {
  return claudeProfiles().filter((p) => {
    const login = loginIn(p.configDir);
    if (!login || refusedLogin(p.name, login)) return true;
    const expires = expiryOf(login);
    return expires !== null && expires - now.getTime() < WARN_DAYS * DAY;
  });
}

// What a new folder's .claude.json starts with, from the default one's: the first-run screens already
// seen, and the MCP servers of the user. Trust in a project is asked again, once per account.
const SEEDED = ["hasCompletedOnboarding", "lastOnboardingVersion", "theme", "mcpServers"];

function seed(dir: string) {
  if (fs.existsSync(stateFile(dir))) return;
  const base = readJson(stateFile(defaultConfigDir())) ?? {};
  writePrivate(stateFile(dir), `${JSON.stringify(Object.fromEntries(SEEDED.filter((k) => k in base).map((k) => [k, base[k]])), null, 2)}\n`);
}

const claude: Provider = {
  id: "claude",
  labels: LABELS.claude,
  cli: { command: "claude", version: /^\d+\.\d+\S* \(Claude Code\)$/, install: "install Claude Code: https://claude.com/claude-code" },
  desktop: CLAUDE_DESKTOP,
  profiles: claudeProfiles,

  baseDir: defaultConfigDir,
  // sessions/ stays apart: it says which processes run in which account
  shared: { folders: ["projects", "file-history", "tasks", "session-env", "plans", "skills", "agents", "agent-memory", "commands", "hooks", "plugins", "output-styles"], files: [{ name: "keybindings.json", copy: true }] },
  seed,
  configure: installGlobal,
  // Never set for ~/.claude: Claude Code then keeps its state in ~/.claude/.claude.json, another file
  env: (dir) => ({ CLAUDE_CONFIG_DIR: samePath(dir, defaultConfigDir()) ? null : dir }),

  login: loginIn,
  place: placeLogin,
  signIn: { command: "claude auth login", run: claudeSignIn, none: "claude auth login left no login to keep" },
  account(p) {
    const login = loginIn(p.configDir);
    return login && { id: login.id, email: login.email, ...profilePlan(p), shown: login.email || login.id };
  },
  refused: (p) => refusedLogin(p.name, loginIn(p.configDir)),
  dueLogins,
  vaultLogin,
  vaultFiles: ["credentials.json", "account.json"],

  usage: {
    profiles: sideProfiles,
    every: () => ASK_EVERY_MS,
    forceable: false,
    together: true,
    dryRun: "would ask Anthropic for the usage",
    done: "asked Anthropic for the usage",
    ask: askClaude,
  },
  readUsage: readClaudeUsage,

  verifyEnvironment() {
    const exported = CREDENTIAL_VARIABLES.filter((v) => process.env[v]);
    if (exported.length) checkWarn(`${exported.join(", ")} set in this shell`, "they sign Claude Code in over the folder's login; unset them");
  },
  verifyLogins,
};

export default claude;
