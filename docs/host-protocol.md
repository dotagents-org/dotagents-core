# The host protocol

What a client (the dotagents sidebar, or anything else) says to `dotagents host`, the process that runs the agents' terminals ([commands](commands.md#dotagents-host)). It is part of the core's public API: the number below goes up only with a change an older client or host would misread, and each side refuses a number it doesn't know instead of guessing.

**Protocol 2.**

## Finding the host

One host runs per side of the machine (WSL and Windows each have theirs). While it runs it leaves `<state>/host.json`, readable only by you:

```json
{ "socket": "/run/user/1000/dotagents-1000/host.sock", "pid": 4242, "protocol": 2, "version": "0.1.0" }
```

The socket is a Unix socket in a folder only you can open (`$XDG_RUNTIME_DIR`, or the temporary folder, then `dotagents-<uid>/`), or a named pipe on Windows (`\\.\pipe\dotagents-<user>-host`). Whoever reaches it types into your agents. The file goes away when the host stops; one left behind by a host that crashed points at a socket nobody answers, which counts as no host.

Two hosts started at once don't both listen: on Unix one starts at a time, and the other finds it and ends. With no host answering, a client starts one (`dotagents host`, detached; on Windows through a hidden `Start-Process`, so no console window holds it) and waits for the file. A second `dotagents host` while one answers says so and ends.

## Messages

Lines of JSON, one message per line, each with a `type`. Unknown types and lines that aren't JSON are ignored.

### Greeting

The first thing a client sends. Until it is answered, the host ignores everything else from that connection.

| Client sends | Host answers |
|---|---|
| `{ "type": "hello", "protocol": 2, "owner": "<id>" }` | `{ "type": "hello", "protocol": 2, "version": "<dotagents>", "capabilities": ["owners", "snapshot-scrollback"] }` |
| a `protocol` it doesn't speak, or no `owner` | `{ "type": "refused", "protocol": 2, "version": "<dotagents>", "reason": "..." }`, then it closes the connection |

The `owner` (up to 256 characters) says whose sessions these are: the sidebar uses one per workspace, or per window when no folder is open. A connection sees, and acts on, only its owner's sessions, so two windows can both have a session `s1`. Several connections may share an owner (a window and its reload). A connection greets once: a second greeting is refused, so its owner never changes under its sessions.

### Client to host

| Message | Does |
|---|---|
| `{ "type": "create", "id", "file", "args", "cwd", "env", "cols", "rows", "scrollback" }` | Starts `file` with `args` in a terminal of that size (whole columns and rows, 1 to 4096; another size is ignored, here and in `resize`), in `cwd`, with exactly `env`, keeping `scrollback` lines of history. A session with that id is stopped first. |
| `{ "type": "input", "id", "data" }` | Types `data` into the session. |
| `{ "type": "resize", "id", "cols", "rows" }` | Resizes the terminal and its copy of the screen. |
| `{ "type": "note", "id", "data" }` | Writes `data` on the session's screen, as if the agent had printed it (the sidebar's "[exited]" lines). |
| `{ "type": "kill", "id" }` | Stops the session and forgets its screen; answered with `stopped` once the process has really ended. |
| `{ "type": "snapshot", "scrollback"? }` | Asks for every screen of the owner, each with at most `scrollback` lines above it when given (all the history otherwise). |

### Host to client

| Message | Means |
|---|---|
| `{ "type": "output", "id", "data" }` | What the agent printed. |
| `{ "type": "exit", "id", "exitCode" }` | The agent ended; its screen stays until `kill`. `-1` when the command couldn't start (the reason is on its screen and in `host.log`). |
| `{ "type": "stopped", "id" }` | The process a `kill` stopped has ended. |
| `{ "type": "snapshot", "sessions": { "<id>": { "screen", "cols", "rows", "running", "exitCode" } } }` | The owner's screens, serialized with their colors, at the size each was drawn. Output that arrives while a snapshot is taken comes after it, once, never in it and after it both. Snapshots asked for together come back in order. |

## Lifetime

- A window reload closes its connection and opens a new one with the same owner: the agents keep running, and a `snapshot` brings their screens back.
- An owner with no connection for a minute (its window was closed, not reloaded) has its agents stopped.
- With no session and no connection left for a minute, the host stops and takes `host.json` away.
- What the host does, and why a session couldn't start, goes to `host.log` ([logs](logs.md)).

## History

- Protocol 1: the host lived in the sidebar (`src/host/host.js`), one per workspace, on a socket named by the protocol and a hash of the workspace; no greeting, no owners.
- Protocol 2: the host is `dotagents host`, one per side; the greeting, owners, `host.json` and the snapshot's `scrollback`.
