// The agent's own folder (~/.claude, ~/.codex) as an alias to the real folder of the account
// assigned to it (ADR 0010): a symlink or junction elsewhere, a bind mount from /etc/fstab on
// WSL. Temporary homes, fake logins and a fake WSL root: nothing here touches the real machine.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { samePath } from "../../core/common.ts";
import { type BaseAlias, fstabLine, fstabWith, fstabWithout, linkBaseAlias, type WslDeps, wslBaseAlias } from "../../core/accounts/base-alias.ts";
import { ensureBaseAlias, verifyFolder } from "../../core/accounts/folders.ts";
import { installProfiles, setUpProfile, verifyProfiles } from "../../core/accounts/profiles.ts";
import { providerById } from "../../core/accounts/providers.ts";
import { type Profile, saveProfile } from "../../core/machine/machine-state.ts";
import { state } from "../../core/state.ts";
import { REPO, quiet } from "../helpers.ts";

const homes = new WeakMap<TestContext, { saved: Record<string, string | undefined>; list: string[] }>();

function machine(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-alias-"));
  const keys = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "DOTAGENTS_STATE_DIR", "CODEX_HOME"] as const;
  let box = homes.get(t);
  if (!box) {
    box = { saved: Object.fromEntries(keys.map((k) => [k, process.env[k]])), list: [] };
    homes.set(t, box);
    t.after(() => {
      for (const [k, v] of Object.entries(box!.saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      state.dryRun = false;
      for (const dir of box!.list) fs.rmSync(dir, { recursive: true, force: true });
    });
  }
  box.list.push(home);
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    DOTAGENTS_STATE_DIR: path.join(home, "state"),
  });
  delete process.env.CODEX_HOME;
  quiet();
  const dir = (name: string) => path.join(home, "state", "accounts", name, "claude");
  return { home, state: path.join(home, "state"), base: path.join(home, ".claude"), codex: path.join(home, ".codex"), dir };
}

const put = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
const exists = (file: string) => fs.existsSync(file);
const isAlias = (file: string) => fs.lstatSync(file).isSymbolicLink();
const makeDangling = (base: string, target: string) => {
  if (process.platform !== "win32") return linkBaseAlias.make(base, target);
  fs.mkdirSync(target, { recursive: true });
  linkBaseAlias.make(base, target);
  fs.rmdirSync(target);
};
const leadsTo = (base: string, target: string) =>
  (fs.lstatSync(base).isSymbolicLink() || fs.statSync(base).isDirectory()) && samePath(fs.realpathSync.native(base), fs.realpathSync.native(target));
const real = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
};
const claudeProfile = (name: string, dir: string, extra: Partial<Profile> = {}): Profile => ({ name, configDir: dir, color: "#D77655", ...extra });
const install = (alias?: BaseAlias) => installProfiles(REPO, { desktop: null, ...(alias ? { alias } : {}) });
const checks = (events: ReturnType<typeof quiet>) => events.filter((e) => e.kind === "check");
const results = (events: ReturnType<typeof quiet>) => events.filter((e) => e.kind === "result");

test("install moves ~/.claude and ~/.codex into their accounts' real folders and leaves links to them", async (t) => {
  const { home, base, codex, dir } = machine(t);
  saveProfile(claudeProfile("work", base, { default: true }));
  saveProfile(claudeProfile("personal", dir("personal")));
  saveProfile({ name: "hopper", configDir: codex, color: "#7B61A8", provider: "chatgpt" });
  put(path.join(base, "projects", "one.jsonl"), "{}\n");
  put(path.join(base, ".credentials.json"), "fake");
  put(path.join(codex, "sessions", "one.jsonl"), "{}\n");
  put(path.join(home, ".claude.json"), JSON.stringify({ numStartups: 1 }));

  const events = quiet();
  await install();
  assert.equal(state.problems, 0);
  assert.ok(isAlias(base), "~/.claude is a link");
  assert.ok(isAlias(codex), "~/.codex is a link");
  assert.ok(leadsTo(base, dir("work")), "~/.claude leads to work's real folder");
  assert.ok(leadsTo(codex, path.join(home, "state", "accounts", "hopper", "codex")));
  assert.equal(fs.readFileSync(path.join(dir("work"), "projects", "one.jsonl"), "utf8"), "{}\n");
  assert.equal(fs.readFileSync(path.join(base, "projects", "one.jsonl"), "utf8"), "{}\n");
  assert.ok(!isAlias(path.join(home, ".claude.json")), "~/.claude.json stays the real file in the home folder");
  assert.equal(fs.readFileSync(path.join(home, ".claude.json"), "utf8"), JSON.stringify({ numStartups: 1 }));
  assert.ok(results(events).some((e) => e.kind === "result" && e.status === "updated" && e.target === base && e.detail.includes(dir("work"))));

  // Again: nothing changes.
  const before = fs.readdirSync(home, { recursive: true });
  quiet();
  await install();
  assert.deepEqual([state.counts.created, state.counts.updated], [undefined, undefined]);
  assert.deepEqual(fs.readdirSync(home, { recursive: true }), before);
  quiet();
  verifyProfiles({ desktop: null, alias: linkBaseAlias });
  assert.equal(state.problems, 0);
});

test("install --dry-run says it would move the folders and creates no link nor account folder", async (t) => {
  const { base, dir } = machine(t);
  saveProfile(claudeProfile("work", base));
  put(path.join(base, "projects", "one.jsonl"), "{}\n");
  const before = fs.readdirSync(process.env.HOME!, { recursive: true });
  const events = quiet({ dryRun: true });
  await install();
  assert.deepEqual(fs.readdirSync(process.env.HOME!, { recursive: true }), before);
  assert.ok(!exists(dir("work")));
  assert.ok(!isAlias(base));
  const would = results(events).filter((e) => e.kind === "result" && e.status === "would update" && e.target === base);
  assert.equal(would.length, 1);
  assert.match(would[0].detail, /accounts[/\\]work[/\\]claude/);
});

test("adding the first profile moves what was in ~/.claude into its folder and keeps ~/.claude as an alias", (t) => {
  const { home, base, dir } = machine(t);
  put(path.join(base, "existing.txt"), "kept");
  put(path.join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
  setUpProfile(REPO, { name: "turing", isDefault: true });
  assert.ok(isAlias(base));
  assert.ok(leadsTo(base, dir("turing")));
  assert.equal(fs.readFileSync(path.join(base, "existing.txt"), "utf8"), "kept");
  assert.equal(fs.readFileSync(path.join(dir("turing"), "CLAUDE.md"), "utf8").includes("generated by dotagents"), true);
  assert.equal(fs.readFileSync(path.join(home, ".claude.json"), "utf8"), JSON.stringify({ hasCompletedOnboarding: true }));

  setUpProfile(REPO, { name: "lovelace" });
  assert.ok(leadsTo(base, dir("turing")));
  assert.ok(isAlias(path.join(dir("lovelace"), "projects")), "the second account shares work's conversations by link");
  verifyProfiles({ desktop: null, alias: linkBaseAlias });
  assert.equal(state.problems, 0);
});

test("a dry-run profile add creates neither the alias nor the real folder", (t) => {
  const { base, dir } = machine(t);
  put(path.join(base, "existing.txt"), "kept");
  quiet({ dryRun: true });
  setUpProfile(REPO, { name: "turing" });
  assert.ok(!isAlias(base));
  assert.ok(!exists(dir("turing")));
  assert.equal(fs.readFileSync(path.join(base, "existing.txt"), "utf8"), "kept");
});

test("the checklist fails when ~/.claude is a real folder or an alias to the wrong folder", async (t) => {
  const { base, dir } = machine(t);
  saveProfile(claudeProfile("work", base));
  put(path.join(base, "existing.txt"), "kept");
  await install();
  const provider = providerById("claude");
  let events = quiet();
  verifyFolder(provider, claudeProfile("work", base), linkBaseAlias);
  assert.equal(state.problems, 0);

  // A real folder where the alias should be.
  fs.unlinkSync(base);
  fs.mkdirSync(base);
  events = quiet();
  verifyFolder(provider, claudeProfile("work", base), linkBaseAlias);
  assert.equal(state.problems, 1);
  assert.ok(checks(events).some((e) => !e.passed && /work uses/.test(e.text) && /doesn't lead to/.test(e.detail) && /dotagents install/.test(e.detail)));

  // A link to another folder.
  fs.rmdirSync(base);
  const other = path.join(process.env.HOME!, "elsewhere");
  put(path.join(other, "x"), "x");
  linkBaseAlias.make(base, other);
  events = quiet();
  verifyFolder(provider, claudeProfile("work", base), linkBaseAlias);
  assert.equal(state.problems, 1);
  assert.ok(checks(events).some((e) => !e.passed && /work uses/.test(e.text) && /doesn't lead to/.test(e.detail)));
  assert.ok(exists(path.join(dir("work"), "existing.txt")), "the real folder is left alone");
});

test("a link to another current profile's folder, or a base and account folder both with files, is refused clear", async (t) => {
  {
    const { base, dir } = machine(t);
    saveProfile(claudeProfile("work", base));
    saveProfile(claudeProfile("personal", dir("personal")));
    put(path.join(dir("personal"), "personal.txt"), "mine");
    linkBaseAlias.make(base, dir("personal"));
    quiet();
    await assert.rejects(install(), /leads to .* overlaps personal's folder/);
    assert.ok(leadsTo(base, dir("personal")), "nothing was changed");
    assert.equal(fs.readFileSync(path.join(dir("personal"), "personal.txt"), "utf8"), "mine");
  }
  {
    const { base, dir } = machine(t);
    saveProfile(claudeProfile("work", base));
    put(path.join(base, "base.txt"), "base");
    put(path.join(dir("work"), "own.txt"), "own");
    quiet();
    await assert.rejects(install(), /both have files/);
    assert.equal(fs.readFileSync(path.join(base, "base.txt"), "utf8"), "base");
    assert.equal(fs.readFileSync(path.join(dir("work"), "own.txt"), "utf8"), "own");
  }
});

test("a base file, or an account folder that is a link or file, is refused", async (t) => {
  {
    const { base } = machine(t);
    saveProfile(claudeProfile("work", base));
    put(base, "not a folder");
    quiet();
    await assert.rejects(install(), /is in the way: it isn't a folder/);
    assert.equal(fs.readFileSync(base, "utf8"), "not a folder");
  }
  {
    const { base, dir } = machine(t);
    saveProfile(claudeProfile("work", base));
    put(dir("work"), "not a folder");
    quiet();
    await assert.rejects(install(), /accounts[/\\]work[/\\]claude is in the way: it isn't a folder/);
    assert.ok(!exists(base));
  }
});

test("an alias to a dropped account's folder moves its data into the new account's real folder", async (t) => {
  const { home, base, dir } = machine(t);
  saveProfile(claudeProfile("work", base));
  const old = path.join(home, "state", "accounts", "old", "claude");
  put(path.join(old, "kept.txt"), "old login");
  linkBaseAlias.make(base, old);
  quiet();
  await install();
  assert.ok(!exists(old), "the old folder moved");
  assert.ok(leadsTo(base, dir("work")));
  assert.equal(fs.readFileSync(path.join(dir("work"), "kept.txt"), "utf8"), "old login");
  assert.equal(fs.readFileSync(path.join(base, "kept.txt"), "utf8"), "old login");
});

test("an alias to an empty folder is replaced by an alias to the account folder with files, and both non-empty is refused", async (t) => {
  {
    const { home, base, dir } = machine(t);
    saveProfile(claudeProfile("work", base));
    const old = path.join(home, "state", "accounts", "old", "claude");
    fs.mkdirSync(old, { recursive: true });
    put(path.join(dir("work"), "mine.txt"), "mine");
    linkBaseAlias.make(base, old);
    quiet();
    await install();
    assert.ok(leadsTo(base, dir("work")));
    assert.equal(fs.readFileSync(path.join(dir("work"), "mine.txt"), "utf8"), "mine");
    assert.ok(exists(old), "the empty old folder is left alone");
  }
  {
    const { home, base, dir } = machine(t);
    saveProfile(claudeProfile("work", base));
    const old = path.join(home, "state", "accounts", "old", "claude");
    put(path.join(old, "old.txt"), "old");
    put(path.join(dir("work"), "mine.txt"), "mine");
    linkBaseAlias.make(base, old);
    quiet();
    await assert.rejects(install(), /both it and .* have files/);
    assert.ok(leadsTo(base, old));
  }
});

test("a dangling alias is replaced, a missing base points at an existing account folder, and a target overlapping it is refused", async (t) => {
  {
    const { home, base, dir } = machine(t);
    saveProfile(claudeProfile("work", base));
    put(path.join(dir("work"), "mine.txt"), "mine");
    const gone = path.join(home, "gone");
    makeDangling(base, gone);
    quiet();
    await install();
    assert.ok(leadsTo(base, dir("work")));
    assert.equal(fs.readFileSync(path.join(dir("work"), "mine.txt"), "utf8"), "mine");
  }
  {
    const { base, dir } = machine(t);
    saveProfile(claudeProfile("work", base));
    put(path.join(dir("work"), "mine.txt"), "mine");
    quiet();
    await install();
    assert.ok(leadsTo(base, dir("work")));
    assert.equal(fs.readFileSync(path.join(dir("work"), "mine.txt"), "utf8"), "mine");
  }
  {
    const { base, dir } = machine(t);
    saveProfile(claudeProfile("work", base));
    const parent = dir("work").replace(/[/\\]claude$/, "");
    put(path.join(parent, "hidden.txt"), "hidden");
    linkBaseAlias.make(base, parent);
    quiet();
    await assert.rejects(install(), /overlaps .*accounts[/\\]work[/\\]claude/);
    assert.ok(leadsTo(base, parent), "the alias is left as it was");
  }
});

test("a live Claude Code session stops the move and the next install finishes it", async (t) => {
  const { base, dir } = machine(t);
  saveProfile(claudeProfile("work", base));
  put(path.join(base, "projects", "one.jsonl"), "{}\n");
  put(path.join(base, "sessions", "1.json"), JSON.stringify({ sessionId: "s", pid: process.pid }));
  const events = quiet();
  await install();
  assert.ok(results(events).some((e) => e.kind === "result" && e.status === "failed" && /Claude Code is open in work's account/.test(e.detail)));
  assert.ok(isAlias(base) === false, "the folder wasn't moved");
  assert.ok(exists(path.join(base, "projects", "one.jsonl")));
  assert.ok(!exists(dir("work")));

  fs.rmSync(path.join(base, "sessions"), { recursive: true });
  quiet();
  await install();
  assert.ok(leadsTo(base, dir("work")));
  assert.equal(fs.readFileSync(path.join(dir("work"), "projects", "one.jsonl"), "utf8"), "{}\n");
});

test("a failed move puts the old alias and the moved folder back", async (t) => {
  {
    const { home, base, dir } = machine(t);
    saveProfile(claudeProfile("work", base));
    const old = path.join(home, "state", "accounts", "old", "claude");
    put(path.join(old, "kept.txt"), "old");
    linkBaseAlias.make(base, old);
    const rename = fs.renameSync;
    const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (samePath(real(String(from)), real(old)) && samePath(String(to), dir("work"))) throw new Error("the machine stopped");
      return rename(from, to);
    });
    quiet();
    await assert.rejects(install(), /the machine stopped/);
    mocked.mock.restore();
    assert.ok(leadsTo(base, old), "the old alias is back");
    assert.equal(fs.readFileSync(path.join(old, "kept.txt"), "utf8"), "old");
    assert.ok(!exists(dir("work")));
    assert.equal(state.dryRun, false);
  }
  {
    const { base, dir } = machine(t);
    saveProfile(claudeProfile("work", base));
    put(path.join(base, "kept.txt"), "base");
    let failures = 1;
    const broken: BaseAlias = {
      ...linkBaseAlias,
      make(at, target) {
        if (failures-- > 0) throw new Error("no root");
        return linkBaseAlias.make(at, target);
      },
    };
    quiet();
    await assert.rejects(install(broken), /no root/);
    assert.ok(!isAlias(base), "the base is a real folder again");
    assert.equal(fs.readFileSync(path.join(base, "kept.txt"), "utf8"), "base");
    assert.ok(!exists(dir("work")));
    quiet();
    await install();
    assert.ok(leadsTo(base, dir("work")));
    assert.equal(fs.readFileSync(path.join(dir("work"), "kept.txt"), "utf8"), "base");
  }
});

test("an alias to a folder whose move succeeds but whose new mount fails is put back", async (t) => {
  const { home, base, dir } = machine(t);
  saveProfile(claudeProfile("work", base));
  const old = path.join(home, "state", "accounts", "old", "claude");
  put(path.join(old, "kept.txt"), "old");
  linkBaseAlias.make(base, old);
  let mountedNew = false;
  const broken: BaseAlias = {
    ...linkBaseAlias,
    make(at, target) {
      if (!mountedNew && samePath(target, dir("work"))) {
        mountedNew = true;
        throw new Error("no mount");
      }
      return linkBaseAlias.make(at, target);
    },
  };
  quiet();
  await assert.rejects(install(broken), /no mount/);
  assert.ok(leadsTo(base, old), "the old alias is back");
  assert.equal(fs.readFileSync(path.join(old, "kept.txt"), "utf8"), "old");
  assert.ok(!exists(dir("work")));
});

// ── WSL: a bind mount from /etc/fstab, with the root commands faked ─────────────────────────────

function wslMachine(t: TestContext) {
  const box = machine(t);
  const fake = { fstab: "", mount: null as { base: string; source: string } | null, calls: [] as string[], failMount: false, failUmount: false };
  const deps: WslDeps = {
    readFstab: () => fake.fstab,
    mountInfo: (base) => {
      if (!fake.mount || !samePath(fake.mount.base, base)) return null;
      return ["1", "0", "0:1", fake.mount.source, path.resolve(base), "rw", "-", "ext4", "none", "rw"];
    },
    sameInode: (a, b) => {
      if (!fake.mount) return false;
      const { base, source } = fake.mount;
      return (samePath(a, source) && samePath(b, base)) || (samePath(a, base) && samePath(b, source));
    },
    root: {
      mount(base, target, fstab) {
        fake.calls.push(`mount ${base} -> ${target}`);
        if (fstab !== null) fake.fstab = fstab;
        if (fake.failMount) return;
        fake.mount = { base: path.resolve(base), source: path.resolve(target) };
      },
      unmount(base, fstab) {
        fake.calls.push(`unmount ${base}${fstab === null ? "" : " +fstab"}`);
        if (fake.failUmount) return;
        if (fstab !== null) fake.fstab = fstab;
        if (fake.mount && samePath(fake.mount.base, base)) fake.mount = null;
        try {
          fs.rmdirSync(base);
        } catch {
          // It may be removed or non-empty; the real root command ignores that too.
        }
      },
    },
  };
  const alias = wslBaseAlias(deps);
  return { ...box, fake, alias };
}

test("fstab entries escape spaces, tabs and backslashes and replace only their own target", { skip: process.platform === "win32" }, () => {
  const source = "/tmp/with space/back\\slash/tab\there";
  const target = "/tmp/target space";
  const line = fstabLine(source, target);
  assert.equal(line, "/tmp/with\\040space/back\\134slash/tab\\011here /tmp/target\\040space none bind,nofail 0 0");
  const other = "/dev/sda1 / ext4 defaults 0 1";
  const old = "/old/source /tmp/target\\040space none bind,nofail 0 0";
  const original = `# a comment\n${old}\n${other}\n`;
  const updated = fstabWith(original, source, target);
  assert.equal(updated, `# a comment\n${other}\n${line}\n`);
  assert.equal(fstabWith(updated, source, target), updated, "stable");
  assert.equal(fstabWithout(updated, target), `# a comment\n${other}\n`);
  assert.equal(fstabWithout("", target), "");
  assert.equal(fstabWithout(`${line}\n`, target), "");
});

test("the WSL alias mounts from fstab, persists it, and is idempotent", (t) => {
  const { base, alias, fake } = wslMachine(t);
  const target = path.join(process.env.HOME!, "state", "accounts", "work", "claude");
  fs.mkdirSync(target, { recursive: true });
  alias.make(base, target);
  assert.ok(alias.isAlias(base));
  assert.ok(alias.reaches(base, target));
  assert.ok(alias.lasts(base, target));
  assert.equal(alias.targetOf(base), fs.realpathSync.native(target));
  assert.equal(fake.fstab, `${fstabLine(target, base)}\n`);
  assert.ok(fs.statSync(base).isDirectory());
  assert.equal(fs.lstatSync(base).isSymbolicLink(), false);
  const calls = fake.calls.length;
  alias.make(base, target);
  assert.equal(fake.calls.length, calls, "already mounted and recorded: nothing to do");
});

test("the WSL alias adds the fstab entry to an existing mount without remounting it, and detects a lost mount", (t) => {
  const { base, fake, alias } = wslMachine(t);
  const target = path.join(process.env.HOME!, "state", "accounts", "work", "claude");
  fs.mkdirSync(target, { recursive: true });
  alias.make(base, target);
  fake.fstab = "";
  assert.ok(alias.reaches(base, target));
  assert.equal(alias.lasts(base, target), false);
  alias.make(base, target);
  assert.ok(alias.lasts(base, target));
  assert.equal(fake.calls.length, 2, "one root call to persist the mount");
  fake.mount = null;
  assert.equal(alias.reaches(base, target), false);
  assert.equal(alias.lasts(base, target), false);
  alias.make(base, target);
  assert.ok(alias.reaches(base, target));
  assert.ok(alias.lasts(base, target));
});

test("the WSL alias refuses a non-empty folder or an alias of another folder, and unmounts cleanly", (t) => {
  const { base, fake, alias } = wslMachine(t);
  const target = path.join(process.env.HOME!, "state", "accounts", "work", "claude");
  const other = path.join(process.env.HOME!, "state", "accounts", "other", "claude");
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  put(path.join(base, "kept.txt"), "kept");
  assert.throws(() => alias.make(base, target), /in the way: it exists and isn't empty/);
  assert.equal(fs.readFileSync(path.join(base, "kept.txt"), "utf8"), "kept");
  fs.rmSync(base, { recursive: true });
  alias.make(base, other);
  assert.throws(() => alias.make(base, target), /already an alias of another folder/);
  assert.ok(alias.reaches(base, other));
  alias.unmake(base);
  assert.equal(fake.mount, null);
  assert.equal(fake.fstab, "");
  assert.ok(!exists(base));
  const calls = fake.calls.length;
  alias.unmake(base);
  assert.equal(fake.calls.length, calls, "nothing to remove: no root call");
});

test("a WSL alias left as a symlink is converted to a bind mount", (t) => {
  const { base, fake, alias } = wslMachine(t);
  const target = path.join(process.env.HOME!, "state", "accounts", "work", "claude");
  fs.mkdirSync(target, { recursive: true });
  linkBaseAlias.make(base, target);
  assert.ok(fs.lstatSync(base).isSymbolicLink());
  assert.equal(alias.isAlias(base), true);
  assert.equal(alias.reaches(base, target), false);
  assert.equal(alias.lasts(base, target), false);
  alias.make(base, target);
  assert.ok(!fs.lstatSync(base).isSymbolicLink());
  assert.ok(alias.reaches(base, target));
  assert.ok(alias.lasts(base, target));
  assert.ok(fake.mount && samePath(fake.mount.source, target));
});

test("a WSL mount that doesn't appear or doesn't go away is reported as a failure", (t) => {
  const { base, fake, alias } = wslMachine(t);
  const target = path.join(process.env.HOME!, "state", "accounts", "work", "claude");
  fs.mkdirSync(target, { recursive: true });
  fake.failMount = true;
  assert.throws(() => alias.make(base, target), /couldn't mount .*with root in WSL: mount --bind/);
  fake.failMount = false;
  fake.mount = { base, source: fs.realpathSync.native(target) };
  fake.failUmount = true;
  assert.throws(() => alias.unmake(base), /couldn't unmount/);
});

test("on WSL, ensureBaseAlias turns a real folder into a bind mount persisted in fstab, with a dry run touching nothing", (t) => {
  const { base, dir, fake, alias } = wslMachine(t);
  const provider = providerById("claude");
  const keep = claudeProfile("work", base);
  put(path.join(base, "projects", "one.jsonl"), "{}\n");
  const own = dir("work");

  quiet({ dryRun: true });
  ensureBaseAlias(provider, keep, [keep], alias);
  assert.ok(!exists(own));
  assert.ok(!isAlias(base) && !fs.lstatSync(base).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(base, "projects", "one.jsonl"), "utf8"), "{}\n");
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.fstab, "");

  const events = quiet();
  ensureBaseAlias(provider, keep, [keep], alias);
  assert.equal(state.problems, 0);
  assert.equal(fs.readFileSync(path.join(own, "projects", "one.jsonl"), "utf8"), "{}\n");
  assert.ok(alias.reaches(base, own));
  assert.ok(alias.lasts(base, own));
  assert.equal(fake.fstab, `${fstabLine(own, base)}\n`);
  assert.ok(results(events).some((e) => e.kind === "result" && e.status === "updated" && e.target === base));

  const calls = fake.calls.length;
  const again = quiet();
  ensureBaseAlias(provider, keep, [keep], alias);
  assert.equal(fake.calls.length, calls, "second run: no root calls");
  assert.ok(results(again).some((e) => e.kind === "result" && e.status === "ok" && e.target === base));

  // Checklist: mount present and in fstab passes; a mount missing fstab fails until install persists it.
  const checked = quiet();
  verifyFolder(provider, keep, alias);
  assert.equal(state.problems, 0);
  assert.ok(checks(checked).some((e) => e.passed && /work uses .*\.claude/.test(e.text)));

  fake.fstab = "";
  const failed = quiet();
  verifyFolder(provider, keep, alias);
  assert.equal(state.problems, 1);
  assert.ok(checks(failed).some((e) => !e.passed && /isn't kept at boot/.test(e.detail)));
  quiet();
  ensureBaseAlias(provider, keep, [keep], alias);
  assert.ok(alias.lasts(base, own));
  quiet();
  verifyFolder(provider, keep, alias);
  assert.equal(state.problems, 0);
});

test("on WSL, ensureBaseAlias converts a symlink alias to a bind mount and adopts a link to a dropped account", (t) => {
  {
    const { base, dir, fake, alias } = wslMachine(t);
    const provider = providerById("claude");
    const keep = claudeProfile("work", base);
    put(path.join(dir("work"), "kept.txt"), "kept");
    linkBaseAlias.make(base, dir("work"));
    quiet();
    ensureBaseAlias(provider, keep, [keep], alias);
    assert.equal(state.problems, 0);
    assert.ok(alias.reaches(base, dir("work")));
    assert.ok(alias.lasts(base, dir("work")));
    assert.ok(!fs.lstatSync(base).isSymbolicLink());
    assert.equal(fs.readFileSync(path.join(dir("work"), "kept.txt"), "utf8"), "kept");
    assert.ok(fake.mount && samePath(fake.mount.base, base));
  }
  {
    const { home, base, dir, fake, alias } = wslMachine(t);
    const provider = providerById("claude");
    const keep = claudeProfile("work", base);
    const old = path.join(home, "state", "accounts", "old", "claude");
    put(path.join(old, "kept.txt"), "old");
    linkBaseAlias.make(base, old);
    quiet();
    ensureBaseAlias(provider, keep, [keep], alias);
    assert.equal(state.problems, 0);
    assert.ok(!exists(old));
    assert.equal(fs.readFileSync(path.join(dir("work"), "kept.txt"), "utf8"), "old");
    assert.ok(alias.reaches(base, dir("work")));
    assert.ok(alias.lasts(base, dir("work")));
  }
});

test("on WSL, an unmounted empty mount point left by an interrupted run recovers, and another account's mount is refused", (t) => {
  {
    const { base, dir, fake, alias } = wslMachine(t);
    const provider = providerById("claude");
    const keep = claudeProfile("work", base);
    put(path.join(dir("work"), "kept.txt"), "kept");
    fs.mkdirSync(base);
    fake.fstab = `${fstabLine(dir("work"), base)}\n`;
    quiet();
    ensureBaseAlias(provider, keep, [keep], alias);
    assert.equal(state.problems, 0);
    assert.ok(alias.reaches(base, dir("work")));
    assert.ok(alias.lasts(base, dir("work")));
    assert.equal(fs.readFileSync(path.join(dir("work"), "kept.txt"), "utf8"), "kept");
  }
  {
    const { base, dir, fake, alias } = wslMachine(t);
    const provider = providerById("claude");
    const keep = claudeProfile("work", base);
    const other = claudeProfile("personal", dir("personal"));
    put(path.join(dir("personal"), "personal.txt"), "personal");
    fs.mkdirSync(base);
    fake.fstab = `${fstabLine(dir("personal"), base)}\n`;
    fake.mount = { base, source: dir("personal") };
    quiet();
    assert.throws(() => ensureBaseAlias(provider, keep, [keep, other], alias), /overlaps personal's folder/);
    assert.equal(fs.readFileSync(path.join(dir("personal"), "personal.txt"), "utf8"), "personal");
  }
});
