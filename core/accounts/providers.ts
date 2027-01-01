// The providers dotagents holds accounts for: Claude (Claude Code) and ChatGPT (Codex). One shape
// for what differs between them, so the rest of the core asks providerFor(profile) and calls it,
// and never branches on which provider a profile has. Each provider is a file in core/accounts/providers/.
//
// The list at the bottom is the switch: a provider left out of it is off everywhere (its profiles
// refused, nothing of it in install, the checks, the usage or the API), with no other file touched.
//
// The arrows of the core point one way, and nothing runs in a circle: surfaces, then the common
// coordination (switch, login, folders, usage-refresh, snapshot, profiles), then this list,
// then each provider's files, then the storage and utilities they share (vault, usage-record,
// machine-state, output). This file's types, and provider-labels, import no provider.

import type { DesktopApp } from "../machine/desktop.ts";
import { samePath } from "../common.ts";
import { type Profile, type ProviderId, loadCurrent, loadProfiles, providerOf } from "../machine/machine-state.ts";
import type { Labels } from "./provider-labels.ts";
import type { Fetcher } from "./providers/claude-usage.ts";
import claude from "./providers/claude.ts";
import type { SpawnAppServer } from "./providers/codex-usage.ts";
import codex from "./providers/codex.ts";
import type { PeerView } from "./snapshot.ts";
import type { ProfileUsage } from "./usage.ts";

// The live usage's pace (start).
export { ASK_EVERY_MS } from "./usage-record.ts";

// A login as a provider keeps it: text is the file as the agent wrote it, never printed. id is the
// account's own (Claude's accountUuid, the ChatGPT user), name the person's, "" when it isn't told; the other fields are what only one
// provider reads: account is Claude's oauthAccount block (its second file), grant and refreshed
// are Codex's sign-in and its last renewal.
export type Login = {
  id: string;
  email: string;
  name: string;
  plan: string | null;
  text: string;
  file: string;
  account?: Record<string, unknown>;
  grant?: string | null;
  refreshed?: number | null;
};

// Who a saved login is, for lists and for telling two profiles' accounts apart. shown: the email,
// or what stands in for it. plan and seat: the ids the provider gives ("team", "team_standard"),
// named for people by the labels' plan. org: the name of a shared organization, never a personal
// account's own.
export type Account = { id: string; email: string; name: string; plan: string | null; seat?: string | null; org?: string | null; shown: string };

// What the tests put in the place of the real agents: the sign-in command (run in the folder it is
// given), Codex's commit lock and its daemon.
export type SignIn = (home: string) => { ok: boolean; detail: string };
export type PlaceOptions = { commit?: (tmp: string, dest: string) => void; daemon?: (home: string) => string | null };

// What the usage refresh may be given: Claude's network, Codex's app-server, the clock, a forced ask.
export type UsageOptions = { fetcher?: Fetcher; spawnIt?: SpawnAppServer; now?: () => number; force?: boolean; timeoutMs?: number };

// One ask of a provider's usage: the record to keep (afterWrite: what to do once it is written), or why it failed (refusedMark: the mark of the
// login the company turned down; retryAfter: ms the company asked to wait).
export type Asked = { ok: true; record: Record<string, unknown>; afterWrite?: () => void } | { ok: false; error: string; refusedMark?: string | null; retryAfter?: number; discard?: boolean };

export type Provider = {
  id: ProviderId;
  labels: Labels;
  // The agent's command, the shape of the line its --version prints, and how to install it when a
  // side lacks it (doctor).
  cli: { command: string; version: RegExp; install: string };
  // Each profile's Desktop app on Windows (core/machine/desktop.ts): Claude Desktop, or the ChatGPT app.
  desktop: DesktopApp;
  // The profiles of this provider on this machine.
  profiles: () => Profile[];

  // ── The folder of an account (ADR 0010; core/accounts/folders.ts) ──
  // The folder the agent uses by itself, which one account keeps; the others' are <state>/accounts/<name>/<cli.command>.
  baseDir: () => string;
  // What the other folders share with it, by link: the conversations and what extends the agent.
  // empty: what the file starts with when there is none yet (else it is left out until there is).
  // copy: whether Windows, where a link to a file needs a privilege, gets a copy of it, once.
  shared: { folders: string[]; files: { name: string; empty?: string; copy?: boolean }[] };
  // What a new folder starts with besides that.
  seed?: (dir: string) => void;
  // Writes what dotagents configures into a folder.
  configure: (repo: string, dir: string) => void;
  // The variables that open the agent in a folder; null takes one away.
  env: (dir: string) => Record<string, string | null>;

  // ── The login in a folder ──
  // home: whose home the folder is in, for the other side's.
  login: (dir: string, home?: string) => Login | null;
  // Puts a login in a folder, under the agent's own lock if it has one, and checks it.
  place: (dir: string, login: Login, options?: PlaceOptions) => void;
  // After a sign-in: what has to hear of the new login (Codex's daemon).
  afterSignIn?: (dir: string, options: PlaceOptions) => void;
  // The agent's own sign-in. prepare: what its temporary folder needs first.
  signIn: { command: string; run: SignIn; prepare?: (home: string) => void; none: string };
  // The account of a profile, or null when it isn't signed in.
  account: (p: Profile) => Account | null;
  // Whether the company refused this profile's login.
  refused: (p: Profile) => boolean;
  // The profiles whose login needs a new sign-in soon (login --all).
  dueLogins: (now: Date) => Profile[];
  // A login still in the vault, where they were kept before each account had a folder, and its
  // files: install moves them (core/accounts/folders.ts). beforeMove: an older move to do first.
  vaultLogin: (name: string) => Login | null;
  vaultFiles: string[];
  beforeMove?: () => void;

  // ── Usage ──
  // How a provider's usage is asked of its company, and kept in <state>/usage/<profile>.json; the
  // pacing, the backoff and the writing are common (core/accounts/usage-refresh.ts).
  usage: {
    // The profiles to refresh.
    profiles: () => Profile[];
    // The least time between two asks of a profile, and whether a forced refresh skips it.
    every: (p: Profile) => number;
    forceable: boolean;
    // Whether the profiles are asked together, or one at a time (each takes the login lock).
    together: boolean;
    locked?: boolean;
    dryRun: string;
    done: string;
    ask: (p: Profile, options: UsageOptions) => Promise<Asked>;
  };
  // What was read of the usage of its profiles; the other side only while view says it is up.
  readUsage: (now: Date, view?: PeerView) => ProfileUsage[];

  // ── Checks ──
  // The provider's part of the profiles checklist, after every account has been compared.
  verifyProfiles?: () => void;
  verifyEnvironment?: () => void;
  // The Logins section: each profile's login, on each side.
  verifyLogins?: (now: Date) => void;
  // The checklist of what configure wrote.
  verifyConfig?: (repo: string) => void;
};

// Every provider, in the order the lists show them.
const PROVIDERS: Provider[] = [claude, codex];

export const providers = () => PROVIDERS;

// The provider of an id, or an error that says which are on.
export function providerById(id: string): Provider {
  const found = PROVIDERS.find((p) => p.id === id);
  if (!found) throw new Error(`'${id}' is not a provider: use ${PROVIDERS.map((p) => p.id).join(" or ")}`);
  return found;
}

// The provider that holds a profile's account; a profile of a provider that is off is refused.
export function providerFor(p: Profile): Provider {
  const id = providerOf(p);
  const found = PROVIDERS.find((x) => x.id === id);
  if (!found) throw new Error(`${p.name} is a ${id} profile, and ${id} accounts are turned off in this dotagents`);
  return found;
}

// Every profile whose provider is on: what the lists and the loops over profiles use.
export const activeProfiles = (): Profile[] => loadProfiles().filter((p) => PROVIDERS.some((x) => x.id === providerOf(p)));

// The account new sessions open in: the one the last switch chose, else the one in the agent's own
// folder.
export function currentProfile(provider: Provider): Profile | null {
  const all = provider.profiles();
  const chosen = loadCurrent()[provider.id]?.profile;
  return all.find((p) => p.name === chosen) ?? all.find((p) => samePath(p.configDir, provider.baseDir())) ?? all[0] ?? null;
}

// The profile that holds an account, by the account's id.
export const ownerOf = (provider: Provider, id: string) => provider.profiles().find((p) => provider.login(p.configDir)?.id === id) ?? null;

// The profiles as the listings show them, like usage: by provider, in the providers' order, and
// within each the current one first, the rest in the order of profiles.json.
export function listedProfiles(): Profile[] {
  const current = new Map(PROVIDERS.map((p) => [p, currentProfile(p)?.name]));
  const rank = (p: Profile) => PROVIDERS.indexOf(providerFor(p)) * 2 + (current.get(providerFor(p)) === p.name ? 0 : 1);
  return activeProfiles().map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i).map(({ p }) => p);
}

export const verifyProviderConfigs = (repo: string) => PROVIDERS.forEach((p) => p.verifyConfig?.(repo));
