// The process that owns the agents (ADR 0009): it starts each one in a terminal (a pty), keeps a
// headless copy of its screen, and outlives the window that asked for it, so an agent keeps working
// while VS Code reloads and a view picks its screen up again afterwards. One runs per side of the
// machine, for every window: each client names its owner (a window, or a workspace) in its greeting,
// and sees only that owner's sessions. An owner with no client for the grace period (its window was
// closed, not reloaded) keeps the agents that work, or wait for an answer, and those idle for less than
// an hour; the rest stop. With no session and no client left, the host exits.
// A session may be a child, one an agent opened with `dotagents agent`: the windows are told of it, and
// its parent stays while it does.
//
// Clients talk to it over a socket, in lines of JSON; docs/host-protocol.md is the contract.

import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { type ScreenBuffer, promptEmpty, promptHolds } from "./prompt.ts";

export const GRACE = 60 * 1000;
export const IDLE = 60 * 60 * 1000; // how long an idle agent is kept once its owner has no client

// Claude Code and Codex say what they are doing in OSC 7501 (the Program Status Protocol). Claude Code
// does so only when the terminal answers its probe, "?", with what it understands.
const STATUS = 7501;
const STATUS_ANSWER = `\x1b]${STATUS};?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\`;
const BUSY = ["working", "blocked"];
const LOCK_WAIT = 10 * 1000; // how long a host may take to start, and so how old a start left behind is

// A terminal's size, as a client sends it: whole columns and rows, within what a screen can be
const size = (cols: unknown, rows: unknown) => [cols, rows].every((n) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 4096);

// The version of the messages. A client says which one it speaks in its greeting, and the host
// refuses one it doesn't, instead of misreading it. Raise it only for a change an older client or host
// would misread.
export const PROTOCOL = 2;

// What this host can do beyond the protocol's messages, so a client can ask before relying on it.
export const CAPABILITIES = ["owners", "snapshot-scrollback", "children", "rename"];

// What the host says of a session an agent opened (dotagents agent): the session that asked for it, what
// runs there and in which folder, how its task is going and, once known, the agent's own id for the conversation.
export type Child = { parent: string; agent: string; state: "working" | "done" | "error"; cwd?: string; conversation?: string };

// How a rename went: the agent took the command; its prompt wasn't empty, so nothing was typed; the command
// was typed but never showed whole, and may still be there; the agent ended; no session is in that conversation.
export type RenameResult = "renamed" | "busy" | "unsent" | "ended" | "missing";
const TYPED_MS = 2000; // for the prompt to show the command

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256;
const asChild = (v: any): Child | undefined => {
  if (!v || !isText(v.parent) || !isText(v.agent) || !["working", "done", "error"].includes(v.state)) return undefined;
  return { parent: v.parent, agent: v.agent, state: v.state, ...(typeof v.cwd === "string" && v.cwd.length <= 4096 ? { cwd: v.cwd } : {}), ...(isText(v.conversation) ? { conversation: v.conversation } : {}) };
};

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
  buffer: { active: ScreenBuffer };
  modes: { bracketedPasteMode: boolean };
  parser: { registerOscHandler(ident: number, handler: (data: string) => boolean): unknown };
};
// proc is the running agent's terminal; ended, the terminal of one that exited, still killed when its
// session closes: on Windows ConPTY holds on to it until then. state is what the agent last said it is
// doing, and since when; undefined when it never did (a shell). told is the file where the agent's hook says
// which conversation it is in (DOTAGENTS_SESSION_FILE, from the sidebar).
type Session = { owner: string; id: string; child?: Child; proc: PtyProcess | undefined; ended?: PtyProcess; screen: Screen; serializer: { serialize(options?: { scrollback?: number }): string }; exitCode: number | null; told?: string; renaming?: boolean; state?: { name: string; since: number } };
export type Message = { type: string; [key: string]: any };
export type Channel = { send(msg: object): void; close(): void; destroy(): void };
// owner is set by the greeting; until then the client can do nothing else. While snapshots are being
// taken, what the client would get waits in the queue of the latest one. One that only watches (a turn
// of dotagents agent) doesn't keep its owner's sessions running, as a window does.
type Client = { channel: Channel; owner: string | undefined; watch: boolean; queues: object[][]; sent: Promise<unknown> };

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

// Whoever reaches the socket types into the agents, so it lives in a folder only the user can open:
// made so, or checked, when the host listens.
export const socketDir = (env = process.env) => path.join(env.XDG_RUNTIME_DIR || os.tmpdir(), `dotagents-${process.getuid!()}`);

export function makePrivate(dir: string) {
  const uid = process.getuid!();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) throw new Error(`${dir} is not private`);
}

// This side's host socket: a named pipe on Windows, else a socket in the private folder.
export function hostSocket(env = process.env) {
  if (process.platform === "win32") return `\\\\.\\pipe\\dotagents-${os.userInfo().username}-host`;
  return path.join(socketDir(env), "host.sock");
}

// Where clients find the running host: <state>/host.json, with its socket, pid, protocol and version.
export type Endpoint = { socket: string; pid: number; protocol: number; version: string };
export const endpointFile = (state: string) => path.join(state, "host.json");

export function writeEndpoint(state: string, endpoint: Endpoint) {
  fs.mkdirSync(state, { recursive: true });
  const file = endpointFile(state);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(endpoint, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temp, file);
}

// Taken away only by the host that wrote it, so a host that gave way never removes a live one's file.
export function forgetEndpoint(state: string, pid = process.pid) {
  try {
    const file = endpointFile(state);
    if (JSON.parse(fs.readFileSync(file, "utf8")).pid === pid) fs.rmSync(file, { force: true });
  } catch {
    // none, or unreadable: nothing of ours
  }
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
      if (msg && typeof msg === "object" && typeof msg.type === "string") onMessage(msg);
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

export class HostRunning extends Error {}

// Two hosts starting at once would each clear what they took for a dead host's socket, the other's
// among them: on Unix one starts at a time, holding a folder next to the socket while it looks, clears
// and listens. One left by a host that crashed right there is old: it is renamed away, which only one
// host can do, before it is removed. Named pipes are exclusive by themselves.
async function starting<T>(socketPath: string, run: () => Promise<T>) {
  if (process.platform === "win32") return run();
  const lock = `${socketPath}.lock`;
  let ours: number;
  for (const deadline = Date.now() + LOCK_WAIT; ; ) {
    try {
      fs.mkdirSync(lock);
      ours = fs.statSync(lock).ino;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const stat = fs.statSync(lock, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > LOCK_WAIT) {
        const old = `${lock}.${process.pid}`;
        try {
          fs.renameSync(lock, old);
          fs.rmSync(old, { recursive: true, force: true });
        } catch {
          // another host took it over first
        }
      } else if (Date.now() > deadline) throw new Error(`another host is still starting on ${socketPath}`);
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    return await run();
  } finally {
    if (fs.statSync(lock, { throwIfNoEntry: false })?.ino === ours) fs.rmSync(lock, { recursive: true, force: true });
  }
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
    if (alive) throw new HostRunning(`a host is already running on ${socketPath}`);
    // Left behind by a host that crashed; anything else in its place is never deleted
    if (process.platform !== "win32" && !fs.lstatSync(socketPath).isSocket()) throw new Error(`${socketPath} exists and is not a socket`);
    fs.unlinkSync(socketPath);
    await once();
  }
}

// `closing` runs while the host still answers, so no other one can start and be undone by it (host.json)
export async function createHost({ pty, socketPath, version = "0.0.0", grace = GRACE, idleLimit = IDLE, closing = () => {}, onExit = () => {}, log = () => {} }: { pty: Pty; socketPath: string; version?: string; grace?: number; idleLimit?: number; closing?: () => void; onExit?: () => void; log?: Log }) {
  const { Terminal } = require("@xterm/headless");
  const { SerializeAddon } = require("@xterm/addon-serialize");
  const sessions = new Map<string, Session>(); // by owner and id
  const clients = new Set<Client>();
  const timers = new Map<string, NodeJS.Timeout>(); // an owner whose clients all left, until its grace ends
  let exitTimer: NodeJS.Timeout | undefined;
  let closed = false;

  const key = (owner: string, id: string) => JSON.stringify([owner, id]);
  const ownersClients = (owner: string) => [...clients].filter((c) => c.owner === owner);

  const deliver = (client: Client, msg: object) => (client.queues.length ? client.queues.at(-1)!.push(msg) : client.channel.send(msg));
  const broadcast = (owner: string, msg: object, except?: Client) => {
    for (const client of ownersClients(owner)) if (client !== except) deliver(client, msg);
  };

  // Terminal callbacks also run outside the socket message handler, including during idle cleanup.
  function attempt(source: string, action: () => void) {
    try {
      action();
    } catch (err) {
      log("error", source, err);
    }
  }

  function write(session: Session, data: string) {
    session.screen.write(data);
    broadcast(session.owner, { type: "output", id: session.id, data });
  }

  function stop(owner: string, id: string) {
    const session = sessions.get(key(owner, id));
    if (!session) return;
    sessions.delete(key(owner, id));
    const { proc, ended } = session;
    session.proc = undefined;
    if (proc) attempt("kill", () => proc.kill());
    try {
      ended?.kill();
    } catch {
      // already gone
    }
    attempt("dispose", () => session.screen.dispose());
  }

  // Ends a session for good. A child's end is told to the windows that show it and the turn that waits
  function closeSession(owner: string, id: string, by?: Client) {
    const child = sessions.get(key(owner, id))?.child;
    stop(owner, id);
    if (child) broadcast(owner, { type: "closed", id }, by);
  }

  function create(client: Client, owner: string, msg: Message) {
    if (!size(msg.cols, msg.rows)) return;
    const child = asChild(msg.child);
    // A child started again without being one is the person's from now on: its turn stops waiting
    if (!child && sessions.get(key(owner, msg.id))?.child) broadcast(owner, { type: "child", id: msg.id, child: null }, client);
    stop(owner, msg.id);
    const screen: Screen = new Terminal({ cols: msg.cols, rows: msg.rows, scrollback: msg.scrollback, allowProposedApi: true });
    const serializer = new SerializeAddon();
    screen.loadAddon(serializer);
    const session: Session = { owner, id: msg.id, child, proc: undefined, screen, serializer, exitCode: null, told: msg.env?.DOTAGENTS_SESSION_FILE };
    sessions.set(key(owner, msg.id), session);
    if (child) broadcast(owner, { type: "child", id: msg.id, child, opened: true }); // before its first output
    screen.parser.registerOscHandler(STATUS, (data) => {
      if (data === "?") attempt("status", () => session.proc?.write(STATUS_ANSWER));
      // With an id it is about one background task; the agent's own state, with none, counts them all
      const name = /(?:^|:)id=/.test(data) ? undefined : /(?:^|:)state=(\w+)/.exec(data)?.[1];
      if (name && name !== session.state?.name) session.state = { name, since: Date.now() };
      return true;
    });
    let proc: PtyProcess;
    try {
      proc = pty.spawn(msg.file, msg.args, { name: "xterm-256color", cols: msg.cols, rows: msg.rows, cwd: msg.cwd, env: msg.env });
    } catch (err) {
      const e = err as Error;
      log("error", "spawn", `${msg.file} ${(msg.args || []).join(" ")} in ${msg.cwd}: ${e.stack || e.message}`);
      write(session, `\r\n${e.message.replace(/\n/g, "\r\n")}\r\n`);
      session.exitCode = -1;
      broadcast(owner, { type: "exit", id: msg.id, exitCode: -1 });
      return;
    }
    session.proc = proc;
    proc.onData((data) => {
      if (session.proc === proc) attempt("output", () => write(session, data));
    });
    proc.onExit(({ exitCode }) => {
      if (session.proc !== proc) return;
      session.proc = undefined;
      // Windows only: elsewhere the pid may already belong to another process
      if (process.platform === "win32") session.ended = proc;
      session.exitCode = exitCode;
      attempt("exit", () => broadcast(owner, { type: "exit", id: msg.id, exitCode }));
    });
  }

  // The conversation the session's agent is in, as its hook told last, or as known of a child
  function conversationOf(session: Session): string | undefined {
    try {
      if (session.told) return JSON.parse(fs.readFileSync(session.told, "utf8")).session_id;
    } catch {
      // it told nothing yet
    }
    return session.child?.conversation;
  }

  // Names a conversation in the agent itself, with the /rename both have, also in the middle of a turn. The
  // command is pasted, which a question that opens meanwhile ignores, and Enter goes only once the prompt
  // shows it whole.
  async function rename(owner: string, conversation: string, name: string): Promise<RenameResult> {
    const own = [...sessions.values()].filter((s) => s.owner === owner && conversationOf(s) === conversation);
    const session = own.find((s) => s.proc) ?? own[0];
    if (!session) return "missing";
    const { proc, screen } = session;
    if (!proc) return "ended";
    if (session.renaming) return "busy";
    session.renaming = true;
    try {
      await new Promise<void>((resolve) => screen.write("", resolve)); // what was printed, drawn
      if (session.proc !== proc) return "ended";
      if (!screen.modes.bracketedPasteMode || !promptEmpty(screen.buffer.active)) return "busy";
      const command = `/rename ${name}`;
      proc.write(`\x1b[200~${command}\x1b[201~`);
      for (const deadline = Date.now() + TYPED_MS; Date.now() < deadline; ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (session.proc !== proc) return "ended";
        if (!promptHolds(screen.buffer.active, command)) continue;
        proc.write("\r");
        return "renamed";
      }
      return "unsent";
    } finally {
      session.renaming = false;
    }
  }

  // The owner's screens as they are now, each with at most `scrollback` lines above it when asked. The
  // client's other messages wait, so output that arrives meanwhile reaches it after the snapshot, once.
  // Snapshots asked for together are sent in order; what arrived between two of them is in the later
  // one, so only the latest one's queue is sent after it.
  function snapshot(client: Client, scrollback: unknown) {
    const queue: object[] = [];
    client.queues.push(queue);
    const limit = typeof scrollback === "number" && Number.isInteger(scrollback) && scrollback >= 0 ? { scrollback } : undefined;
    const taken = [...sessions.values()]
      .filter((s) => s.owner === client.owner)
      .map(
        (s) =>
          new Promise<[string, object]>((resolve, reject) =>
            s.screen.write("", () => {
              try {
                resolve([s.id, { screen: s.serializer.serialize(limit), cols: s.screen.cols, rows: s.screen.rows, running: !!s.proc, exitCode: s.exitCode, ...(s.child ? { child: s.child } : {}) }]);
              } catch (err) {
                reject(err);
              }
            }),
          ),
      );
    client.sent = Promise.all([client.sent, Promise.all(taken)]).then(([, list]) => {
      client.channel.send({ type: "snapshot", sessions: Object.fromEntries(list) });
      client.queues.shift();
      if (!client.queues.length) for (const msg of queue) client.channel.send(msg);
    }).catch((err) => {
      log("error", "snapshot", err);
      client.channel.destroy();
    });
  }

  function refuse(client: Client, reason: string) {
    client.channel.send({ type: "refused", protocol: PROTOCOL, version, reason });
    client.channel.close();
  }

  function hello(client: Client, msg: Message) {
    if (client.owner) return refuse(client, "this connection already greeted"); // its owner can't change under its sessions
    if (msg.protocol !== PROTOCOL) return refuse(client, `this host speaks protocol ${PROTOCOL}, not ${msg.protocol}`);
    if (typeof msg.owner !== "string" || !msg.owner || msg.owner.length > 256) return refuse(client, "the greeting names no owner");
    client.owner = msg.owner;
    client.watch = msg.watch === true;
    if (!client.watch) {
      clearTimeout(timers.get(msg.owner));
      timers.delete(msg.owner);
    }
    client.channel.send({ type: "hello", protocol: PROTOCOL, version, capabilities: CAPABILITIES });
  }

  function handle(client: Client, msg: Message) {
    if (msg.type === "hello") return hello(client, msg);
    const owner = client.owner;
    if (!owner) return; // nothing before the greeting
    if (msg.type === "rename") {
      const name = typeof msg.name === "string" ? msg.name.replace(/[\s\p{Cc}]+/gu, " ").trim() : ""; // one line, and nothing that ends the paste
      if (!isText(msg.conversation) || !isText(name)) return;
      rename(owner, msg.conversation, name)
        .then((result) => deliver(client, { type: "renamed", conversation: msg.conversation, name, result }))
        .catch((err) => log("error", "rename", err));
      return;
    }
    if (typeof msg.id !== "string" && msg.type !== "snapshot") return;
    const session = sessions.get(key(owner, msg.id));
    switch (msg.type) {
      case "create":
        create(client, owner, msg);
        break;
      case "tell": { // what is new about a child: how its task is going, its conversation
        const child = session?.child && asChild({ ...session.child, ...msg.child, parent: session.child.parent, agent: session.child.agent });
        if (!child) break;
        session.child = child;
        broadcast(owner, { type: "child", id: msg.id, child });
        break;
      }
      case "input":
        session?.proc?.write(msg.data);
        break;
      case "resize":
        if (!session || !size(msg.cols, msg.rows)) break;
        session.screen.resize(msg.cols, msg.rows);
        session.proc?.resize(msg.cols, msg.rows);
        break;
      case "note": // a line from the client, kept on the screen like the agent's output
        if (session) write(session, msg.data);
        break;
      case "kill": {
        // stop detaches the screen at once; the client waits for the process to really end.
        const stopped = () => client.channel.send({ type: "stopped", id: msg.id });
        if (session?.proc) session.proc.onExit(stopped);
        else stopped();
        closeSession(owner, msg.id, client);
        // Closing a session closes the ones it opened
        for (const s of [...sessions.values()]) if (s.owner === owner && s.child?.parent === msg.id) closeSession(owner, s.id);
        break;
      }
      case "snapshot":
        snapshot(client, msg.scrollback);
        break;
    }
  }

  // Whether an agent goes on with no client: while it works or waits for an answer, and for the idle
  // limit after that, counted from when its owner left if that came later. One that never said what it
  // is doing, or that ended, doesn't.
  function keeps(session: Session, leftAt: number) {
    if (!session.proc || !session.state) return false;
    return BUSY.includes(session.state.name) || Date.now() - Math.max(session.state.since, leftAt) < idleLimit;
  }

  // An owner with no window left is looked at once every grace period, until one comes back or none
  // of its agents is left; the host itself ends once nothing runs and nobody is connected.
  function left({ owner, watch }: Client) {
    if (closed) return;
    if (owner && !watch && !ownersClients(owner).some((c) => !c.watch)) {
      const leftAt = Date.now();
      const look = () => {
        const own = [...sessions.values()].filter((s) => s.owner === owner);
        const kept = own.filter((s) => keeps(s, leftAt));
        for (const s of kept) kept.push(...own.filter((p) => p.id === s.child?.parent && !kept.includes(p))); // and its parent's, in turn
        for (const s of own) if (!kept.includes(s)) closeSession(owner, s.id);
        if (kept.length) timers.set(owner, setTimeout(look, grace));
        else timers.delete(owner);
        idle();
      };
      clearTimeout(timers.get(owner));
      timers.set(owner, setTimeout(look, grace));
    }
    idle();
  }

  function idle() {
    clearTimeout(exitTimer);
    if (!closed && !clients.size && !sessions.size) exitTimer = setTimeout(close, grace);
  }

  const server = net.createServer((socket) => {
    clearTimeout(exitTimer);
    const client: Client = { channel: undefined!, owner: undefined, watch: false, queues: [], sent: Promise.resolve() };
    client.channel = channel(
      socket,
      (msg) => {
        try {
          handle(client, msg);
        } catch (err) {
          const e = err as Error;
          log("error", "message", `${msg.type}: ${e.stack || e.message}`); // one bad message: the host goes on for the other windows
        }
      },
      () => {
        clients.delete(client);
        left(client);
      },
    );
    clients.add(client);
  });

  async function close() {
    if (closed) return;
    closed = true;
    closing();
    clearTimeout(exitTimer);
    for (const timer of timers.values()) clearTimeout(timer);
    for (const s of [...sessions.values()]) stop(s.owner, s.id);
    for (const client of clients) client.channel.destroy();
    await new Promise((resolve) => server.close(resolve)); // which takes its socket away, on Unix
    onExit();
  }

  if (process.platform !== "win32") makePrivate(path.dirname(socketPath));
  await starting(socketPath, () => listen(server, socketPath));
  idle(); // started, but nobody came
  return { socketPath, close };
}
