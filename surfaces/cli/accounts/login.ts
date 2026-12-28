// `login`: sign a profile in again on this side, when its login runs out (every few weeks).

import { finish, header } from "../../../core/output/output.ts";
import { state } from "../../../core/state.ts";
import { loginProfile } from "../../../core/accounts/login.ts";
import { providerById } from "../../../core/accounts/providers.ts";
import type { Command } from "../shared.ts";

export const login: Command = {
  name: "login",
  usage: "<profile> [--provider claude|chatgpt] | --all",
  summary: "sign a profile in on this side, into its own folder",
  more: ["runs claude auth login or codex login in a temporary folder, and keeps the login when it is that account's;", "--all: every Claude profile whose login runs out within a week, and every profile refused or not signed in;", "--provider: which provider's profile, when a Claude and a ChatGPT profile share the name;", "each side signs in on its own: run it on the other side too"],
  group: "Profiles",
  async run({ args, positional }) {
    header("login", args.all ? "--all" : (positional[0] ?? ""));
    await loginProfile({ name: positional[0], all: Boolean(args.all), provider: args.provider ? providerById(args.provider).id : undefined });
    finish(state.counts.updated ? "On the other side of the machine, run dotagents login there too." : "");
  },
};
