// How the lists of sessions name and paint each account: by the profile whose saved login it is.
// Only ids, emails and colors are read, never a credential.

import { type AccountLabels } from "../../skills/archive/scripts/archive-session.ts";
import { activeProfiles, providerFor } from "./providers.ts";

// How each account is named: its profile and email. Only ids and emails, never a credential.
export function accountLabels(): AccountLabels {
  const labels: AccountLabels = new Map();
  for (const profile of activeProfiles()) {
    const account = providerFor(profile).account(profile);
    if (account && !labels.has(account.id)) labels.set(account.id, account.email ? `${profile.name} (${account.email})` : profile.name);
  }
  return labels;
}

// Each account's profile color, for the lists to paint its name the way every other view does.
export function accountColors(): Map<string, string> {
  const colors = new Map<string, string>();
  for (const profile of activeProfiles()) {
    const account = providerFor(profile).account(profile);
    if (account && !colors.has(account.id)) colors.set(account.id, profile.color);
  }
  return colors;
}
