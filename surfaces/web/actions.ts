// What the dotagents sidebar's buttons do through the local API of `start`: switch the account,
// open a profile's Desktop, refresh the usage. The server (server.ts) serves them; cli.ts hands
// them over, so a new action changes this file and not the entry point.

import { openDesktop } from "../../core/machine/desktop.ts";
import { findProfile, loadMachine, sideName, type Profile } from "../../core/machine/machine-state.ts";
import { launcherDir } from "../../core/accounts/profiles.ts";
import { type SlotWrittenError, type SwitchResult, peerSwitch, switchProfile } from "../../core/accounts/switch.ts";
import { providerFor } from "../../core/accounts/providers.ts";
import { refreshUsage } from "../../core/accounts/usage-refresh.ts";
import { captureAsync } from "../../core/output/output.ts";
import { log, logChange } from "../../core/machine/log.ts";
import type { Action } from "./server.ts";
import { archiveSession, removeSession } from "./sessions.ts";

// The profile a request names: profile, and provider when a Claude and a ChatGPT profile share the
// name. Without it such a name is refused, as on the command line: 409, and 404 for no profile.
const known = (body: unknown): { profile: Profile } | Action => {
  const { profile: name, provider } = (body ?? {}) as { profile?: unknown; provider?: unknown };
  const missing = { status: 404, body: { ok: false, detail: "no such profile" } };
  if (typeof name !== "string" || (provider !== undefined && provider !== "claude" && provider !== "chatgpt")) return missing;
  try {
    const profile = findProfile(name, provider);
    return profile ? { profile } : missing;
  } catch (err) {
    return { status: 409, body: { ok: false, detail: (err as Error).message } };
  }
};

type Serial = <T>(fn: () => Promise<T>) => Promise<T>;

// The sidebar's switch request: validate the profile and side before touching either slot.
async function switchAction(body: unknown, oneAtATime: Serial): Promise<Action> {
  const found = known(body);
  if (!("profile" in found)) return found;
  const { profile } = found;
  const name = profile.name;
  const side = (body as { side?: unknown }).side;
  let peer;
  try {
    peer = loadMachine().peer;
  } catch {
    peer = undefined;
  }
  if (side !== undefined && side !== sideName() && side !== peer?.name) return { status: 404, body: { ok: false, detail: "no such side" } };
  // What to do after a switch, as the switch command says it: the open sessions' account
  const next = providerFor(profile).switched;
  if (side !== undefined && side === peer?.name) {
    // The account the profile holds here: the other side refuses its profile of that name holding another
    const expect = providerFor(profile).saved(profile)?.id;
    if (!expect) return { status: 409, body: { ok: false, detail: `${name} has no login saved here to check the other side's against` } };
    const other = await oneAtATime(async () => peerSwitch(name, expect, providerFor(profile).id));
    if (!other) return { status: 502, body: { ok: false, detail: "no other side" } };
    // next as on this side: only when that side's slot changed, even if its switch then failed
    return { status: other.ok ? 200 : 502, body: { ok: other.ok, detail: other.detail, ...(other.changed ? { next } : {}) } };
  }
  try {
    let result: SwitchResult | undefined;
    const events = await oneAtATime(() => captureAsync(async () => void (result = await switchProfile({ name, here: side !== undefined, provider: providerFor(profile).id }))));
    const failed = events.filter((e) => e.kind === "result" && e.status === "failed");
    // As the switch command: next only when a slot changed, even when the other side then failed,
    // since the sessions on the side that changed still keep the old account
    const changed = result?.slotChanged || result?.otherChanged ? { next } : {};
    if (failed.length) return { status: 502, body: { ok: false, detail: failed.map((e) => ("detail" in e ? e.detail : "")).join("; "), ...changed } };
    return { status: 200, body: { ok: true, detail: `now ${name}`, ...changed } };
  } catch (err) {
    log("core", "error", "start switch", err as Error);
    // A slot written before the step that threw: the sessions on it keep the old account all the same
    return { status: 409, body: { ok: false, detail: (err as Error).message, ...((err as SlotWrittenError).slotChanged ? { next } : {}) } };
  }
}

// The refresh and the switch capture their events through one shared sink: one at a time, or
// one's failures land in the other's list. `tick` is the minute's usage update, which `start`
// also runs on its own timer.
export function startActions() {
  let queue: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  // A failure is printed when it changes, not on every tick.
  const said = new Map<string, string>();
  const tick = async () => {
    const events = await oneAtATime(() => captureAsync(() => refreshUsage()));
    for (const e of events) {
      if (e.kind !== "result" || e.status === "ok") continue;
      const text = e.status === "failed" ? e.detail : "";
      if ((said.get(e.target) ?? "") !== text && text) console.error(`${new Date().toLocaleTimeString("en-GB")}  ${e.target}: ${text}`);
      logChange("core", "error", `usage ${e.target}`, text || null);
      said.set(e.target, text);
    }
    return events;
  };
  // The accounts tab's buttons, in the dotagents sidebar.
  const actions = {
    // On both sides, or on one: { "side": "WSL" } names it.
    switch: (body: unknown) => switchAction(body, oneAtATime),
    // The accounts tab's refresh: the minute's update, now.
    refresh: async (): Promise<Action> => {
      const failed = (await tick()).flatMap((e) => (e.kind === "result" && e.status === "failed" ? [`${e.target}: ${e.detail}`] : []));
      return { status: failed.length ? 502 : 200, body: { ok: !failed.length, detail: failed.join("; ") } };
    },
    desktop: (body: unknown): Action => {
      const found = known(body);
      if (!("profile" in found)) return found;
      const { profile } = found;
      const name = profile.name;
      let app;
      try {
        app = providerFor(profile).desktop;
      } catch (err) {
        return { status: 409, body: { ok: false, detail: (err as Error).message } };
      }
      const opened = openDesktop(name, launcherDir(), { app });
      return { status: opened.ok ? 200 : 409, body: opened };
    },
    // The sessions' menu: no sink to capture, so they do not wait for the queue, and they work in a
    // process of their own, since they ask the other side.
    "sessions/archive": archiveSession(),
    "sessions/delete": removeSession(),
  };
  return { actions, tick };
}
