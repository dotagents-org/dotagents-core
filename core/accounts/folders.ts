// One folder per account (ADR 0010). Every account has its real folder in <state>/accounts/<name>/claude
// or codex; the one assigned to the agent's own path (~/.claude, ~/.codex) keeps that path in records
// and as an alias to its folder (symlink, junction or, on WSL, a bind mount). The other accounts share
// the conversations, the skills and the plugins by link, so a conversation goes on in another account
// by its id. install gives every profile its folder and, once, moves there the login that earlier
// versions kept in a vault or switched in and out of one folder.

import fs from "node:fs";
import path from "node:path";
import { ensureDirLink, ensureFile, isWindows, lstat, realpath, samePath } from "../common.ts";
import { type Profile, accountFolder, keyOf, loadCurrent, moveCopies, profileKey, saveCurrent } from "../machine/machine-state.ts";
import { checkItem, displayPath, report, section } from "../output/output.ts";
import { runningPids } from "../sessions/claude-sessions.ts";
import { state } from "../state.ts";
import { type BaseAlias, defaultBaseAlias } from "./base-alias.ts";
import { type Login, type Provider, currentProfile, providers } from "./providers.ts";
import { vaultDir, withLoginLock, writePrivate } from "./vault.ts";

const ownFolder = (provider: Provider, name: string) => accountFolder(name, provider.cli.command);
const isBase = (provider: Provider, dir: string) => samePath(dir, provider.baseDir());

// The folder of a profile about to be recorded: the one it has, else the agent's own when no other
// profile keeps it, else a new one.
export function folderFor(provider: Provider, name: string, prior?: Profile) {
  if (prior) return prior.configDir;
  return provider.profiles().some((p) => isBase(provider, p.configDir)) ? ownFolder(provider, name) : provider.baseDir();
}

const sharing = (provider: Provider, all = provider.profiles()) => all.filter((p) => all.some((q) => q !== p && samePath(q.configDir, p.configDir)));

// Profiles from before each had a folder would all be read as the one account in it.
export function requireFolders() {
  if (providers().some((p) => sharing(p).length)) throw new Error("The profiles don't have a folder each yet; give them one with: dotagents install");
}

// The profiles with a folder each: of those that share one, the default keeps it when it has a login to
// put there, else the account signed in there, else the first.
export function assignFolders(provider: Provider): { profile: Profile; prior: Profile }[] {
  const all = provider.profiles();
  const shared = sharing(provider, all);
  const there = provider.login(provider.baseDir());
  const signedIn = shared.find((p) => there && provider.vaultLogin(p.name)?.id === there.id);
  // A default with no login wouldn't replace the one there, which would then be in two folders
  const byDefault = shared.find((p) => p.default && (!signedIn || provider.vaultLogin(p.name)));
  const keeper = byDefault ?? signedIn ?? shared[0];
  return all.map((prior) => ({ prior, profile: !shared.includes(prior) ? prior : { ...prior, configDir: prior === keeper ? provider.baseDir() : ownFolder(provider, prior.name) } }));
}

// Earlier versions kept an account's folder beside the agent's own, as <it>-<name>: it goes to its place
// whole, login included. record: writes down where it is; stopped before that, the next run does it.
export function moveFolders(provider: Provider, record: (profile: Profile, prior: Profile) => void) {
  for (const prior of provider.profiles()) {
    const from = `${provider.baseDir()}-${prior.name}`;
    const to = ownFolder(provider, prior.name);
    if (!samePath(prior.configDir, from)) continue;
    section(`Folder ${displayPath(to)}`);
    if (lstat(from)) {
      if (lstat(to)) {
        report("failed", to, `already there: ${displayPath(from)} can't take its place; move one of them away`);
        continue;
      }
      if (runningPids([from]).size) {
        report("failed", from, `Claude Code is open in ${prior.name}'s account: close its sessions and run dotagents install again`);
        continue;
      }
      if (!state.dryRun) {
        fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
        fs.renameSync(from, to);
      }
      report(state.dryRun ? "would update" : "updated", to, `moved from ${displayPath(from)}`);
    }
    if (!state.dryRun) moveCopies(from, to);
    record({ ...prior, configDir: to }, prior);
  }
}

// Canonical path even when the last part doesn't exist yet, so a missing own folder and an alias
// target under a symlinked home compare alike.
const pathKey = (p: string) => {
  let at = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    const real = realpath(at);
    if (real) return rest.length ? path.join(real, ...rest) : real;
    const parent = path.dirname(at);
    if (parent === at) return path.resolve(p);
    rest.unshift(path.basename(at));
    at = parent;
  }
};
const within = (child: string, parent: string) => {
  const [parentKey, childKey] = [pathKey(parent), pathKey(child)];
  if (samePath(childKey, parentKey)) return true;
  const rel = path.relative(parentKey, childKey);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};
const overlaps = (a: string, b: string) => within(a, b) || within(b, a);
const isRealFolder = (p: string) => {
  const st = lstat(p);
  return Boolean(st && st.isDirectory() && !st.isSymbolicLink());
};

// Makes the agent's own path (~/.claude, ~/.codex) lead to the real folder of the profile assigned to
// it, moving what was there on the first run. On WSL a bind mount persisted in /etc/fstab; elsewhere
// a symlink or, on Windows, a junction. A live Claude Code session stops the move, as in moveFolders.
export function ensureBaseAlias(provider: Provider, keeper: Profile | undefined, all: Profile[], alias: BaseAlias = defaultBaseAlias()) {
  if (!keeper) return;
  const base = provider.baseDir();
  const own = ownFolder(provider, keeper.name);
  const detail = `-> ${displayPath(own)}`;
  const otherOwner = (target: string) =>
    all.find((q) => {
      if (q.name === keeper.name || isBase(provider, q.configDir)) return false;
      return [q.configDir, ownFolder(provider, q.name)].some((dir) => overlaps(target, dir));
    });
  const live = (where: string) => report("failed", base, `Claude Code is open in ${where}: close its sessions and run dotagents install again`);
  const needRealOwn = () => {
    if (lstat(own) && !isRealFolder(own)) throw new Error(`${displayPath(own)} is in the way: it isn't a folder; move it away and run dotagents install again`);
  };
  // Where a different account's data can be moved from, once the old alias is gone. If the move
  // fails, the old alias goes back so the data stays reachable.
  const adopt = (target: string) => {
    section(`Folder ${displayPath(own)}`);
    if (state.dryRun) {
      report("would update", own, `moved from ${displayPath(target)}`);
      report("would update", base, detail);
      return;
    }
    if (lstat(own) && fs.readdirSync(own).length === 0) fs.rmdirSync(own);
    alias.unmake(base);
    try {
      fs.mkdirSync(path.dirname(own), { recursive: true, mode: 0o700 });
      fs.renameSync(target, own);
    } catch (err) {
      try {
        alias.make(base, target);
      } catch {
        // Keep the original failure: the data is still at target.
      }
      throw err;
    }
    try {
      alias.make(base, own);
    } catch (err) {
      try {
        fs.renameSync(own, target);
        alias.make(base, target);
      } catch {
        // Keep the original failure: the data is still at own.
      }
      throw err;
    }
    report("updated", own, `moved from ${displayPath(target)}`);
    report("updated", base, detail);
  };

  const st = lstat(base);
  const ownSt = lstat(own);
  if (st && alias.isAlias(base)) {
    const target = alias.targetOf(base);
    if (target !== null && samePath(pathKey(target), pathKey(own))) {
      if (alias.reaches(base, own) && alias.lasts(base, own)) return report("ok", base, detail);
      section(`Folder ${displayPath(own)}`);
      const makeOwn = !lstat(own);
      if (state.dryRun) {
        if (makeOwn) report("would create", own);
        return report("would update", base, detail);
      }
      if (makeOwn) fs.mkdirSync(own, { recursive: true, mode: 0o700 });
      else needRealOwn();
      if (!alias.reaches(base, own)) {
        if (alias.isAlias(base)) alias.unmake(base);
        alias.make(base, own);
      } else if (!alias.lasts(base, own)) {
        alias.make(base, own);
      }
      if (makeOwn) report("created", own);
      return report("updated", base, detail);
    }
    if (target === null) throw new Error(`${displayPath(base)} is an alias whose target can't be told; move it away and run dotagents install again`);
    const owner = otherOwner(target);
    if (owner) throw new Error(`${displayPath(base)} leads to ${displayPath(target)}, which overlaps ${owner.name}'s folder; move it away and run dotagents install again`);
    if (overlaps(own, target)) throw new Error(`${displayPath(base)} leads to ${displayPath(target)}, which overlaps ${displayPath(own)}; move it away and run dotagents install again`);
    const targetSt = lstat(target);
    if (targetSt && (!targetSt.isDirectory() || targetSt.isSymbolicLink())) throw new Error(`${displayPath(base)} leads to ${displayPath(target)}, which isn't a folder; move it away and run dotagents install again`);
    if (!targetSt) {
      section(`Folder ${displayPath(own)}`);
      const makeOwn = !ownSt;
      if (state.dryRun) {
        if (makeOwn) report("would create", own);
        return report("would update", base, detail);
      }
      alias.unmake(base);
      needRealOwn();
      if (makeOwn) fs.mkdirSync(own, { recursive: true, mode: 0o700 });
      alias.make(base, own);
      if (makeOwn) report("created", own);
      return report("updated", base, detail);
    }
    if (!ownSt) {
      if (runningPids([target]).size) return live(displayPath(target));
      return adopt(target);
    }
    needRealOwn();
    const ownEmpty = fs.readdirSync(own).length === 0;
    const targetEmpty = fs.readdirSync(target).length === 0;
    if (!ownEmpty && !targetEmpty) throw new Error(`${displayPath(base)} leads to ${displayPath(target)}, and both it and ${displayPath(own)} have files; move one of them away and run dotagents install again`);
    if (ownEmpty && !targetEmpty) {
      if (runningPids([target]).size) return live(displayPath(target));
      return adopt(target);
    }
    section(`Folder ${displayPath(own)}`);
    if (state.dryRun) return report("would update", base, detail);
    alias.unmake(base);
    alias.make(base, own);
    return report("updated", base, detail);
  }

  if (st && (!st.isDirectory() || st.isSymbolicLink())) throw new Error(`${displayPath(base)} is in the way: it isn't a folder; move it away and run dotagents install again`);
  needRealOwn();
  if (!st) {
    if (ownSt) {
      if (state.dryRun) return report("would create", base, detail);
      alias.make(base, own);
      return report("created", base, detail);
    }
    section(`Folder ${displayPath(own)}`);
    if (state.dryRun) {
      report("would create", own);
      report("would create", base, detail);
      return;
    }
    fs.mkdirSync(own, { recursive: true, mode: 0o700 });
    alias.make(base, own);
    report("created", own);
    return report("created", base, detail);
  }

  const baseEmpty = fs.readdirSync(base).length === 0;
  if (!baseEmpty && runningPids([base]).size) return live(`${keeper.name}'s account`);
  if (!ownSt) {
    section(`Folder ${displayPath(own)}`);
    if (state.dryRun) {
      report("would update", own, `moved from ${displayPath(base)}`);
      report("would update", base, detail);
      return;
    }
    fs.mkdirSync(path.dirname(own), { recursive: true, mode: 0o700 });
    fs.renameSync(base, own);
    try {
      alias.make(base, own);
    } catch (err) {
      if (!lstat(base)) {
        try {
          fs.renameSync(own, base);
        } catch {
          // Keep the original failure: the data is still at own.
        }
      }
      throw err;
    }
    report("updated", own, `moved from ${displayPath(base)}`);
    return report("updated", base, detail);
  }
  const ownEmpty = fs.readdirSync(own).length === 0;
  if (!baseEmpty && !ownEmpty) throw new Error(`${displayPath(base)} and ${displayPath(own)} both have files; move one of them away and run dotagents install again`);
  section(`Folder ${displayPath(own)}`);
  if (state.dryRun) {
    if (!baseEmpty) report("would update", own, `moved from ${displayPath(base)}`);
    return report("would update", base, detail);
  }
  if (!baseEmpty) {
    fs.rmdirSync(own);
    fs.renameSync(base, own);
    try {
      alias.make(base, own);
    } catch (err) {
      if (!lstat(base)) {
        try {
          fs.renameSync(own, base);
        } catch {
          // Keep the original failure: the data is still at own.
        }
      }
      throw err;
    }
    report("updated", own, `moved from ${displayPath(base)}`);
    return report("updated", base, detail);
  }
  fs.rmdirSync(base);
  try {
    alias.make(base, own);
  } catch (err) {
    if (!lstat(base)) {
      try {
        fs.mkdirSync(base, { mode: 0o700 });
      } catch {
        // Keep the original failure.
      }
    }
    throw err;
  }
  report("updated", base, detail);
}

// Makes an account's folder ready: what it shares linked, what it starts with, and the configuration.
// The agent's own folder only gets the configuration.
export function prepareFolder(repo: string, provider: Provider, dir: string) {
  if (!isBase(provider, dir)) {
    section(`Folder ${displayPath(dir)}`);
    if (!state.dryRun) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of provider.shared.folders) {
      const source = path.join(provider.baseDir(), name);
      if (!state.dryRun) fs.mkdirSync(source, { recursive: true });
      ensureDirLink(path.join(dir, name), source);
    }
    for (const file of provider.shared.files) shareFile(path.join(provider.baseDir(), file.name), path.join(dir, file.name), file);
    if (!state.dryRun) provider.seed?.(dir);
  }
  provider.configure(repo, dir);
}

function shareFile(source: string, dest: string, { empty, copy }: { empty?: string; copy?: boolean }) {
  if (isWindows) {
    if (!copy || lstat(dest) || !lstat(source)) return;
    report(state.dryRun ? "would create" : "created", dest, "a copy, its own from now on");
    if (!state.dryRun) fs.copyFileSync(source, dest);
    return;
  }
  if (!lstat(source)) {
    if (empty === undefined) return;
    if (!state.dryRun) writePrivate(source, empty);
  }
  ensureFile(source, dest);
}

// Moves the logins of earlier versions into the folders: each is written and read back in its own before
// the one in the agent's folder is replaced, and leaves the vault only after record wrote down whose each
// folder is. An interrupted run is finished by the next. The account that was in use stays the current one.
export async function moveLogins(provider: Provider, profiles: Profile[], record: () => void) {
  const waiting = profiles.filter((p) => provider.vaultLogin(p.name));
  if (!waiting.length) return record();
  section(`${provider.labels.account} logins`);
  if (state.dryRun) {
    waiting.forEach((p) => report("would update", p.configDir, `${p.name}'s login, from the vault`));
    return record();
  }
  await withLoginLock(() => {
    const base = provider.baseDir();
    const keeper = profiles.find((p) => isBase(provider, p.configDir));
    const inBase = provider.login(base);
    const used = inBase && (waiting.find((p) => provider.vaultLogin(p.name)!.id === inBase.id) ?? null);
    if (!loadCurrent()[provider.id] && used) saveCurrent(provider.id, { profile: used.name, env: provider.env(used.configDir) });

    // The agent may have renewed the login in its folder since the vault's copy was made
    const freshest = (p: Profile): Login => {
      const saved = provider.vaultLogin(p.name)!;
      const live = provider.login(base);
      return live?.id === saved.id && (live.refreshed ?? 0) >= (saved.refreshed ?? 0) ? live : saved;
    };
    const put = (p: Profile, login: Login) => {
      if (provider.login(p.configDir)?.text !== login.text) provider.place(p.configDir, login);
      report("updated", p.configDir, `${p.name}'s login, from the vault`);
    };
    for (const p of waiting) {
      if (p === keeper) continue;
      // A login already in its folder is the one its agent uses
      if (provider.login(p.configDir) && provider.login(base)?.id !== provider.vaultLogin(p.name)!.id) report("ok", p.configDir, `${p.name}'s login`);
      else put(p, freshest(p));
    }
    if (keeper && waiting.includes(keeper)) {
      if (inBase && !used) {
        const kept = path.join(vaultDir(profileKey(`unknown-${Date.now()}`, provider.id)), "login.json");
        writePrivate(kept, `${JSON.stringify({ text: inBase.text, account: inBase.account ?? null })}\n`);
        report("created", kept, `the login that was in ${displayPath(base)}, of an account no profile has`);
      }
      // Renewed since it was copied to its own folder: the renewed one goes there first
      if (used && used !== keeper && provider.login(used.configDir)?.text !== freshest(used).text) provider.place(used.configDir, freshest(used));
      put(keeper, freshest(keeper));
    }
    record();
    for (const p of waiting) {
      const dir = vaultDir(keyOf(p));
      for (const name of provider.vaultFiles) fs.rmSync(path.join(dir, name), { force: true });
      if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
    }
  });
}

// Makes a profile the current one, or brings the file up to date with its folder. False when it
// already said so.
export function setCurrent(provider: Provider, profile: Profile | null) {
  return saveCurrent(provider.id, profile && { profile: profile.name, env: provider.env(profile.configDir) });
}
export const syncCurrent = (provider: Provider) => setCurrent(provider, currentProfile(provider));

// The environment with a folder's variables set, or taken away.
export function withEnv(env: NodeJS.ProcessEnv, changes: Record<string, string | null>): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const [key, value] of Object.entries(changes)) value === null ? delete result[key] : (result[key] = value);
  return result;
}

// The checklist of a profile's folder: there, its own, and sharing what it should.
export function verifyFolder(provider: Provider, p: Profile, alias: BaseAlias = defaultBaseAlias()) {
  const dir = p.configDir;
  const again = "give it back with: dotagents install";
  if (sharing(provider).some((q) => q.name === p.name)) return checkItem(false, `${p.name} has a folder of its own`, "give each profile one with: dotagents install");
  if (isBase(provider, dir)) {
    const own = ownFolder(provider, p.name);
    if (alias.reaches(dir, own) && alias.lasts(dir, own)) return checkItem(true, `${p.name} uses ${displayPath(dir)}`);
    const why = alias.reaches(dir, own)
      ? `${displayPath(dir)} leads to ${displayPath(own)}, but the mount isn't kept at boot`
      : `${displayPath(dir)} doesn't lead to ${displayPath(own)}`;
    return checkItem(false, `${p.name} uses ${displayPath(dir)}`, `${why}; ${again}`);
  }
  const files = isWindows ? [] : provider.shared.files.filter((f) => lstat(path.join(provider.baseDir(), f.name)));
  const apart = [...provider.shared.folders, ...files.map((f) => f.name)].filter((name) => {
    const real = realpath(path.join(dir, name));
    return !real || real !== realpath(path.join(provider.baseDir(), name));
  });
  checkItem(!apart.length, `${p.name} uses ${displayPath(dir)}, sharing the conversations`, `not shared: ${apart.join(", ")}; ${again}. A real folder there is left alone: move what it has first`);
}
