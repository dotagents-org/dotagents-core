// Renames a conversation open in the sidebar: dotagents host types the agent's own /rename in its
// prompt, so the agent keeps the name and nobody else writes in its transcript.

import type { Message, RenameResult } from "../host/host.ts";
import { reach } from "../host/reach.ts";

const ANSWER_MS = 5000; // more than the host waits for the prompt to show the command

// owner: whose sessions, as the sidebar names it. Undefined when the host doesn't answer, or is from
// before it could rename.
export async function renameOpen(owner: string, conversation: string, name: string): Promise<RenameResult | undefined> {
  let answer: (result?: RenameResult) => void = () => {};
  const answered = new Promise<RenameResult | undefined>((resolve) => (answer = resolve));
  const link = await reach(owner, "rename", (msg: Message) => msg.type === "renamed" && answer(msg.result), () => answer());
  if (!link) return undefined;
  const timer = setTimeout(answer, ANSWER_MS);
  try {
    link.send({ type: "rename", conversation, name });
    return await answered;
  } finally {
    clearTimeout(timer);
    link.destroy();
  }
}
