// managed-by: gitflow-sentinel
// Finds which repository a command acts on. `git -C ../site commit` and
// `cd ../site && git commit` must be judged with the branch, staged files and
// policy of ../site, not with those of the folder the session runs in.
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { configPath, loadConfig } from "./config.mjs";
import { commonDir, git, readState } from "./git.mjs";
import { isDynamicPath, isShellFileWrite, writesStayLocal } from "./parser.mjs";

function nativePath(value) {
  if (/^~(?=$|[\\/])/.test(value)) return path.join(os.homedir(), value.slice(1));
  // Git Bash spells D:\work as /d/work.
  if (process.platform === "win32") return value.replace(/^\/([A-Za-z])(?=$|\/)/, "$1:/");
  return value;
}

// Directory a segment runs in, or null when it cannot be known beforehand
// (variable, or a folder that an earlier part of the command would create).
export function commandDir(seg, workdir) {
  if (seg.dirs === null) return null;
  let dir = workdir;
  const enter = (value) => {
    if (isDynamicPath(value)) return false;
    dir = path.resolve(dir, nativePath(value));
    return existsSync(dir);
  };
  for (const value of [...(seg.dirs || []), ...(seg.git?.changeDirs || [])]) {
    if (!enter(value)) return null;
  }
  if (seg.git?.gitDir) {
    if (!enter(seg.git.gitDir) || path.basename(dir) !== ".git") return null;
    dir = path.dirname(dir);
  }
  return dir;
}

// Splits a command's segments by target repository. Each group carries the
// state and config to judge it with. `managed` is false when the target has no
// Sentinel policy: only the universal rules apply there.
export function groupByRepository(segments, workdir) {
  const byRoot = new Map();
  const byDir = new Map();

  const homeState = readState(workdir);
  const home = {
    home: true,
    managed: true,
    state: homeState,
    config: loadConfig(homeState.root || path.resolve(workdir)),
    segments: [],
  };
  if (homeState.isRepo) byRoot.set(homeState.root, home);
  byDir.set(path.resolve(workdir), home);
  // Linked worktrees of the session project share its policy, even on a branch
  // that does not carry the policy file.
  const sharesHomeRepository = (root) => homeState.isRepo && commonDir(root) === commonDir(homeState.root);

  const groupFor = (dir) => {
    const key = path.resolve(dir);
    if (byDir.has(key)) return byDir.get(key);
    const root = git(["rev-parse", "--show-toplevel"], key);
    let group = byRoot.get(root || key);
    if (!group) {
      const ownPolicy = Boolean(root) && existsSync(configPath(root));
      group = {
        home: false,
        managed: ownPolicy || (Boolean(root) && sharesHomeRepository(root)),
        // Outside any repository there is no branch to protect, but a global
        // change that disables the hooks still matters.
        state: root ? readState(root) : { isRepo: true, root: key, branch: "", stagedFiles: [] },
        config: ownPolicy ? loadConfig(root) : home.config,
        segments: [],
      };
      byRoot.set(root || key, group);
    }
    byDir.set(key, group);
    return group;
  };

  for (const seg of segments) {
    const base = seg.workdir || workdir;
    const dir = commandDir(seg, base);
    seg.dir = dir || base;
    const targets = new Set([groupFor(seg.dir)]);
    if (seg.gh && ![...targets][0].managed) {
      // gh acts on GitHub, not on the folder: never relax it because the
      // folder has no policy.
      targets.clear();
      targets.add(home);
    } else if (isShellFileWrite(seg) && !writesStayLocal(seg)) {
      // The write may reach back into the session repository.
      targets.add(home);
    }
    for (const group of targets) group.segments.push(seg);
  }
  return { home, groups: [...new Set(byDir.values())] };
}
