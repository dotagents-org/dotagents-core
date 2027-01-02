// What an agent's prompt holds (core/host/prompt.ts), on screens drawn as the agents draw them.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { promptEmpty, promptHolds } from "../../core/host/prompt.ts";

const { Terminal } = createRequire(import.meta.url)("@xterm/headless");

// A screen with its lines, then the cursor put at x, y
async function screen(lines: string[], x: number, y: number, before = "") {
  const term = new Terminal({ cols: 40, rows: 8, scrollback: 100, allowProposedApi: true });
  await new Promise<void>((resolve) => term.write(`${before}\x1b[H\x1b[2J${lines.join("\r\n")}\x1b[${y + 1};${x + 1}H`, resolve));
  return term.buffer.active;
}
const RULE = "─".repeat(40);
const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;

test("a prompt is empty with nothing after its mark, or only the agent's dimmed hint", async () => {
  assert.equal(promptEmpty(await screen([RULE, "❯ ", RULE], 2, 1)), true);
  assert.equal(promptEmpty(await screen([RULE, "❯\u00a0", RULE], 2, 1)), true);
  assert.equal(promptEmpty(await screen([RULE, `❯ ${dim('Try "fix the tests"')}`, RULE], 2, 1)), true);
  assert.equal(promptEmpty(await screen(["", `› ${dim("Ask Codex to do anything")}`, "", "  gpt  ~/work"], 2, 1)), true);
  assert.equal(promptEmpty(await screen([RULE, "❯ ", RULE], 2, 1, "old line\r\n".repeat(30))), true, "with lines scrolled above");
});

test("a draft, a question, a menu, shell mode or a shell is not an empty prompt", async () => {
  assert.equal(promptEmpty(await screen([RULE, "❯ draft", RULE], 7, 1)), false);
  assert.equal(promptEmpty(await screen([RULE, "❯ draft", RULE], 2, 1)), false, "the cursor back at the start");
  assert.equal(promptEmpty(await screen([RULE, "❯ ", "  two", RULE], 2, 1)), false, "the first line empty");
  assert.equal(promptEmpty(await screen([" Do you want to proceed?", " ❯ 1. Yes", "   2. No"], 1, 1)), false);
  assert.equal(promptEmpty(await screen(["› 1. Update now", "  2. Skip"], 2, 0)), false);
  assert.equal(promptEmpty(await screen([RULE, "! ", RULE], 2, 1)), false);
  assert.equal(promptEmpty(await screen(["$ "], 2, 0)), false);
});

test("the prompt holds a command only when it is whole and alone, wrapped or not", async () => {
  assert.equal(promptHolds(await screen([RULE, "❯ /rename fix login", RULE], 19, 1), "/rename fix login"), true);
  assert.equal(promptHolds(await screen([RULE, "❯ /rename a name that takes", "  two lines", RULE], 11, 2), "/rename a name that takes two lines"), true);
  assert.equal(promptHolds(await screen([RULE, "❯ /rename fix lo", RULE], 16, 1), "/rename fix login"), false, "not all there yet");
  assert.equal(promptHolds(await screen([RULE, "❯ draft /rename fix login", RULE], 25, 1), "/rename fix login"), false);
});
