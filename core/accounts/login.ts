// `login`: signing a profile in, the first time or when its login runs out (every few weeks), the same
// way for every provider: the agent's own sign-in runs in a temporary folder, only the user's, and
// its login enters the profile's folder once it is known to be that profile's account. So a wrong choice
// in the browser, or a sign-in left halfway, changes nothing. dotagents' lock is held only around the
// write, never while the browser waits for the person.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PALETTE, type Profile, type ProviderId, findProfile, sideName } from "../machine/machine-state.ts";
import { report, section } from "../output/output.ts";
import { state } from "../state.ts";
import { requireFolders } from "./folders.ts";
import { type Login, type PlaceOptions, type Provider, type SignIn, ownerOf, providerFor, providers } from "./providers.ts";
import { withLoginLock } from "./vault.ts";

// provider: which provider's profile of that name, needed when two providers' profiles share it.
// run and place: what the tests put in the place of the real agents.
export type LoginOptions = { name?: string; all?: boolean; provider?: ProviderId; now?: Date; run?: Partial<Record<ProviderId, SignIn>>; place?: PlaceOptions };

// A login just signed in has to be the profile's account: not another profile's, and not another
// account than the one it has.
function accept(provider: Provider, p: Profile, fresh: Login) {
  const known = provider.login(p.configDir);
  const owner = ownerOf(provider, fresh.id);
  if ((known && known.id !== fresh.id) || (owner && owner.name !== p.name))
    throw new Error(`Signed in as ${fresh.email || fresh.id}, not ${p.name}'s account; run it again and choose that account in the browser`);
}

async function signIn(provider: Provider, p: Profile, { run, place = {} }: LoginOptions) {
  section(p.name);
  const { command, prepare, none } = provider.signIn;
  if (state.dryRun) return report("would update", p.configDir, `sign ${p.name} in with ${command}`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-login-"));
  try {
    fs.chmodSync(home, 0o700);
    prepare?.(home);
    const signed = (run?.[provider.id] ?? provider.signIn.run)(home);
    if (!signed.ok) throw new Error(`${command} didn't finish (${signed.detail})`);
    const fresh = provider.login(home);
    if (!fresh) throw new Error(none);
    await withLoginLock(() => {
      accept(provider, p, fresh);
      fs.mkdirSync(p.configDir, { recursive: true, mode: 0o700 });
      provider.place(p.configDir, fresh, place);
    });
    report("updated", p.configDir, `${p.name}'s login`);
    provider.afterSignIn?.(p.configDir, place);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// An agent's own account before it is signed in, when no profile is listed for it.
function ownProfile(name: string): Profile | undefined {
  const provider = providers().find((p) => p.id === name);
  return provider && { name, configDir: provider.baseDir(), color: PALETTE[0], provider: provider.id };
}

export async function loginProfile(options: LoginOptions) {
  const { name, all = false, provider: id, now = new Date() } = options;
  if (!all && !name) throw new Error("Usage: dotagents login <profile>, or dotagents login --all");
  const profile = !all && name ? (findProfile(name, id) ?? ownProfile(name)) : undefined;
  if (name && !all && !profile) throw new Error(`There is no profile named ${name}`);
  requireFolders();
  if (profile) return signIn(providerFor(profile), profile, options);

  // --all: each provider's due logins, Claude's first
  const due = providers().flatMap((provider) => provider.dueLogins(now).map((p) => ({ provider, p })));
  if (!due.length) {
    section("Logins");
    return report("ok", sideName(), "every login lasts more than a week, and none was refused");
  }
  // One failure doesn't stop the others: it is told, and thrown at the end so the exit code says it
  const failures: string[] = [];
  for (const { provider, p } of due) {
    try {
      await signIn(provider, p, options);
    } catch (err) {
      report("failed", `${p.name}, ${provider.labels.account}`, (err as Error).message);
      failures.push((err as Error).message);
    }
  }
  if (failures.length) throw new Error(`${failures.length} login${failures.length === 1 ? "" : "s"} could not be signed in: ${failures.join("; ")}`);
}
