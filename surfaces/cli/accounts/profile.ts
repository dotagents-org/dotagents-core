// `profile add`, `profile list` and `profile remove`: the Claude and ChatGPT profiles of this machine.

import { verifyGlobal } from "../../../core/machine/global.ts";
import { configDirs, dropProfile, setUpProfile, signInHint, verifyLogins, verifyProfiles } from "../../../core/accounts/profiles.ts";
import { currentProfile, listedProfiles, providerById, providerFor, providers, verifyProviderConfigs } from "../../../core/accounts/providers.ts";
import { findProfile } from "../../../core/machine/machine-state.ts";
import { fancy, finish, header, line, paint, tone } from "../../../core/output/output.ts";
import { plural, type Command } from "../shared.ts";

const { bold, muted } = tone;

export const profileAdd: Command = {
  name: "profile add",
  usage: "<name> [--default] [--provider chatgpt]",
  summary: "add a profile, one Claude account, or one ChatGPT account with --provider chatgpt",
  more: ["--default: the one the normal Desktop app opens (Claude Desktop, or the ChatGPT app), one per provider;", "--color #RRGGBB: its color in the listings;", "--provider chatgpt: a ChatGPT account for Codex"],
  group: "Profiles",
  run({ repo, args, positional }) {
    const name = positional[0];
    if (!name) throw new Error("Usage: dotagents profile add <name> [--default] [--color #RRGGBB] [--provider chatgpt]");
    header("profile add", name);
    setUpProfile(repo, { name, isDefault: args.default, color: args.color, provider: args.provider });
    const profile = findProfile(name, providerById(args.provider ?? "claude").id);
    const provider = profile && providerFor(profile);
    finish(profile && provider && !provider.account(profile) ? signInHint(profile).replace(/^s/, "S") : "");
  },
};

export const profileList: Command = {
  name: "profile list",
  usage: "",
  summary: "list the profiles and check them",
  group: "Profiles",
  run({ repo }) {
    const profiles = listedProfiles();
    if (!profiles.length) {
      const hint = "No profiles yet. Add one per Claude account, the first with: dotagents profile add <name> --default, and one per ChatGPT account with: dotagents profile add <name> --provider chatgpt";
      return console.log(fancy ? muted(hint) : hint);
    }
    header("profile list", `${plural(profiles.length, "profile")}`);
    const width = Math.max(...profiles.map((a) => a.name.length)) + 2;
    const current = new Map(providers().map((p) => [p, currentProfile(p)?.name]));
    // With both providers in the list, one heading per group, as in usage.
    const grouped = new Set(profiles.map((a) => providerFor(a))).size > 1;
    let group: string | null = null;
    for (const a of profiles) {
      const who = providerFor(a).account(a);
      const email = who ? who.shown : "not signed in";
      const inUse = current.get(providerFor(a)) === a.name ? "current" : "";
      const plan = who ? providerFor(a).labels.plan(who.plan, who.seat) : null;
      if (!fancy) {
        // With both providers, the provider after the name, as switch says it: two profiles may share the name
        const kind = grouped ? providerFor(a).labels.account.padEnd(Math.max(...providers().map((p) => p.labels.account.length)) + 2) : "";
        console.log(`${a.name.padEnd(width)}${kind}${a.default ? "default  " : "         "}${email}${plan ? `  ${plan}` : ""}${inUse ? `  ${inUse}` : ""}`);
        continue;
      }
      if (grouped && group !== providerFor(a).labels.account) {
        group = providerFor(a).labels.account;
        line();
        line(muted(group));
      }
      line();
      line(`${bold(paint(a.color)(a.name.padEnd(width)))}${a.default ? muted("[default]  ") : "           "}${who ? email : muted(email)}${plan ? `  ${muted(plan)}` : ""}${inUse ? `  ${tone.ok(inUse)}` : ""}`);
    }
    verifyProfiles();
    verifyGlobal(repo, configDirs());
    verifyProviderConfigs(repo);
    verifyLogins();
    finish();
  },
};

export const profileRemove: Command = {
  name: "profile remove",
  usage: "<name> [--provider claude|chatgpt]",
  summary: "forget a profile; its folder and login are kept",
  more: ["--provider: which provider's profile, when a Claude and a ChatGPT profile share the name"],
  group: "Profiles",
  run({ args, positional }) {
    const name = positional[0];
    if (!name) throw new Error("Usage: dotagents profile remove <name> [--provider claude|chatgpt]");
    header("profile remove", name);
    dropProfile(name, { provider: args.provider ? providerById(args.provider).id : undefined });
    finish();
  },
};
