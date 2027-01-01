// Where each profile's saved login waits, <state>/vault/<profile>/, readable only by the user, and
// what every change to a login takes: one lock across dotagents' processes and whole-file writes.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "../machine/machine-state.ts";
import { state } from "../state.ts";

export const vaultDir = (name: string) => path.join(stateDir(), "vault", name);

// One lock across dotagents' processes around every change to a login (a switch, a renewal), so a
// switch never copies a token that a renewal is spending. Its holder keeps its date fresh: one older than
// LOCK_STALE_MS was left by a process that died, and is taken over. Each holder signs it, and takes
// away only its own.
const lockFile = () => path.join(stateDir(), "logins.lock");
const LOCK_STALE_MS = 60_000;

const ageOf = (file: string) => {
  const since = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  return since === undefined ? 0 : Date.now() - since;
};

// Creates the file with text, or false when it is already there.
function claim(file: string, text: string) {
  try {
    fs.writeFileSync(file, text, { flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return false;
  }
}

// Takes a dead process's lock away, one process at a time and looking again once alone: two that saw it
// stale would otherwise each remove it, the second one removing the first one's new lock.
function clearStale(file: string) {
  const turn = `${file}.takeover`;
  if (ageOf(turn) > LOCK_STALE_MS) fs.rmSync(turn, { force: true });
  if (!claim(turn, `${process.pid}\n`)) return;
  try {
    if (ageOf(file) > LOCK_STALE_MS) fs.rmSync(file, { force: true });
  } finally {
    fs.rmSync(turn, { force: true });
  }
}

export async function withLoginLock<T>(fn: () => T | Promise<T>, waitMs = 30_000): Promise<T> {
  if (state.dryRun) return fn();
  fs.mkdirSync(stateDir(), { recursive: true });
  const file = lockFile();
  const mine = `${process.pid} ${randomUUID()}\n`;
  const until = Date.now() + waitMs;
  while (!claim(file, mine)) {
    if (ageOf(file) > LOCK_STALE_MS) clearStale(file);
    else if (Date.now() > until) throw new Error(`Another dotagents is changing a login (${file}); try again`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const held = () => {
    try {
      return fs.readFileSync(file, "utf8") === mine;
    } catch {
      return false;
    }
  };
  const fresh = setInterval(() => held() && fs.utimesSync(file, new Date(), new Date()), LOCK_STALE_MS / 4);
  fresh.unref();
  try {
    return await fn();
  } finally {
    clearInterval(fresh);
    if (held()) fs.rmSync(file, { force: true });
  }
}

// Writes a file whole and in one step (a temporary file renamed over it), readable only by the user.
export function writePrivate(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.dotagents-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
