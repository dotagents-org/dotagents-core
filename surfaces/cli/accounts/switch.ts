// `switch`: which account of each provider new sessions open in, and choosing another (ADR 0010).

import { activeProfiles, currentProfile, providerById, providerFor, providers } from "../../../core/accounts/providers.ts";
import { switchProfile } from "../../../core/accounts/switch.ts";
import { type Profile, findProfile } from "../../../core/machine/machine-state.ts";
import { brand, fancy, finish, header, line, paint, tone } from "../../../core/output/output.ts";
import type { Command } from "../shared.ts";

export const switchCommand: Command = {
  name: "switch",
  usage: "[<profile>] [--here] [--provider claude|chatgpt]",
  summary: "choose the account new sessions open in, on both sides",
  more: ["no profile: show the current ones;", "--here: only this side;", "--provider: which provider's profile, when a Claude and a ChatGPT profile share the name;", "the sidebar's new sessions and dotagents run follow it; a plain claude or codex stays in ~/.claude or ~/.codex"],
  group: "Profiles",
  run({ args, positional }) {
    const name = positional[0];
    if (!name) return list();
    header("switch", name);
    const provider = args.provider ? providerById(args.provider).id : undefined;
    const { changed, otherChanged } = switchProfile({ name, here: args.here, expect: args.expect, provider });
    finish(changed || otherChanged ? providerFor(findProfile(name, provider)!).labels.switched : "");
  },
};

function list() {
  const current = new Map(providers().map((p) => [p, currentProfile(p)?.name]));
  const profiles = activeProfiles();
  // Which provider a profile is of is said only when some are not the first provider's.
  const mixed = profiles.some((p) => providerFor(p) !== providers()[0]);
  const of = (p: Profile) => ({ kind: mixed ? `  ${providerFor(p).labels.account}` : "", inUse: current.get(providerFor(p)) === p.name, signedIn: providerFor(p).login(p.configDir) !== null });
  if (!fancy) {
    for (const p of profiles) {
      const { kind, inUse, signedIn } = of(p);
      console.log(`${p.name}${kind}${inUse ? "  (current)" : ""}${signedIn ? "" : "  (not signed in)"}`);
    }
    return;
  }
  console.log(`${brand()}  ${tone.bold("switch")}\n`);
  for (const p of profiles) {
    const { kind, inUse, signedIn } = of(p);
    line(`${inUse ? tone.ok("●") : " "} ${tone.bold(paint(p.color)(p.name))}${tone.muted(kind)}${inUse ? tone.muted("  current") : ""}${signedIn ? "" : tone.muted("  not signed in")}`);
  }
  line();
}
