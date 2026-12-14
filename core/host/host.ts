// The process that owns the agents (ADR 0009): it starts each one in a terminal (a pty), keeps a
// headless copy of its screen, and outlives the window that asked for it, so an agent keeps working
// while VS Code reloads and a view picks its screen up again afterwards. With no client connected for
// the grace period (the window was closed, not reloaded), it stops the agents and exits.
//
// Clients talk to it over a socket, in lines of JSON. The messages are the ones the sidebar's own
// host spoke (dotagents-sidebar/src/host/host.js), unchanged: a sidebar reaches this host as it
// reached that one, by the same socket.

import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const GRACE = 60 * 1000;

// The version of the messages between a client and the host. It names the socket, so a client of the
// same protocol reaches a host another one started, and the agents survive an update, as long as this
// stays the same. Bump it only for incompatible changes.
export const PROTOCOL = 1;

export type PtyProcess = {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: { exitCode: number }) => void): void;
};
export type Pty = { spawn(file: string, args: string[], options: object): PtyProcess };
export type Log = (level: "info" | "error", source: string, message: unknown) => void;

type Screen = {
  cols: number;
  rows: number;
  write(data: string, done?: () => void): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
  loadAddon(addon: unknown): void;
};
// proc is the running agent's terminal; ended, the terminal of one that exited, still killed when its
// session closes: on Windows ConPTY holds on to it until then.
type Session = { proc: PtyProcess | undefined; ended?: PtyProcess; screen: Screen; serializer: { serialize(): string }; exitCode: number | null };
type Message = { type: string; id: string; [key: string]: any };
type Channel = { send(msg: object): void; close(): void; destroy(): void };
// While snapshots are being taken, what the client would get waits in the queue of the latest one.
type Client = { channel: Channel; queues: object[][]; sent: Promise<unknown> };

const require = createRequire(import.meta.url);

// The terminals, from the package with prebuilt binaries (the spike of 2026-12-14), loaded only when a
// host starts, so no other command pays for the native module.
export function loadPty(): Pty {
  const pty = require("@lydell/node-pty");
  // The Windows binary loads on the first terminal, not with the package: load it now, so a missing
  // one fails here, before the host listens, as it does on Linux and macOS.
  if (process.platform === "win32") require("@lydell/node-pty/requireBinary.js").requireBinary("conpty.node");
  return pty;
}

// Whoever reaches the socket types into the agents, so it lives in a folder only the user can open.
export function socketDir(env = process.env) {
  const uid = process.getuid!();
  const dir = path.join(env.XDG_RUNTIME_DIR || os.tmpdir(), `dotagents-sidebar-${uid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) throw new Error(`${dir} is not private`);
  return dir;
}

// The socket a key names; the sidebar names its window's host the same way.
export function socketPath(key: string) {
  if (process.platform === "win32") return `\\\\.\\pipe\\dotagents-sidebar-${os.userInfo().username}-${key}`;
  return path.join(socketDir(), `${key}.sock`);
}

// Lines of JSON over a socket
function channel(socket: net.Socket, onMessage: (msg: Message) => void, onClose?: () => void): Channel {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      onMessage(msg);
    }
  });
  socket.on("error", () => {}); // a closed peer; "close" follows
  socket.on("close", () => onClose?.());
  return {
    send: (msg) => {
      if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\n");
    },
    close: () => socket.end(),
    destroy: () => socket.destroy(),
  };
}

export function connect(socketPath: string, onMessage: (msg: Message) => void, onClose?: () => void) {
  return new Promise<Channel>((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(channel(socket, onMessage, onClose));
    });
  });
}

async function listen(server: net.Server, socketPath: string) {
  const once = () =>
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
  try {
    await once();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    const alive = await connect(socketPath, () => {}).then(
      (c) => (c.close(), true),
      () => false,
    );
    if (alive) throw new Error(`a host is already running on ${socketPath}`);
    // Left behind by a host that crashed; anything else in its place is never deleted
    if (process.platform !== "win32" && !fs.lstatSync(socketPath).isSocket()) throw new Error(`${socketPath} exists and is not a socket`);
    fs.unlinkSync(socketPath);
    await once();
  }
}

export async function createHost({ pty, socketPath, grace = GRACE, onExit = () => {}, log = () => {} }: { pty: Pty; socketPath: string; grace?: number; onExit?: () => void; log?: Log }) {
  const { Terminal } = require("@xterm/headless");
  const { SerializeAddon } = require("@xterm/addon-serialize");
  const sessions = new Map<string, Session>();
  const clients = new Set<Client>(); // while a snapshot is taken, the client's messages wait in its queue
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  const broadcast = (msg: object) => {
    for (const client of clients) client.queues.length ? client.queues.at(-1)!.push(msg) : client.channel.send(msg);
  };

  function write(id: string, data: string) {
    sessions.get(id)!.screen.write(data);
    broadcast({ type: "output", id, data });
  }

  function stop(id: string) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    const { proc, ended } = session;
    session.proc = undefined;
    proc?.kill();
    try {
      ended?.kill();
    } catch {
      // already gone
    }
    session.screen.dispose();
  }

  function create(msg: Message) {
    stop(msg.id);
    const screen: Screen = new Terminal({ cols: msg.cols, rows: msg.rows, scrollback: msg.scrollback, allowProposedApi: true });
    const serializer = new SerializeAddon();
    screen.loadAddon(serializer);
    const session: Session = { proc: undefined, screen, serializer, exitCode: null };
    sessions.set(msg.id, session);
    let proc: PtyProcess;
    try {
      proc = pty.spawn(msg.file, msg.args, { name: "xterm-256color", cols: msg.cols, rows: msg.rows, cwd: msg.cwd, env: msg.env });
    } catch (err) {
      const e = err as Error;
      log("error", "spawn", `${msg.file} ${(msg.args || []).join(" ")} in ${msg.cwd}: ${e.stack || e.message}`);
      write(msg.id, `\r\n${e.message.replace(/\n/g, "\r\n")}\r\n`);
      session.exitCode = -1;
      broadcast({ type: "exit", id: msg.id, exitCode: -1 });
      return;
    }
    session.proc = proc;
    proc.onData((data) => {
      if (session.proc === proc) write(msg.id, data);
    });
    proc.onExit(({ exitCode }) => {
      if (session.proc !== proc) return;
      session.proc = undefined;
      // Windows only: elsewhere the pid may already belong to another process
      if (process.platform === "win32") session.ended = proc;
      session.exitCode = exitCode;
      broadcast({ type: "exit", id: msg.id, exitCode });
    });
  }

  // Every screen as it is now. The client's other messages wait, so output that arrives meanwhile
  // reaches it after the snapshot, once. Snapshots asked for together are sent in order; what arrived
  // between two of them is in the later one, so only the latest one's queue is sent after it.
  function snapshot(client: Client) {
    const queue: object[] = [];
    client.queues.push(queue);
    const taken = [...sessions].map(
      ([id, s]) =>
        new Promise<[string, object]>((resolve) =>
          s.screen.write("", () => resolve([id, { screen: s.serializer.serialize(), cols: s.screen.cols, rows: s.screen.rows, running: !!s.proc, exitCode: s.exitCode }])),
        ),
    );
    const all = Promise.all(taken);
    client.sent = client.sent.then(() => all).then((list) => {
      client.channel.send({ type: "snapshot", sessions: Object.fromEntries(list) });
      client.queues.shift();
      if (!client.queues.length) for (const msg of queue) client.channel.send(msg);
    });
  }

  function handle(client: Client, msg: Message) {
    const session = sessions.get(msg.id);
    switch (msg.type) {
      case "create":
        create(msg);
        break;
      case "input":
        session?.proc?.write(msg.data);
        break;
      case "resize":
        if (!session) break;
        session.screen.resize(msg.cols, msg.rows);
        session.proc?.resize(msg.cols, msg.rows);
        break;
      case "note": // a line from the client, kept on the screen like the agent's output
        if (session) write(msg.id, msg.data);
        break;
      case "kill": {
        // stop detaches the screen at once; the client waits for the process to really end.
        const stopped = () => client.channel.send({ type: "stopped", id: msg.id });
        if (session?.proc) session.proc.onExit(stopped);
        else stopped();
        stop(msg.id);
        break;
      }
      case "snapshot":
        snapshot(client);
        break;
    }
  }

  const server = net.createServer((socket) => {
    clearTimeout(timer);
    const client: Client = { channel: undefined!, queues: [], sent: Promise.resolve() };
    client.channel = channel(
      socket,
      (msg) => handle(client, msg),
      () => {
        clients.delete(client);
        if (!clients.size && !closed) timer = setTimeout(close, grace);
      },
    );
    clients.add(client);
  });

  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    for (const id of [...sessions.keys()]) stop(id);
    for (const client of clients) client.channel.destroy();
    await new Promise((resolve) => server.close(resolve));
    if (process.platform !== "win32") fs.rmSync(socketPath, { force: true });
    onExit();
  }

  await listen(server, socketPath);
  timer = setTimeout(close, grace); // started, but nobody came
  return { socketPath, close };
}
