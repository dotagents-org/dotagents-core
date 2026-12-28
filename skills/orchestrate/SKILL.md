---
name: orchestrate
description: Hand a task to another Claude Code or Codex agent with `dotagents agent`, and bring its answer back. Use when asked to delegate a task, to get Codex's or Claude's opinion or review, or to have two agents work until they agree.
metadata:
  version: "1.1.0"
---

# Orchestrate

You direct another agent: you write its task, wait for its answer and decide what comes next. The user asked for it; don't delegate on your own initiative.

For a search or a check inside your own task, use your native subagents. Use `dotagents agent` for the other vendor, or for a whole task with a conversation of its own.

## Commands

```bash
id=$(dotagents agent start codex --file task.md)  # or claude; --read-only when it shouldn't change files
dotagents agent wait "$id"                        # prints the answer
dotagents agent send "$id" --file reply.md        # the next message, same conversation; then wait again
dotagents agent stop "$id"
dotagents agent list
```

- In a session of the dotagents sidebar, the agent opens beside yours, where the user sees it and can type to it. Leave it open when it is done: the user closes it, or asks you to `stop` it, which closes it.
- An agent that seems stuck may be waiting for the user, on a permission or a question on its screen: tell them.
- `wait` can take long: run it in the background if your shell tool can, or pass `--timeout <seconds>` under your tool's limit and repeat while it exits 124.
- Exit 1 is a failure, with the reason. Tell the user; don't retry blindly.
- Write the files in your scratch folder, not in the project.

## The task

The agent knows nothing of your conversation. Write what to do, the files to read, the constraints the user gave, what done means (a command that passes, when there is one) and what to answer: a short summary, what changed, and what it couldn't decide. `wait` prints only its last message: ask for the whole answer there.

One agent writes in a folder at a time: while it changes files, you don't. Pushing, merging and anything on GitHub stays with you and the user.

## Delegate

Start it, wait, then check the result yourself: read the diff and run the tests. Send what is missing to the same agent.

## Review

1. Start the other vendor with `--read-only`. Give it the goal, the diff (or the command that shows it) and the test results. Ask for findings with file, line and whether each one blocks, and for a last line `approve` or `revise`.
2. Check each blocking finding yourself, in the code or with a test, before you accept it: the other agent can be wrong, and agreeing just to get an approval hides the problem. Fix the ones that hold. For one that doesn't, write why, with the evidence.
3. Send back what changed and your reasons, and wait. Repeat until it approves.
4. When it keeps a finding you refused, stop and ask the user, with both sides in a few lines. Send the decision to the agent.

## Report

Tell the user what each agent did, what they disagreed on and what you checked yourself.
