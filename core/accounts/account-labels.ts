// How the lists of sessions name and paint each account: by the profile whose saved login it is.
// Only ids, emails and colors are read, never a credential.

import { type AccountLabels } from "../../skills/archive/scripts/archive-session.ts";
import { defaultConfigDir, signedIn } from "../claude-code.ts";
import { claudeProfiles } from "../machine/machine-state.ts";
import { profileAccount } from "./providers/claude-store.ts";
import { codexAccount, codexProfiles } from "./providers/codex-store.ts";

// How each account is named: its profile and email, from the profiles' saved logins, and the
// email of the login in this side's slot. Only ids and emails, never a credential.
export function accountLabels(): AccountLabels {
  const labels: AccountLabels = new Map();
  for (const profile of claudeProfiles()) {
    const account = profileAccount(profile);
    if (account && !labels.has(account.accountUuid)) labels.set(account.accountUuid, account.email ? `${profile.name} (${account.email})` : profile.name);
  }
  const slot = signedIn(defaultConfigDir());
  if (slot && !labels.has(slot.accountUuid) && slot.email) labels.set(slot.accountUuid, slot.email);
  // The ChatGPT users a Codex conversation names, by the profile whose saved login is that user
  for (const profile of codexProfiles()) {
    const account = codexAccount(profile);
    if (account && !labels.has(account.user)) labels.set(account.user, account.email ? `${profile.name} (${account.email})` : profile.name);
  }
  return labels;
}

// Each account's profile color, for the lists to paint its name the way every other view does.
export function accountColors(): Map<string, string> {
  const colors = new Map<string, string>();
  for (const profile of claudeProfiles()) {
    const account = profileAccount(profile);
    if (account && !colors.has(account.accountUuid)) colors.set(account.accountUuid, profile.color);
  }
  for (const profile of codexProfiles()) {
    const account = codexAccount(profile);
    if (account && !colors.has(account.user)) colors.set(account.user, profile.color);
  }
  return colors;
}
