// `host`: the process that owns the agents' terminals (core/host/host.ts), on the socket a client
// names. The sidebar starts it, detached, when its window's host isn't running; it stops on its own a
// minute after the last client leaves.

import { UsageError } from "../../../core/common.ts";
import { createHost, loadPty, type Pty } from "../../../core/host/host.ts";
import { log } from "../../../core/machine/log.ts";
import { state } from "../../../core/state.ts";
import type { Command } from "../shared.ts";

export const host: Command = {
  name: "host",
  usage: "<socket>",
  summary: "run the agents' terminals on a socket, for the dotagents sidebar",
  more: ["the sidebar starts it; the agents outlive a window reload;", "stops the agents a minute after the last client leaves;", "what it does goes to host.log"],
  group: "Machine",
  async run({ positional }) {
    const socket = positional[0];
    if (!socket) throw new UsageError("host takes the socket to listen on");
    if (state.dryRun) {
      console.log(`Would run the agents' host on ${socket}.`);
      return;
    }
    // It runs on its own, its output thrown away: what it does and how it ends go to host.log.
    const write = (level: "info" | "error", source: string, message: unknown) => log("host", level, source, message instanceof Error ? message : String(message));
    write("info", "host", `started by dotagents, pid ${process.pid}, node ${process.version} (${process.execPath}), socket ${socket}`);
    process.on("exit", (code) => write("info", "host", `stopped, pid ${process.pid}, exit ${code}`));
    process.on("uncaughtException", (err) => {
      write("error", "host", err);
      process.exit(1);
    });
    let pty: Pty;
    try {
      pty = loadPty();
    } catch (err) {
      // No terminals on this platform: every session says why instead of the host failing to start.
      write("error", "node-pty", err);
      pty = {
        spawn() {
          throw new Error(`dotagents can't open terminals here (${process.platform}-${process.arch}): ${(err as Error).message}`);
        },
      };
    }
    await createHost({ pty, socketPath: socket, onExit: () => process.exit(0), log: write });
  },
};
