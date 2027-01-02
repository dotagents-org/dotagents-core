// `sessions` lists Claude Code's and Codex's sessions on both sides of the machine; `sessions rm`
// deletes the ones picked, after one question in a terminal. A running one goes only when the user
// says so there; --yes never deletes one. `sessions rename` names one open in the sidebar. (The archive skill writes a session to .artifacts/sessions/.)

import type { AccountLabels } from "../../../skills/archive/scripts/archive-session.ts";
import { accountColors, accountLabels } from "../../../core/accounts/account-labels.ts";
import { UsageError } from "../../../core/common.ts";
import { checkWarn, displayPath, fancy, finish, header, ink, interactive, line, report, section, tone } from "../../../core/output/output.ts";
import { type Session, deleteSession, listSessions, peerRunning, runningIds, sessionSource, sessionSources } from "../../../core/sessions/sessions.ts";
import { classifyForRm, keptBecause } from "../../../core/sessions/rm-policy.ts";
import { renameOpen } from "../../../core/sessions/rename.ts";
import { sessionRecords } from "../../../core/sessions/session-view.ts";
import { state } from "../../../core/state.ts";
import { plural, type Command, type Context, fitHint, workspaceArg } from "../shared.ts";
import { loadPrompts } from "../prompts.ts";

const { bold, muted, warn } = tone;

const pad = (n: number) => String(n).padStart(2, "0");
function when(s: Session) {
  const d = new Date(s.ended ?? s.mtime);
  if (Number.isNaN(d.getTime())) return "?";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const size = (bytes: number) => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`);

// The profile's name alone in a list ("work", not "work (me@example.com)").
const shortLabel = (uuid: string, labels: AccountLabels) => (labels.get(uuid) ?? uuid.slice(0, 8)).replace(/ \(.*\)$/, "");

function accountsShort(s: Session, labels: AccountLabels) {
  if (!s.accounts.length) return "account unknown";
  const names = s.accounts.map((a) => shortLabel(a, labels)).join(" + ");
  return s.accounts.length > 1 ? `${names} (shared)` : names;
}

const agentName = (s: Session) => sessionSource(s.agent).name;

function details(s: Session, labels: AccountLabels, withProject: boolean) {
  return [agentName(s), s.side, accountsShort(s, labels), size(s.bytes), withProject ? displayPath(s.localCwd ?? s.cwd ?? "?") : "", s.running ? "running" : ""].filter(Boolean).join("  ");
}

// The same details for the terminal: the account in its profile's color, what needs attention
// (running, nothing to archive into) in the warning color, the rest muted.
function paintedDetails(s: Session, labels: AccountLabels, colors: Map<string, string>, withProject: boolean) {
  const account = s.accounts.length
    ? s.accounts.map((a) => (colors.has(a) ? ink.profile(colors.get(a)!)(shortLabel(a, labels)) : muted(shortLabel(a, labels)))).join(muted(" + ")) + (s.accounts.length > 1 ? muted(" (shared)") : "")
    : muted("account unknown");
  return [
    muted(agentName(s)),
    muted(s.side),
    account,
    muted(size(s.bytes)),
    withProject ? muted(displayPath(s.localCwd ?? s.cwd ?? "?")) : "",
    s.running ? bold(warn("running")) : "",
  ]
    .filter(Boolean)
    .join("  ");
}

// The folder a command lists, or every project's with --all.
const scope = (ctx: Context) => (ctx.args.all ? undefined : workspaceArg(ctx));

// --agent claude|codex: only that agent's sessions
function agentArg(ctx: Context): Session["agent"] | undefined {
  const agent = ctx.args.agent;
  if (agent === undefined) return undefined;
  const source = sessionSources().find((s) => s.agent === agent);
  if (!source) throw new UsageError(`--agent is ${sessionSources().map((s) => s.agent).join(" or ")}, not ${agent}`);
  return source.agent;
}

export const sessions: Command = {
  name: "sessions",
  usage: "[path] [--all] [--agent claude|codex]",
  summary: "list Claude Code's and Codex's sessions, on both sides of the machine",
  more: ["the ones started in this folder; --all: every project's; --agent: only one agent's"],
  group: "Workspace",
  run(ctx) {
    // For the other side's `sessions rm`: the ids of the sessions this side's Claude Code runs.
    if (ctx.args.running) return void [...runningIds()].forEach((id) => console.log(id));
    const under = scope(ctx);
    const list = listSessions({ under, agent: agentArg(ctx), warn: console.error });
    const labels = accountLabels();
    if (ctx.args.json) return console.log(JSON.stringify(sessionRecords(list, labels), null, 2));
    if (!fancy) {
      for (const s of list) console.log([s.id, s.agent, s.side, when(s), s.bytes, s.running ? "running" : "-", s.accounts.join("+") || "-", s.title].join("\t"));
      return;
    }
    const colors = accountColors();
    header("sessions", under ?? "every project");
    line();
    if (!list.length) return line(muted(under ? "No sessions started here. --all lists every project's.\n" : "No sessions.\n"));
    for (const s of list) {
      line(`  ${muted(when(s))}  ${bold(s.id.slice(0, 8))}  ${s.title}`);
      line(`  ${" ".repeat(28)}${paintedDetails(s, labels, colors, !under)}`);
    }
    line();
    line(muted(`${plural(list.length, "session")}. Delete some with: dotagents sessions rm${under ? "" : " --all"}`));
    line();
  },
};

// A side whose sessions can't be looked into: said once per agent, before anything is picked.
// What each agent can't be asked, and what that means for deleting its sessions, is its source's to say.
function warnUnchecked(list: Session[]) {
  for (const source of sessionSources()) {
    const sides = [...new Set(list.filter((s) => s.agent === source.agent && !s.checked).map((s) => s.side))];
    for (const side of sides) {
      const { message, hint } = source.uncheckedNotice(side);
      checkWarn(message, hint);
    }
  }
}

// Ids, or unique starts of ids, to sessions; an unknown or ambiguous one fails.
export function byIds(ids: string[], all: Session[]) {
  return ids.map((id) => {
    const hits = all.filter((s) => s.id.startsWith(id));
    if (hits.length === 1) return hits[0];
    throw new Error(hits.length ? `${id} matches ${hits.length} sessions; give more of the id` : `There is no session ${id}. List them with: dotagents sessions --all`);
  });
}

async function ask(message: string, initialValue: boolean) {
  const p = await loadPrompts();
  const answer = await p.confirm({ message, initialValue });
  if (p.isCancel(answer)) {
    p.cancel("Nothing was deleted.");
    process.exit(0);
  }
  return answer;
}

// The sessions to delete: the ids given, or the ones picked in a terminal; undefined when there is nothing to pick from.
async function chooseSessions(ctx: Context): Promise<Session[] | undefined> {
  const { positional } = ctx;
  if (positional.length) {
    const chosen = byIds(positional, listSessions({ peerRunning, agent: agentArg(ctx), warn: console.error }));
    header("sessions rm");
    warnUnchecked(chosen);
    return chosen;
  }
  if (!interactive) throw new UsageError("Pass the ids to delete (dotagents sessions lists them), or run it in a terminal to pick them");
  const under = scope(ctx);
  const pool = listSessions({ under, peerRunning, agent: agentArg(ctx), warn: console.error });
  const labels = accountLabels();
  header("sessions rm", under ?? "every project");
  warnUnchecked(pool);
  // Running sessions are listed too, marked running: deleting one asks once more.
  const free = pool;
  if (!free.length) {
    line();
    line(muted(under ? "No sessions started here. --all picks from every project's." : "No sessions."));
    return undefined;
  }
  // Searched by everything a row shows: title, folder, side, account, archive folder.
  // One key per row, not the id: the same conversation may be on both sides, and marking one is not marking both
  const keyOf = (s: Session) => `${s.side}\u0000${s.file}`;
  const searchable = new Map(free.map((s) => [keyOf(s), `${when(s)} ${s.title} ${details(s, labels, true)}`.toLowerCase()]));
  const p = await loadPrompts();
  const picked = await p.autocompleteMultiselect({
    message: "Which sessions should be deleted?",
    placeholder: "Type to search: title, folder, side, account",
    maxItems: 8,
    options: free.map((s) => {
      const label = `${when(s)}  ${s.title}`;
      return { value: keyOf(s), label, hint: fitHint(details(s, labels, !under), label) };
    }),
    filter: (search, option) => searchable.get(option.value)!.includes(search.trim().toLowerCase()),
  });
  if (p.isCancel(picked) || !picked.length) {
    p.cancel("Nothing was deleted.");
    process.exit(0);
  }
  return free.filter((s) => picked.includes(keyOf(s)));
}

export const sessionsRm: Command = {
  name: "sessions rm",
  usage: "[ids…]",
  summary: "delete sessions",
  more: ["without ids, search and pick from this folder's (--all: every project's);", "then confirm; a running one is deleted only when you say so in a terminal"],
  group: "Workspace",
  async run(ctx) {
    const { args } = ctx;
    const ask_ = interactive && !args.yes && !state.dryRun;
    if (!interactive && !args.yes && !state.dryRun) throw new UsageError("Add --yes to delete without a terminal to confirm in, or --dry-run to see what would go");
    const chosen = await chooseSessions(ctx);
    if (!chosen) return;

    const { doomed, running, askable, refused } = classifyForRm(chosen);
    let alsoRunning: Session[] = [];
    if (running.length && ask_) {
      // What happens to each agent's: told by its source, from the sessions it owns
      const what = sessionSources().map((source) => source.consequence(askable.filter((s) => s.agent === source.agent))).filter(Boolean).join("; ");
      const word = askable.some((s) => s.running) ? "still running" : "possibly still open";
      if (askable.length && (await ask(`${plural(askable.length, "session")} ${askable.length === 1 ? "is" : "are"} ${word}. Delete ${askable.length === 1 ? "it" : "them"} anyway? (${what})`, false))) alsoRunning = askable;
    }
    const kept = running.filter((s) => !alsoRunning.includes(s));
    if (kept.length) section("Plan");
    for (const s of kept) {
      const why = refused.includes(s) ? "close it first" : ask_ ? "kept, as answered" : "confirm in a terminal to delete it";
      report("skipped", s.file, `${keptBecause(s)}; ${why}`);
    }
    doomed.push(...alsoRunning);
    if (!doomed.length) return finish();

    // --yes answers for the user; --dry-run shows what would go.
    if (ask_ && !(await ask(`Delete ${plural(doomed.length, "session")}? It can't be brought back.`, false))) {
      (await loadPrompts()).cancel("Nothing was deleted.");
      return;
    }
    if (!ask_) {
      section("Plan");
      line(`  ${plural(doomed.length, "session")} deleted`);
    }
    section("Sessions");
    for (const s of doomed) deleteSession(s, { evenRunning: alsoRunning.includes(s) });
    finish();
  },
};

const MAX_NAME = 256; // what the host takes
const WHOLE_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// Why a session wasn't renamed, and what to do about it
const NOT_RENAMED = {
  busy: "its prompt has to be empty. Send or clear what is in it, or answer its question, and try again",
  unsent: "the agent didn't take the command, which may still be in its prompt",
  ended: "its agent isn't running. Restart the session and try again",
  missing: "it isn't open in this workspace's sidebar",
};

export const sessionsRename: Command = {
  name: "sessions rename",
  usage: "<id> <name>",
  summary: "name a session open in the sidebar, this one or another",
  more: ["run it inside a session of the sidebar, in the same workspace;", "the agent's own /rename does it, so its prompt has to be empty"],
  group: "Workspace",
  async run({ positional }) {
    const [id, ...words] = positional;
    const name = words.join(" ").replace(/[\s\p{Cc}]+/gu, " ").trim();
    if (!id || !name) throw new UsageError('Usage: dotagents sessions rename <id> "<name>"');
    if (name.length > MAX_NAME) throw new UsageError(`The name has ${name.length} characters; the most is ${MAX_NAME}`);
    const owner = process.env.DOTAGENTS_HOST_OWNER; // told by the sidebar to its sessions
    if (!owner) throw new Error("Run it inside a session of the dotagents sidebar: it renames the sessions open there");
    // A whole id needs no list: it is quicker, and a new conversation may have no transcript yet
    const conversation = WHOLE_ID.test(id) ? id : byIds([id], listSessions({ warn: console.error }))[0].id;
    if (state.dryRun) return console.log(`Would rename ${conversation} to "${name}".`);
    const result = await renameOpen(owner, conversation, name);
    if (!result) throw new Error("dotagents host didn't answer, or is from before it could rename: end it once its agents are done, and reload the window");
    if (result !== "renamed") throw new Error(`${conversation} was not renamed: ${NOT_RENAMED[result]}`);
    console.log(`Renamed ${conversation} to "${name}".`);
  },
};
