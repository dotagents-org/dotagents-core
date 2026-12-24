// The switch (ADR 0010): which account of a provider new sessions open in, on both sides. It writes
// that choice down (<state>/current.json) and touches no login: each account stays signed in in its own
// folder, and a session already open stays in its account. Always manual (ADR 0004).

import { spawnSync } from "node:child_process";
import { log } from "../machine/log.ts";
import { type ProviderId, currentFile, findProfile, loadMachine, profileArg, sideName } from "../machine/machine-state.ts";
import { peerInvocation } from "../machine/peer.ts";
import { checkWarn, report, section } from "../output/output.ts";
import { state } from "../state.ts";
import { requireFolders, setCurrent } from "./folders.ts";
import { providerById, providerFor, providers } from "./providers.ts";

// Runs the switch on the other side of the machine, with --here so it doesn't come back.
// changed: whether the current account there is another now, told by its own output, apart from ok: one
// that went through may have found it there already.
// expect: the account the profile holds here, which the other side checks its profile of that name
// holds too before it switches.
export type PeerSwitch = (name: string, expect?: string, provider?: ProviderId) => { ok: boolean; detail: string; changed?: boolean } | null;

// The report line the other side's switch prints when it changed: "updated  <file>  (now x)" plain, or
// with an icon, colors and no parentheses when that side draws for a terminal.
export const currentChanged = (output: string) => /^\s*(?:\S\s+)?updated\s+\S.*\s\(?now /m.test(output.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r/g, ""));

export const peerSwitch: PeerSwitch = (name, expect, provider) => {
  const peer = loadMachine().peer;
  if (!peer) return null;
  // The account the profile holds here goes on the command line, so the other side can refuse its profile
  // of that name when it holds another one. An id it can't be checked by (absent, not plain) is no
  // switch by name alone: refused here, nothing run there.
  if (!expect || !/^[A-Za-z0-9_-]+$/.test(expect)) return { ok: false, detail: `${peer.name}: can't tell which account ${name} holds here, so its profile there isn't switched`, changed: false };
  const check = ` --expect ${expect}${provider ? ` --provider ${provider}` : ""}`;
  const { command, args, cwd } = peerInvocation(`dotagents switch ${name} --here${check}`);
  const run = spawnSync(command, args, { encoding: "utf8", timeout: 60_000, windowsHide: true, cwd });
  const changed = currentChanged(`${run.stdout ?? ""}`);
  if (run.status === 0) return { ok: true, detail: `${peer.name}: ${name}`, changed };
  log("core", "error", "peer switch", `dotagents switch ${name} --here on ${peer.name}: exit ${run.status}${run.error ? `, ${run.error.message}` : ""}\n${run.stdout ?? ""}${run.stderr ?? ""}`);
  return { ok: false, detail: `${peer.name}: ${peerFailure(`${run.stdout ?? ""}${run.stderr ?? ""}`) || run.error?.message || `exit ${run.status}`}`, changed };
};

// Why the other side's switch failed, in one line: a dotagents older than switch (it doesn't know
// the command or --here) says how to update it; else the error's own line, not Node's trailer.
export function peerFailure(output: string) {
  const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => /Unknown command 'switch'|--here/.test(l))) return "its dotagents doesn't know switch yet; update it there with: dotagents update";
  const error = /^(✗ )?(\S*Error( \[\w+\])?|dotagents): /;
  return (lines.find((l) => error.test(l)) ?? lines.at(-1) ?? "").replace(error, "");
}

// expect: the account the profile must hold here (the other side's switch passes it), refused otherwise.
// provider: which provider's profile of that name, needed when two providers' profiles share it.
export type SwitchArgs = { name?: string; here?: boolean; expect?: string; provider?: ProviderId; peer?: PeerSwitch };

// Whether the current account is another now, on this side and on the other, whether or not the other
// side's switch then failed.
export type SwitchResult = { changed: boolean; otherChanged: boolean };

export function switchProfile({ name, here = false, expect, provider: id, peer = peerSwitch }: SwitchArgs): SwitchResult {
  if (!name) throw new Error("Usage: dotagents switch <profile> [--here]");
  const profile = findProfile(name, id);
  if (!profile) throw new Error(`There is no ${(id ? providerById(id) : providers()[0]).labels.profile} named ${name}`);
  requireFolders();
  const provider = providerFor(profile);
  const signIn = `dotagents login ${profileArg(name, provider.id)}`;
  const login = provider.login(profile.configDir);
  if (!login) throw new Error(`${name} isn't signed in on ${sideName()}: sign it in with ${signIn}`);
  if (expect && login.id !== expect) throw new Error(`${name} on ${sideName()} holds another ${provider.labels.account} account than ${name} on the other side; give the profiles of one account the same name on both sides`);

  section("Current account");
  const changed = setCurrent(provider, profile);
  report(!changed ? "ok" : state.dryRun ? "would update" : "updated", currentFile(), changed ? `now ${name}` : `${name} is already the current one`);
  if (provider.refused(profile)) checkWarn(`${name}'s login was refused by ${provider.labels.company}`, `renew it, on ${sideName()}: ${signIn}`);
  if (here || state.dryRun) return { changed: changed && !state.dryRun, otherChanged: false };

  let other: ReturnType<PeerSwitch>;
  try {
    other = peer(name, login.id, provider.id);
  } catch (err) {
    other = { ok: false, detail: (err as Error).message, changed: false };
  }
  if (!other) return { changed, otherChanged: false };
  section("Other side");
  report(other.ok ? (other.changed === false ? "ok" : "updated") : "failed", "switch", other.detail);
  return { changed, otherChanged: other.ok ? other.changed !== false : !!other.changed };
}
