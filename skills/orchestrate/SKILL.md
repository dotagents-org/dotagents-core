---
name: orchestrate
description: Hand a task to another Claude Code or Codex agent with `dotagents agent`, whatever the task, and bring its answer back. Use when asked to delegate a task, to get another agent's work or opinion, or to have agents work in a loop until something is done or they agree.
metadata:
  version: "1.2.0"
---

# Orchestrate

You direct another agent: you write its task, wait for its answer and decide what comes next. The task can be anything the user asks for: implement, research, test, write, review. The user asked for it; don't delegate on your own initiative.

For a search or a check inside your own task, use your native subagents. Use `dotagents agent` for the other vendor, or for a whole task with a conversation of its own.

## Commands

```bash
id=$(dotagents agent start codex --file task.md)  # or claude; --read-only when it shouldn't change files
dotagents agent wait "$id"                        # prints the answer
dotagents agent send "$id" --file reply.md        # the next message, same conversation; then wait again
dotagents agent stop "$id"                        # closes it; a later send opens the conversation again
dotagents agent list
```

- In a session of the dotagents sidebar, the agent normally opens as a session under yours, where the user can see it and type to it.
- An agent that seems stuck may be waiting for the user, on a permission or a question on its screen: tell them.
- `wait` can take long: run it in the background if your shell tool can, or pass `--timeout <seconds>` under your tool's limit and repeat while it exits 124.
- Exit 1 is a failure, with the reason. Tell the user; don't retry blindly.
- Write the files in your scratch folder, not in the project.

## The task

The agent knows nothing of your conversation. Write what to do, the files to read, the constraints the user gave, what done means (a command that passes, when there is one) and what to answer: a short summary, what changed, and what it couldn't decide. `wait` prints only its last message: ask for the whole answer there. Something that must keep running, such as a server, goes in the background, and the agent answers once it is ready.

One agent writes in a folder at a time: while it changes files, you and the others don't. Pushing, merging and anything on GitHub stays with you and the user.

## The cycle

1. Start it. Start independent tasks together, and don't do their work yourself meanwhile.
2. Wait, and check the answer yourself, in the files, the sources or by running something: the agent can be wrong. Judge it against what you asked: "it doesn't work, and here is why" can be the result.
3. Send what is missing to the same agent and go back to 2, or take the result.
4. Close it, as below.

## Loops

When the user wants agents to go on until something is true, repeat steps 2 and 3, with one agent or several, and keep them open until the end:

- First settle what ends the loop: a command that passes, a list that is empty, every agent agreeing. Put it in each task, and ask each answer to end with whether it holds and what is left.
- Each turn, send what changed, what is left and your reasons, with the evidence. The agents don't get each other's answers: you carry what one said to the next.
- Check the condition yourself before you end the loop, and don't agree with something wrong just to end it.
- There is no limit of turns. When a point comes back with nothing new on either side, ask the user, with both sides in a few lines, and send the decision to the agents.

## Close

Close an agent with `stop` once you no longer need it, also after a failure. Its conversation is kept, and reopening it is cheap. Keep it open only while:

- you expect to send it more, as during a loop;
- something it left running is still needed. Once it isn't, check that it really ended: `stop` may not reach it;
- it works, or waits for the user;
- the user is using it, or asked to keep it.

## Report

Once every answer the task depends on is in, tell the user what each agent did, what you checked yourself, what is still open, and which agents you left open and why.
