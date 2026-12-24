import { applyPeer } from "../../../core/machine/peer.ts";
import { installProfiles } from "../../../core/accounts/profiles.ts";
import { finish, header } from "../../../core/output/output.ts";
import type { Command } from "../shared.ts";

export const install: Command = {
  name: "install",
  usage: "",
  summary: "apply the global configuration to this machine",
  more: ["to ~/.claude and ~/.codex, and to each profile's folder"],
  group: "Machine",
  async run({ repo }) {
    header("install");
    await installProfiles(repo);
    applyPeer();
    finish();
  },
};
