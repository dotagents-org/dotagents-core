// Codex, the ChatGPT accounts (ADR 0007): each in a CODEX_HOME of its own (ADR 0010), ~/.codex for one of
// them, where Codex keeps and renews its login. auth.json is copied byte for byte and read only to tell
// whose login it is: never printed, never renewed here (the refresh token is single-use).

import { CHATGPT_DESKTOP } from "../../machine/desktop.ts";
import { spawnSync } from "node:child_process";
import { samePath } from "../../common.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type Profile, claudeProfiles, loadMachine, peerPath, peerProfiles, peerStateDir, profileArg, sideName, stateDir } from "../../machine/machine-state.ts";
import { checkItem, checkWarn, displayPath, report, section } from "../../output/output.ts";
import { LABELS } from "../provider-labels.ts";
import type { Login, PlaceOptions, Provider, SignIn } from "../providers.ts";
import { state } from "../../state.ts";
import { vaultDir } from "../vault.ts";
import { readRecord } from "../usage-record.ts";
import { askCodex, readCodexUsage } from "./codex-usage.ts";
import { ASK_EVERY_MS } from "../usage-record.ts";
import { codexHome, installCodex, verifyCodexConfig } from "./codex-config.ts";
import { codexKey, codexLoginMark, codexProfiles, loginFile, loginIn, vaultFile, vaultLogin } from "./codex-store.ts";

// The digest identifies the exact login about to be replaced. Only the fingerprint, never any
// credential text, goes to the helper process that waits for Codex's own lock.
const loginDigest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const fileDigest = (file: string) => {
  try {
    return loginDigest(fs.readFileSync(file));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
};
const LOGIN_CHANGED = "Codex changed this login while its lock was waited for; nothing was overwritten. Run it again";

// Puts a file in place under Codex's own commit lock, auth.json.lock, an exclusive flock it waits
// 5 s for (LockFileEx on Windows). The login there must still be the one from before the wait: a
// renewal meanwhile aborts the write, so its single-use refresh token is not lost.
// Without flock (macOS), the same check immediately precedes the rename as a best effort.
export const commitUnderLock: NonNullable<PlaceOptions["commit"]> = (tmp, dest) => {
  const expected = fileDigest(dest);
  const lock = path.join(path.dirname(dest), "auth.json.lock");
  if (process.platform === "win32") {
    const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$f = [IO.File]::Open(${quote(lock)}, 'OpenOrCreate', 'ReadWrite', 'ReadWrite')`,
      "$until = (Get-Date).AddSeconds(5)",
      "while ($true) { try { $f.Lock(0, [long]::MaxValue); break } catch { if ((Get-Date) -gt $until) { throw 'Codex holds its login lock' }; Start-Sleep -Milliseconds 100 } }",
      "try {",
      `  $actual = if (Test-Path -LiteralPath ${quote(dest)}) { (Get-FileHash -LiteralPath ${quote(dest)} -Algorithm SHA256).Hash.ToLowerInvariant() } else { $null }`,
      `  if ($actual -ne ${expected === null ? "$null" : quote(expected)}) { throw ${quote(LOGIN_CHANGED)} }`,
      `  Move-Item -LiteralPath ${quote(tmp)} -Destination ${quote(dest)} -Force`,
      "} finally { $f.Unlock(0, [long]::MaxValue); $f.Close() }",
    ].join("\n");
    const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 30_000, windowsHide: true });
    if (run.status !== 0) throw new Error(`Couldn't write ${dest}: ${(run.stderr || run.error?.message || `exit ${run.status}`).trim()}`);
    return;
  }
  // Both the comparison and the rename execute while flock holds the agent lock.
  const script = `
    const fs = require("node:fs");
    const { createHash } = require("node:crypto");
    const [tmp, dest, expected] = process.argv.slice(1);
    let actual = null;
    try { actual = createHash("sha256").update(fs.readFileSync(dest)).digest("hex"); }
    catch (err) { if (err.code !== "ENOENT") throw err; }
    if (actual !== (expected === "-" ? null : expected)) {
      process.stderr.write(${JSON.stringify(LOGIN_CHANGED)});
      process.exit(2);
    }
    fs.renameSync(tmp, dest);
  `;
  const run = spawnSync("flock", ["-x", "-w", "5", lock, process.execPath, "-e", script, tmp, dest, expected ?? "-"], { encoding: "utf8" });
  if (run.error && (run.error as NodeJS.ErrnoException).code === "ENOENT") {
    if (fileDigest(dest) !== expected) throw new Error(LOGIN_CHANGED);
    return fs.renameSync(tmp, dest);
  }
  if (run.status !== 0) throw new Error(`Couldn't write ${dest}: ${run.status === 1 && !run.stderr ? "Codex holds its login lock; try again" : (run.stderr || `exit ${run.status}`).trim()}`);
};

// Runs the codex command. On Windows it may be a .cmd shim, which only a shell runs, and Node
// warns about arguments passed apart to a shell: the command goes as one line (fixed arguments).
const runCodex = (args: string[], options: Parameters<typeof spawnSync>[2]) =>
  process.platform === "win32" ? spawnSync(`codex ${args.join(" ")}`, { ...options, shell: true }) : spawnSync("codex", args, options);

// A running Codex app-server keeps the old login in memory and doesn't see the file change (it
// compares the workspace's account_id, the same for every seat), and Codex 0.169 has no reload-auth:
// the daemon is restarted when it runs. Null when there is none, or no codex command.
const restartDaemon: NonNullable<PlaceOptions["daemon"]> = (home) => {
  const env = { ...process.env, CODEX_HOME: home };
  const codex = (args: string[]) => runCodex(args, { encoding: "utf8", timeout: 30_000, windowsHide: true, env });
  const version = codex(["app-server", "daemon", "version"]);
  let running = false;
  try {
    running = version.status === 0 && JSON.parse(String(version.stdout)).status === "running";
  } catch {
    // An older Codex without the daemon, or its output changed: nothing to restart.
  }
  if (!running) return null;
  // The restarted daemon outlives this command and keeps every handle it inherited. On Windows a
  // child inherits all of them, the pipes of whoever runs dotagents too (the other side's switch,
  // through PowerShell), which would then wait on the daemon until its timeout: Start-Process starts
  // the restart without passing any handle on, and only that process is waited for.
  const restart =
    process.platform === "win32"
      ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$p = Start-Process -FilePath codex -ArgumentList 'app-server','daemon','restart' -WindowStyle Hidden -PassThru; $p.WaitForExit(); exit $p.ExitCode"], { stdio: "ignore", timeout: 60_000, windowsHide: true, env })
      : runCodex(["app-server", "daemon", "restart"], { stdio: "ignore", timeout: 30_000, env });
  return restart.status === 0 ? "restarted" : `couldn't restart it (exit ${restart.status}); run: codex app-server daemon restart`;
};

// Puts a login in a folder, under Codex's lock, and checks it.
function place(home: string, login: Login, { commit = commitUnderLock }: PlaceOptions = {}) {
  const file = loginFile(home);
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${file} is a link; dotagents writes only a plain file there`);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = `${file}.dotagents-${process.pid}`;
  fs.writeFileSync(tmp, login.text, { mode: 0o600 });
  try {
    commit(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  if (loginIn(home)?.id !== login.id) throw new Error(`${file} doesn't hold the login after writing it; run it again`);
}

const codexSignIn: SignIn = (home) => {
  const run = runCodex(["login"], { stdio: "inherit", env: { ...process.env, CODEX_HOME: home } });
  return { ok: run.status === 0, detail: run.error?.message ?? `exit ${run.status}` };
};

const codex: Provider = {
  id: "chatgpt",
  labels: LABELS.chatgpt,
  cli: { command: "codex", version: /^codex-cli \d+\.\d+/, install: "install Codex: https://developers.openai.com/codex/cli" },
  desktop: CHATGPT_DESKTOP,
  profiles: codexProfiles,

  baseDir: codexHome,
  // The databases (*.sqlite) stay apart: Codex finds a conversation of another account by its id all the same
  shared: {
    folders: ["sessions", "archived_sessions", "thread-writer-locks", "skills", "prompts", "rules", "plugins"],
    files: [{ name: "config.toml", empty: "", copy: true }, { name: "hooks.json", copy: true }, { name: "session_index.jsonl", empty: "" }],
  },
  configure: (repo, dir) => installCodex(repo, dir),
  env: (dir) => ({ CODEX_HOME: samePath(dir, path.join(os.homedir(), ".codex")) ? null : dir }),

  login: loginIn,
  place,
  afterSignIn(home, { daemon = restartDaemon }) {
    const restarted = daemon(home);
    if (restarted) report(restarted === "restarted" ? "updated" : "failed", "codex app-server daemon", restarted);
  },
  signIn: {
    command: "codex login",
    run: codexSignIn,
    // A file, never the system keyring, so there is an auth.json to take.
    prepare: (home) => fs.writeFileSync(path.join(home, "config.toml"), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 }),
    none: "codex login left no ChatGPT login to keep; sign in with a ChatGPT account, not an API key",
  },
  account(p) {
    const login = loginIn(p.configDir);
    return login && { id: login.id, email: login.email, name: login.name, plan: login.plan, shown: login.email || "signed in" };
  },
  refused: refusedCodex,
  // OpenAI tells no end date for a login: --all takes the ones not signed in, or refused
  dueLogins: () => codexProfiles().filter((p) => !loginIn(p.configDir) || refusedCodex(p)),
  vaultLogin,
  vaultFiles: ["auth.json"],
  beforeMove: moveToKeys,

  usage: {
    profiles: codexProfiles,
    every: () => ASK_EVERY_MS,
    forceable: true,
    together: false,
    locked: true,
    dryRun: "would ask OpenAI for the usage",
    done: "asked OpenAI for the usage",
    ask: askCodex,
  },

  readUsage: readCodexUsage,
  verifyProfiles: verifyCodexLogins,
  verifyLogins,
  verifyConfig: verifyCodexConfig,
};

export default codex;

// ── Checks ───────────────────────────────────────────────────────────────────────────────────
// The checklist of `profile list` for the Codex logins.

// Whether OpenAI refused this login: the live usage marks the profile's record with the login it was
// refused (core/accounts/providers/codex-usage.ts). A new sign-in or renewal changes the mark.
const isRefused = (name: string, login: Login | null, stateHome?: string) => {
  const mark = login && codexLoginMark(login.text);
  return !!mark && readRecord(codexKey(name), stateHome).refused === mark;
};
function refusedCodex(p: Profile) {
  return isRefused(p.name, loginIn(p.configDir));
}

// The Logins section, as Claude's: each ChatGPT profile's login, on this side and on the other one.
// OpenAI tells no end date for a login, so a good one says when it was last renewed.
function checkLogin(name: string, side: string, login: Login | null, stateHome?: string) {
  if (!login) return;
  if (isRefused(name, login, stateHome)) return checkItem(false, `${name} on ${side}: OpenAI refused the login`, `renew it, on ${side}: dotagents login ${profileArg(name, "chatgpt")}`);
  const date = !login.refreshed ? "" : `, renewed ${new Date(login.refreshed).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`;
  checkItem(true, `${name} on ${side}: login good${date}`);
}

function verifyLogins() {
  for (const p of codexProfiles()) checkLogin(p.name, sideName(), loginIn(p.configDir));
  const peer = loadMachine().peer;
  if (!peer) return;
  const remote = peerProfiles(peer);
  if ("error" in remote) return checkWarn(`can't read Codex on ${peer.name}`, remote.error);
  for (const p of remote.profiles.filter((p) => p.provider === "chatgpt")) {
    const home = peerPath(p.configDir, peer);
    if (home) checkLogin(p.name, peer.name, loginIn(home), peerStateDir(peer));
  }
}

// The ChatGPT profiles' files from before a Claude and a ChatGPT profile could share a name, when
// they were kept under the bare name: moved to <name>.chatgpt (codexKey), once. The usage files move
// only while no Claude profile has the name, since they could be its own; the vault's auth.json is
// only ever Codex's.
function moveToKeys() {
  const claudeNames = new Set(claudeProfiles().map((p) => p.name));
  for (const p of codexProfiles()) {
    const moves: [string, string][] = [[path.join(vaultDir(p.name), "auth.json"), vaultFile(p.name)]];
    if (!claudeNames.has(p.name)) {
      for (const end of [".json", ".history.jsonl", ".account-changed"]) moves.push([path.join(stateDir(), "usage", `${p.name}${end}`), path.join(stateDir(), "usage", `${codexKey(p.name)}${end}`)]);
    }
    for (const [from, to] of moves) {
      if (!fs.existsSync(from) || fs.existsSync(to)) continue;
      section("ChatGPT profiles");
      report(state.dryRun ? "would update" : "updated", to, `moved from ${displayPath(from)}`);
      if (state.dryRun) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
      fs.renameSync(from, to);
    }
    // The bare name's vault folder, when nothing is left in it
    if (!state.dryRun && fs.existsSync(vaultDir(p.name)) && !fs.readdirSync(vaultDir(p.name)).length) fs.rmdirSync(vaultDir(p.name));
  }
}

// A top-level key of config.toml (one inside a [section] is another setting), or null.
function configValue(home: string, key: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(home, "config.toml"), "utf8");
  } catch {
    return null;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) return null;
    const match = line.match(new RegExp(`^${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s#]+))`));
    if (match) return match[1] ?? match[2] ?? match[3];
  }
  return null;
}

const CODEX_KEY_VARIABLES = ["OPENAI_API_KEY", "CODEX_API_KEY"];

function verifyCodexLogins() {
  for (const { configDir: home } of codexProfiles()) {
    const file = loginFile(home);
    const link = fs.lstatSync(file, { throwIfNoEntry: false });
    if (link && (link.isSymbolicLink() || link.nlink > 1))
      checkItem(false, `${file} is ${link.isSymbolicLink() ? "a link" : "a file with more than one name"}`, "each account needs a plain file of its own; with Codex closed, replace it with a plain copy, or sign in again with dotagents login");
    const store = configValue(home, "cli_auth_credentials_store");
    if (store !== null && store !== "file") checkWarn(`cli_auth_credentials_store is "${store}" in ${path.join(home, "config.toml")}`, 'dotagents can\'t tell the accounts apart outside auth.json; set it to "file" there');
  }
  const exported = CODEX_KEY_VARIABLES.filter((v) => process.env[v]);
  if (codexProfiles().length && exported.length) checkWarn(`${exported.join(", ")} set in this shell`, "Codex signs in with that key over the folder's login; unset it");
}
