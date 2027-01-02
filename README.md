<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/dotagents-core-lockup-dark.svg">
    <img alt="dotagents-core" src="assets/dotagents-core-lockup-light.svg" width="460">
  </picture>
</p>

dotagents keeps the configuration of Claude Code and Codex in one git repository of yours and applies it to every machine and project. It is a command line, a local API and a host for the agents' terminals, for Windows, Linux and macOS.

- [The problem](#the-problem)
- [How it works](#how-it-works)
- [Global configuration](#global-configuration)
- [Workspaces](#workspaces)
- [Skills](#skills)
- [Sessions](#sessions)
- [Agents that start agents](#agents-that-start-agents)
- [Accounts and usage](#accounts-and-usage)
- [Security](#security)
- [The command line](#the-command-line)
- [The repository](#the-repository)
- [Status and limits](#status-and-limits)
- [Documentation](#documentation)

## The problem

Claude Code and Codex read their configuration from the home folder of each machine and from files in each project. This brings three problems:

- **Copies drift apart.** Each machine has its own instructions, rules and settings, and on Windows with WSL one computer already counts as two.
- **Agent files end up in the project's git.** Instructions, skills, plans and notes sit beside the code, in repositories shared with people who don't use them.
- **Each agent has a layout of its own.** What is written for Claude Code isn't where Codex looks, and the reverse.

dotagents has one answer for each: a configuration repository applied to every machine, a workspace folder around each project, and one source that both agents read.

## How it works

Your configuration is a repository of your own, `dotagents-config`, apart from this one. This repository is the tool: it holds nothing personal and reads the configuration from there.

There are three processes:

| Process | Lifetime | Reached through |
|---|---|---|
| `dotagents <command>` | one run | arguments; JSON output where a script needs it |
| `dotagents start`, the local API | one per side, until stopped | HTTP on `127.0.0.1`, with a token per server and live events ([the start API](docs/start-api.md)) |
| `dotagents host`, the terminals | one per side, until no session or window is left | a Unix socket, or a named pipe on Windows ([the host protocol](docs/host-protocol.md)) |

A *side* is an operating system with its own home folder. On Windows with WSL there are two, each with its own clone, logins and processes. Each side can read what the other knows, so the accounts, the usage and the sessions are shown for the whole machine.

What dotagents remembers is in `~/.dotagents`: JSON files that carry the version of their format. A file that is broken, or written by a newer version, stops the command instead of being overwritten.

Every action can be repeated: a second run changes nothing. Every command that changes something can also show what it would do without doing it.

## Global configuration

What applies to every project on a machine. Each part of your repository goes where the agent reads it, in the way that suits the file:

| From `dotagents-config` | To | How |
|---|---|---|
| `global/instructions.md` and `global/env/<platform>.md` | `~/.claude/CLAUDE.md` | generated, with the notes of the current platform at the end |
| `rules/` | `~/.claude/rules` | a link, so an edit applies right away |
| `claude/settings.json` | `~/.claude/settings.json` | a copy |
| `claude/global-config.json` | `~/.claude.json` | only its keys; the sign-in and the state of each project stay |
| the instructions, then every rule | `~/.codex/AGENTS.md` | generated, where Codex is installed; Codex has no rules folder |

- The settings are a copy because Claude Code writes to them. A change made inside it is kept, not overwritten, and can be brought back to the repository.
- Four settings belong to the machine and never travel: the model, its settings, the effort level and the auto mode.
- Codex's `config.toml` is never touched, since Codex writes to it.
- A file dotagents didn't generate is backed up before it is replaced.

Details in [Global configuration](docs/global-configuration.md).

## Workspaces

A workspace is a folder around a project's repositories. The agents run from its root, and the repositories inside never see the agent files:

```
app-workspace/
├── AGENTS.md            the project's instructions, read by both agents
├── .agents/             the one source of the project's configuration
│   ├── skills/          read by Codex here, and by Claude Code through .claude/
│   └── rules/
├── .claude/             settings.json, and links to .agents/
├── .artifacts/          what agents and people write about the project
│   ├── INDEX.md         the map of the documents
│   ├── plans/           plans written before implementing
│   ├── sessions/        transcripts of past conversations
│   └── memory/          Claude Code's notes, shared by every account
├── skills-lock.json     the third-party skills installed
├── app/                 the project's clone, with no agent file in it
└── api/                 another repository of the same project, if any
```

- **It has a git history of its own.** The root is a repository whose `.gitignore` lets only the agent files in. dotagents never commits to it, pushes it or gives it a remote.
- **It survives the project's git.** Changing branches, cleaning or cloning a repository again doesn't touch the plans, the memory or the transcripts.
- **It can be verified.** A checklist covers the layout, the links, the skills and the memory, and fails when a rule is broken.
- **It can also be the repository itself.** When the root has to be the project, as in an Obsidian vault, the agent files are listed in `.git/info/exclude`, which git never commits.

The layout follows two standards, kept here: [`.agents/`](standards/agents.md), based on Galster et al., *Configuring agentic AI coding tools: an exploratory study* (AIware '26), and [`.artifacts/`](standards/artifacts.md). Details in [Workspaces](docs/workspaces.md).

## Skills

Skills follow the [Agent Skills](https://agentskills.io/specification) format and are chosen for each workspace, not for the whole machine, so an agent sees only the ones that serve the project.

| | Your own | Third-party |
|---|---|---|
| Live in | your configuration's `skills/` | their author's repository |
| In a workspace | a link, so an edit reaches every workspace at once | an installed folder, recorded in `skills-lock.json` |
| Known through | the folder itself | a catalog in your configuration |

Many skills call others. dotagents finds these calls in a skill's text and installs what it needs along with it.

Two skills come with the tool, because it uses them: `archive`, which writes the transcript of a conversation, and `orchestrate`, which teaches an agent to hand a task to another. Details in [Skills](docs/skills.md).

## Sessions

dotagents reads the conversations Claude Code and Codex keep on disk, on both sides of the machine, and lists them in one place with their title, size and the account each ran in. It can write one as Markdown in the workspace's `.artifacts/sessions/`, or delete it with everything its agent kept for it. One that is still running isn't deleted by accident.

`dotagents host` runs live sessions for the [dotagents sidebar](https://github.com/dotagents-org/dotagents-sidebar). It owns each agent's terminal and keeps a copy of its screen, so a window of VS Code can reload, and find its agents where they were. With the window closed, an agent that is working or waiting for an answer goes on, and an idle one stops after an hour.

## Agents that start agents

One agent can hand a task to another, Claude Code or Codex, wait for the answer and continue the conversation. Typical uses are a review by the other vendor's model, or two agents that work until they agree.

- From a session of the sidebar, the new agent is a session too: you can watch it, type to it and answer its questions.
- Anywhere else it runs in the background, with no terminal.
- It can be limited to reading, without changing files.
- An agent started this way can't start others.

## Accounts and usage

dotagents uses the accounts already signed in in `~/.claude` and `~/.codex`, with nothing to register. For each, it shows the plan and how much of every usage window is gone, with a projection of where it will be at the reset.

| | Claude | ChatGPT |
|---|---|---|
| Windows | 5 hours, week, and a week per model | 5 hours and week |
| Source | Anthropic's OAuth usage endpoint, or Claude Code's own cache | the official `codex app-server` |

It can also estimate what 1% of a window costs, by comparing its rise with the tokens in the local transcripts.

A second account of the same provider is optional, for one person who holds more than one seat. Each has a folder of its own, stays signed in, and shares the conversations and the skills with the others. Which one new sessions open in is always your choice: dotagents never changes account by itself.

## Security

- Each login goes only to its own provider, and no login is ever copied to a second place.
- The API answers only on `127.0.0.1` and only with its token. The host listens on no network port.
- Tokens are masked before a line reaches the logs, and a test checks it.
- There is no telemetry, no crash report and no update check.

Where each login is and everything that goes over the network is in [Security](docs/security.md).

## The command line

| Area | Commands | What they cover |
|---|---|---|
| Machine | `install`, `update`, `settings pull`, `doctor`, `logs` | Applying the configuration, keeping it current and finding what is wrong |
| Workspaces | `new`, `init`, `check`, `workspaces`, `untrack` | Creating a workspace, applying the standards, verifying them and the list of the ones on this machine |
| Skills | `skills`, `skills add`, `skills remove` | Your skills and the third-party catalog |
| Sessions | `sessions`, `sessions rm`, `sessions rename` | Listing and deleting past conversations, and naming an open one |
| Agents | `agent start`, `wait`, `send`, `stop`, `list` | Handing tasks to another agent |
| Accounts | `usage`, `login`, `switch`, `run`, `profile add`, `profile list`, `profile remove` | Usage, sign-in and the optional extra accounts |
| Services | `start`, `host` | The local API and the terminals, which the sidebar starts by itself |

Each one is described in [Commands](docs/commands.md).

## The repository

TypeScript, run directly by Node.js 24 with no build step.

| Folder | What it holds |
|---|---|
| `core/` | The data and the actions: `workspace/`, `machine/`, `accounts/`, `sessions/`, `agents/`, `host/` and `output/`. It draws nothing. |
| `surfaces/` | The ways in: `cli/`, the commands, and `web/`, the local API. |
| `skills/` | `archive` and `orchestrate`. |
| `standards/` | The `.agents/` and `.artifacts/` standards. |
| `templates/` | The files of a new workspace, and a generic configuration to start yours from. |
| `test/` | The unit tests, which run on real temporary folders. |

Each surface uses only `core/` and never another surface; a test fails when an import breaks that. Each rule of the workspace standard is one item that knows how to apply and how to verify itself. CI runs the tests and the commands on Linux, Windows and macOS. Details in [Architecture and development](docs/architecture.md).

## Status and limits

- There is no release yet: the command runs from a clone of this repository.
- It covers Claude Code and Codex only.
- On macOS, Claude Code keeps its login in the Keychain, which dotagents doesn't read: the configuration and the workspaces work there, Claude's account and usage don't.
- Hooks, subagents and MCP servers are described by the standard, but dotagents doesn't generate them.
- It follows one person's way of working.

## Documentation

| Page | What it covers |
|---|---|
| [Getting started](docs/getting-started.md) | Requirements, installation and the first workspace |
| [Commands](docs/commands.md) | Every command and option |
| [Workspaces](docs/workspaces.md), [Skills](docs/skills.md), [Global configuration](docs/global-configuration.md) | Each area in full |
| [Security](docs/security.md), [Logs](docs/logs.md) | Logins, network and what is recorded |
| [The start API](docs/start-api.md), [The host protocol](docs/host-protocol.md), [The profiles file](docs/profiles-file.md) | The contracts other tools rely on |
| [Recipes](docs/recipes.md), [An Obsidian vault](docs/use-cases/obsidian-vault.md) | Common tasks and a use case |
| [Troubleshooting and limits](docs/troubleshooting.md) | What can go wrong |
| [Changelog](CHANGELOG.md) | What changed |

## The family

- **dotagents-core**, this repository: the tool.
- **dotagents-config**: your configuration, a repository of your own.
- **[dotagents-sidebar](https://github.com/dotagents-org/dotagents-sidebar)**: Claude Code, Codex and your accounts in VS Code's secondary sidebar.

## License

[MIT](LICENSE). Third-party skills keep their own licenses.
