// A session as the surfaces hand it out: the fields of `sessions --json` and of the start API's
// GET /api/sessions, shaped in one place so both say the same.

import type { Session } from "./session.ts";

// labels: how an account is named, by uuid (accountLabels() in core/accounts).
export function sessionRecords(list: Session[], labels: Map<string, string>) {
  return list.map((s) => ({
    id: s.id,
    agent: s.agent,
    side: s.side,
    title: s.title,
    cwd: s.cwd,
    started: s.started,
    ended: s.ended,
    bytes: s.bytes,
    accounts: s.accounts.map((uuid) => ({ uuid, label: labels.get(uuid) ?? null })),
    shared: s.accounts.length > 1,
    running: s.running,
    file: s.file,
  }));
}
