// The usage of every profile in one list, for every surface (the usage command, its JSON, the
// start API): each provider reads its own (core/accounts/providers/), in the providers' order, and this
// module puts them together, with the current account of each and the sides.

import { type Peer, hasOwnFolder, loadCurrent, peerPath, peerProfiles, peerStateDir, providerOf, sideName, sidePeer } from "../machine/machine-state.ts";
import { peerUp } from "../machine/peer.ts";
import { type Provider, currentProfile, ownerOf, providers } from "./providers.ts";
import { peerRunningLater } from "../sessions/sessions.ts";
import { AVATAR_STATES, type AvatarState, type ProfileUsage, avatarState, avatarWorking, elapsedPct, pace } from "./usage.ts";

// How a reader that runs for a long time (the start server, every 2 s) looks at the other side:
// whether it is up, and which of its sessions run. Both run a command there and may answer later
// (a promise): the last answer stands until the new one comes, so a read never waits. The tests
// pass fakes.
export type PeerView = { up: (peer: Peer) => boolean; running?: (peer: Peer) => Set<string> | null; warn?: (message: string) => void };

// Short, since a side that stopped meanwhile would be read, and started, until the next answer.
const UP_EVERY_MS = 5_000;
const RUNNING_EVERY_MS = 15_000;

type Later<T> = (peer: Peer) => T | Promise<T>;

// Asks at most every everyMs, one question at a time; keep decides whether an answer replaces the last.
function lastAnswer<T>(ask: Later<T>, everyMs: number, first: T, now: () => number, keep: (value: T) => boolean = () => true) {
  let at = -Infinity;
  let value = first;
  let asking = false;
  return (peer: Peer): T => {
    if (now() - at < everyMs || asking) return value;
    at = now();
    const answer = ask(peer);
    if (!(answer instanceof Promise)) {
      if (keep(answer)) value = answer;
      return value;
    }
    asking = true;
    answer.then((v) => keep(v) && (value = v)).catch(() => {}).finally(() => (asking = false));
    return value;
  };
}

// Running sessions are asked of the other side only after checking, right then, that it is still
// up: wsl.exe -e would start a stopped distro.
const runningIfUp: Later<Set<string> | null> = async (peer) => ((await peerUp(peer)) ? peerRunningLater() : null);

export function watchPeer({ up = peerUp, running = runningIfUp, now = Date.now }: { up?: Later<boolean>; running?: Later<Set<string> | null>; now?: () => number } = {}): PeerView {
  return {
    // Taken as up until the first answer: only an answer says the side is off.
    up: lastAnswer(up, UP_EVERY_MS, true, now),
    // A side that couldn't answer keeps its last known sessions.
    running: lastAnswer(running, RUNNING_EVERY_MS, null, now, (v) => v !== null),
  };
}

// The profile new sessions open in on each side: { "WSL": "work", "Windows": "personal" }. The other
// side only while it is up (view), and named as here, by the account it holds.
function currentOnEachSide(provider: Provider, view?: PeerView): Record<string, string> {
  const sides: Record<string, string> = {};
  const here = currentProfile(provider);
  if (here) sides[sideName()] = here.name;
  const peer = sidePeer();
  if (!peer || (view && !view.up(peer))) return sides;
  const remote = peerProfiles(peer);
  if ("error" in remote) {
    view?.warn?.(`can't read the profiles on ${peer.name}: ${remote.error}`);
    return sides;
  }
  const theirs = remote.profiles.filter((p) => providerOf(p) === provider.id);
  let chosen: string | undefined;
  try {
    chosen = loadCurrent(peerStateDir(peer))[provider.id]?.profile;
  } catch {
    // Not readable there: as when nothing was chosen.
  }
  const current = theirs.find((p) => p.name === chosen) ?? theirs.find((p) => !hasOwnFolder(p)) ?? theirs[0];
  const dir = current && peerPath(current.configDir, peer);
  const account = dir && provider.login(dir, peer.home)?.id;
  const there = account && ownerOf(provider, account);
  if (there) sides[peer.name] = there.name;
  return sides;
}

// The current account: a side's, in the worst state (the same one on both sides after a switch, else
// the worse of the two). Ties keep the first profile in the list. With none, the brand in the worst
// state of all.
export function currentFor(list: ProfileUsage[], slots: Record<string, string>, now: Date): { profile: string; state: AvatarState } {
  const rank = (p: ProfileUsage) => AVATAR_STATES.indexOf(avatarState(p, now));
  const current = list.filter((p) => Object.values(slots).includes(p.name));
  const worst = (from: ProfileUsage[]) => from.reduce<ProfileUsage | null>((w, p) => (!w || rank(p) < rank(w) ? p : w), null);
  const pick = worst(current);
  if (pick) return { profile: pick.name, state: avatarState(pick, now) };
  const any = worst(list);
  return { profile: "dotagents", state: any ? avatarState(any, now) : "asleep" };
}

// A window's projection as JSON: { atResetPct, runsOutAt? }, { from } or null.
const projection = (p: ReturnType<typeof pace>) =>
  p === null ? null : "from" in p ? { from: p.from.toISOString() } : { atResetPct: p.atResetPct, ...(p.runsOutAt ? { runsOutAt: p.runsOutAt.toISOString() } : {}) };

// What `usage --json` prints: a format version, when it was read, and each profile without its
// account id. Fields are only added, so scripts that read it keep working.
export function usageJson(list: ProfileUsage[], now: Date) {
  return {
    version: 2 as const,
    generatedAt: now.toISOString(),
    profiles: list.map(({ accountUuid, ...p }) => ({
      ...p,
      plan: p.plan ?? null,
      fetchedAt: p.fetchedAt?.toISOString() ?? null,
      avatar: avatarState(p, now),
      working: avatarWorking(p, now),
      windows: p.windows.map((w) => ({ ...w, resetsAt: w.resetsAt?.toISOString() ?? null, elapsedPct: elapsedPct(w, now), projection: projection(p.state === "ok" ? pace(w, now) : null) })),
    })),
  };
}

// Each provider's profiles, each one marked with its provider, with the current one of each side (the
// API's slots, as it named them from the start) and the one to show. This side's comes first, then the
// other side's, then the rest, each in the order the provider read them, so the account in use here leads
// the usage, the panel and the switch list, for every provider alike.
const readEach = (now: Date, asked?: PeerView) => {
  // Every provider reads the other side's one profiles file: what is wrong with it is said once
  const said = new Set<string>();
  const view = asked && { ...asked, warn: (message: string) => void (said.has(message) || (said.add(message), asked.warn?.(message))) };
  return providers().map((p) => {
    const read = p.readUsage(now, view).map((u) => ({ ...u, provider: p.id }));
    const slots = currentOnEachSide(p, view);
    const here = slots[sideName()];
    const inSlots = Object.values(slots);
    const rank = (u: ProfileUsage) => (here === u.name ? 0 : inSlots.includes(u.name) ? 1 : 2);
    const list = read.sort((a, b) => rank(a) - rank(b));
    const current = list.length ? currentFor(list, slots, now) : null;
    return { provider: p, list, slots, current };
  });
};

// The usage command's list: every provider's profiles, in the providers' order. A profile names its
// provider once a provider after the first (Claude) has profiles.
export function readAll(now: Date, view?: PeerView): ProfileUsage[] {
  const each = readEach(now, view);
  const list = each.flatMap((e) => e.list);
  return each.slice(1).some((e) => e.list.length) ? list : list.map(({ provider, ...u }) => u);
}

// The name, the email and the organization (when it has one) of a profile's account, or null when it isn't signed in here.
function accountOf({ name, provider }: { name: string; provider?: string }) {
  const from = providers().find((p) => p.id === provider);
  const profile = from?.profiles().find((p) => p.name === name);
  const account = profile && from!.account(profile);
  return account ? { name: account.name, email: account.email, ...(account.org ? { org: account.org } : {}) } : null;
}

// What the start API answers (docs/start-api.md, apiVersion 3), all in one place so a test reads it
// whole: the usage JSON of every profile, in the providers' order, the current profile on each
// side per provider (slots), and the one to show of each provider that has profiles.
export function startAnswer(now: Date, view?: PeerView) {
  const each = readEach(now, view);
  const slots = Object.fromEntries(each.map((e) => [e.provider.id, e.slots]));
  const current = Object.fromEntries(each.flatMap((e) => (e.current ? [[e.provider.id, e.current]] : [])));
  const usage = usageJson(each.flatMap((e) => e.list), now);
  // Whose account each profile is, in this API only: `usage --json` stays without it
  const profiles = usage.profiles.map((p) => ({ ...p, account: accountOf(p) }));
  const json = { ...usage, profiles, slots, current };
  const peer = sidePeer();
  // The sides, in the accounts tab's order: this one, then the other.
  return { ...json, sides: peer ? [sideName(), peer.name] : [sideName()], ...(peer ? { peer: { name: peer.name, up: view ? view.up(peer) : true } } : {}) } as typeof json & { sides: string[]; peer?: { name: string; up: boolean } };
}
