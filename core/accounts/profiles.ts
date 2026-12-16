// The Claude profiles of this machine: one per Claude account the person holds. Every profile
// uses the same config folder, ~/.claude, the slot (ADR 0004): the history, settings
// and skills are shared, and `dotagents switch` puts a profile's login in it from the profile's
// vault. On Windows each profile also gets a Claude Desktop app of its own (core/machine/desktop.ts), so
// the accounts can be open at the same time there.
//
// Profiles used to have a folder each (~/.claude-<name>) and a launcher, claude-<name>: install
// moves such a record to the slot and removes the launcher, and leaves the folder to be deleted.

import os from "node:os";
import path from "node:path";
import { defaultConfigDir } from "../claude-code.ts";
import { isWindows, lstat, removeGenerated, samePath } from "../common.ts";
import { type Shortcuts, applyDesktop, powershellShortcuts, removeDesktop, removeTray, verifyDesktop } from "../machine/desktop.ts";
import { installGlobal } from "../machine/global.ts";
import { PALETTE, type Profile, type ProviderId, findProfile, loadProfiles, migrateLegacyProfiles, profileKey, profilesFile, providerOf, removeProfile, saveProfile } from "../machine/machine-state.ts";
import { checkItem, checkWarn, displayPath, report, section } from "../output/output.ts";
import { state } from "../state.ts";
import { providerById, providerFor, providers } from "./providers.ts";

const SAFE_PROFILE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX = /^#[0-9a-fA-F]{6}$/;

// Where the launchers of the folder per profile were, to remove them.
export const launcherDir = () => path.join(os.homedir(), ".local", "bin");
export const launcherFile = (name: string) => path.join(launcherDir(), isWindows ? `claude-${name}.cmd` : `claude-${name}`);

// The Desktop apps (core/machine/desktop.ts): on Windows by default; the tests pass a fake one everywhere.
export type DesktopOption = { desktop?: { shortcuts: Shortcuts } | null };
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
  const detail = prior && !samePath(prior.configDir, profile.configDir) ? `${profile.name}: now in ${displayPath(profile.configDir)}; ${displayPath(prior.configDir)} isn't used anymore, delete it when you no longer need it` : profile.name;
  report(state.dryRun ? (prior ? "would update" : "would create") : prior ? "updated" : "created", profilesFile(), detail);
  saveProfile(profile);
}

// Adds a profile, or brings one up to date: its record, its provider's configuration and, on
// Windows, its Desktop app (Claude Desktop, or the ChatGPT app). Its login comes into the vault with
// dotagents login, or the agent's own sign-in and then dotagents switch --save.
export function setUpProfile(
  repo: string,
  { name, isDefault = false, color, provider = "claude", desktop = desktopDefault() }: { name: string; isDefault?: boolean; color?: string; provider?: string } & DesktopOption
) {
  if (!SAFE_PROFILE.test(name)) throw new Error(`'${name}' is not a valid profile name: use lowercase letters, digits and dashes`);
  if (color !== undefined && !HEX.test(color)) throw new Error(`'${color}' is not a color: use #RRGGBB`);
  const kind = providerById(provider);
  const all = loadProfiles();
  // A profile of another provider may have this name: the same person's account at the other company
  const own = all.filter((a) => providerOf(a) === provider);
  const prior = own.find((a) => a.name === name);
  const twin = all.find((a) => a.name === name && providerOf(a) !== provider);
  const profile = kind.profileRecord({ name, isDefault, prior, all: own, color: color ?? prior?.color ?? twin?.color ?? PALETTE[all.filter((a) => a.name !== name).length % PALETTE.length] });
  kind.configure?.(repo);
  applyProfile(repo, profile, desktop);
  record(profile, prior);
}

// Forgets a profile: its record and, on Windows, its Desktop app. Its saved login stays in the
// vault, and the Desktop app's data folder stays too. provider: needed when two providers' profiles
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
  report(state.dryRun ? "would update" : "updated", profilesFile(), `removed ${name}; its saved login was kept`);
  removeProfile(name, providerOf(profile));
}

// Every config folder dotagents configures: the slot.
export const configDirs = () => [defaultConfigDir()];

// What `install` applies: the slot, and every profile of this machine, a record from the folder per
// profile moved to the slot.
export function installProfiles(repo: string, { desktop = desktopDefault() }: DesktopOption = {}) {
  if (migrateLegacyProfiles()) {
    section("Profiles");
    report(state.dryRun ? "would update" : "updated", profilesFile(), "moved from accounts.json, its earlier name");
  }
  installGlobal(repo);
  for (const provider of providers()) {
    for (const prior of provider.profiles()) {
      const profile = { ...prior, configDir: provider.configDir() };
      applyProfile(repo, profile, desktop);
      if (!samePath(prior.configDir, profile.configDir)) record(profile, prior);
    }
  }
  // Windows: the dropped tray panel's launcher goes.
  if (desktop) removeTray();
}

// The profiles' checklist: each one's login saved, each a different account of its provider, each
// provider's own checks, and no variable that would sign an agent in as someone else.
export function verifyProfiles({ desktop = desktopDefault() }: DesktopOption = {}) {
  section("Profiles");
  for (const provider of providers()) {
    const seen = new Map<string, string>();
    for (const profile of provider.profiles()) {
      if (desktop) verifyDesktop(profile.name, profile.default, provider.desktop);
      provider.verifyProfile?.(profile);
      const account = provider.account(profile);
      if (!account) {
        checkWarn(`${profile.name} has no saved login`, provider.signInHint(profile.name));
        continue;
      }
      const twin = seen.get(account.id);
      checkItem(!twin, `${profile.name} is a different ${provider.labels.account} account`, `${profile.name} and ${twin} hold the same account; sign one of them in again and save it with dotagents switch --save`);
      seen.set(account.id, profile.name);
    }
  }
  for (const provider of providers()) provider.verifyProfiles?.();
  for (const provider of providers()) provider.verifyEnvironment?.();
}

// The Logins section: how long each saved login lasts, on each side.
export function verifyLogins(now = new Date()) {
  section("Logins");
  for (const provider of providers()) provider.verifyLogins?.(now);
}
