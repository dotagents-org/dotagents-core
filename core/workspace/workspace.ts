// The workspace module: the .agents/ and .artifacts/ standards as one list of items, each with
// how to apply it and how to verify it, side by side. `init`, `new` and `update --all` apply the
// list; `check` verifies it. A new rule of the standard is one more item here, never two edits
// in two places.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { projectFiles } from "../claude-code.ts";
import { createFromTemplate, ensureDir, ensureDirLink, ensureJsonKey, lstat, realpath, samePath } from "../common.ts";
import { checkItem, checkWarn, report, section } from "../output/output.ts";
import { state } from "../state.ts";
import { AGENT_FILES, ensureExcluded, gitRepoOf, isRepoRoot, removeExcluded, trackedAgentFiles, untrackedAgentFiles } from "./git.ts";
import { applyMemory, verifyMemory } from "./memory.ts";
import { defaultConfigDir } from "../claude-code.ts";
import { applySkills, verifySkills, type Skill } from "./skills.ts";
import type { Installer } from "./thirdparty.ts";

// Relative to the workspace root, with forward slashes (Claude Code ignores backslashes on
// Linux, macOS and WSL).
const PLANS_DIR = ".artifacts/plans";
const FIXED_ARTIFACTS = ["sessions", "plans"];

// .artifacts/session-archives/ became .artifacts/sessions/: moved once, when sessions/ is
// missing or still empty.
function moveLegacySessions(ws: string) {
  const from = path.join(ws, ".artifacts", "session-archives");
  const to = path.join(ws, ".artifacts", "sessions");
  if (!fs.existsSync(from)) return;
  if (fs.existsSync(to) && fs.readdirSync(to).length) return report("skipped", from, "sessions/ exists too: move these files into it");
  if (state.dryRun) return report("would move", from, "to .artifacts/sessions/");
  if (fs.existsSync(to)) fs.rmdirSync(to);
  fs.renameSync(from, to);
  report("moved", from, "to .artifacts/sessions/");
}

export function assertWorkspace(repo: string, ws: string) {
  if (!fs.existsSync(ws)) throw new Error(`Workspace not found: ${ws}`);
  const fromRepo = path.relative(repo, ws);
  // Inside the repository: same folder, or a relative path that doesn't climb out. On Windows a
  // different drive gives an absolute path, which is outside.
  if (fromRepo === "" || (!fromRepo.startsWith("..") && !path.isAbsolute(fromRepo))) {
    throw new Error("The workspace can't be the dotagents repository itself.");
  }
}

// Git repositories directly inside the workspace. The recommended layout keeps the agent files
// at a root that is not a repository, and each project repository in its own folder.
export function childRepos(ws: string) {
  if (!fs.existsSync(ws)) return [];
  return fs
    .readdirSync(ws, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && fs.existsSync(path.join(ws, e.name, ".git")))
    .map((e) => {
      const res = spawnSync("git", ["-C", path.join(ws, e.name), "remote", "get-url", "origin"], { encoding: "utf8" });
      return { name: e.name, remote: res.status === 0 ? res.stdout.trim() : "" };
    });
}

// Turns a folder that is itself a git repository into the recommended layout: a new
// <name>-workspace/ next to it, with the repository moved inside. Agent files an earlier init
// left at the repository root (untracked, hidden by .git/info/exclude) move up to the
// workspace, and their exclude block goes away; files the project commits stay where they are.
// Returns the workspace path.
export function wrapRepository(dir: string, ws = `${dir}-workspace`) {
  const inside = gitRepoOf(dir);
  if (!inside || !isRepoRoot(dir, inside.top)) throw new Error(`${dir} is not the root of a git repository`);
  if (lstat(ws)) throw new Error(`${ws} already exists; pick another folder for the workspace`);
  const name = path.basename(dir);
  const tracked = trackedAgentFiles(dir);
  const moving = AGENT_FILES.map((f) => f.replace(/\/$/, "")).filter(
    (f) => lstat(path.join(dir, f)) && !tracked.some((t) => t === f || t.startsWith(`${f}/`))
  );

  section("Workspace");
  const repoAfter = path.join(ws, name);
  if (state.dryRun) {
    report("would move", repoAfter, `the repository, from ${dir}`);
    for (const f of moving) report("would move", path.join(ws, f), `out of ${name}/`);
    return ws;
  }
  fs.mkdirSync(ws);
  fs.renameSync(dir, repoAfter);
  report("moved", repoAfter, `the repository, from ${dir}`);
  for (const f of moving) {
    fs.renameSync(path.join(repoAfter, f), path.join(ws, f));
    report("moved", path.join(ws, f), `out of ${name}/`);
  }
  removeExcluded(repoAfter);
  const remote = childRepos(ws).find((r) => r.name === name)?.remote ?? "";
  listRepoInAgentsMd(ws, name, remote);
  return ws;
}

const repoEntry = (name: string, remote: string) => `- \`${name}/\`${remote ? `: ${remote}` : ""}`;

// Adds a repository to the "## Repositories" section of an existing AGENTS.md. Only that section
// is touched, and only when it exists; a new AGENTS.md gets the list from the template.
export function listRepoInAgentsMd(ws: string, name: string, url: string) {
  const file = path.join(ws, "AGENTS.md");
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, "utf8");
  const match = text.match(/^## Repositories[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  if (!match || match[1].includes(`\`${name}/\``)) return;
  const entry = repoEntry(name, url);
  let body = match[1].replace(/^<No repository yet[^\n]*>\n?/m, "").replace(/\s*$/, "");
  body = `${body}\n${/^- `/m.test(body) ? "" : "\n"}${entry}\n\n`;
  const start = match.index! + match[0].length - match[1].length;
  fs.writeFileSync(file, text.slice(0, start) + body + text.slice(start + match[1].length));
  report("updated", file, `listed ${name}/ under Repositories`);
}

// "app-workspace" → "app".
export const workspaceName = (ws: string) => path.basename(ws).replace(/-workspace$/, "");

function reposList(ws: string) {
  const repos = childRepos(ws);
  if (!repos.length) return "<No repository yet. Clone one into this workspace with: dotagents new <git-url> .>";
  return repos.map((r) => repoEntry(r.name, r.remote)).join("\n");
}

const read = (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);

// The workspace's own history (standards/artifacts.md, "Versioning"): in the recommended layout,
// where no repository holds the root, the root becomes a git repository whose .gitignore lets only
// the agent files in, so the projects' repositories inside stay out without being named. The first
// line tells it apart from a project repository at the root (the fallback layout).
const WORKSPACE_IGNORE_MARKER = "# dotagents workspace: only the agent files are versioned here; the projects' repositories stay out";
const WORKSPACE_IGNORE = [
  WORKSPACE_IGNORE_MARKER,
  "/*",
  "!/.gitignore",
  "!/AGENTS.md",
  "!/CLAUDE.md",
  "!/skills-lock.json",
  "!/.agents/",
  "!/.artifacts/",
  "!/.claude/",
  // the machine's: autoMemoryDirectory holds an absolute path
  "/.claude/settings.local.json",
  "",
].join("\n");

export function isWorkspaceRepo(ws: string) {
  const inside = gitRepoOf(ws);
  return Boolean(inside && isRepoRoot(ws, inside.top) && (read(path.join(ws, ".gitignore")) ?? "").startsWith(WORKSPACE_IGNORE_MARKER));
}

// Makes the root a repository with the .gitignore above. Never commits: that is yours.
function versionWorkspace(ws: string) {
  const dotGit = path.join(ws, ".git");
  if (gitRepoOf(ws)) report("ok", dotGit);
  else if (state.dryRun) report("would create", dotGit);
  else {
    spawnSync("git", ["init", "-q", ws], { encoding: "utf8" });
    report("created", dotGit, "the workspace's own history; commit it yourself");
  }
  const ignore = path.join(ws, ".gitignore");
  const current = read(ignore);
  if (current === null) {
    if (!state.dryRun) fs.writeFileSync(ignore, WORKSPACE_IGNORE);
    report(state.dryRun ? "would create" : "created", ignore);
  } else if (current.startsWith(WORKSPACE_IGNORE_MARKER)) report("ok", ignore);
  else report("skipped", ignore, "a .gitignore that isn't the workspace's: start it with the lines dotagents writes (standards/artifacts.md, Versioning)");
}

// Files of the projects' repositories that the workspace's repository tracks.
function trackedFromProjects(ws: string) {
  const res = spawnSync("git", ["-C", ws, "ls-files"], { encoding: "utf8" });
  const names = childRepos(ws).map((r) => r.name);
  // a project's files, or the project itself as a gitlink
  return (res.stdout ?? "").split(/\r?\n/).filter((f) => names.some((n) => f === n || f.startsWith(`${n}/`)));
}

// ── The standard ─────────────────────────────────────────────────────────────────────────────
// Order matters for apply: git exclusion first (so nothing created later shows up in the
// project's git status), skills before .claude/ (the skills link comes with the skills).

type VerifyContext = { repo: string; ws: string };
type ApplyContext = VerifyContext & { skills: Skill[]; installer?: Installer };
type StandardItem = {
  title: string;
  apply(ctx: ApplyContext): void | Promise<void>;
  verify(ctx: VerifyContext): void;
};

const STANDARD: StandardItem[] = [
  {
    title: "Git",
    apply({ ws }) {
      // Recommended layout: the root is the workspace's own repository. Otherwise (a project at the
      // root, or a workspace inside some repository) the agent files are kept out of it.
      if (!gitRepoOf(ws) || isWorkspaceRepo(ws)) versionWorkspace(ws);
      else ensureExcluded(ws);
    },
    verify({ ws }) {
      const inside = gitRepoOf(ws);
      if (!inside || isWorkspaceRepo(ws)) {
        checkItem(Boolean(inside), "the workspace root is a git repository of its own", `make it one with: dotagents init "${ws}"`);
        const tracked = inside ? trackedFromProjects(ws) : [];
        checkItem(!tracked.length, "the workspace's repository tracks no file of the projects' repositories", `tracked: ${tracked.slice(0, 5).join(", ")}; untrack with: git -C "${ws}" rm -r --cached <path>`);
        return;
      }
      checkWarn(
        isRepoRoot(ws, inside.top) ? "the workspace root is itself a git repository" : "the workspace is inside a git repository",
        "recommended: agent files at a root outside git and the repository in a subfolder (dotagents new <git-url>). Meanwhile they are kept out through .git/info/exclude"
      );
      // The agent configuration never goes into the projects' git history.
      const tracked = trackedAgentFiles(ws);
      checkItem(!tracked.length, "no agent file is tracked by git", `tracked: ${tracked.join(", ")}; untrack with: git rm -r --cached <path>`);
      const visible = untrackedAgentFiles(ws);
      checkItem(!visible.length, "agent files are excluded from git", `git would add: ${visible.join(", ")}; fix with: dotagents init "${ws}"`);
    },
  },
  {
    title: "Root files",
    apply({ repo, ws }) {
      const templates = path.join(repo, "templates", "workspace");
      createFromTemplate(path.join(templates, "AGENTS.md"), path.join(ws, "AGENTS.md"), { NAME: workspaceName(ws), REPOS: reposList(ws) });
    },
    verify({ ws }) {
      const agentsMd = read(path.join(ws, "AGENTS.md"));
      checkItem(agentsMd !== null, "AGENTS.md exists");
      for (const r of childRepos(ws)) {
        checkItem((agentsMd ?? "").includes(r.name), `AGENTS.md mentions the repository ${r.name}/`, "list it under Repositories, so the agents know where the code is");
      }
      // A CLAUDE.md here makes Claude Code read it instead of AGENTS.md, unless it imports AGENTS.md.
      const claudeMd = read(projectFiles(ws).instructions);
      // Claude Code expands @path anywhere in the text, not only on a line of its own.
      if (claudeMd !== null && !/(^|[\s(])@(\.\/)?AGENTS\.md(?![\w/-])/m.test(claudeMd)) {
        checkWarn("CLAUDE.md doesn't import AGENTS.md", "with a CLAUDE.md present, Claude Code reads it instead of AGENTS.md; add a line @AGENTS.md to it");
      }
    },
  },
  {
    title: ".agents/",
    async apply(ctx) {
      await applySkills(ctx.ws, ctx.skills, { installer: ctx.installer });
    },
    verify({ repo, ws }) {
      for (const forbidden of [".agents/.agents", ".agents/commands"]) {
        checkItem(!lstat(path.join(ws, forbidden)), `${forbidden} doesn't exist`);
      }
      verifySkills(repo, ws);
      const agentsMd = read(path.join(ws, "AGENTS.md")) ?? "";
      const rulesDir = path.join(ws, ".agents", "rules");
      for (const rule of fs.existsSync(rulesDir) ? fs.readdirSync(rulesDir).filter((f) => f.endsWith(".md")) : []) {
        checkItem(agentsMd.includes(rule), `.agents/rules/${rule} is linked from AGENTS.md`);
      }
    },
  },
  {
    title: ".claude/",
    apply({ ws }) {
      const rules = path.join(ws, ".agents", "rules");
      if (fs.existsSync(rules)) ensureDirLink(projectFiles(ws).rules, rules, { relative: true });
      // Plan mode writes its plans into the workspace instead of ~/.claude/plans.
      ensureJsonKey(projectFiles(ws).settings, "plansDirectory", PLANS_DIR);
    },
    verify({ ws }) {
      const link = projectFiles(ws).rules;
      const st = lstat(link);
      if (st) {
        const ok = st.isSymbolicLink() && samePath(realpath(link) ?? "", realpath(path.join(ws, ".agents", "rules")) ?? "?");
        checkItem(ok, ".claude/rules links to .agents/rules", st.isSymbolicLink() ? "points elsewhere or is broken" : "a copied folder, not a link");
      }
      let plansDirectory: unknown;
      try {
        plansDirectory = JSON.parse(fs.readFileSync(projectFiles(ws).settings, "utf8")).plansDirectory;
      } catch {}
      checkItem(plansDirectory === PLANS_DIR, `.claude/settings.json sets plansDirectory to ${PLANS_DIR}`, plansDirectory ? `set to ${plansDirectory}` : "not set");
    },
  },
  {
    title: ".artifacts/",
    apply({ repo, ws }) {
      moveLegacySessions(ws);
      for (const dir of FIXED_ARTIFACTS) ensureDir(path.join(ws, ".artifacts", dir));
      createFromTemplate(path.join(repo, "templates", "workspace", "INDEX.md"), path.join(ws, ".artifacts", "INDEX.md"));
    },
    verify({ ws }) {
      for (const dir of FIXED_ARTIFACTS) checkItem(fs.existsSync(path.join(ws, ".artifacts", dir)), `.artifacts/${dir} exists`);
      checkItem(fs.existsSync(path.join(ws, ".artifacts", "INDEX.md")), ".artifacts/INDEX.md exists", `create it with: dotagents init "${ws}"`);
    },
  },
  {
    // Every profile's Claude Code keeps its memory of the workspace in .artifacts/memory/.
    title: "Workspace memory",
    apply: ({ ws }) => applyMemory(ws, [defaultConfigDir()]),
    verify: ({ ws }) => verifyMemory(ws, [defaultConfigDir()]),
  },
];

// Applies the standard to a workspace with the given (resolved) skills. installer: the adapter
// for third-party skills (npx skills add unless a test passes a fake one).
export async function applyWorkspace(repo: string, ws: string, skills: Skill[] = [], { installer }: { installer?: Installer } = {}) {
  const ctx: ApplyContext = { repo, ws, skills, installer };
  for (const item of STANDARD) {
    section(item.title);
    await item.apply(ctx);
  }
}

// Runs the checklist of every item of the standard.
export function verifyWorkspace(repo: string, ws: string) {
  section("Checklist");
  const ctx = { repo, ws };
  for (const item of STANDARD) item.verify(ctx);
}
