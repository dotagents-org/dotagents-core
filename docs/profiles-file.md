# The profiles file

`profiles.json` lists the profiles added on a machine, each an account the person holds: a Claude account or, from version 2, a ChatGPT one for Codex (named `chatgpt` from version 3). It is the contract between the parts of dotagents that share the profiles: `dotagents profile add/remove` writes it, and everything else (installing the configuration into each profile's config folder, pointing each profile's memory at a workspace, `switch`, `usage`, `start`) reads it. Another tool that reads or writes it follows this page.

## Where

`profiles.json` in the machine's state folder: `$DOTAGENTS_STATE_DIR`, or `~/.dotagents`. The file is absent until a profile is added: the account signed in in the agent's own folder isn't in it. A reader adds that account by itself, named `claude` or `chatgpt`, unless a profile of that provider has the agent's own folder or that name.

## Format

```json
{
  "version": 4,
  "profiles": [
    { "name": "work", "configDir": "/home/me/.claude", "color": "#D77655", "default": true },
    { "name": "personal", "configDir": "/home/me/.dotagents/accounts/personal/claude", "color": "#376B80" }
  ]
}
```

| Field | Type | Meaning |
|---|---|---|
| `version` | number | The format: `4`, since each profile has a folder of its own. `1` to `3` are earlier ones, where the profiles of a provider shared one; `install` brings them to `4`. |
| `profiles` | array | The profiles, in the order they were added. |
| `name` | string | The profile's name: lowercase letters, digits and dashes. Unique. |
| `configDir` | string | The account's folder, an absolute path: what `CLAUDE_CONFIG_DIR` or `CODEX_HOME` is set to. For a profile in the agent's own folder (`~/.claude`, `~/.codex` or `$CODEX_HOME`), the agent is opened with the variable away. No two profiles share one. |
| `color` | string | Its color, `#RRGGBB`. |
| `default` | boolean, optional | `true` on the profile the normal Desktop app of its provider opens (Claude Desktop, or the ChatGPT app); at most one per provider. Absent otherwise. |
| `provider` | string, optional | Whose account it holds and which agent it opens: `claude` (a Claude account, for Claude Code) or `chatgpt` (a ChatGPT account, for Codex). Absent means `claude`, and a writer leaves it out for a Claude profile. |

## Rules

- A reader takes only the fields above and ignores any other.
- A file whose `version` is higher than the reader knows is not read: the reader stops and says to update. A file that isn't valid JSON, or has an entry without `name`, `configDir` or `color` as strings, stops it too. Neither is ever read as empty and overwritten.
- A writer writes the whole file, `version` first, with two-space indentation and a final newline.
- A change an older reader would misread raises `version`. A folder per profile is one: an older `install` would put every profile back on one folder. A file written at version 2 by a build from before the provider was named `chatgpt` holds `"provider": "codex"`: change those to `"chatgpt"` by hand, on each side.
- A reader that works only on Claude Code's files (the configuration, the memory, the Claude logins and usage) skips the profiles whose `provider` isn't `claude`.

## The current accounts

`current.json`, next to it, says which profile of each provider new sessions open in. [`switch`](commands.md#dotagents-switch) writes it; whoever opens a session reads it each time, as the dotagents sidebar does.

```json
{
  "version": 1,
  "claude": { "profile": "personal", "env": { "CLAUDE_CONFIG_DIR": "/home/me/.dotagents/accounts/personal/claude" } },
  "chatgpt": { "profile": "work", "env": { "CODEX_HOME": null } }
}
```

`env` is what to change in the agent's environment: set the variable, or remove it when it is `null`. A provider that is absent has no account chosen: leave the environment as it is.
