// The small readers both agents' transcripts share (Claude Code's sessions and Codex's rollouts), so
// a fix to how a line is read or a title is cut is made once.

import path from "node:path";

// How much of a transcript's start is read to summarize it.
export const HEAD_BYTES = 256 * 1024;

// One line as a JSON object; null for a line that is not one (broken, a number, an array).
export const parseLine = (text: string): Record<string, any> | null => {
  try {
    const obj = JSON.parse(text);
    return typeof obj === "object" && obj !== null && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
};

// A title in one line of at most max characters, cut with an ellipsis.
export const clip = (text: string, max: number) => {
  const flat = text.split(/\s+/).filter(Boolean).join(" ");
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
};

// Whether child is parent or lies under it.
export const inside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
