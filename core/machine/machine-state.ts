// What dotagents remembers about this machine, outside the repository. Kept in
// ~/.dotagents/ (or $DOTAGENTS_STATE_DIR):
// - workspaces.json: the workspaces tracked since `dotagents init` (until `dotagents untrack`),
//   so `dotagents update --all` can reach all of them;
// - profiles.json: the profiles added on this machine, each with its config folder; the account signed
//   in in the agent's own folder needs none (ownAccounts);
// - current.json: the profile of each provider new sessions open in;
// - machine.json: what install found about this machine: the other side (Windows from WSL, WSL
//   from Windows), whose caches the usage reads too;
// - copies.json: what install last copied to each settings copy (Windows), so it can tell a change
//   made in the repository from one made in the profile;
// - accounts/<name>/: the config folders of the accounts that don't use the agent's own (ADR 0010).
//
// Every file carries a format version and is checked when read. A file that is not valid, or that
// a newer dotagents wrote, stops the command instead of being read as empty and overwritten.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfigDir, signedIn } from "../claude-code.ts";
import { samePath } from "../common.ts";
import { state } from "../state.ts";

// Everything lives in one folder. Earlier versions kept it in ~/.config/dotagents, which is read for as long
// as it has the state, until install moves it.
const homeState = (home: string) => path.join(home, ".dotagents");
const earlierState = (home: string, config = path.join(home, ".config")) => path.join(config, "dotagents");
const MARKERS = ["workspaces.json", "profiles.json"];
const inUse = (dir: string) => MARKERS.some((name) => fs.existsSync(path.join(dir, name)));
const stateOf = (home: string, config?: string) => (inUse(earlierState(home, config)) ? earlierState(home, config) : homeState(home));

export const stateDir = () => process.env.DOTAGENTS_STATE_DIR || stateOf(os.homedir(), process.env.XDG_CONFIG_HOME || undefined);

// The config folder of an account that doesn't use the agent's own.
export const accountFolder = (name: string, agent: string) => path.join(process.env.DOTAGENTS_STATE_DIR || homeState(os.homedir()), "accounts", name, agent);
// Whether a profile's folder is one of those, as either side spells it; earlier versions had <agent's own>-<name>.
export const hasOwnFolder = ({ name, configDir }: { name: string; configDir: string }) =>
  configDir.endsWith(`-${name}`) || configDir.split(/[\\/]+/).slice(-3, -1).join("/") === `accounts/${name}`;

// Puts a file or a folder in the other's place, into the folder already there if any; a file already there
// is kept as <name>.old.
function moveInto(from: string, to: string) {
  const [source, there] = [fs.lstatSync(from), fs.lstatSync(to, { throwIfNoEntry: false })];
  if (!there) return fs.renameSync(from, to);
  if (!source.isDirectory() || !there.isDirectory()) {
    fs.renameSync(to, `${to}.old`);
    return fs.renameSync(from, to);
  }
  // What says the earlier folder is in use goes last: a run stopped halfway is finished by the next
  for (const name of fs.readdirSync(from).sort((a, b) => MARKERS.indexOf(a) - MARKERS.indexOf(b))) moveInto(path.join(from, name), path.join(to, name));
  fs.rmdirSync(from);
}

// Moves the state from where earlier versions kept it; where it was, or null when there is nothing to move.
export function moveState() {
  const [from, to] = [stateDir(), homeState(os.homedir())];
  if (process.env.DOTAGENTS_STATE_DIR || from === to) return null;
  if (!state.dryRun) {
    moveInto(from, to);
    fs.chmodSync(to, 0o700); // it has the logins
  }
  return { from, to };
}

export type TrackedWorkspace = { path: string; skills: string[] };

const WORKSPACES = { name: "workspaces.json", version: 1 };

export const workspacesFile = () => path.join(stateDir(), WORKSPACES.name);

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

const isWorkspace = (v: unknown): v is TrackedWorkspace =>
  typeof v === "object" && v !== null && typeof (v as TrackedWorkspace).path === "string" && isStringList((v as TrackedWorkspace).skills);

// The body of a state file, checked: null when the file doesn't exist yet.
function readStateFile(file: string, version: number): Record<string, unknown> | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; fix it or delete it`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error(`${file} is not a dotagents state file; fix it or delete it`);
  const found = (data as { version?: unknown }).version;
  if (typeof found === "number" && found > version) throw new Error(`${file} was written by a newer dotagents (format ${found}); update this clone with: dotagents update`);
  return data as Record<string, unknown>;
}

function writeStateFile(file: string, version: number, body: Record<string, unknown>) {
  if (state.dryRun) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Whole or not at all: a reader (the server, the other side) never sees half a file.
  const tmp = `${file}.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version, ...body }, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

// provider: whose account the profile holds, Claude when absent (ADR 0007). configDir: the account's
// own folder (ADR 0010). Version 4 says each profile has one: an older dotagents, which would take every
// profile back to one folder, stops instead.
export type ProviderId = "claude" | "chatgpt";
export type Profile = { name: string; configDir: string; color: string; default?: boolean; provider?: ProviderId };

const PROFILES = { name: "profiles.json", version: 4 };
export const providerOf = (p: { provider?: ProviderId }): ProviderId => p.provider ?? "claude";

// The colors given to profiles in the order they are added, unless --color picks one. None is
// near a status color (red, amber, green, blue), which the avatar's dot and the bars use.
export const PALETTE = ["#D77655", "#376B80", "#7A5C9E", "#B5607F", "#6B7F4A", "#5B6478"];

export const profilesFile = () => path.join(stateDir(), PROFILES.name);

const isProfile = (v: unknown): v is Profile => {
  const a = v as Profile;
  return typeof v === "object" && v !== null && typeof a.name === "string" && typeof a.configDir === "string" && typeof a.color === "string" && (a.default === undefined || typeof a.default === "boolean") && (a.provider === undefined || a.provider === "claude" || a.provider === "chatgpt");
};

// The profiles in the file: the ones someone added.
export function recordedProfiles(): Profile[] {
  const file = profilesFile();
  const data = readStateFile(file, PROFILES.version);
  const list = data?.profiles ?? [];
  if (!Array.isArray(list) || !list.every(isProfile)) throw new Error(`${file} has an invalid profile list; fix it or delete it`);
  return list;
}

const signedInToCodex = (home: string) => {
  try {
    return typeof JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8"))?.tokens?.id_token === "string";
  } catch {
    return false;
  }
};

// The account signed in in each agent's own folder is a profile with nothing recorded, named after its
// provider: who it is comes from its login. One recorded with that folder, and not
// one of its own, takes its place.
// folders: where each is, as that side spells it, and whether an account is signed in there.
function ownAccounts(recorded: Profile[], folders: Record<ProviderId, { configDir: string; signedIn: () => boolean }>): Profile[] {
  return (["claude", "chatgpt"] as const).flatMap((id, i) => {
    const { configDir, signedIn } = folders[id];
    const taken = recorded.some((p) => providerOf(p) === id && (p.name === id || !hasOwnFolder(p)));
    return taken || !signedIn() ? [] : [{ name: id, configDir, color: PALETTE[i], default: true, ...(id === "claude" ? {} : { provider: id }) }];
  });
}

// Codex's own folder: CODEX_HOME, or ~/.codex. In a session of another account CODEX_HOME is that
// account's folder, so it is the one the account without its own uses.
export function codexHome() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const profiles = recordedProfiles().filter((p) => providerOf(p) === "chatgpt");
  if (!profiles.some((p) => hasOwnFolder(p) && samePath(p.configDir, home))) return home;
  return profiles.find((p) => !hasOwnFolder(p))?.configDir ?? path.join(os.homedir(), ".codex");
}

// Every profile of this machine: the agents' own accounts and the recorded ones.
export function loadProfiles(): Profile[] {
  const recorded = recordedProfiles();
  const [claude, codex] = [defaultConfigDir(), codexHome()];
  return [...ownAccounts(recorded, { claude: { configDir: claude, signedIn: () => signedIn(claude) !== null }, chatgpt: { configDir: codex, signedIn: () => signedInToCodex(codex) } }), ...recorded];
}

// Whether a profile is in the file, not just an agent's own account.
export const isRecorded = (p: Profile) => recordedProfiles().some((r) => same(r, p.name, providerOf(p)));

// The Claude profiles: what every part that reads Claude Code's files and logins works on.
export const claudeProfiles = () => loadProfiles().filter((p) => providerOf(p) === "claude");

const writeProfiles = (profiles: Profile[]) => writeStateFile(profilesFile(), PROFILES.version, { profiles });

// A profile is its provider and its name: a Claude and a ChatGPT profile may share a name (one
// person's account at each company), two of one provider may not.
const same = (a: Profile, name: string, provider: ProviderId) => a.name === name && providerOf(a) === provider;

// The profile of that name, of that provider when given. A name two providers' profiles share needs
// the provider: an error that says so, rather than either one.
export function findProfile(name: string, provider?: ProviderId): Profile | undefined {
  const found = loadProfiles().filter((a) => a.name === name && (!provider || providerOf(a) === provider));
  if (found.length > 1) {
    const ids = found.map(providerOf).sort((a, b) => Number(a !== "claude") - Number(b !== "claude"));
    throw new Error(`${name} is both a ${ids.join(" and a ")} profile; say which with --provider ${ids.join(" or --provider ")}`);
  }
  return found[0];
}

// What a profile's files are kept under, in the usage folder (and in the vault of earlier versions): its name for Claude, as
// always, and <name>.<provider> for the others, so two providers' profiles of one name never share
// a file (a name holds no dot).
export const profileKey = (name: string, provider: ProviderId) => (provider === "claude" ? name : `${name}.${provider}`);
export const keyOf = (p: Profile) => profileKey(p.name, providerOf(p));

// How a command names the profile in a hint: with --provider when another provider's profile has
// the name too, so the command it suggests finds this one.
export const profileArg = (name: string, provider: ProviderId) => (loadProfiles().some((a) => a.name === name && providerOf(a) !== provider) ? `${name} --provider ${provider}` : name);

// Adds the profile or replaces the one with the same name and provider. Only one profile of each
// provider is the default.
export function saveProfile(profile: Profile) {
  const all = recordedProfiles();
  if (profile.default) for (const a of all) if (providerOf(a) === providerOf(profile)) delete a.default;
  const i = all.findIndex((a) => same(a, profile.name, providerOf(profile)));
  const entry = { ...profile };
  if (!entry.default) delete entry.default;
  if (entry.provider === "claude") delete entry.provider;
  if (i >= 0) all[i] = entry;
  else all.push(entry);
  writeProfiles(all);
}

export function removeProfile(name: string, provider: ProviderId) {
  const all = recordedProfiles();
  const kept = all.filter((a) => !same(a, name, provider));
  writeProfiles(kept);
  return kept.length < all.length;
}

// The current account of each provider, the one new sessions open in (dotagents switch), with the
// variables that open its agent there (null: taken away). The sidebar reads this file at each launch.
export type Current = { profile: string; env: Record<string, string | null> };
const CURRENT = { name: "current.json", version: 1 };

export const currentFile = (dir = stateDir()) => path.join(dir, CURRENT.name);

const isCurrent = (v: unknown): v is Current => {
  const c = v as Current;
  return typeof v === "object" && v !== null && typeof c.profile === "string" && typeof c.env === "object" && c.env !== null;
};

export function loadCurrent(dir?: string): Partial<Record<ProviderId, Current>> {
  const { claude, chatgpt } = readStateFile(currentFile(dir), CURRENT.version) ?? {};
  return { ...(isCurrent(claude) ? { claude } : {}), ...(isCurrent(chatgpt) ? { chatgpt } : {}) };
}

// Null: the provider has no profile anymore. False when the file already says it.
export function saveCurrent(provider: ProviderId, current: Current | null): boolean {
  const { [provider]: was, ...others } = loadCurrent();
  if (JSON.stringify(was ?? null) === JSON.stringify(current)) return false;
  writeStateFile(currentFile(), CURRENT.version, { ...others, ...(current ? { [provider]: current } : {}) });
  return true;
}

// Skills dotagents renamed, old name to new: the tracked lists read the new one.
export const RENAMED_SKILLS: Record<string, string> = { "session-archive": "archive" };

export function loadWorkspaces(): TrackedWorkspace[] {
  const data = readStateFile(workspacesFile(), WORKSPACES.version);
  const list = data?.workspaces ?? [];
  if (!Array.isArray(list) || !list.every(isWorkspace)) throw new Error(`${workspacesFile()} has an invalid workspace list; fix it or delete it`);
  for (const w of list) w.skills = [...new Set(w.skills.map((s) => RENAMED_SKILLS[s] ?? s))].sort();
  return list;
}

// Adds the workspace, or merges the new skills into its entry.
export function registerWorkspace(ws: string, skills: string[]) {
  const all = loadWorkspaces();
  const entry = all.find((w) => samePath(w.path, ws));
  if (entry) entry.skills = [...new Set([...entry.skills, ...skills])].sort();
  else all.push({ path: ws, skills: [...new Set(skills)].sort() });
  writeStateFile(workspacesFile(), WORKSPACES.version, { workspaces: all });
}

export function untrackWorkspace(ws: string) {
  const all = loadWorkspaces();
  const kept = all.filter((w) => !samePath(w.path, ws));
  writeStateFile(workspacesFile(), WORKSPACES.version, { workspaces: kept });
  return kept.length < all.length;
}

const COPIES = { name: "copies.json", version: 1 };

export const copiesFile = () => path.join(stateDir(), COPIES.name);

// Destination path → digest of the text install last copied there.
export function loadCopies(): Record<string, string> {
  const data = readStateFile(copiesFile(), COPIES.version);
  const copies = data?.copies ?? {};
  if (typeof copies !== "object" || copies === null || Array.isArray(copies) || !Object.values(copies).every((v) => typeof v === "string"))
    throw new Error(`${copiesFile()} has an invalid copy list; fix it or delete it`);
  return copies as Record<string, string>;
}

export function recordCopy(dest: string, digest: string) {
  const copies = loadCopies();
  const key = path.resolve(dest);
  if (copies[key] === digest) return;
  copies[key] = digest;
  writeStateFile(copiesFile(), COPIES.version, { copies });
}

// The copies made in a folder that moved are the same ones in its new place.
export function moveCopies(from: string, to: string) {
  const moved = (file: string) => (file.startsWith(path.resolve(from) + path.sep) ? path.join(path.resolve(to), path.relative(from, file)) : file);
  const copies = loadCopies();
  if (Object.keys(copies).some((file) => moved(file) !== file)) writeStateFile(copiesFile(), COPIES.version, { copies: Object.fromEntries(Object.entries(copies).map(([file, digest]) => [moved(file), digest])) });
}

// The other installation on this machine: its name ("Windows", "WSL"), its home folder as this side
// reaches it (/mnt/c/Users/me, \\wsl.localhost\Ubuntu\home\me), and as that side spells it
// (C:\Users\me, /home/me), to translate the paths in its profiles.json.
export type Peer = { name: string; home: string; nativeHome: string };
export const peerStateDir = (peer: { home: string }) => stateOf(peer.home);

// A path the other side wrote (C:\Users\me\.claude-x), as this side reaches it
// (/mnt/c/Users/me/.claude-x): under that side's home, by whole folders (C:\Users\AnaBackup is not
// under C:\Users\Ana); else a Windows drive from WSL (D:\Codex is /mnt/d/Codex), or a WSL path from
// Windows through the share peer.home is on. Null when there is no way there.
export function peerPath(native: string, peer: Peer) {
  const parts = (p: string) => p.split(/[\\/]+/).filter(Boolean);
  const windowsLike = /^[a-z]:[\\/]/i.test(peer.nativeHome);
  const same = (a: string, b: string) => (windowsLike ? a.toLowerCase() === b.toLowerCase() : a === b);
  const home = parts(peer.nativeHome);
  const mine = parts(native);
  const rooted = windowsLike ? /^[a-z]:[\\/]/i.test(native) : native.startsWith("/");
  if (rooted && mine.length >= home.length && home.every((h, n) => same(h, mine[n]))) return path.join(peer.home, ...mine.slice(home.length));
  if (windowsLike && process.platform !== "win32") {
    const drive = /^([a-z]):[\\/]/i.exec(native);
    return drive ? path.posix.join("/mnt", drive[1].toLowerCase(), ...mine.slice(1)) : null;
  }
  if (!windowsLike && process.platform === "win32" && native.startsWith("/")) {
    // peer.home is \\wsl.localhost\<distro> followed by the native home
    const share = peer.home.slice(0, peer.home.length - peer.nativeHome.replace(/\//g, "\\").length);
    return share && share !== peer.home ? share + native.replace(/\//g, "\\") : null;
  }
  return null;
}

const peerOwnAccounts = (peer: Peer, recorded: Profile[]) => {
  const native = (name: string) => (/^[a-z]:/i.test(peer.nativeHome) ? path.win32 : path.posix).join(peer.nativeHome, name);
  return ownAccounts(recorded, {
    claude: { configDir: native(".claude"), signedIn: () => signedIn(path.join(peer.home, ".claude"), peer.home) !== null },
    chatgpt: { configDir: native(".codex"), signedIn: () => signedInToCodex(path.join(peer.home, ".codex")) },
  });
};

// The other side's profiles, as loadProfiles lists this side's. Its default Codex folder is safe to use
// only when no profile configures one.
export function peerProfiles(peer: Peer): { profiles: Profile[] } | { error: string } {
  const file = path.join(peerStateDir(peer), PROFILES.name);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      try {
        // A dangling link is still a configured profiles file.
        if (!fs.lstatSync(file, { throwIfNoEntry: false })) return { profiles: peerOwnAccounts(peer, []) };
      } catch {
        // The file's absence could not be confirmed.
      }
    }
    return { error: `couldn't read ${file}${code ? ` (${code})` : ""}` };
  }
  let data: { version?: number; profiles?: unknown };
  try {
    data = JSON.parse(text);
  } catch {
    return { error: `${file} is not valid JSON` };
  }
  if (![1, 2, 3, PROFILES.version].includes(data?.version ?? 0)) return { error: `${file} has an unsupported format version; check dotagents on both sides` };
  if (Array.isArray(data.profiles) && data.profiles.some((p) => p?.provider === "codex")) return { error: `${file} uses the legacy codex provider; migrate it to chatgpt on ${peer.name}` };
  if (!Array.isArray(data.profiles) || !data.profiles.every(isProfile)) return { error: `${file} has an invalid profile list` };
  return { profiles: [...peerOwnAccounts(peer, data.profiles), ...data.profiles] };
}
export type Machine = { peer?: Peer };

const MACHINE = { name: "machine.json", version: 1 };

export const machineFile = () => path.join(stateDir(), MACHINE.name);

const isPeer = (v: unknown): v is Peer => {
  const p = v as Peer;
  return typeof v === "object" && v !== null && typeof p.name === "string" && typeof p.home === "string" && typeof p.nativeHome === "string";
};

export function loadMachine(): Machine {
  const data = readStateFile(machineFile(), MACHINE.version);
  if (!data) return {};
  if (data.peer !== undefined && !isPeer(data.peer)) throw new Error(`${machineFile()} has an invalid peer; fix it or delete it`);
  return data.peer ? { peer: data.peer } : {};
}

// The other side, or none when it isn't known or machine.json can't be read (a reader that must not stop).
export function sidePeer(): Peer | undefined {
  try {
    return loadMachine().peer;
  } catch {
    return undefined;
  }
}

export function saveMachine(machine: Machine) {
  writeStateFile(machineFile(), MACHINE.version, { ...machine });
}

// The side this dotagents runs on, for the messages: "Windows", "WSL" (when the other side is Windows) or "this machine".
export const sideName = () => (process.platform === "win32" ? "Windows" : loadMachine().peer?.name === "Windows" ? "WSL" : "this machine");

// The running `dotagents start`: its port, token and pid, for the dotagents sidebar to find it. Only the
// user reads it (the token opens the API), and the server takes it away when it stops, unless
// another server has written its own since.
export type ServerAddress = { port: number; token: string; pid: number };
export const serverFile = () => path.join(stateDir(), "start.json");

export function recordServer({ port, token }: { port: number; token: string }) {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = `${serverFile()}.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ port, token, pid: process.pid })}\n`, { mode: 0o600 });
  fs.renameSync(tmp, serverFile());
}

export function readServer(): ServerAddress | null {
  try {
    const data = JSON.parse(fs.readFileSync(serverFile(), "utf8"));
    return typeof data?.port === "number" && typeof data?.token === "string" && typeof data?.pid === "number" ? data : null;
  } catch {
    return null;
  }
}

// The server start.json names, when it answers with its token: a pid can be reused and a file can
// outlive its server (a WSL shutdown), so only an answer counts. Null when there is none.
export async function liveServer(timeoutMs = 1500): Promise<ServerAddress | null> {
  const address = readServer();
  if (!address) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/api/usage`, { headers: { "x-dotagents-token": address.token }, signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    return res.ok ? address : null;
  } catch {
    return null;
  }
}

export function forgetServer() {
  if (readServer()?.pid === process.pid) fs.rmSync(serverFile(), { force: true });
}
