// What the Claude side of the usage snapshot reads (core/accounts/snapshot.ts puts the providers together):
// this side's profiles, read from Claude Code's caches and from what core/accounts/providers/claude-usage.ts
// asked of Anthropic, the newer of the two, and, when install found the other side of the machine
// (Windows from WSL, WSL from Windows), that side's too, read only. The same account on both sides
// shows the newer of the two.

import fs from "node:fs";
import path from "node:path";
import { type Activity, sessionActivity, signedIn } from "../../claude-code.ts";
import { PALETTE, type Peer, peerPath, peerProfiles, peerStateDir, type Profile, providerOf, sidePeer } from "../../machine/machine-state.ts";
import type { PeerView } from "../snapshot.ts";
import { type ProfileUsage, STALE_MS, normalize, profileUsage } from "../usage.ts";
import { liveUsage, sideProfiles } from "./claude-usage.ts";
import { profilePlan } from "./claude-store.ts";

// The live record joined to what the cache gave: it wins when it is about the profile's account
// (accountUuid) and newer. Its last error comes along either way.
function withLive(mine: ProfileUsage, live: ReturnType<typeof liveUsage>, accountUuid: string | undefined, now: Date): ProfileUsage {
  const withError = live.error ? { ...mine, error: live.error } : mine;
  const usage = live.cache && normalize(live.cache, now);
  if (!usage || !accountUuid || usage.accountUuid !== accountUuid) return withError;
  if (hasNumbers(mine) && mine.accountUuid === accountUuid && mine.fetchedAt!.getTime() >= usage.fetchedAt.getTime()) return withError;
  const stale = now.getTime() - usage.fetchedAt.getTime() > STALE_MS;
  return { ...withError, accountUuid, state: stale ? "stale" : "ok", fetchedAt: usage.fetchedAt, windows: usage.windows, source: "live" };
}

// A profile of this side: its folder's cache, then the live record, the plan and the running sessions.
function localUsage(p: Profile, now: Date): ProfileUsage {
  let mine = profileUsage(p, now);
  mine = withLive(mine, liveUsage(p.name), mine.accountUuid, now);
  const { plan, seat } = profilePlan(p);
  if (plan) mine = { ...mine, plan };
  if (seat) mine = { ...mine, seat };
  return mine.state === "not-signed-in" ? mine : { ...mine, activity: sessionActivity(p.configDir) };
}

// The Claude profiles of the other side; only its default folder when dotagents isn't there yet.
function peerClaude(peer: Peer): Profile[] {
  const remote = peerProfiles(peer);
  const claude = "profiles" in remote ? remote.profiles.filter((p) => providerOf(p) === "claude") : [];
  return claude.length ? claude : [{ name: "claude", color: PALETTE[0], default: true, configDir: path.join(peer.nativeHome, ".claude") }];
}

// The other side's profiles, as this side reaches their folders; nothing when they can't be read.
function peerUsage(peer: Peer, now: Date): ProfileUsage[] {
  return peerClaude(peer).flatMap((p) => {
    const local = peerPath(p.configDir, peer);
    if (!local) return [];
    const mine = profileUsage({ ...p, configDir: local }, now, peer.home);
    const live = liveUsage(p.name, peerStateDir(peer));
    return [withLive(mine, live, live.cache?.accountUuid ?? mine.accountUuid, now)];
  });
}

const hasNumbers = (p: ProfileUsage) => (p.state === "ok" || p.state === "stale") && p.fetchedAt !== null;

// The other side's running sessions, by account: each one's folder there says which are busy. Whether a
// session still runs can't be told from here (its pid is the other side's), so running answers with
// the session ids that side says are.
function peerActivity(peer: Peer, running: (peer: Peer) => Set<string> | null): Map<string, Activity> {
  const busy: { account: string; id: string; status: string }[] = [];
  for (const p of peerClaude(peer)) {
    const dir = peerPath(p.configDir, peer);
    const account = dir && signedIn(dir, peer.home)?.accountUuid;
    if (!dir || !account) continue;
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(dir, "sessions")).filter((n) => /^\d+\.json$/.test(n));
    } catch {
      // No session ran there yet.
    }
    for (const name of names.slice(0, 256)) {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(dir, "sessions", name), "utf8"));
        if (typeof s?.sessionId === "string" && (s.status === "busy" || s.status === "waiting")) busy.push({ account, id: s.sessionId, status: s.status });
      } catch {
        // Being rewritten, or not one: skipped.
      }
    }
  }
  const byAccount = new Map<string, Activity>();
  // Nothing looks alive there: the other side isn't asked at all, so an idle WSL can shut down.
  const live = busy.length ? running(peer) : null;
  for (const s of busy) {
    if (!live?.has(s.id)) continue;
    const activity = byAccount.get(s.account) ?? { working: 0, waiting: 0 };
    s.status === "busy" ? activity.working++ : activity.waiting++;
    byAccount.set(s.account, activity);
  }
  return byAccount;
}

// view: how to look at the other side; without it, it is read whenever known, and its sessions
// aren't counted (the usage command doesn't wait on the other side).
export function readClaudeUsage(now: Date, view?: PeerView): ProfileUsage[] {
  const list = sideProfiles().map((p) => localUsage(p, now));
  const peer = sidePeer();
  if (!peer || (view && !view.up(peer))) return list;
  const others = peerUsage(peer, now).filter(hasNumbers);
  const there = view?.running ? peerActivity(peer, view.running) : null;
  return list.map((mine) => {
    const twin = others.find((o) => o.accountUuid && o.accountUuid === mine.accountUuid);
    let out = mine;
    if (twin && !(hasNumbers(mine) && mine.fetchedAt!.getTime() >= twin.fetchedAt!.getTime()))
      out = { ...mine, state: twin.state, fetchedAt: twin.fetchedAt, windows: twin.windows, source: twin.source, from: peer.name };
    const working = mine.accountUuid ? there?.get(mine.accountUuid) : undefined;
    if (working) {
      const here = out.activity ?? { working: 0, waiting: 0 };
      out = { ...out, activity: { working: here.working + working.working, waiting: here.waiting + working.waiting } };
    }
    return out;
  });
}
