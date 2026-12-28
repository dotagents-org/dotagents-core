// What one agent's sessions are, as the rest of the core and the surfaces see them: how to list
// them, how to delete one, and the facts that decide how a deletion is asked about. One
// implementation per agent (claude-sessions.ts, codex-sessions.ts); sessions.ts holds them, so a
// new source of sessions is a new implementation there and no new branch anywhere.

import type { Session } from "./session.ts";

export type SessionSource = {
  agent: Session["agent"];
  // How a row names it.
  name: string;
  // Every session of this agent, in no particular order; under: only those started inside that folder;
  // id: a source that can tell a session's file by its id reads only that one.
  list(scan: { under?: string; id?: string; now: number }): Session[];
  // Deletes one through the agent; false when it was not deleted. Honors --dry-run.
  delete(s: Session, evenRunning: boolean): boolean;
  // Whether a session that does not show as running may still be open, since the agent's processes
  // can't be seen for it: it is asked about like a running one.
  unsure(s: Session): boolean;
  // Whether a person's confirmation can let a running or unsure session go; when not, it is
  // closed first.
  confirmable(s: Session): boolean;
  // What deleting these confirmable sessions does to the agent still running them, as one phrase
  // for the question; empty for none.
  consequence(confirmable: Session[]): string;
  // The warning for sessions of this agent on a side whose running ones could not be checked.
  uncheckedNotice(side: string): { message: string; hint: string };
};
