// How the agent's own folder (~/.claude, ~/.codex) leads to the real folder of the account assigned
// to it (ADR 0010): ~/.dotagents/accounts/<name>/<claude|codex>. Windows uses a junction; Linux and
// macOS a symlink; WSL a bind mount persisted in /etc/fstab, because Windows reaches WSL's files
// through \\wsl.localhost, which doesn't follow a Linux symlink (Claude Desktop's Code tab in WSL
// mode needs a real folder there). The platform is behind this adapter so the tests can replace it.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isWindows, lstat, removeLink, samePath } from "../common.ts";
import { inWsl } from "../machine/peer.ts";

export type BaseAlias = {
  // Whether the path is an alias (link, junction or mount) rather than a real folder.
  isAlias(base: string): boolean;
  // Where an alias leads, as far as it can be resolved; null when it isn't an alias or its target can't be told.
  targetOf(base: string): string | null;
  // Whether the path reaches target now, in the form this platform needs.
  reaches(base: string, target: string): boolean;
  // Whether it also lasts (WSL: an /etc/fstab entry that mounts it at boot).
  lasts(base: string, target: string): boolean;
  // Makes the path lead to target: the path is missing, an empty folder, or on WSL an alias already reaching
  // target (then only its persistence is added).
  make(base: string, target: string): void;
  // Removes the alias at the path, leaving target where it is; the path is gone afterwards.
  unmake(base: string): void;
};

const canonical = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

const linkTargetOf = (base: string) => {
  try {
    return fs.realpathSync.native(base);
  } catch {
    // A dangling link still says where it points, so install can replace it.
    try {
      return path.resolve(path.dirname(base), fs.readlinkSync(base));
    } catch {
      return null;
    }
  }
};

const linkReaches = (base: string, target: string) => samePath(canonical(base), canonical(target));

function linkAlias(): BaseAlias {
  const reaches = (base: string, target: string) => {
    if (!lstat(base)?.isSymbolicLink()) return false;
    try {
      return linkReaches(base, target);
    } catch {
      return false;
    }
  };
  return {
    isAlias: (base: string) => Boolean(lstat(base)?.isSymbolicLink()),
    targetOf(base: string) {
      if (!lstat(base)?.isSymbolicLink()) return null;
      return linkTargetOf(base);
    },
    reaches,
    lasts: reaches,
    make(base: string, target: string) {
      fs.mkdirSync(path.dirname(base), { recursive: true });
      if (isWindows) fs.symlinkSync(path.resolve(target), base, "junction");
      else fs.symlinkSync(path.resolve(target), base, "dir");
    },
    unmake(base: string) {
      if (lstat(base)?.isSymbolicLink()) removeLink(base);
    },
  } satisfies BaseAlias;
}

export const linkBaseAlias: BaseAlias = linkAlias();

// ── WSL: a bind mount, written to /etc/fstab so it comes back at boot ───────────────────────────

const escapeField = (p: string) => p.replace(/\\/g, "\\134").replace(/ /g, "\\040").replace(/\t/g, "\\011");
const unescapeField = (s: string) => s.replace(/\\(134|040|011)/g, (_, code: string) => (code === "134" ? "\\" : code === "040" ? " " : "\t"));
const fstabFields = (line: string) => line.trim().split(/\s+/);
const fstabEntryTarget = (line: string) => {
  const trimmed = line.trim();
  return trimmed && !trimmed.startsWith("#") ? fstabFields(trimmed)[1] ?? null : null;
};
const fstabLines = (text: string) => (text ? text.replace(/\r?\n+$/, "").split(/\r?\n/) : []);

// The fstab line install writes for a mount.
export const fstabLine = (source: string, target: string) => `${escapeField(path.resolve(source))} ${escapeField(path.resolve(target))} none bind,nofail 0 0`;

// fstab with its entries for target replaced by the one bind mount from source.
export function fstabWith(text: string, source: string, target: string) {
  const wanted = escapeField(path.resolve(target));
  const kept = fstabLines(text).filter((line) => fstabEntryTarget(line) !== wanted);
  return `${[...kept, fstabLine(source, target)].join("\n")}\n`;
}

// fstab without any entry for target.
export function fstabWithout(text: string, target: string) {
  const wanted = escapeField(path.resolve(target));
  const kept = fstabLines(text).filter((line) => fstabEntryTarget(line) !== wanted);
  return kept.length ? `${kept.join("\n")}\n` : "";
}

const fstabEntries = (text: string, target: string) => {
  const wanted = escapeField(path.resolve(target));
  return fstabLines(text).filter((line) => fstabEntryTarget(line) === wanted);
};

// The mount line of a path in /proc/self/mountinfo, when it is a mount point now.
function mountInfo(base: string): string[] | null {
  const wanted = escapeField(path.resolve(base));
  try {
    for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
      const fields = line.split(" ");
      if (fields[4] === wanted) return fields;
    }
  } catch {
    // Not Linux, or mountinfo is unreadable: no mount point can be confirmed.
  }
  return null;
}

const statOf = (p: string) => {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
};

const sameInode = (a: string, b: string) => {
  const [sa, sb] = [statOf(a), statOf(b)];
  return Boolean(sa && sb && sa.dev === sb.dev && sa.ino === sb.ino);
};

const readFstabFile = () => {
  try {
    return fs.readFileSync("/etc/fstab", "utf8");
  } catch {
    return "";
  }
};

// The distro this process runs in, so root commands reach the same WSL distro even when another is
// the default one. WSL_DISTRO_NAME is set by WSL; with several distros and no variable, stop.
function wslDistro() {
  if (process.env.WSL_DISTRO_NAME) return process.env.WSL_DISTRO_NAME;
  const res = spawnSync("wsl.exe", ["-l", "--quiet"], { encoding: "buffer", timeout: 10_000, windowsHide: true });
  const names = res.status === 0 ? (res.stdout as Buffer).toString("utf16le").replace(/\0/g, "").split(/\r?\n/).map((n) => n.trim()).filter(Boolean) : [];
  if (names.length === 1) return names[0];
  throw new Error("can't tell which WSL distro this is: WSL_DISTRO_NAME isn't set");
}

type RootResult = { status: number | null; stdout: string; stderr: string; error?: Error };

function runAsRoot(script: string, args: string[], input = ""): RootResult {
  const res = spawnSync("wsl.exe", ["-d", wslDistro(), "-u", "root", "-e", "sh", "-c", script, "sh", ...args], {
    encoding: "utf8",
    input,
    timeout: 60_000,
    windowsHide: true,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error ?? undefined };
}

const shQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const rootFailure = (action: string, base: string, hint: string, res: RootResult) => {
  const reason = res.error?.message || res.stderr.trim().split(/\r?\n/).pop() || `exit ${res.status}`;
  return new Error(`${action} ${base}: ${reason}. With root in WSL: ${hint}`);
};

const WRITE_FSTAB = `
if [ "$write" = 1 ]; then
  tmp=$(mktemp /etc/fstab.dotagents.XXXXXX)
  cat > "$tmp"
  if [ -e /etc/fstab ]; then chmod --reference=/etc/fstab "$tmp" 2>/dev/null || chmod 644 "$tmp"; else chmod 644 "$tmp"; fi
  mv "$tmp" /etc/fstab
fi`;

export type WslRoot = {
  // Writes fstab when given, mounts base from target if it isn't mounted, and reloads systemd.
  mount(base: string, target: string, fstab: string | null): void;
  // Unmounts base, writes fstab when given, removes the empty mount point and reloads systemd.
  unmount(base: string, fstab: string | null): void;
};

export type WslDeps = {
  readFstab: () => string;
  mountInfo: (base: string) => string[] | null;
  sameInode: (a: string, b: string) => boolean;
  root: WslRoot;
};

function realWslRoot(): WslRoot {
  return {
    mount(base, target, fstab) {
      const script = `set -eu
tgt=$1
src=$2
write=$3${WRITE_FSTAB}
if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
if ! mountpoint -q "$tgt"; then
  if command -v systemctl >/dev/null 2>&1 && command -v systemd-escape >/dev/null 2>&1; then
    unit=$(systemd-escape -p --suffix=mount "$tgt" 2>/dev/null || true)
    if [ -n "$unit" ] && systemctl start "$unit" >/dev/null 2>&1; then
      exit 0
    fi
  fi
  mount --bind "$src" "$tgt"
fi`;
      const res = runAsRoot(script, [base, target, fstab === null ? "0" : "1"], fstab ?? "");
      if (res.status !== 0) throw rootFailure("couldn't mount", base, `systemctl daemon-reload && mount --bind ${shQuote(target)} ${shQuote(base)}`, res);
    },
    unmount(base, fstab) {
      const script = `set -eu
tgt=$1
write=$2
if mountpoint -q "$tgt"; then umount "$tgt"; fi${WRITE_FSTAB}
rmdir "$tgt" 2>/dev/null || true
if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi`;
      const res = runAsRoot(script, [base, fstab === null ? "0" : "1"], fstab ?? "");
      if (res.status !== 0) throw rootFailure("couldn't unmount", base, `umount ${shQuote(base)}`, res);
    },
  };
}

const realWslDeps = (): WslDeps => ({ readFstab: readFstabFile, mountInfo, sameInode, root: realWslRoot() });

// A bind mount at base, from target. The root commands and the files they read are injected so the
// tests can replace them.
export function wslBaseAlias(deps: WslDeps = realWslDeps()): BaseAlias {
  const reaches = (base: string, target: string) => {
    const st = lstat(base);
    return Boolean(st && !st.isSymbolicLink() && deps.mountInfo(base) && deps.sameInode(base, target));
  };
  const lasts = (base: string, target: string) => {
    if (!reaches(base, target)) return false;
    const entries = fstabEntries(deps.readFstab(), base);
    return entries.length === 1 && entries[0].trim() === fstabLine(target, base);
  };
  const alias: BaseAlias = {
    isAlias(base: string) {
      const st = lstat(base);
      if (!st) return false;
      if (st.isSymbolicLink()) return true;
      return Boolean(deps.mountInfo(base));
    },
    targetOf(base: string) {
      if (!alias.isAlias(base)) return null;
      if (lstat(base)?.isSymbolicLink()) return linkTargetOf(base);
      const candidates = fstabEntries(deps.readFstab(), base).map((line) => unescapeField(fstabFields(line)[0]));
      const root = deps.mountInfo(base)?.[3];
      if (root && path.isAbsolute(root)) candidates.push(unescapeField(root));
      for (const candidate of candidates) {
        if (candidate && deps.sameInode(candidate, base)) return canonical(candidate);
      }
      return null;
    },
    reaches,
    lasts,
    make(base: string, target: string) {
      const [at, source] = [path.resolve(base), path.resolve(target)];
      if (reaches(at, source) && lasts(at, source)) return;
      if (alias.isAlias(at) && !reaches(at, source)) {
        const current = alias.targetOf(at);
        if (current === null || !samePath(canonical(current), canonical(source))) throw new Error(`${at} is already an alias of another folder`);
        alias.unmake(at);
      }
      const before = deps.readFstab();
      const after = fstabWith(before, source, at);
      const fstab = after !== before ? after : null;
      const st = lstat(at);
      if (st && !deps.mountInfo(at)) {
        if (!st.isDirectory() || st.isSymbolicLink() || fs.readdirSync(at).length) throw new Error(`${at} is in the way: it exists and isn't empty`);
      }
      if (!st) fs.mkdirSync(at, { recursive: true, mode: 0o700 });
      deps.root.mount(at, source, fstab);
      if (!reaches(at, source)) throw new Error(`couldn't mount ${at}: the bind mount isn't there after mounting it; with root in WSL: mount --bind ${shQuote(source)} ${shQuote(at)}`);
    },
    unmake(base: string) {
      const at = path.resolve(base);
      const st = lstat(at);
      const symlink = Boolean(st?.isSymbolicLink());
      if (symlink) removeLink(at);
      const mounted = Boolean(st && !st.isSymbolicLink() && deps.mountInfo(at));
      const before = deps.readFstab();
      const after = fstabWithout(before, at);
      const fstab = after !== before ? after : null;
      if (!mounted && fstab === null) return;
      deps.root.unmount(at, fstab);
      if (deps.mountInfo(at)) throw new Error(`couldn't unmount ${at}`);
    },
  };
  return alias;
}

let platform: () => BaseAlias = () => (inWsl() ? wslBaseAlias() : linkBaseAlias);

// The alias used when a caller doesn't pass one. Tests replace it so temporary homes use links even
// on WSL.
export function setBaseAlias(factory: () => BaseAlias) {
  platform = factory;
}

export const defaultBaseAlias = () => platform();
