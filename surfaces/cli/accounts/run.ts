// `run`: opens a profile's agent in this terminal, in its account, whatever the current one is.

import { spawn } from "node:child_process";
import { requireFolders, withEnv } from "../../../core/accounts/folders.ts";
import { providerById, providerFor } from "../../../core/accounts/providers.ts";
import { UsageError } from "../../../core/common.ts";
import { findProfile } from "../../../core/machine/machine-state.ts";
import { state } from "../../../core/state.ts";
import type { Command } from "../shared.ts";

export const run: Command = {
  name: "run",
  usage: "<profile> [--provider claude|chatgpt] [-- <arguments>]",
  summary: "open Claude Code or Codex in a profile's account, in this terminal",
  more: ["what comes after -- goes to it: dotagents run work -- --resume;", "--provider: which provider's profile, when a Claude and a ChatGPT profile share the name"],
  group: "Profiles",
  async run({ args, positional: [name, ...rest] }) {
    if (!name) throw new UsageError("Usage: dotagents run <profile> [-- <arguments>]");
    const profile = findProfile(name, args.provider ? providerById(args.provider).id : undefined);
    if (!profile) throw new Error(`There is no profile named ${name}`);
    requireFolders();
    const provider = providerFor(profile);
    const { command } = provider.cli;
    if (state.dryRun) return console.log(`Would run ${[command, ...rest].join(" ")} in ${profile.configDir}`);
    const env = withEnv(process.env, provider.env(profile.configDir));
    // On Windows the command may be a .cmd, which only a shell runs: each argument quoted for it
    const child = process.platform === "win32" ? spawn([command, ...rest.map((a) => `"${a.replace(/"/g, '""')}"`)].join(" "), { stdio: "inherit", env, shell: true }) : spawn(command, rest, { stdio: "inherit", env });
    // Ctrl+C is the agent's: this process only waits for it
    const ignore = () => {};
    process.on("SIGINT", ignore);
    try {
      process.exitCode = await new Promise<number>((resolve, reject) => {
        child.on("error", (err: NodeJS.ErrnoException) => reject(err.code === "ENOENT" ? new Error(`${command} isn't on the PATH; ${provider.cli.install}`) : err));
        child.on("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
      });
    } finally {
      process.off("SIGINT", ignore);
    }
  },
};
