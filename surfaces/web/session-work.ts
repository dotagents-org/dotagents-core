// The work behind the sessions routes, done where it may block: listing reads the other side
// through the peer (wsl.exe or cmd.exe, run synchronously, up to a minute when it is silent), and
// so do the lookups of archive and delete. The server runs this file as a process of its own
// (sessions.ts) so its event loop, the usage poll and the live stream, never wait on it. The
// answers are the routes' own: a status and a body.

import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { accountLabels } from "../../core/accounts/account-labels.ts";
import { classifyForRm, keptBecause } from "../../core/sessions/rm-policy.ts";
import { sessionRecords } from "../../core/sessions/session-view.ts";
import { type DeleteOptions, type ListOptions, type Session, deleteSession, listSessions, peerRunning } from "../../core/sessions/sessions.ts";
import type { Action } from "./server.ts";

const run = promisify(execFile);
const ARCHIVE_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "archive", "scripts", "archive-session.ts");

// What a test replaces: the folders listed, the account names, how a deletion is made.
export type SessionsOptions = { list?: ListOptions; labels?: () => Map<string, string>; delete?: DeleteOptions };

// What a route asks for, already validated by sessions.ts.
export type SessionOp = "list" | "archive" | "delete";
export type SessionArgs = { under?: string; id?: string; agent?: Session["agent"]; side?: string; confirmed?: boolean };

const refuse = (status: number, detail: string): Action => ({ status, body: { ok: false, detail } });
const isAction = (value: unknown): value is Action => typeof value === "object" && value !== null && "status" in value;

// The session the args name. The same conversation on both sides is ambiguous until a side says
// which; more than one of one side is the same conversation twice, and the newest does.
function named({ id, agent, side }: SessionArgs, options: ListOptions): Session | Action {
  const found = listSessions({ ...options, agent, id });
  const sides = [...new Set(found.map((s) => s.side))];
  if (!found.length || (side && !sides.includes(side))) return refuse(404, "no such session");
  if (!side && sides.length > 1) return refuse(409, `${found[0].id.slice(0, 8)} is on both sides (${sides.join(", ")}); say which with "side"`);
  return found.find((s) => !side || s.side === side)!;
}

function list({ under }: SessionArgs, { list: options, labels = accountLabels }: SessionsOptions): Action {
  const warnings: string[] = [];
  return { status: 200, body: { sessions: sessionRecords(listSessions({ ...options, under, warn: (m) => warnings.push(m) }), labels()), warnings } };
}

// What the archive skill writes, into <under>/.artifacts/sessions/. The script runs as Node does,
// on the session's own file, which one of the other side reaches through the peer path;
// --project-root is where it writes and --claude-home the folder the session came from, for the
// account names kept there. A Codex session is named after this side's usage records only.
async function archive(args: SessionArgs, { list: options }: SessionsOptions): Promise<Action> {
  const s = named(args, options ?? {});
  if (isAction(s)) return s;
  const argv = [ARCHIVE_SCRIPT, "--agent", s.agent, "--transcript", s.file, "--project-root", args.under!, "--claude-home", s.configDir];
  try {
    const { stdout } = await run(process.execPath, argv, { encoding: "utf8", timeout: 60_000, windowsHide: true });
    const written = /-> (.+)$/m.exec(stdout)?.[1];
    return written ? { status: 200, body: { ok: true, path: written } } : refuse(500, "the archive script did not say where it wrote");
  } catch (err) {
    return refuse(409, /error: (.+)/.exec((err as { stderr?: string }).stderr ?? "")?.[1] ?? (err as Error).message);
  }
}

// `sessions rm --yes`, or, with confirmed, what the command does once a person said yes: a session
// only possibly open goes. One seen running is refused either way; its process is never ended here.
function remove(args: SessionArgs, { list: options, delete: del }: SessionsOptions): Action {
  const s = named(args, { peerRunning, ...options });
  if (isAction(s)) return s;
  const { doomed, askable, refused } = classifyForRm([s]);
  const seenRunning = s.running && s.checked;
  const evenRunning = args.confirmed === true && askable.length > 0 && !seenRunning;
  if (!doomed.length && !evenRunning) return refuse(409, `${keptBecause(s)}; ${refused.length || (args.confirmed && seenRunning) ? "close it first" : "confirm in a terminal to delete it"}`);
  return deleteSession(s, { ...del, evenRunning }) ? { status: 200, body: { ok: true, detail: `deleted ${s.id}` } } : refuse(409, `${s.id.slice(0, 8)} was not deleted`);
}

export async function perform(op: SessionOp, args: SessionArgs, options: SessionsOptions = {}): Promise<Action> {
  if (op === "list") return list(args, options);
  return op === "archive" ? archive(args, options) : remove(args, options);
}

// As a process: `node session-work.ts <op> '<json args>'` prints the answer as JSON on its last line.
const invoked = (() => {
  try {
    return process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (invoked) {
  const answer = await perform(process.argv[2] as SessionOp, JSON.parse(process.argv[3] ?? "{}")).catch((err: Error): Action => refuse(500, err.message));
  // On a line of its own, last: a deletion reports what it removed on stdout before it
  process.stdout.write(`\n${JSON.stringify(answer)}\n`);
}
