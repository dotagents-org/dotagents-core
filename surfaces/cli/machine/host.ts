// `host`: the process that owns the agents' terminals (core/host/host.ts), one per side of the machine.
// The sidebar starts it, detached, when none answers; it leaves its socket in <state>/host.json and
// stops on its own once no session runs and no client is connected.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HostRunning, PROTOCOL, createHost, forgetEndpoint, hostSocket, loadPty, writeEndpoint, type Pty } from "../../../core/host/host.ts";
import { log } from "../../../core/machine/log.ts";
import { stateDir } from "../../../core/machine/machine-state.ts";
import { state } from "../../../core/state.ts";
import type { Command } from "../shared.ts";

const version = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "package.json"), "utf8")).version;

export const host: Command = {
  name: "host",
  usage: "",
  summary: "run the agents' terminals for the dotagents sidebar, one host per side",
  more: ["the sidebar starts it; the agents outlive a window reload;", "with its window closed, an agent stops after an hour idle, and the host when none is left;", "its socket is in host.json; what it does goes to host.log"],
  group: "Machine",
  async run() {
    const socket = hostSocket();
    if (state.dryRun) {
      console.log(`Would run the agents' host on ${socket}.`);
      return;
    }
    // It runs on its own, its output thrown away: what it does and how it ends go to host.log.
    const write = (level: "info" | "error", source: string, message: unknown) => log("host", level, source, message instanceof Error ? message : String(message));
    let pty: Pty;
    try {
      pty = loadPty();
    } catch (err) {
      // No terminals on this platform: the host ends before it listens, and the sidebar says why.
      write("error", "node-pty", `can't open terminals here (${process.platform}-${process.arch}): ${(err as Error).message}`);
      console.error(`dotagents: can't open terminals here (${process.platform}-${process.arch}); see dotagents logs`);
      process.exitCode = 1;
      return;
    }
    const dir = stateDir();
    try {
      await createHost({ pty, socketPath: socket, version, closing: () => forgetEndpoint(dir), onExit: () => process.exit(0), log: write });
    } catch (err) {
      if (!(err instanceof HostRunning)) throw err;
      console.log(`The agents' host is already running on ${socket}.`); // one per side
      return;
    }
    writeEndpoint(dir, { socket, pid: process.pid, protocol: PROTOCOL, version });
    write("info", "host", `started, pid ${process.pid}, dotagents ${version}, node ${process.version} (${process.execPath}), socket ${socket}`);
    process.on("exit", (code) => {
      forgetEndpoint(dir);
      write("info", "host", `stopped, pid ${process.pid}, exit ${code}`);
    });
    process.on("uncaughtException", (err) => {
      write("error", "host", err);
      process.exit(1);
    });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(0));
  },
};
