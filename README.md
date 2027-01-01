<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/dotagents-core-lockup-dark.svg">
    <img alt="dotagents-core" src="assets/dotagents-core-lockup-light.svg" width="460">
  </picture>
</p>

<p align="center"><b>A command line, a local API and a terminal host for Claude Code and Codex.<br>One configuration repository, applied to every machine and workspace.</b></p>

<p align="center">
  <a href="#architecture">Architecture</a>&nbsp;&nbsp;&nbsp;
  <a href="#quick-start">Quick start</a>&nbsp;&nbsp;&nbsp;
  <a href="#commands-at-a-glance">Commands</a>&nbsp;&nbsp;&nbsp;
  <a href="docs/README.md">Documentation</a>&nbsp;&nbsp;&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  <img alt="Windows, Linux, macOS" src="https://img.shields.io/badge/platforms-Windows%2C%20Linux%2C%20macOS-171717">
  <img alt="Node 24 or later" src="https://img.shields.io/badge/node-%E2%89%A5%2024-171717">
  <img alt="Claude Code" src="https://img.shields.io/badge/agent-Claude%20Code-171717">
  <img alt="Codex" src="https://img.shields.io/badge/agent-Codex-171717">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-171717">
</p>

Claude Code and Codex read their configuration from the home folder of each machine and from files in each project. Copies of it drift apart, and agent files end up in the project's git. dotagents keeps the configuration in one git repository of yours and applies it: instructions, rules and settings to `~/.claude` and `~/.codex`, standards and skills to each workspace.

It also runs the agents' terminals for the [dotagents sidebar](https://github.com/dotagents-org/dotagents-sidebar) in VS Code, lists and deletes the conversations of both agents, lets one agent hand a task to another, and reads how much of your Claude and ChatGPT plans is used.

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/architecture-dark.png">
    <img alt="The terminal calls surfaces/cli; the sidebar calls surfaces/web over HTTP and dotagents host over a socket; all three use core/, which reads dotagents-config, writes ~/.claude, ~/.codex and the workspaces, and asks Anthropic and OpenAI for usage" src="assets/readme/architecture-light.png" width="820">
  </picture>
</p>

The sources are TypeScript, run directly by Node 24 with no build step. `core/` holds the data and the actions and draws nothing. Each surface uses `core/` and never another surface; `test/boundaries.test.ts` fails when an import breaks that.

| Process | Lifetime | Reached through |
|---|---|---|
| `dotagents <command>` | one run | arguments; `--json` on `usage`, `sessions` and `agent list` |
| `dotagents start` | one per side of the machine, until stopped | HTTP on `127.0.0.1`, a token per server, server-sent events ([the start API](docs/start-api.md)) |
| `dotagents host` | one per side, until no session or window is left | a Unix socket or a named pipe, one JSON message per line ([the host protocol](docs/host-protocol.md)) |

A *side* is an operating system with its own home folder: on Windows with WSL there are two, each with its own clone, logins and processes. The state is in `~/.dotagents` (or `$DOTAGENTS_STATE_DIR`): format-versioned JSON, checked when read, so a broken file stops the command instead of being overwritten.

### What `install` writes

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/install-dark.png">
    <img alt="install generates ~/.claude/CLAUDE.md from the instructions and the platform notes, links ~/.claude/rules, copies settings.json, merges keys into ~/.claude.json and generates ~/.codex/AGENTS.md from the instructions and every rule" src="assets/readme/install-light.png" width="780">
  </picture>
</p>

Codex has no rules folder, so its `AGENTS.md` carries the rules after the instructions. A settings copy you changed with `/config` is kept, and `settings pull` brings the change back to the repository. A file dotagents didn't generate is backed up before it is replaced. Details in [Global configuration](docs/global-configuration.md).

### What a workspace is

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/workspace-dark.png">
    <img alt="Claude Code reads AGENTS.md and .claude/, whose folders link to .agents/; Codex reads AGENTS.md and .agents/; your skills are linked there and third-party ones are copied; the project's clone is a subfolder with no agent file" src="assets/readme/workspace-light.png" width="780">
  </picture>
</p>

A workspace wraps the project's repositories, so the agent files are never inside them. `new` creates one from a git URL, `init` applies the standards to a folder that exists, and `check` verifies them and exits non-zero when one is broken. Skills are installed per workspace, not per machine. The layout and its rules are in [Workspaces](docs/workspaces.md), and the standards in [standards/](standards/).

### Agents that start agents

`dotagents agent start claude|codex` gives a task to another agent and prints an id; `wait` prints the answer, `send` continues the conversation and `stop` ends it. From a session of the sidebar, the new agent opens as a session under that one; elsewhere it runs in the background through `claude -p` or `codex exec`. The `orchestrate` skill teaches an agent when to use it ([`dotagents agent`](docs/commands.md#dotagents-agent)).

### Accounts and usage

dotagents uses the accounts signed in in `~/.claude` and `~/.codex`, one per provider, with nothing to add. Claude's usage comes from Anthropic's OAuth usage endpoint and ChatGPT's from the official `codex app-server`; each login goes only to its own provider ([Security](docs/security.md)). `usage --spend` relates each window's percentage to the tokens in the local transcripts.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/usage-dark.svg">
    <img alt="dotagents usage: the 5-hour and weekly windows of two profiles, with thin bars, percentages and projections" src="docs/media/usage-light.svg" width="600">
  </picture>
</p>

More accounts are optional: `profile add` gives each one a folder of its own, and `switch`, always by hand, chooses the one new sessions open in ([several accounts](docs/getting-started.md#several-accounts)).

### Guarantees and limits

- Every action is idempotent, and every command that changes something takes `--dry-run`.
- There is no telemetry. Tokens are masked in the logs.
- On macOS, Claude Code keeps its login in the Keychain, which dotagents doesn't read: the configuration and the workspaces work there, Claude's usage and account don't.
- There is no release yet. The command runs from your clone, and `dotagents update` pulls it.

## Quick start

You need Node.js 24+ and git. Copy [`templates/config/`](templates/config/) into a repository of your own named `dotagents-config` and make it yours, starting with `global/instructions.md`. Then, once per side:

```bash
git clone git@github.com:<you>/dotagents-config.git dotagents/dotagents-config
git clone https://github.com/dotagents-org/dotagents-core.git dotagents/dotagents-core
cd dotagents/dotagents-core
npm install && npm link # the `dotagents` command, pointing to this clone
dotagents install --dry-run # what it would write
dotagents install
dotagents doctor # Node, Claude Code, Codex and the logins, on both sides
```

Then a project:

```bash
cd ~/projects
dotagents new git@github.com:me/app.git # app-workspace/ with app/ inside; asks which skills to use
cd app-workspace # run Claude Code or Codex here
dotagents check
```

More in [Getting started](docs/getting-started.md), including WSL and npm without `sudo`.

### Where the configuration lives

The tool looks, in order, at the folder `DOTAGENTS_CONFIG` names, at `config/` inside the clone (a fork that keeps it there), and at `dotagents-config` next to the clone. Whichever it is has this layout:

```
dotagents-config/
├── global/       instructions.md, env/<platform>.md
├── rules/        rules for every project
├── claude/       settings.json, global-config.json
├── skills/       your skills, and third-party-skills.json
└── assets/       claude-<profile>.svg and .ico, each profile's Desktop icon
```

## Commands at a glance

| Command | What it does |
|---|---|
| [`install`](docs/commands.md#dotagents-install) | Applies the global configuration to this machine. |
| [`update [--all]`](docs/commands.md#dotagents-update) | Pulls your repository and reinstalls; `--all` also refreshes every workspace. |
| [`settings pull`](docs/commands.md#dotagents-settings-pull) | Brings a Claude Code settings change made with `/config` back into the configuration repository. |
| [`doctor`](docs/commands.md#dotagents-doctor), [`logs`](docs/commands.md#dotagents-logs) | Check Node.js, Claude Code and Codex on each side, the other side and every login, or read the product logs. |
| [`profile add <name>`](docs/commands.md#dotagents-profile-add), [`profile list`](docs/commands.md#dotagents-profile-list), [`profile remove`](docs/commands.md#dotagents-profile-remove) | Manage Claude and ChatGPT profiles. On Windows each profile gets a Desktop launcher. |
| [`switch <profile>`](docs/commands.md#dotagents-switch) | Chooses the account new sessions open in, on both sides (`--here` for one). |
| [`run <profile> [-- …]`](docs/commands.md#dotagents-run) | Opens Claude Code or Codex in a profile's account in this terminal, whatever the current one is. |
| [`login <profile>`](docs/commands.md#dotagents-login) | Signs a profile in on this side, into its own folder; `--all` for every Claude login running out and every one refused or not signed in. |
| [`usage`](docs/commands.md#dotagents-usage) | How much of each profile's plan is used, with a projection to the reset, asked of Anthropic or OpenAI (`--refresh` asks now); `--spend`, what 1% of each window costs. |
| [`start`](docs/commands.md#dotagents-start) | Starts the accounts' local API on 127.0.0.1, live, which the dotagents sidebar reads. |
| [`host`](docs/commands.md#dotagents-host) | Runs the agents' terminals for the dotagents sidebar, one per side, so they outlive a window reload; the sidebar starts it. |
| [`new [git-url] [folder]`](docs/commands.md#dotagents-new) | Creates a workspace, clones the repository into it and applies the standards; with a folder alone, starts an empty workspace. |
| [`init [path]`](docs/commands.md#dotagents-init) | Applies the standards to a folder, offering to wrap a repository first. |
| [`check [path]`](docs/commands.md#dotagents-check) | Runs the checklist on a workspace, changing nothing. |
| [`workspaces`](docs/commands.md#dotagents-workspaces), [`untrack <path>`](docs/commands.md#dotagents-untrack) | Lists the tracked workspaces; stops tracking one. |
| [`sessions`](docs/commands.md#dotagents-sessions), [`sessions rm`](docs/commands.md#dotagents-sessions-rm) | Lists Claude Code's and Codex's sessions on both sides, with the account of each; deletes them after one confirmation. |
| [`agent start`, `wait`, `send`, `stop`, `list`](docs/commands.md#dotagents-agent) | Hands a task to another Claude Code or Codex agent, in the background, and brings its answer back. |
| [`skills`](docs/commands.md#dotagents-skills), [`skills add`](docs/commands.md#dotagents-skills-add), [`skills remove`](docs/commands.md#dotagents-skills-remove) | Lists, registers and unregisters skills. |

Every command that changes something takes `--dry-run`.

## Documentation

- [Getting started](docs/getting-started.md): requirements, installation, the first workspace, VS Code, several accounts.
- [Commands](docs/commands.md): every command and option, output, exit codes; the local API.
- [Workspaces](docs/workspaces.md): the layout, what `init` creates, what `check` verifies.
- [Skills](docs/skills.md): own and third-party skills, writing one.
- [Global configuration](docs/global-configuration.md): what `install` writes, and where; where the configuration lives.
- [Recipes](docs/recipes.md): common tasks, start to finish.
- [Architecture and development](docs/architecture.md): modules, tests, CI.
- [Troubleshooting and limits](docs/troubleshooting.md).
- Use case: [an Obsidian vault](docs/use-cases/obsidian-vault.md), synced by a cloud drive or by git.
- Standards: [`.agents/`](standards/agents.md) and [`.artifacts/`](standards/artifacts.md), based on Galster et al., *Configuring agentic AI coding tools: an exploratory study* (AIware '26).

## Contributing

Issues and pull requests are welcome: a bug, an idea, a skill worth sharing, a better default. Keep in mind that dotagents follows one person's way of working, so a change that fits everyone goes in the tool, and one that fits your way goes in your own configuration. Before a pull request, run `npm test` (the type check and the unit tests); commits are one line in English, gitmoji plus [Conventional Commits](https://www.conventionalcommits.org/) (`✨ feat(usage): …`).

## The family

The diagram is in [Architecture](#architecture).

- **dotagents-core**, this repository: the `dotagents` command, the workspace standards, the local API (`dotagents start`) and the agents' host (`dotagents host`).
- **dotagents-config**: your configuration, a repository of your own next to dotagents-core; [`templates/config/`](templates/config/) is where it starts.
- **[dotagents-sidebar](https://github.com/dotagents-org/dotagents-sidebar)**: Claude Code, Codex and your Claude and ChatGPT accounts in VS Code's secondary sidebar.

## License

[MIT](LICENSE). Third-party skills keep their own licenses.
