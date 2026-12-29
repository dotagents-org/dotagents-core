// The profiles of this machine: one per account the person holds, each with a folder of its own
// (core/accounts/folders.ts). On Windows each also gets a Desktop app of its own (core/machine/desktop.ts),
// so the accounts can be open at the same time there.
//
// Claude profiles used to have a launcher, claude-<name>: install removes it.

import os from "node:os";
import path from "node:path";
import { defaultConfigDir } from "../claude-code.ts";
import { isWindows, lstat, removeGenerated, samePath } from "../common.ts";
import { type Shortcuts, applyDesktop, powershellShortcuts, removeDesktop, removeTray, verifyDesktop } from "../machine/desktop.ts";
import { PALETTE, claudeProfiles, type Profile, type ProviderId, findProfile, loadProfiles, migrateLegacyProfiles, moveState, profileArg, profilesFile, providerOf, removeProfile, saveProfile } from "../machine/machine-state.ts";
import { checkItem, checkWarn, displayPath, report, section } from "../output/output.ts";
import { state } from "../state.ts";
import { type BaseAlias, defaultBaseAlias } from "./base-alias.ts";
import { assignFolders, ensureBaseAlias, folderFor, moveFolders, moveLogins, prepareFolder, requireFolders, syncCurrent, verifyFolder } from "./folders.ts";
import { providerById, providerFor, providers } from "./providers.ts";

const SAFE_PROFILE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX = /^#[0-9a-fA-F]{6}$/;

// Where the launchers of the folder per profile were, to remove them.
export const launcherDir = () => path.join(os.homedir(), ".local", "bin");
export const launcherFile = (name: string) => path.join(launcherDir(), isWindows ? `claude-${name}.cmd` : `claude-${name}`);

// The Desktop apps (core/machine/desktop.ts): on Windows by default; the tests pass a fake one everywhere.
export type DesktopOption = { desktop?: { shortcuts: Shortcuts } | null };
export type AliasOption = { alias?: BaseAlias };
export type ProfileOptions = DesktopOption & AliasOption;
const desktopDefault = () => (isWindows ? { shortcuts: powershellShortcuts } : null);

function applyProfile(repo: string, profile: Profile, desktop: { shortcuts: Shortcuts } | null) {
  if (lstat(launcherFile(profile.name))) {
    section("Launcher");
    removeGenerated(launcherFile(profile.name));
  }
  if (desktop) applyDesktop(repo, profile, { launcherDir: launcherDir(), shortcuts: desktop.shortcuts, app: providerFor(profile).desktop });
}

// Writes a profile's record when it changed.
function record(profile: Profile, prior: Profile | undefined) {
  section("Profiles");
  if (prior && JSON.stringify(prior) === JSON.stringify(profile)) return report("ok", profilesFile(), profile.name);
  const detail = prior && !samePath(prior.configDir, profile.configDir) ? `${profile.name}: now in ${displayPath(profile.configDir)}` : profile.name;
  report(state.dryRun ? (prior ? "would update" : "would create") : prior ? "updated" : "created", profilesFile(), detail);
  saveProfile(profile);
}

// Adds a profile, or brings one up to date: its record, its provider's configuration and, on
// Windows, its Desktop app (Claude Desktop, or the ChatGPT app). Its login comes with dotagents login; the
// first profile of a provider keeps the one already in the agent's own folder.
export function setUpProfile(
  repo: string,
  { name, isDefault = false, color, provider = "claude", desktop = desktopDefault(), alias = defaultBaseAlias() }: { name: string; isDefault?: boolean; color?: string; provider?: string } & ProfileOptions
) {
  if (!SAFE_PROFILE.test(name)) throw new Error(`'${name}' is not a valid profile name: use lowercase letters, digits and dashes`);
  if (color !== undefined && !HEX.test(color)) throw new Error(`'${color}' is not a color: use #RRGGBB`);
  const kind = providerById(provider);
  requireFolders();
  const all = loadProfiles();
  // A profile of another provider may have this name: the same person's account at the other company
  const own = all.filter((a) => providerOf(a) === provider);
  const prior = own.find((a) => a.name === name);
  const twin = all.find((a) => a.name === name && providerOf(a) !== provider);
  // The default profile is the one the normal Desktop app opens: one per provider
  const otherDefault = own.find((a) => a.default && a.name !== name);
  if (isDefault && otherDefault) throw new Error(`${otherDefault.name} is already the default ${kind.labels.profile}`);
  const profile: Profile = {
    name,
    configDir: folderFor(kind, name, prior),
    color: color ?? prior?.color ?? twin?.color ?? PALETTE[all.filter((a) => a.name !== name).length % PALETTE.length],
    ...(kind === providers()[0] ? {} : { provider: kind.id }),
    ...(isDefault || prior?.default ? { default: true } : {}),
  };
  const mine = [...own.filter((a) => a.name !== name), profile];
  ensureBaseAlias(kind, mine.find((a) => samePath(a.configDir, kind.baseDir())), mine, alias);
  prepareFolder(repo, kind, profile.configDir);
  applyProfile(repo, profile, desktop);
  record(profile, prior);
  syncCurrent(kind);
}

// Forgets a profile: its record and, on Windows, its Desktop app. Its folder stays, with its login, and
// the Desktop app's data folder stays too. provider: needed when two providers' profiles
// share the name.
export function dropProfile(name: string, { desktop = desktopDefault(), provider }: DesktopOption & { provider?: ProviderId } = {}) {
  const profile = findProfile(name, provider);
  if (!profile) throw new Error(`There is no profile named ${name}`);
  if (lstat(launcherFile(name))) {
    section("Launcher");
    removeGenerated(launcherFile(name));
  }
  if (desktop) removeDesktop(name, { launcherDir: launcherDir(), shortcuts: desktop.shortcuts, app: providerFor(profile).desktop });
  section("Profiles");
  report(state.dryRun ? "would update" : "updated", profilesFile(), `removed ${name}; its folder, ${displayPath(profile.configDir)}, was kept with its login`);
  removeProfile(name, providerOf(profile));
  syncCurrent(providerFor(profile));
}

// Every Claude Code config folder dotagents configures.
export const configDirs = () => [...new Set([defaultConfigDir(), ...claudeProfiles().map((p) => p.configDir)])];

// What `install` applies: the agents' own folders, and every profile of this machine, each with its
// folder, the login an earlier version kept elsewhere moved to it.
export async function installProfiles(repo: string, { desktop = desktopDefault(), alias = defaultBaseAlias() }: ProfileOptions = {}) {
  const moved = moveState();
  if (moved) {
    section("dotagents' folder");
    report(state.dryRun ? "would update" : "updated", moved.to, `moved from ${displayPath(moved.from)}`);
  }
  if (migrateLegacyProfiles()) {
    section("Profiles");
    report(state.dryRun ? "would update" : "updated", profilesFile(), "moved from accounts.json, its earlier name");
  }
  for (const provider of providers()) {
    provider.beforeMove?.();
    moveFolders(provider, record);
    const assigned = assignFolders(provider);
    const keeper = assigned.find(({ profile }) => samePath(profile.configDir, provider.baseDir()))?.profile;
    ensureBaseAlias(provider, keeper, assigned.map((a) => a.profile), alias);
    prepareFolder(repo, provider, provider.baseDir());
    for (const { profile } of assigned) if (!samePath(profile.configDir, provider.baseDir())) prepareFolder(repo, provider, profile.configDir);
    const records = () => assigned.forEach(({ profile, prior }) => samePath(prior.configDir, profile.configDir) || record(profile, prior));
    await moveLogins(provider, assigned.map((a) => a.profile), records);
    for (const { profile } of assigned) applyProfile(repo, profile, desktop);
    syncCurrent(provider);
  }
  // Windows: the dropped tray panel's launcher goes.
  if (desktop) removeTray();
}

// What to do for a profile with no login.
export const signInHint = (p: Profile) => `sign it in with: dotagents login ${profileArg(p.name, providerOf(p))}`;

// The profiles' checklist: each one's folder and login, each a different account of its provider, each
// provider's own checks, and no variable that would sign an agent in as someone else.
export function verifyProfiles({ desktop = desktopDefault(), alias = defaultBaseAlias() }: ProfileOptions = {}) {
  section("Profiles");
  for (const provider of providers()) {
    const seen = new Map<string, string>();
    for (const profile of provider.profiles()) {
      if (desktop) verifyDesktop(profile.name, profile.default, provider.desktop);
      verifyFolder(provider, profile, alias);
      const account = provider.account(profile);
      if (!account) {
        checkWarn(`${profile.name} isn't signed in`, signInHint(profile));
        continue;
      }
      const twin = seen.get(account.id);
      checkItem(!twin, `${profile.name} is a different ${provider.labels.account} account`, `${profile.name} and ${twin} hold the same account; sign one of them out, then in again with dotagents login`);
      seen.set(account.id, profile.name);
    }
  }
  for (const provider of providers()) provider.verifyProfiles?.();
  for (const provider of providers()) provider.verifyEnvironment?.();
}

// The Logins section: how long each login lasts, on each side.
export function verifyLogins(now = new Date()) {
  section("Logins");
  for (const provider of providers()) provider.verifyLogins?.(now);
}
