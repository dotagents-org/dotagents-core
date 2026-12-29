# Architecture and development

## Repository layout

```
dotagents-core/
├── skills/                    the skills dotagents itself uses: archive (its parser serves `sessions`), move-sessions, orchestrate (teaches `agent`)
├── standards/                 the .agents/ and .artifacts/ standards
├── templates/workspace/       AGENTS.md and INDEX.md for new workspaces
├── templates/config/          a generic configuration: the tests and the CI run against it, and it is where a new one starts
├── assets/                    the logo, the avatars and the README's pictures
├── docs/                      this documentation
├── cli.ts                     the dotagents command: reads the arguments, picks the command, prints the help
├── core/                      the data and the actions, drawing nothing (see below); common.ts, state.ts and claude-code.ts serve them all
│   ├── accounts/              the accounts: profiles, switch, login, usage; one file per provider in providers/
│   ├── workspace/             the workspace standard, skills, third-party skills, memory, git exclusions
│   ├── sessions/              Claude Code's sessions
│   ├── agents/                the agents another one starts: agents.ts (their files and states), turn.ts (the process
│   │                          behind one turn), clis.ts (how Claude Code and Codex run one with no terminal), hosted.ts
│   │                          (the same in a session of the sidebar)
│   ├── machine/               this machine: the global install, its state, the other side, Desktop and taskbar, logs
│   └── output/                what the commands print, and the theme every surface draws with
├── surfaces/                  the ways in, each using core/ only
│   ├── cli/                   one file per command (its help, its questions, its run), in the help's groups:
│   │                          accounts/, workspace/, agents/, machine/; shared.ts and prompts.ts serve them all
│   └── web/                   server.ts: the local API of dotagents start (127.0.0.1, token, live events, apiVersion);
│                              actions.ts: what its buttons do (switch, refresh, desktop, the sessions' archive and delete);
│                              sessions.ts: the sessions list and its two actions, validated at the boundary;
│                              session-work.ts: what they do, run as a process of their own so a silent peer never stalls the server
├── test/                      unit tests (node:test), in the same folders as core/
├── .github/workflows/         CI: skill validation and command tests on three systems
└── package.json
```

The configuration (global instructions, rules, settings, own skills, profile icons) is not here: it lives in its own repository, `dotagents-config`, next to the clone ([Global configuration](global-configuration.md)).

## Modules

The command is TypeScript run directly by Node (type stripping, no build step) with few dependencies: `@clack/prompts`, for the questions and the spinners, and, for `host` alone, `@lydell/node-pty` (the terminals, prebuilt per platform) and `@xterm/headless` with its serialize addon (the copy of each screen). The colors come from `core/output/theme.ts`. `cli.ts` reads the arguments and hands them to one of the commands in `surfaces/cli/`, which asks the questions and calls the modules. Everything that decides what a workspace or a machine should look like lives in `core/`, in a few modules with small interfaces.

**Core and surfaces.** `core/` holds the data and the actions and draws nothing. A surface is a way in: the commands (`surfaces/cli/`) and the local API (`surfaces/web/`, which the dotagents sidebar reads over HTTP; the panel, the avatars and everything else drawn live there). Nothing here draws a page. Each surface uses `core/` and never another surface; `cli.ts`, at the root, is the one place that picks one, and where `start` joins the command line to the web server (the actions it hands over are in `surfaces/web/actions.ts`). `test/boundaries.test.ts` fails when an import breaks the rule.

The arrows point to what a part uses, and none runs in a circle (`test/boundaries.test.ts`). The accounts go one way: surfaces, then the coordination, then `providers.ts`, then each provider's files, then the storage they share. The table below gives each module's interface.

```mermaid
%%{init: {"look": "handDrawn", "handDrawnSeed": 3, "theme": "base", "themeVariables": {"fontFamily": "Geist Mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", "fontSize": "14px", "primaryColor": "#171717", "primaryTextColor": "#ededed", "primaryBorderColor": "#171717", "lineColor": "#8f8f8f", "textColor": "#171717", "edgeLabelBackground": "#ededed", "clusterBkg": "transparent", "clusterBorder": "#8f8f8f", "titleColor": "#808080"}}}%%
flowchart TB
    subgraph surfaces["surfaces: the ways in"]
        direction LR
        cli["cli.ts + surfaces/cli/<br/>arguments, questions"]
        web["surfaces/web/<br/>the local API"]
    end

    subgraph features["core: what dotagents applies and reads"]
        direction LR
        workspace["workspace.ts<br/>the standard"] --> skills["skills.ts<br/>own + third-party"] --> thirdparty["thirdparty.ts<br/>catalog, npx"]
        workspace --> git["git.ts<br/>.git/info/exclude"]
        global["global.ts<br/>machine level"]
        desktop["desktop.ts<br/>Desktop on Windows"] --> taskbar["taskbar.ts<br/>taskbar button"]
        sessions["sessions.ts<br/>list, delete"]
    end

    subgraph accounts["core/accounts: one person's seats"]
        direction LR
        coordination["profiles, folders, switch, login,<br/>usage-refresh, snapshot"] --> providers["providers.ts<br/>the interface and the list"] --> adapters["providers/<br/>claude*.ts, codex*.ts"] --> storage["vault.ts, usage-record.ts<br/>logins and readings"]
    end

    subgraph shared["core: shared by every module"]
        direction LR
        paths["claude-code.ts<br/>Claude Code paths"]
        memory["machine-state.ts<br/>what the machine remembers"]
        common["common.ts<br/>file actions, dry run"]
        output["output.ts<br/>events, never prints"]
        theme["theme.ts<br/>colors and roles"]
        run["state.ts<br/>the run"]
    end

    surfaces --> features --> shared
    surfaces --> accounts --> shared
    features --> accounts
```

| Module | Interface | Behind it |
|---|---|---|
| `core/workspace/workspace.ts` | `applyWorkspace(repo, ws, skills)`, `verifyWorkspace(repo, ws)`, `wrapRepository(dir)`, `listRepoInAgentsMd`, `assertWorkspace`, `childRepos`, `workspaceName` | The standard as one ordered list of items, each with how to apply it and how to verify it, side by side. `init`, `new` and `update --all` apply the list; `check` verifies it. |
| `core/workspace/skills.ts` | `listSkills(repo)`, `resolveSkills(repo, names)`, `skillsIn(repo, ws)`, `applySkills(ws, skills, { installer })`, `verifySkills(repo, ws)` | Own skills and third-party ones as one list (`name`, `kind`, `source`, `description`). Linking, installing (and in which order), and the skill checks. |
| `core/workspace/thirdparty.ts` | `loadCatalog`, `saveCatalog`, `discoverSkills`, `parseSkill`, `npxInstaller` | The catalog file, reading `SKILL.md`, and the installer adapter that runs `npx skills add`. |
| `core/workspace/git.ts` | `ensureExcluded`, `removeExcluded`, `gitRepoOf`, `isRepoRoot`, `trackedAgentFiles`, `untrackedAgentFiles` | Keeping agent files out of a project's git through `.git/info/exclude`. |
| `core/workspace/memory.ts` | `applyMemory(ws, configDirs)`, `verifyMemory(ws, configDirs)`, `projectSlug(dir)` | Workspace memory: `autoMemoryDirectory` in the workspace's `.claude/settings.local.json` pointing at `.artifacts/memory/`, the copy of each profile's earlier memory of the workspace, and its checklist. |
| `core/machine/global.ts` | `installGlobal(repo, configDir?)`, `renderInstructions(repo)` | The machine level: instructions, rules and settings, applied to one Claude Code config folder (each profile's, `~/.claude` by default). |
| `core/claude-code.ts` | `defaultConfigDir`, `userFiles(configDir)`, `projectFiles(ws)`, `sessionActivity(configDir)` | Where Claude Code reads its configuration, at the user level and in a workspace, and its running sessions (`sessions/<pid>.json`, working or waiting, counted while the process runs). No other module spells these paths out. |
| `core/machine/desktop.ts` | `applyDesktop`, `removeDesktop`, `verifyDesktop`, `openDesktop`, `powershellShortcuts` | A Desktop app per profile on Windows, Claude Desktop or the ChatGPT app (`CLAUDE_DESKTOP`, `CHATGPT_DESKTOP`, named by each provider): data folder, `.vbs` launcher and Start menu shortcut. Shortcuts go through an adapter: PowerShell for real, a fake one in the tests. |
| `core/machine/taskbar.ts` | `taskbarWatcher`, `appIdFor`, `SHORTCUT_APP_ID_CS` | One taskbar button per profile: the PowerShell watcher (with its C#) that tags an instance's windows with the profile's AppUserModelID, icon and name, and the C# that writes that ID into a shortcut. |
| `core/machine/peer.ts` | `applyPeer(find)`, `findPeer`, `peerUp`, `peerInvocation`, `runOnPeer`, `peerToolCheck` | Finds the other side of the machine (Windows from WSL, WSL from Windows) once, at install, and records it. Finding it runs a command there, so it goes through an adapter; the tests pass a fake one. |
| `core/host/host.ts` | `createHost({ pty, socketPath, version })`, `hostSocket()`, `writeEndpoint`, `forgetEndpoint`, `connect`, `loadPty`, `PROTOCOL` | The agents' host behind `dotagents host`, one per side: a socket of JSON lines ([the host protocol](host-protocol.md)), the greeting that names each client's owner, one pty and one headless screen per session, the snapshot a returning view redraws from, the grace period per owner, and `host.json`. The pty comes in as a parameter, so the tests pass a fake one; `loadPty` loads `@lydell/node-pty` only when a host starts. |
| `core/sessions/sessions.ts` | `listSessions({ dirs, under })`, `configDirs()`, `fromPeer(path, peer)`, `deleteSession(session)`, `sessionSources()`, `sessionSource(agent)` | The facade of the sessions of Claude Code and Codex in every config folder, this side's and the other side's: it holds the list of sources (one per agent), lists through each and sorts the result newest first, and deletes through the session's own source. Everything outside `core/sessions/` imports from here. |
| `core/sessions/session-view.ts` | `sessionRecords` | A session as the surfaces hand it out: the fields of `sessions --json` and of `GET /api/sessions`, shaped once. |
| `core/sessions/rm-policy.ts` | `classifyForRm`, `keptBecause` | What may be deleted without a question and why a running one is kept, for `sessions rm` and for `POST /api/sessions/delete`. |
| `core/sessions/session-source.ts` | the `SessionSource` type | What one agent's sessions are to the rest of the program (Strategy): list them, delete one, and what the `sessions rm` policy needs to know (`unsure`, `confirmable`, `consequence`, `uncheckedNotice`, and the name a row shows). `claude-sessions.ts` and `codex-sessions.ts` each implement it; nothing outside them branches on the agent, and `test/boundaries.test.ts` checks it, so a new source of sessions is one more implementation and one more entry in `sessions.ts`. |
| `core/sessions/claude-sessions.ts` | `listClaudeSessions(dirs, options)`, `claudeDirs(side)`, `runningPids`, `runningIds`, `sessionFiles`, `stopProcess`, `deleteClaudeSession`, `claudeSource` | Claude Code's side of the sessions: a quick summary of each transcript (title, accounts, last activity), which sessions this side's processes run (`sessions/<pid>.json`), and the deletion of everything Claude Code keeps for a session, and `claudeSource`, its `SessionSource`. The other side's path translation and running question come in as options, as in `codex-sessions.ts`. |
| `core/sessions/codex-sessions.ts` | `listCodexSessions(dirs, options)`, `codexDirs(side)`, `codexNow`, `codexDelete`, `deleteCodexSession`, `codexSource` | Codex's side of the sessions: its rollouts read from each CODEX_HOME (this side's and the other's), which conversations a process holds open, and the deletion of a conversation through `codex delete`, refused while it may still be open; `codexSource` is its `SessionSource`. Like `claude-sessions.ts`, the other side's path translation comes in as an option. |
| `core/sessions/session-peer.ts` | `thisSide(peer)`, `fromPeer(path, peer)`, `peerRunning`, `peerRunningLater`, `parseRunningIds`, the `PeerRunning` type | The other side of the machine for the sessions of either agent: the name of this side, a path the other side wrote as this side reaches it (`C:\x` is `/mnt/c/x` from WSL), and asking the other side's dotagents which sessions it runs (`sessions --running`), by an adapter the tests replace. Reads nothing of either agent's files. |
| `core/sessions/jsonl.ts` | `parseLine`, `clip`, `inside`, `HEAD_BYTES` | The small readers the transcripts of both agents share: one line as a JSON object, a title cut to one line, whether a folder lies under another, and how much of a transcript's start is read. A leaf: the Claude Code and Codex session readers import it. |
| `core/accounts/providers.ts` | `providers()`, `providerFor(profile)`, `providerById`, `activeProfiles`, `currentProfile`, `ownerOf`, `verifyProviderConfigs`, the `Provider` type | The one shape of what differs between Claude and ChatGPT (folder, what it shares, sign-in, usage, checks), and the list of providers: a provider left out of it is off everywhere. Nothing outside `core/accounts/` imports a provider's own files, and nothing outside `providers/` branches on which provider a profile has; `test/boundaries.test.ts` checks both. |
| `core/accounts/account-labels.ts` | `accountLabels()`, `accountColors()` | How the lists of sessions name and paint each account: the profile and email of each login, and the profile's color. Ids, emails and colors only. |
| `core/accounts/provider-labels.ts` | `LABELS` | What each provider is called in messages. A leaf: it imports no adapter. |
| `core/accounts/profiles.ts` | `setUpProfile`, `dropProfile`, `installProfiles`, `verifyProfiles`, `verifyLogins`, `launcherDir` | The profiles of the machine, one per account the person holds, each with a real config folder of its own: the configuration applied there and each Claude profile's Desktop app on Windows. |
| `core/accounts/folders.ts` | `folderFor`, `assignFolders`, `prepareFolder`, `ensureBaseAlias`, `moveLogins`, `requireFolders`, `setCurrent`, `withEnv`, `verifyFolder` | A folder per account (ADR 0010), the same for every provider: which profile uses which, making the agent's own path an alias to its account's folder, what it shares by link, the move of the logins earlier versions kept in a vault, and the current account with its variable. |
| `core/accounts/base-alias.ts` | `defaultBaseAlias`, `setBaseAlias`, the `BaseAlias` type, `linkBaseAlias`, `wslBaseAlias`, `fstabLine`, `fstabWith`, `fstabWithout` | How `~/.claude` or `~/.codex` leads to the account's real folder: a junction on Windows, a symlink elsewhere, a bind mount recorded in `/etc/fstab` on WSL. The root commands, mount table and fstab are an adapter the tests fake. |
| `core/accounts/switch.ts` | `switchProfile({ name, here, expect, provider, peer })`, `peerSwitch` | The switch: writes down the account new sessions open in, and runs the same on the other side through an adapter. |
| `core/accounts/login.ts` | `loginProfile({ name, all })` | `login`: each provider's own sign-in in a temporary folder, the check that the account is the profile's, and the login put in its folder. |
| `core/accounts/vault.ts` | `withLoginLock(fn)`, `writePrivate`, `vaultDir` | The lock and whole-file writes every change to a login takes, and where earlier versions kept the logins. |
| `core/accounts/usage-refresh.ts` | `refreshUsage({ force })`, `fetchUsage(profile)` | Asking each provider for its profiles' usage the same way: the pacing between asks, the backoff after a failure, the record kept and the report. |
| `core/accounts/usage-record.ts` | `readRecord`, `writeRecord`, `BACKOFF_MS` | The last usage reading per profile, `<state>/usage/<profile>.json` (`<profile>.chatgpt.json` for a ChatGPT profile), each provider's in its own shape. |
| `core/accounts/usage.ts` | `profileUsage(profile, now)`, `normalize(cache, now)`, `pace(window, now)`, `thresholdAlerts(list, levels)`, `avatarState`, `usageLines`, `shortLines` | The usage of a profile normalized into windows (session, week, per-model week), with the pace, the 70% and 90% notices, the states (not signed in, no data, stale) and the lines the views print. Takes "now" as an argument, so the tests fix it. |
| `core/accounts/snapshot.ts` | `readAll(now)`, `usageJson(list, now)`, `startAnswer`, `watchPeer` | The usage of every profile for every surface: each provider reads its own, in the providers' order, and this module puts them together with the current account of each side. The versioned JSON of `usage --json` and the `start` API. |
| `core/accounts/spend.ts` | `spendReport`, `readSpend`, `recordHistory`, `readHistory` | `usage --spend`: the history of each window's %, the tokens in Claude Code's transcripts on both sides, and what 1% costs. |
| `core/accounts/prices.ts` | `costOf(model, tokens)` | The API's prices, in one place, for the spend. |
| `core/accounts/providers/claude.ts` | `claude` (default export, a `Provider`) | Claude: its folder (`.credentials.json`, and the `oauthAccount` of its `.claude.json`), what it shares, the sign-in, its checks. |
| `core/accounts/providers/claude-store.ts` | `loginIn`, `placeLogin`, `vaultLogin`, `profilePlan`, `loginMark` | A Claude login in a folder: whose it is, and writing one. |
| `core/accounts/providers/claude-usage.ts` | `askClaude`, `liveUsage(name)`, `httpFetcher` | Live usage (ADR 0003): Anthropic's OAuth usage endpoint with the profile's login, renewed only once expired and written back under the login lock. The network is an adapter; the tests pass a fake one. |
| `core/accounts/providers/claude-snapshot.ts` | `readClaudeUsage`, `readClaudeSlots` | Claude's part of the snapshot: Claude Code's caches and the live records, the newer winning, and the other side's caches when `machine.json` knows it. |
| `core/accounts/providers/codex.ts` | `codex` (default export, a `Provider`), `commitUnderLock` | ChatGPT (ADR 0007): its folder, a `CODEX_HOME` with its `auth.json`, written under Codex's lock, what it shares, the sign-in, the daemon restart, its checks. |
| `core/accounts/providers/codex-store.ts` | `loginIn`, `vaultLogin`, `codexProfiles`, `codexLoginMark` | A ChatGPT login in a folder, and whose it is. |
| `core/accounts/providers/codex-usage.ts` | `askCodex`, `askRateLimits`, `normalizeRateLimits`, `codexLiveUsage`, `readCodexUsage` | Live usage of the ChatGPT profiles through `codex app-server` (`account/rateLimits/read`), in each profile's own `CODEX_HOME`. The app-server is a `SpawnAppServer`; the tests pass a fake script. |
| `core/accounts/providers/codex-config.ts` | `installCodex`, `verifyCodexConfig`, `codexHome`, `codexOnPath` | What `install` puts in Codex's configuration: the instructions with the rules at the end. |
| `core/machine/machine-state.ts` | `loadWorkspaces`, `registerWorkspace`, `untrackWorkspace`, `loadProfiles`, `saveProfile`, `removeProfile`, `stateDir` | What dotagents remembers about this machine, outside the repository. Every file has a format version and is checked when read: a broken file, or one from a newer dotagents, stops the command instead of being overwritten. |
| `core/machine/log.ts` | `log`, `logChange`, `logFile`, `mask` | The logs of what runs on its own, one text file each in `<state>/logs/`, with credentials and email addresses masked ([Logs](logs.md)). |
| `core/common.ts` | file actions (`ensureDirLink`, `ensureFile`, `writeGenerated`, `ensureJsonKey`…), `runWithSpinner`, `parseArgs` | Junctions on Windows and symlinks elsewhere, backups, dry run. |
| `core/output/output.ts` | `report`, `checkItem`, `checkWarn`, `section`, `header`, `finish`, `setRenderer`, `displayPath` | Every result becomes an event for the current renderer: the rail in a terminal, plain lines when piped, a list in the tests. The modules never print. |
| `core/output/theme.ts` | `colorLevel(env, isTTY)`, `backgroundOf(env)`, `painter(level, background)`, `ROLES`, `readableOn(hex, background)`, `badge(level)` | How dotagents looks, for every surface: the color level from the environment (`NO_COLOR`, `FORCE_COLOR`, `TERM`, the terminal), the background (`DOTAGENTS_THEME`, `COLORFGBG`, dark by default), the roles in Geist's palette (one hex per background, a basic color at 16 colors), a profile color's readable variant and the badge. |
| `core/state.ts` | `state`, `resetState` | The run: `--dry-run`, the counters behind the summary and the exit code, and the folder paths are shown relative to. |

Three decisions shape the modules:

- **A rule of the standard is written once.** Adding one means adding an item to the list in `core/workspace/workspace.ts`, with its `apply` and its `verify` next to each other.
- **Output is an event stream.** A module reports what happened (`report`, `checkItem`…) and never formats it; the renderer decides how it looks. A new output (`--json`, a full-screen view) is one more renderer, not a change in the modules.
- **Third-party installation is an adapter.** `applySkills` receives an `installer`: `npxInstaller` by default, a fake one in the tests. The order that matters (link `.claude/skills` first, install after) stays inside the skills module.

Every action is idempotent: it looks at what is there, does nothing when it is already right, and reports `ok`. That is what makes `--dry-run`, repeated runs and `update --all` safe.

## Development

```bash
npm install
npm test                 # type check (tsc, strict) + unit tests (node:test)
node cli.ts --help      # run without npm link
```

**Unit tests** (`test/`) go through the modules' interfaces on real temporary folders: applying and verifying a workspace, idempotency, dry run, links versus copies, wrapping a repository, third-party skills through a fake installer (no network), git exclusion inside a real repository, the global install with a temporary home folder, and the `move-sessions` and `archive` scripts against a temporary Claude Code data folder. They run in a couple of seconds.

**CI** runs on every push that touches the code:

- **Validate skills:** runs [skills-ref](https://github.com/agentskills/agentskills/tree/main/skills-ref) on every skill in `skills/`.
- **Test scripts:** on Linux, Windows and macOS, it:
  - runs `npm test` and links the command;
  - runs every command end to end, including real `npx skills` installations and `new` with local repositories;
  - checks that a second run changes nothing.

**Commits** follow the commit convention: gitmoji plus Conventional Commits, one line in English, no co-author trailer.

**The brand and the README's captures:**

- `assets/dotagents.svg` is the symbol, the face `..` on a `#171717` square.
- `assets/readme/` holds the README's diagrams, each light and dark, made by `node scripts/readme/generate.mjs`.
- `assets/dotagents-core-lockup-light.svg` and `-dark.svg` are the symbol with "dotagents-core" in Geist Mono 600 (the script also writes the dotagents-config lockup, which goes to that repository), the text as outlines, since GitHub shows SVGs through `<img>`, which loads no web fonts. To make them again, download the font and run `scripts/lockup.py` with fontTools:

  ```bash
  curl -sA "Mozilla/4.0" "https://fonts.googleapis.com/css2?family=Geist+Mono:wght@600" | grep -o 'https://[^)]*' | head -1 | xargs curl -so /tmp/geistmono600.ttf
  uvx --from fonttools python -I scripts/lockup.py /tmp/geistmono600.ttf assets
  ```

- `docs/media/` holds the captures at the top of the README, drawn by `npm run media` (`scripts/media.ts`) from the same lines `usage` prints, for sample profiles at a fixed moment. `test/media.test.ts` fails when they no longer match the views: run `npm run media` after changing the views or the theme.

**Changing a profile icon:** edit `config/assets/claude-<name>.svg`, then rebuild the `.ico` (16 to 256 px) and run `dotagents install` on Windows:

```bash
uvx --from cairosvg==2.7.1 cairosvg assets/claude-<name>.svg -o /tmp/icon.png -W 256 -H 256
uv run --no-project --with pillow==12.0.0 python -c "from PIL import Image; Image.open('/tmp/icon.png').save('assets/claude-<name>.ico', sizes=[(s, s) for s in (16, 24, 32, 48, 64, 128, 256)])"
```

**Adding a command:** write `surfaces/cli/<group>/<name>.ts` (`accounts`, `workspace` or `machine`, its group in the help) exporting a `Command` (name, usage, summary, group, `run`), add it to `COMMANDS` in `cli.ts` (the order is the help's order), and describe it in [Commands](commands.md) and in the table of the README.

**Adding a rule to the workspace standard:**

1. Add an item to `STANDARD` in `core/workspace/workspace.ts` with `apply` and `verify`.
2. Add a test in `test/workspace/workspace.test.ts`.
3. Describe the rule in `standards/` and in [What init creates](workspaces.md#what-init-creates) and [What check verifies](workspaces.md#what-check-verifies).

**After changing a command,** update [commands.md](commands.md), and the summary table in the [README](../README.md#commands-at-a-glance) when the command list changes.
