// `switch`: which account each slot holds (~/.claude for Claude, ~/.codex/auth.json for Codex), and
// changing it (ADR 0004, ADR 0007).

import { providerById, providerFor, providers, activeProfiles } from "../../../core/accounts/providers.ts";
import { findProfile, keyOf } from "../../../core/machine/machine-state.ts";
import { brand, fancy, finish, header, line, paint, tone } from "../../../core/output/output.ts";
import { switchProfile } from "../../../core/accounts/switch.ts";
import { vaultDir } from "../../../core/accounts/vault.ts";
import type { Command } from "../shared.ts";
import fs from "node:fs";

export const switchCommand: Command = {
  name: "switch",
  usage: "[<profile>] [--here] [--save <profile>] [--provider claude|chatgpt]",
  summary: "put a profile's login in its slot, on both sides",
  more: ["no profile: show which one is there;", "--here: only this side;", "--save <profile>: keep the login now there as that profile's;", "--provider: which provider's profile, when a Claude and a ChatGPT profile share the name"],
  group: "Profiles",
  async run({ args, positional }) {
    const name = positional[0];
    if (!name && !args.save) {
      const inSlot = new Map(providers().map((p) => [p, p.slotProfile()?.name]));
      const here = (p: (typeof profiles)[number]) => inSlot.get(providerFor(p)) === p.name;
      const profiles = activeProfiles();
      // Which provider a profile is of is said only when some are not the first provider's.
      const mixed = profiles.some((p) => providerFor(p) !== providers()[0]);
      const kind = (p: (typeof profiles)[number]) => (mixed ? `  ${providerFor(p).labels.account}` : "");
      if (!fancy) {
        for (const p of profiles) console.log(`${p.name}${kind(p)}${here(p) ? "  (in the slot)" : ""}${fs.existsSync(vaultDir(keyOf(p))) ? "" : "  (no saved login)"}`);
        return;
      }
      console.log(`${brand()}  ${tone.bold("switch")}\n`);
      for (const p of profiles) {
        const inIt = here(p);
        const saved = fs.existsSync(vaultDir(keyOf(p)));
        line(`${inIt ? tone.ok("●") : " "} ${tone.bold(paint(p.color)(p.name))}${tone.muted(kind(p))}${inIt ? tone.muted("  in the slot") : ""}${saved ? "" : tone.muted("  no saved login yet")}`);
      }
      for (const provider of providers()) {
        if (provider.unknownSlotHint && !provider.slotProfile() && profiles.some((p) => providerFor(p) === provider)) line(tone.warn(`\n${provider.unknownSlotHint}`));
      }
      return line();
    }
    header("switch", name ?? `--save ${args.save}`);
    const provider = args.provider ? providerById(args.provider).id : undefined;
    const { slotChanged, otherChanged } = await switchProfile({ name, save: args.save, here: args.here, expect: args.expect, provider });
    const profile = name ? findProfile(name, provider) : undefined;
    const done = (profile ? providerFor(profile) : providers()[0]).switched;
    // What to do next only when a slot changed: a login saved to the vault or a daemon restarted is no switch
    finish(name && (slotChanged || otherChanged) ? done : "");
  },
};
