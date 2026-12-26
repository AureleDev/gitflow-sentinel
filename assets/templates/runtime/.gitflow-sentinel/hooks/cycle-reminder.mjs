#!/usr/bin/env node
// managed-by: gitflow-sentinel
// Stop hook. A bounded final guard against leaving work in a half-finished Git state:
// uncommitted changes on a protected branch, or a "clean" short branch that was
// never pushed / has no PR / has a merged PR not yet synced locally. When that
// happens it asks the host to continue once. A repeated Stop event carrying
// stop_hook_active is allowed so a broken or externally blocked state cannot loop.
import { readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig, isShortBranch, isProtected } from "../core/config.mjs";
import { readState, git, gh, listWorktrees, remoteBranchTip } from "../core/git.mjs";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log("gitflow-sentinel Stop hook: final Git-state check at session end. Not meant to be run by hand.");
  process.exit(0);
}

const workdir = process.cwd();
let hookInput = {};
try {
  const raw = readFileSync(0, "utf8").trim();
  hookInput = raw ? JSON.parse(raw) : {};
} catch {
  hookInput = {};
}
const state = readState(workdir);
if (!state.isRepo) process.exit(0);

const config = loadConfig(workdir);
// Loudly surface a broken config instead of silently applying defaults — a typo
// in protectedBranches must not quietly disable protection.
if (typeof config._source === "string" && config._source.startsWith("defaults (invalid")) {
  console.error(`gitflow-sentinel: WARNING — ${config._source}. Using built-in defaults.`);
}
const integration = config.integrationBranch;
const branch = state.branch;
let incompleteClosure = false;

const changedCount = state.porcelain ? state.porcelain.split(/\r?\n/).filter(Boolean).length : 0;

if (changedCount > 0) {
  console.error(`gitflow-sentinel: ${changedCount} changed path(s) remain on ${branch}.`);
  if (isProtected(config, branch)) {
    console.error(`  - ${branch} must not carry direct edits. Move the work to a short branch or record an explicit override.`);
    incompleteClosure = true;
  } else {
    console.error("  - Run checks and create the appropriate commit before ending a validated step.");
    if (changedCount >= 8) console.error("  - The diff is large; consider a WIP checkpoint or a smaller commit boundary.");
    incompleteClosure = true;
  }
}

function readPullRequest() {
  const raw = gh(["pr", "view", "--json", "number,state,baseRefName,headRefOid,url"], workdir);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

// Only called for a branch that is unprotected, clean, merged into a long-lived
// branch and unchanged since. The remote branch is checked on its own.
function remindDeletion(pr, tip) {
  const remote = git(["config", "--get", `branch.${branch}.remote`], workdir) || "origin";
  const here = path.resolve(state.root);
  const integrationElsewhere = listWorktrees(workdir)
    .some((item) => item.branch === integration && path.resolve(item.path) !== here);
  console.error(`gitflow-sentinel: PR #${pr.number} is merged and ${branch} has not moved since. Sync, then delete it:`);
  console.error(integrationElsewhere
    ? `  - git fetch --prune && git switch --detach ${remote}/${integration}`
    : `  - git fetch --prune && git switch ${integration} && git pull --ff-only`);
  console.error(`  - git branch -d ${branch}`);
  console.error(`    (if a squash or rebase merge makes Git refuse -d, -D is safe while the tip is still ${tip.slice(0, 12)})`);

  const remoteTip = remoteBranchTip(remote, branch, workdir);
  if (remoteTip === tip) {
    console.error(`  - git push ${remote} --delete ${branch}`);
  } else if (remoteTip) {
    console.error(`  - Keep ${remote}/${branch}: it moved after the merge.`);
  } else if (remoteTip === null) {
    console.error(`  - ${remote} could not be reached; check later whether ${branch} is still there.`);
  }
}

if (isShortBranch(config, branch)) {
  const clean = changedCount === 0;
  // Read first: once GitHub has deleted a merged branch its upstream is gone,
  // and "push it again" would be the wrong advice.
  const pr = state.remotes ? readPullRequest() : null;
  const tip = git(["rev-parse", "HEAD"], workdir);
  const deletable = clean && !isProtected(config, branch) && pr?.state === "MERGED" &&
    [integration, config.stableBranch].includes(pr.baseRefName) && pr.headRefOid === tip;

  if (deletable) {
    remindDeletion(pr, tip);
    incompleteClosure = true;
  } else if (!state.remotes) {
    console.error("gitflow-sentinel: incomplete closure — no remote, so this branch cannot be reviewed on GitHub.");
    incompleteClosure = incompleteClosure || clean;
  } else if (!state.upstream) {
    console.error(`gitflow-sentinel: incomplete closure — ${branch} has no upstream. Push with git push -u origin ${branch}.`);
    incompleteClosure = incompleteClosure || clean;
  } else if (state.ahead) {
    console.error(`gitflow-sentinel: incomplete closure — ${branch} has local commits not pushed to ${state.upstream}.`);
    incompleteClosure = incompleteClosure || clean;
  } else {
    if (!pr) {
      console.error("gitflow-sentinel: incomplete closure — no PR could be verified. Open or update a PR toward " + integration + ".");
      console.error("  - If gh is not authenticated, run gh auth status and verify the PR manually.");
      incompleteClosure = incompleteClosure || clean;
    } else if (pr.state === "OPEN" && pr.baseRefName === integration) {
      console.error(`gitflow-sentinel: PR #${pr.number} targets ${integration}: ${pr.url}`);
      console.error(`  - Ask for the decision: merge to ${integration} now, or keep the branch open.`);
      console.error(`  - After an approved merge, switch to ${integration} and pull --ff-only before new work.`);
      incompleteClosure = true;
    } else if (pr.state === "MERGED") {
      console.error(`gitflow-sentinel: PR #${pr.number} is merged. Finish local sync before new work:`);
      console.error(`  - git fetch --prune && git switch ${integration} && git pull --ff-only`);
      if (pr.headRefOid !== tip) console.error(`  - Keep ${branch}: its last commit is not the one that was merged.`);
      incompleteClosure = true;
    } else {
      console.error(`gitflow-sentinel: incomplete closure — PR #${pr.number ?? "?"} is ${pr.state}/${pr.baseRefName}, expected OPEN/${integration}.`);
      incompleteClosure = incompleteClosure || clean;
    }
  }
}

if (incompleteClosure) {
  if (hookInput.stop_hook_active === true) {
    console.error("gitflow-sentinel: Git closure is still incomplete, but the bounded stop guard already continued this turn once; allowing termination to avoid a loop.");
    process.exit(0);
  }
  console.error("gitflow-sentinel: stop blocked once. Finish the Git checkpoint/PR decision above, or report the concrete external blocker; a repeated Stop event will be allowed safely.");
  process.exit(2);
}
process.exit(0);
