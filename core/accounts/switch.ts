// The switch in place (ADR 0004), the same for every provider: the common order of the steps,
// under one lock across dotagents' processes, with what differs between Claude and Codex left to
// the provider's own steps (core/accounts/providers.ts): the side's slot, a vault per profile and side,
// saving the slot's login back before writing the chosen one, the check after, and the same switch
// on the other side through an adapter. Always manual (ADR 0004). Credentials are copied whole and
// never printed.

import { spawnSync } from "node:child_process";
import { log } from "../machine/log.ts";
import { type Profile, type ProviderId, findProfile, loadMachine, profileArg, profileKey, sideName } from "../machine/machine-state.ts";
import { peerInvocation } from "../machine/peer.ts";
import { checkWarn, report, section } from "../output/output.ts";
import { type Login, type Provider, type SwitchContext, type SwitchOptions, providerById, providerFor, providers } from "./providers.ts";
import { state } from "../state.ts";
import { recordAccountChange } from "./usage-history.ts";
import { vaultDir, withLoginLock } from "./vault.ts";

// Runs the switch on the other side of the machine, with --here so it doesn't come back.
// changed: whether the other side's slot took the profile, told by its own output (the line that
// says the slot was updated), apart from ok: a switch there can fail after its slot changed (the
// Codex daemon's restart, say), and one that went through may have found it there already.
// expect: the account the profile holds here, which the other side checks its profile of that name
// holds too before it switches.
export type PeerSwitch = (name: string, expect?: string, provider?: ProviderId) => { ok: boolean; detail: string; changed?: boolean } | null;

// The report line the other side's switch prints when it wrote its slot: "updated  <slot>  (now x)"
// plain, or with an icon, colors and no parentheses when that side draws for a terminal.
export const slotChanged = (output: string) => /^\s*(?:\S\s+)?updated\s+\S.*\s\(?now /m.test(output.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r/g, ""));

export const peerSwitch: PeerSwitch = (name, expect, provider) => {
  const peer = loadMachine().peer;
  if (!peer) return null;
  // The account the profile holds here goes on the command line, so the other side can refuse its profile
  // of that name when it holds another one. An id it can't be checked by (absent, not plain) is no
  // switch by name alone: refused here, nothing run there.
  if (!expect || !/^[A-Za-z0-9_-]+$/.test(expect)) return { ok: false, detail: `${peer.name}: can't tell which account ${name} holds here, so its profile there isn't switched`, changed: false };
  // The provider too, for a name a Claude and a ChatGPT profile share there; a dotagents from before
  // that knows --provider (from profile add) and ignores it in a switch
  const check = ` --expect ${expect}${provider ? ` --provider ${provider}` : ""}`;
  const { command, args, cwd } = peerInvocation(`dotagents switch ${name} --here${check}`);
  const run = spawnSync(command, args, { encoding: "utf8", timeout: 60_000, windowsHide: true, cwd });
  const changed = slotChanged(`${run.stdout ?? ""}`);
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

// What the switch says when a provider refused a profile's login: the same words for both.
const renewHint = (name: string, provider: ProviderId) => `renew it, on ${sideName()}: dotagents login ${profileArg(name, provider)}`;

// Keeps a login in the profile's vault, or says it is already there.
export function saveToVault(provider: Provider, name: string, login: Login) {
  const dir = vaultDir(profileKey(name, provider.id));
  const known = provider.vaultLogin(name);
  // The account too: Claude keeps the seat (seatTier) there, which may change with the same tokens
  const same = known && known.text === login.text && known.id === login.id && JSON.stringify(known.account ?? null) === JSON.stringify(login.account ?? null);
  if (same) return report("ok", dir, `${name}'s login`);
  if (state.dryRun) return report("would update", dir, `${name}'s login`);
  provider.writeVault(name, login);
  report(known ? "updated" : "created", dir, `${name}'s login`);
}

// An error from a step after the slot was written says so, so the caller can tell the slot changed
// without reading the report lines.
export type SlotWrittenError = Error & { slotChanged?: true };
const markSlotChanged = (err: unknown) => {
  if (err instanceof Error) (err as SlotWrittenError).slotChanged = true;
  return err;
};

// Puts a profile's login in the slot and says so: the provider writes and checks it, under the
// agent's own lock if it has one. Returns whether the slot was written (a dry run writes nothing).
export function putInSlot(provider: Provider, name: string, login: Login, options: SwitchOptions) {
  section("Slot");
  if (state.dryRun) {
    report("would update", provider.slotPath(), provider.slotDetail(name, login));
    return false;
  }
  provider.writeSlot(name, login, options);
  report("updated", provider.slotPath(), `now ${provider.slotDetail(name, login)}`);
  try {
    provider.afterSlotWrite?.(name, login, options);
  } catch (err) {
    throw markSlotChanged(err);
  }
  return true;
}

// expect: the account the profile must hold here (the other side's switch passes it), refused otherwise.
// provider: which provider's profile of that name, needed when two providers' profiles share it.
export type SwitchArgs = SwitchOptions & { name?: string; save?: string; here?: boolean; expect?: string; provider?: ProviderId; peer?: PeerSwitch };

// What a switch changed, for a caller that acts on it (the start API tells the sessions to restart):
// this side's slot, and the other side's, whether or not its switch then failed. A vault updated with
// a renewed login is no switch. A step that throws after the slot was written says so on the error
// (SlotWrittenError).
export type SwitchResult = { slotChanged: boolean; otherChanged: boolean };

// The profile's provider picks the slot: a switch touches only that provider's. A name no profile
// has goes to the first provider, which says there is no such profile.
export async function switchProfile({ name, save, here = false, expect, provider: id, peer = peerSwitch, ...options }: SwitchArgs): Promise<SwitchResult> {
  const wanted = name ?? save;
  const profile = wanted ? findProfile(wanted, id) : undefined;
  const provider = profile ? providerFor(profile) : id ? providerById(id) : providers()[0];
  let written = false;
  let switched: ReturnType<typeof switchHere>;
  try {
    // The lock's own release can throw after the slot was written, so what was written is kept here
    switched = await withLoginLock(() => {
      const done = switchHere(provider, name, save, options, expect);
      written = done?.slotChanged ?? false;
      return done;
    });
  } catch (err) {
    throw written ? markSlotChanged(err) : err;
  }
  const result = { slotChanged: written, otherChanged: false };
  if (!switched || here || state.dryRun) return result;
  try {
    // The same name may be another account's profile there: it checks the account
    const other = peer(switched.name, switched.account, provider.id);
    if (!other) return result;
    section("Other side");
    report(other.ok ? (other.changed === false ? "ok" : "updated") : "failed", "switch", other.detail);
    // Its slot changed before it failed: the sessions there keep the old account all the same
    if (!other.ok && other.changed) report("updated", "switch", `the other side's slot holds ${switched.name}`);
    result.otherChanged = other.ok ? other.changed !== false : !!other.changed;
    return result;
  } catch (err) {
    throw written ? markSlotChanged(err) : err;
  }
}

// The switch on this side, under the lock: the profile and login selected, or null after a --save.
export function switchHere(provider: Provider, name: string | undefined, save: string | undefined, options: SwitchOptions = {}, expect?: string): { name: string; account: string; slotChanged: boolean } | null {
  options = provider.switchOptions?.(options) ?? options;
  const find = (n: string): Profile => {
    const p = provider.profiles().find((x) => x.name === n);
    if (!p) throw new Error(`There is no ${provider.labels.profile} named ${n}`);
    return p;
  };
  const ctx: SwitchContext = { save: (n, login) => saveToVault(provider, n, login), options };

  // --save: the login now in the slot (after a sign-in) belongs to this profile.
  if (save) {
    const profile = find(save);
    const slot = provider.slot();
    if (!slot) throw new Error(provider.noSlotLogin());
    provider.checkSave?.(slot, save);
    const previous = provider.saved(profile);
    if (!state.dryRun && previous && previous.id !== slot.id) recordAccountChange(profileKey(save, provider.id));
    section("Vault");
    saveToVault(provider, save, slot);
    return null;
  }
  if (!name) throw new Error("Usage: dotagents switch <profile> [--here], or dotagents switch --save <profile>");

  const target = find(name);
  const wanted = provider.saved(target);
  if (!wanted) throw new Error(provider.noSavedLogin(name));
  if (expect && wanted.id !== expect) throw new Error(`${name} on ${sideName()} holds another ${provider.labels.account} account than ${name} on the other side; give the profiles of one account the same name on both sides`);
  const slot = provider.slot();
  let written = false;
  // Already there: nothing to write.
  if (slot && provider.beforeLeave(slot, wanted, name, ctx)) {
    section("Slot");
    report("ok", provider.slotPath(), `${name} is already in the slot`);
    provider.afterAlready?.(name, slot);
  } else {
    provider.beforePut?.(name, wanted, ctx);
    written = putInSlot(provider, name, wanted, options);
  }
  try {
    if (provider.refused(target)) checkWarn(`${name}'s login was refused by ${provider.labels.company}`, renewHint(name, provider.id));
  } catch (err) {
    throw written ? markSlotChanged(err) : err;
  }
  return { name, account: wanted.id, slotChanged: written };
}
