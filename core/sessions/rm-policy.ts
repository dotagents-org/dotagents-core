// What may be deleted, as `sessions rm` and the start API's POST /api/sessions/delete both decide
// it. What counts as possibly running, and whether a person's word can let one go (Codex's, seen
// open here, never can: close it first), is each agent's source to say.

import { type Session, sessionSource } from "./sessions.ts";

// Groups the sessions picked: `doomed` go without a question; `running` need one, of which
// `askable` can be asked about and `refused` can't (close them first).
export function classifyForRm(chosen: Session[]) {
  const sourceOf = (s: Session) => sessionSource(s.agent);
  const running = chosen.filter((s) => s.running || sourceOf(s).unsure(s));
  const doomed = chosen.filter((s) => !running.includes(s));
  const askable = running.filter((s) => sourceOf(s).confirmable(s));
  const refused = running.filter((s) => !askable.includes(s));
  return { doomed, running, askable, refused };
}

// Why a running (or possibly open) session is kept, as a command and an API both say it.
export const keptBecause = (s: Session) => `${s.id.slice(0, 8)} ${s.running ? "is still running" : "may still be open"}`;
