<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/dotagents-core-lockup-dark.svg">
    <img alt="dotagents-core" src="assets/dotagents-core-lockup-light.svg" width="460">
  </picture>
</p>

dotagents keeps the configuration of Claude Code and Codex in one git repository of yours and applies it to every machine and project. It is a command line, a local API and a host for the agents' terminals, for Windows, Linux and macOS.

Claude Code and Codex read their configuration from the home folder of each machine and from files in each project. Copies of it drift apart, and agent files end up in the project's git. With dotagents, the instructions, rules and settings come from one place, and each project gets a workspace around it that holds the agent files.

## What it does

- **Global configuration:** writes your instructions, rules and settings where Claude Code and Codex read them.
- **Workspaces:** wraps a project's repositories in a folder with its instructions, skills, plans and memory, so none of that enters the project's git.
- **Skills:** links your own into each workspace and installs third-party ones from a catalog.
- **Sessions:** lists and deletes the past conversations of both agents.
- **Agents:** lets one agent hand a task to another and get its answer back.
- **Accounts and usage:** reads how much of your Claude and ChatGPT plans is used. One account of each is enough; more are optional.

## How it is built

TypeScript, run directly by Node.js with no build step. `core/` holds the data and the actions and draws nothing; `surfaces/` holds the ways in, which use only `core/`.

| Part | What it is |
|---|---|
| `dotagents` | The command line. |
| `dotagents start` | The local API, on 127.0.0.1, that gives accounts, usage and past conversations to the sidebar. |
| `dotagents host` | The process that runs the agents' terminals, so they outlive a window reload. |
| `skills/` | The two skills dotagents itself uses: `archive` and `orchestrate`. |
| `standards/` | The standards of a workspace's [`.agents/`](standards/agents.md) and [`.artifacts/`](standards/artifacts.md) folders. |
| `templates/` | A generic configuration to start from, and the files of a new workspace. |

There is no telemetry, and each login goes only to its own provider. There is no release yet.

## The family

- **dotagents-core**, this repository: the tool.
- **dotagents-config**: your configuration, a repository of your own.
- **[dotagents-sidebar](https://github.com/dotagents-org/dotagents-sidebar)**: Claude Code, Codex and your accounts in VS Code's secondary sidebar.

Installation, commands and everything else are in the [documentation](docs/README.md). What changed is in the [changelog](CHANGELOG.md).

## License

[MIT](LICENSE). Third-party skills keep their own licenses.
