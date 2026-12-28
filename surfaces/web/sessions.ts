// The sessions through the local API of `start`: the list the sidebar's Recent section and its
// global view read, and the two actions on one session, archive and delete. Everything is validated
// here, at the boundary: what is behind it trusts what it is given. The work itself (session-work.ts)
// runs in a process of its own, so the server never waits on a peer. The server (server.ts) serves
// these, and cli.ts hands them over.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sessionSources } from "../../core/sessions/sessions.ts";
import type { Action } from "./server.ts";
import type { SessionArgs, SessionOp } from "./session-work.ts";

const exec = promisify(execFile);
const WORK = path.join(path.dirname(fileURLToPath(import.meta.url)), "session-work.ts");

// Does an operation and answers it; a test hands in one that works in-process.
export type SessionRunner = (op: SessionOp, args: SessionArgs) => Promise<Action>;

const refuse = (status: number, detail: string): Action => ({ status, body: { ok: false, detail } });
const isAction = (value: unknown): value is Action => typeof value === "object" && value !== null && "status" in value;

// The default: session-work.ts as a child process, which answers JSON on the last line of stdout.
export const childRunner: SessionRunner = async (op, args) => {
  try {
    const { stdout } = await exec(process.execPath, [WORK, op, JSON.stringify(args)], { encoding: "utf8", timeout: 120_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout.trim().split("\n").pop()!) as Action;
  } catch (err) {
    return refuse(500, (err as Error).message);
  }
};

// Both agents' ids are UUIDs; anything else never names a session, and never reaches a path.
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// An absolute folder that exists, or why not.
function folder(value: unknown): string | Action {
  if (typeof value !== "string" || !path.isAbsolute(value)) return refuse(400, "under must be an absolute folder");
  if (!fs.statSync(value, { throwIfNoEntry: false })?.isDirectory()) return refuse(400, "under is not a folder");
  return path.resolve(value);
}

// The session a body names: id, agent and the optional side (as the list gives it).
function session(body: unknown): SessionArgs | Action {
  const { id, agent, side } = (body ?? {}) as { id?: unknown; agent?: unknown; side?: unknown };
  if (typeof id !== "string" || !ID.test(id)) return refuse(400, "id is not a session id");
  const source = sessionSources().find((s) => s.agent === agent);
  if (!source) return refuse(400, `agent is ${sessionSources().map((s) => s.agent).join(" or ")}`);
  if (side !== undefined && (typeof side !== "string" || !side || side.length > 64)) return refuse(400, "side is the name of a side");
  return { id, agent: source.agent, ...(side === undefined ? {} : { side }) };
}

// GET /api/sessions?under=<folder> or ?all=1.
export const sessionsList = (run: SessionRunner = childRunner) => (query: URLSearchParams): Promise<Action> | Action => {
  if (query.get("all") === "1") return run("list", {});
  const under = folder(query.get("under"));
  return isAction(under) ? under : run("list", { under });
};

// POST /api/sessions/archive { id, agent, side?, under }
export const archiveSession = (run: SessionRunner = childRunner) => (body: unknown): Promise<Action> | Action => {
  const under = folder((body as { under?: unknown } | null)?.under);
  if (isAction(under)) return under;
  const args = session(body);
  return isAction(args) ? args : run("archive", { ...args, under });
};

// POST /api/sessions/delete { id, agent, side?, confirmed? }; confirmed: a person was asked and said yes
export const removeSession = (run: SessionRunner = childRunner) => (body: unknown): Promise<Action> | Action => {
  const args = session(body);
  if (isAction(args)) return args;
  const { confirmed = false } = body as { confirmed?: unknown };
  return typeof confirmed === "boolean" ? run("delete", { ...args, confirmed }) : refuse(400, "confirmed is true or false");
};
