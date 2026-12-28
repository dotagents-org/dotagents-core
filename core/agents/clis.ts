// How each agent's command runs one turn with no terminal: its arguments, and what its output means.
// The task goes in through stdin, so nothing the user wrote is ever quoted for a shell.

import type { ProviderId } from "../machine/machine-state.ts";

export type AgentId = "claude" | "codex";

// conversation: the CLI's own id for it, which the next turn resumes.
export type Outcome = { conversation?: string; answer?: string; error?: string };

export type Cli = {
  provider: ProviderId; // whose current account it opens in
  args(turn: { first: boolean; conversation: string; readOnly: boolean }): string[];
  // What the output says so far; asked again as it grows, so a half-written last line is ignored.
  read(output: string): Outcome;
};

const objects = (output: string) =>
  output.split("\n").flatMap((line) => {
    try {
      const value = JSON.parse(line);
      return value && typeof value === "object" ? [value] : [];
    } catch {
      return [];
    }
  });

export const CLIS: Record<AgentId, Cli> = {
  claude: {
    provider: "claude",
    args: ({ first, conversation, readOnly }) => ["-p", "--output-format", "json", first ? "--session-id" : "--resume", conversation, ...(readOnly ? ["--permission-mode", "plan"] : [])],
    read(output) {
      const result = objects(output).findLast((o) => o.type === "result");
      if (!result) return {};
      const text = typeof result.result === "string" ? result.result : "";
      return result.is_error ? { error: text || String(result.subtype) } : { answer: text };
    },
  },
  // Codex picks the conversation's id itself, and says it first. `exec resume` has no --sandbox, so
  // both turns set it the same way.
  codex: {
    provider: "chatgpt",
    args: ({ first, conversation, readOnly }) => ["exec", ...(first ? [] : ["resume"]), "--json", ...(readOnly ? ["-c", "sandbox_mode=read-only"] : []), ...(first ? [] : [conversation]), "-"],
    read(output) {
      const outcome: Outcome = {};
      for (const event of objects(output)) {
        if (event.type === "thread.started") outcome.conversation = event.thread_id;
        else if (event.type === "item.completed" && event.item?.type === "agent_message") outcome.answer = event.item.text;
        else if (event.type === "turn.failed") outcome.error = event.error?.message ?? "the turn failed";
      }
      return outcome;
    },
  },
};

export const isAgent = (name: string): name is AgentId => Object.hasOwn(CLIS, name);
