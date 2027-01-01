# The start API

`dotagents start` serves a local API, which the [dotagents sidebar](https://github.com/dotagents-org/dotagents-sidebar) reads: the accounts' usage and state, which are the current ones, and a few actions. This page is its contract. The command itself is in [Commands](commands.md#dotagents-start); the code is `surfaces/web/server.ts` (the server) and `core/accounts/snapshot.ts` (`startAnswer`, the data).

## Reaching it

- It listens on `127.0.0.1` only, on port 7337 or the next free one (`--port 0` picks any). The port, the token and the pid are in `<state>/start.json` (mode 0600), which is removed when the server stops; one server per side of the machine.
- A request must be addressed to `127.0.0.1:<port>` or `localhost:<port>`; anything else answers 403, so a page elsewhere can't reach it through DNS rebinding.
- Every `/api/` request needs the token. The header is `x-dotagents-token: <token>`; a GET (the events stream, which `EventSource` can't give a header) may also take `?token=`. Actions take the header only, since a URL ends up in logs and history. Without it: 401.
- Only `/api/` exists. Anything else is 404. Answers carry `cache-control: no-store`.

## Reads

| Request | Answers |
|---|---|
| `GET /api/usage` | The data below, as JSON. |
| `GET /api/sessions?under=<folder>` or `?all=1` | `{ "apiVersion": 3, "sessions": [...], "warnings": [...] }`: the Claude Code and Codex sessions started inside the absolute folder `under`, or of every project, on both sides, newest first. Each session is the object `dotagents sessions --json` prints (`id`, `agent`, `side`, `title`, `cwd`, `started`, `ended`, `bytes`, `accounts`, `shared`, `running`, `file`); `warnings` are what the listing could not read. 400 without one of the two, or with an `under` that is not an absolute existing folder. The other side is read through the peer, which can take seconds, and its sessions count as running by their last write alone, as in `sessions --json`. It does not wait for a switch or a refresh: the listing runs in a process of its own, so a slow or silent other side never holds up the usage, the events or the actions. A server that predates it answers 404. |
| `GET /api/events` | A `text/event-stream` of the same data. It sends `retry: 3000`, then one `event: usage` with `data:` the JSON at once, then another whenever something other than `generatedAt` changes (checked every 2 seconds), and a `: keepalive` comment every 15 seconds. |

Every answer and every event starts with `"apiVersion"` (see [The version rule](#the-version-rule)). When the data can't be read (a state file being written, a bad one), the answer is `{ "apiVersion": 3, "error": "<why>" }` and the server keeps running; the next read tries again.

## The data (apiVersion 3)

```json
{
  "apiVersion": 3,
  "version": 2,
  "generatedAt": "2026-11-16T12:00:00.000Z",
  "profiles": [
    { "name": "claude", "provider": "claude", "plan": "team", "color": "#D77655", "default": true,
      "account": { "name": "Ana", "email": "ana@example.com" },
      "state": "ok", "fetchedAt": "2026-11-16T11:59:10.000Z", "source": "live", "avatar": "ok", "working": false,
      "activity": { "working": 0, "waiting": 0 },
      "windows": [{ "kind": "session", "pct": 72, "resetsAt": "2026-11-16T15:17:00.000Z", "reset": false, "elapsedPct": 34,
                    "projection": { "atResetPct": 210, "runsOutAt": "2026-11-16T12:40:00.000Z" } }] },
    { "name": "chatgpt", "provider": "chatgpt", "plan": "team", "color": "#7B61A8", "account": null,
      "state": "no-data", "fetchedAt": null, "windows": [], "avatar": "asleep", "working": false }
  ],
  "sides": ["WSL", "Windows"],
  "peer": { "name": "Windows", "up": true },
  "slots": { "claude": { "WSL": "claude", "Windows": "claude" }, "chatgpt": { "WSL": "chatgpt" } },
  "current": { "claude": { "profile": "claude", "state": "ok" }, "chatgpt": { "profile": "chatgpt", "state": "asleep" } }
}
```

Top level:

| Field | Meaning |
|---|---|
| `apiVersion` | The format of this answer; `3`. |
| `version` | The format of the usage data, the same as `usage --json`'s `version` (`2`). |
| `generatedAt` | When it was read, ISO. |
| `profiles` | Every profile, Claude's first, then Codex's. Within each provider, this side's current one first, then the other side's, then the rest in the order of `profiles.json`. |
| `sides` | The sides of the machine, this one first; one entry when no other side was found by `install`. |
| `peer` | The other side: `{ "name", "up" }`. Absent without one. When it is not `up` it isn't read at all, and WSL is never started for it. |
| `slots` | The current profile of each side, the one new sessions open in there, per provider: `{ "claude": { "<side>": "<profile>" }, "chatgpt": { ... } }` (the name is from when it was the one login in the agent's folder). Both keys are always there; a side with no profile, the other side when its current account is none of this side's, or while it is down, is left out. |
| `current` | The current account per provider, below. |

A profile:

| Field | Meaning |
|---|---|
| `name`, `color` | The profile's name and its `#RRGGBB` color. |
| `provider` | `claude` or `chatgpt`. |
| `account` | Whose account it is: `{ "name", "email", "org"? }`, as the provider keeps them with the login on this side, `name` and `email` `""` when not told. `org` is the organization's name, only for a Claude Team or Enterprise account; a ChatGPT login tells none. The whole field is `null` when it isn't signed in here. Not in `usage --json`. |
| `plan` | The plan, or `null` when unknown. Claude: `subscriptionType` in the credentials Claude Code keeps next to the tokens (`.credentials.json` in the profile's folder); only that field is read, and it is `null` where the credentials aren't in a file (the macOS keychain). Codex: the plan the live usage recorded, else `chatgpt_plan_type` in the id_token of its login. |
| `seat` | Claude only, and only when Claude Code keeps it with the login: the seat type of a Team or Enterprise plan (`seatTier` in `.claude.json`, such as `team_standard`), from the same copy as `plan`. Absent otherwise; OpenAI tells none. |
| `default` | `true` on the profile whose shortcut opens the provider's standard Desktop app on Windows. Absent on other profiles. |
| `state` | `ok`, `stale` (older than 6 hours), `no-data` (signed in, nothing was read yet), `not-signed-in` or `other-account` (the cache is of an earlier sign-in; Claude only). |
| `fetchedAt` | When the numbers were read, ISO, or `null`. |
| `windows` | The usage windows, empty when there are no numbers (never 0% made up). Each: `kind` (`session`, `week` or `model-week`, with `model`), `pct`, `resetsAt` (ISO or `null`), `reset` (the reset time has passed), `elapsedPct` (how much of the window has gone by) and `projection` (`{ atResetPct, runsOutAt? }`, `{ from }` while the window is young, or `null`). Codex has `session` and `week` only. |
| `avatar` | The state to show: the most urgent of `error`, `limit`, `waiting`, `warn`, `ok`, `asleep`. |
| `working` | A session works on the profile. Only a Claude profile can have it `true`. |
| `source` | `cache` (Claude Code's) or `live` (asked of Anthropic, or of `codex app-server`); present with numbers. |
| `from` | The other side's name, when the numbers came from there (Claude or ChatGPT). |
| `activity` | `{ working, waiting }`: the profile's running sessions, for a Claude profile, both sides counted. |
| `error` | Why the last live ask failed; the numbers shown are older than it. |

Nothing in the usage answer carries a token, an account id or the ChatGPT user id; it does carry each account's name, email and organization. `GET /api/sessions` carries more: each session's `accounts` has the Claude account uuid or ChatGPT user id that ran it, and a `label` that may hold an email (`work (me@example.com)`), as `dotagents sessions --json` prints them. That is acceptable for the same reason the rest of the API is: it answers only on `127.0.0.1`, to its own Host, with the token. No token or credential is in it.

`current` is `{ "claude": { "profile", "state" } }` and, only when there is at least one ChatGPT profile, `"chatgpt"` with the same shape. Each provider picks, of the current profiles of the two sides, the one with the most urgent avatar state. When the states tie, this side's wins. With none, `profile` is the brand `"dotagents"`, in the most urgent state among all of that provider's profiles (`asleep` with none).

## Actions

`POST /api/<action>`, the token in the header, `content-type: application/json`, a JSON body of at most 4096 bytes. A GET on an action answers 405. Each answers `{ "apiVersion": 3, "ok": <bool>, "detail": "<text>" }` with the status below; a refusal before the action (401 token, 400 not JSON, 413 too big, 415 not JSON content type) is plain text. Only one switch or refresh runs at a time; the others wait.

| Action | Body | Does | Answers |
|---|---|---|---|
| `switch` | `{ "profile": "<name>", "provider"?: "claude" \| "chatgpt", "side"?: "<side>" }` | [`switch`](commands.md#dotagents-switch) to the profile, Claude or Codex alike (each provider has its own current one). Without `side`, on both sides; with this side's name, `--here`; with the other side's name, only there, by running `dotagents switch <name> --here` on it. | 200 `now <name>` (`<side>: <name>` for the other side), with `next` when the current account changed: the line the `switch` command ends with, that new sessions open in it and the ones already open stay in their account until restarted); 404 `no such profile` or `no such side`; 502 with what failed (on the other side, why that side couldn't), and `next` when this side's account changed before the other side failed; 409 when the switch itself refuses (the profile isn't signed in, say). |
| `desktop` | `{ "profile": "<name>", "provider"?: "claude" \| "chatgpt" }` | Opens the profile's Desktop app (Windows): Claude Desktop for a Claude profile, the ChatGPT app for a ChatGPT one. | 200; 404 `no such profile`; 409 when it can't open. |

`provider` names which profile when a Claude and a ChatGPT profile share the name; without it such a name answers 409 `<name> is both a claude and a chatgpt profile; ...`, and an unknown provider 404 `no such profile`. It is optional otherwise, so a client that never sends it keeps working.
| `refresh` | `{}` | Runs a usage update for both providers, subject to the normal interval and error backoff. | 200; 502 with each failure as `<target>: <why>`. |

Two more act on one session, each `{ "id": "<session id>", "agent": "claude" | "codex", "side"?: "<side>", ... }`, `id` the UUID and `side` the name the list gives. The same conversation can be on both sides: without a `side` it answers 409 for both actions, and with one only that side's copy is used. They answer `{ "apiVersion": 3, "ok": <bool>, ... }`; 400 for an `id`, `agent` or `under` that is not what it should be, 404 `no such session`. They do not wait for the queue of the switch and the refresh, and they run in a process of their own, as the listing does.

| Action | Body | Does | Answers |
|---|---|---|---|
| `sessions/archive` | `{ "id", "agent", "side"?, "under": "<absolute folder>" }` | Writes what the [`archive` skill](skills.md) writes for the session into `<under>/.artifacts/sessions/`, created when missing; a session of the other side is read through the peer path, and its Claude account names come from that side's folder. A Codex session is named after this side's usage records only. Archiving again overwrites. | 200 with `path`, the file written; 409 with the script's own error. |
| `sessions/delete` | `{ "id", "agent", "side"?, "confirmed"? }` | Deletes the session as `sessions rm --yes` does, with everything its agent keeps for it. `"confirmed": true` says a person was asked and said yes: a session that only may still be open (written in the last 10 minutes, or on a side whose processes can't be seen) is deleted too. | 200; 409 `<id8> is still running` or `may still be open`, with `close it first` or `confirm in a terminal to delete it` (a session seen running is refused even when confirmed; without `confirmed`, so is one that may still be open), or when the same conversation is on both sides and no `side` was given. Both actions also answer 409 when it is the archive script that refuses (its own error), and 500 when the work itself fails. |

The other side's switch needs a dotagents there that knows the profile: a ChatGPT profile switched on a side whose dotagents is older, or without that profile, answers 502 with that side's own message.

## The version rule

`apiVersion` is the format of what the server says, apart from `version` of the usage data inside it. A client that doesn't know the version it gets refuses it instead of misreading it. The number goes up only with a change an older client would misread; adding a field doesn't. Version 2 added the ChatGPT profiles, `plan`, and `slots` and `current` per provider: a client of version 1 would take a ChatGPT profile for a Claude one. Version 3 named the ChatGPT provider `chatgpt`, where it was `codex`, in `provider` and in the keys of `slots` and `current`: a client of version 2 would not find those profiles.
