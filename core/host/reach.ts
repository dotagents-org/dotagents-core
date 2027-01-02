// The running host, for a command that asks it for something: found through the file it leaves, and
// greeted as one that only watches, so it doesn't keep the owner's sessions running.

import fs from "node:fs";
import { stateDir } from "../machine/machine-state.ts";
import { type Channel, type Message, PROTOCOL, connect, endpointFile } from "./host.ts";

export const HELLO_MS = 3000;

// Undefined when no host answers, or the one that does lacks the capability.
export async function reach(owner: string, capability: string, onMessage: (msg: Message) => void, onLost: () => void): Promise<Channel | undefined> {
  let socket: unknown;
  try {
    socket = JSON.parse(fs.readFileSync(endpointFile(stateDir()), "utf8")).socket;
  } catch {
    return undefined;
  }
  if (typeof socket !== "string") return undefined;
  let greeted: (msg?: Message) => void = () => {};
  const answer = new Promise<Message | undefined>((resolve) => (greeted = resolve));
  const timer = setTimeout(greeted, HELLO_MS);
  try {
    const link = await connect(socket, (msg) => (msg.type === "hello" || msg.type === "refused" ? greeted(msg) : onMessage(msg)), () => (greeted(), onLost()));
    link.send({ type: "hello", protocol: PROTOCOL, owner, watch: true });
    const hello = await answer;
    if (hello?.type === "hello" && hello.capabilities?.includes(capability)) return link;
    link.destroy();
  } catch {
    // a file left by a host that is gone
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}
