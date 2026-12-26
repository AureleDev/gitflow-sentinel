// managed-by: gitflow-sentinel
// Thin, side-effect-free read layer over git. Every helper degrades to a safe
// empty value when git is missing or the command fails, so a hook never throws
// and accidentally blocks unrelated work.
import { execFileSync } from "node:child_process";
import path from "node:path";

export function git(args, cwd = ".") {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

export function gh(args, cwd = ".") {
  try {
    return execFileSync("gh", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      cwd,
    }).trim();
  } catch {
    return "";
  }
}

export function isRepo(cwd = ".") {
  return Boolean(git(["rev-parse", "--show-toplevel"], cwd));
}

// Commit a remote holds for a branch: "" when the branch is gone, null when the
// remote could not be asked (offline, no access, too slow).
export function remoteBranchTip(remote, branch, cwd = ".") {
  try {
    const out = execFileSync("git", ["-C", cwd, "ls-remote", "--heads", remote, `refs/heads/${branch}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
    return out.split(/\s+/)[0] || "";
  } catch {
    return null;
  }
}

// One round-trip that gathers everything the policy engine needs. Bundling the
// reads keeps hook latency low and the call sites simple. `status --porcelain
// --branch` folds what used to be two separate `git status` calls (plain
// porcelain + `--short --branch`) into one: the branch/tracking line always
// comes first, everything after it is the file-status porcelain.
export function readState(cwd = ".") {
  const root = git(["rev-parse", "--show-toplevel"], cwd);
  if (!root) return { isRepo: false };

  const branch = git(["branch", "--show-current"], cwd) || "(detached)";
  const statusLines = git(["status", "--porcelain", "--branch"], cwd).split(/\r?\n/);
  const branchStatus = statusLines[0] || "";
  const porcelain = statusLines.slice(1).filter(Boolean).join("\n");
  const remotes = git(["remote", "-v"], cwd);
  const upstream = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], cwd);
  const stagedFiles = git(["diff", "--cached", "--name-only"], cwd)
    .split(/\r?\n/)
    .filter(Boolean);

  return {
    isRepo: true,
    root,
    branch,
    dirty: Boolean(porcelain),
    porcelain,
    branchStatus,
    remotes,
    upstream,
    stagedFiles,
    ahead: /\[ahead [^\]]+\]/.test(branchStatus),
    behind: /\[behind [^\]]+\]/.test(branchStatus),
  };
}

// Identity of the repository behind a checkout: linked worktrees share it.
export function commonDir(root) {
  const dir = git(["rev-parse", "--git-common-dir"], root);
  return dir ? path.resolve(root, dir) : "";
}

// Parse `git worktree list --porcelain`. The first entry is always the main
// checkout; the others are the secondary worktrees.
export function listWorktrees(cwd = ".") {
  const out = [];
  for (const line of git(["worktree", "list", "--porcelain"], cwd).split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      out.push({ path: line.slice("worktree ".length), branch: "", head: "", prunable: false });
      continue;
    }
    const current = out[out.length - 1];
    if (!current) continue;
    if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length);
    else if (line.startsWith("branch ")) current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    else if (/^prunable\b/.test(line)) current.prunable = true;
  }
  return out;
}

// Details that cost extra Git calls, read only when a worktree rule needs them.
export function inspectWorktree(dir) {
  const committed = Number(git(["log", "-1", "--format=%ct"], dir));
  return {
    changed: git(["status", "--porcelain"], dir).split(/\r?\n/).filter(Boolean).length,
    ageDays: committed ? Math.max(0, Math.floor((Date.now() / 1000 - committed) / 86400)) : null,
  };
}

// Reads the staged diff so the secrets guard can inspect added lines without a
// second checkout. Returns "" when nothing is staged or git is unavailable.
export function stagedDiff(cwd = ".") {
  // No path is excluded, Sentinel's own runtime included: the scanner tells code
  // from literal values, so the engine can commit its own sources.
  return git(["diff", "--cached", "--unified=0"], cwd);
}
