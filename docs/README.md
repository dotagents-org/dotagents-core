# dotagents documentation

| Page | What it covers |
|---|---|
| [Getting started](getting-started.md) | Requirements, installation on each system (WSL included), the first workspace, several accounts, VS Code. |
| [Commands](commands.md) | Every command and option, the output, exit codes and environment variables. |
| [The start API](start-api.md) | The local API the sidebar reads: endpoints, token, events, the data field by field, the actions, the version rule. |
| [Workspaces](workspaces.md) | The workspace layout, wrapping a repository, what `init` creates and what `check` verifies, the standards behind them. |
| [Skills](skills.md) | Own and third-party skills, skills that call other skills, writing one, taking over a third-party one. |
| [Global configuration](global-configuration.md) | What `install` writes on the machine, and from where. |
| [The profiles file](profiles-file.md) | The format of `profiles.json`, the contract for every tool that reads or writes the profiles. |
| [Security](security.md) | Where the logins are, who can read them, what goes over the network (each login only to its provider), and what dotagents never does. |
| [The host protocol](host-protocol.md) | The messages between `dotagents host` and a client: the greeting, the sessions, the snapshot, `host.json`. |
| [Logs](logs.md) | Where the core and the sidebar write what they did, the format, and how credentials are kept out. |
| [Recipes](recipes.md) | Common tasks, start to finish. |
| [Architecture and development](architecture.md) | Repository layout, modules, tests, CI, how to add a rule. |
| [Troubleshooting and limits](troubleshooting.md) | Failing checks and how to fix them, known limits. |
| [Use case: an Obsidian vault](use-cases/obsidian-vault.md) | A notes vault as a workspace: setup, the AGENTS.md, what a cloud drive or git sync carries, pitfalls. |

The standards themselves live in [standards/](../standards/): [`.agents/`](../standards/agents.md) and [`.artifacts/`](../standards/artifacts.md).
