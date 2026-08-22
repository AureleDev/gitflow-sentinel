import path from "node:path";
import { isFailure, run } from "../lib.mjs";
import { sha256, stableJson } from "./contracts.mjs";
import { loadConfig } from "../../assets/templates/runtime/.gitflow-sentinel/core/config.mjs";

export const BRANCH_CLEANUP_KIND = "gitflow-sentinel/branch-cleanup-plan";

function lines(value) {
  return String(value || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function branchTarget(branch, desired, policy) {
  if (!branch || desired.vcs.protectedBranches.includes(branch) || branch === desired.vcs.legacyBranch) return "";
  const prefix = branch.split("/", 1)[0];
  if (["release", "hotfix"].includes(prefix)) return desired.vcs.stableBranch;
  return (policy.shortBranchPrefixes || []).includes(prefix) ? desired.vcs.integrationBranch : "";
}

function localRefs(root) {
  const value = run(
    "git",
    ["-C", root, "for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/heads"],
    root,
  );
  if (isFailure(value)) return [];
  return lines(value).map((line) => {
    const [branch, tip] = line.split("\t");
    return { branch, tip };
  }).filter((item) => item.branch && item.tip);
}

function worktreeBranches(root) {
  const value = run("git", ["-C", root, "worktree", "list", "--porcelain"], root);
  if (isFailure(value)) return new Set();
  return new Set(lines(value)
    .filter((line) => line.startsWith("branch refs/heads/"))
    .map((line) => line.slice("branch refs/heads/".length)));
}

function isAncestor(root, branch, target) {
  return !isFailure(run("git", ["-C", root, "merge-base", "--is-ancestor", branch, target], root));
}

function authoritativeTarget(root, target) {
  const remote = run("git", ["-C", root, "rev-parse", "--verify", `refs/remotes/origin/${target}`], root);
  return isFailure(remote) ? target : `origin/${target}`;
}

export function inspectLocalBranchHygiene(root, desired) {
  if (!desired) return { current: "", merged: [] };
  const policy = loadConfig(root);
  const currentValue = run("git", ["-C", root, "branch", "--show-current"], root);
  const current = isFailure(currentValue) ? "" : String(currentValue).trim();
  const worktrees = worktreeBranches(root);
  const refs = localRefs(root);
  const existing = new Set(refs.map((item) => item.branch));
  const merged = [];
  for (const item of refs) {
    const target = branchTarget(item.branch, desired, policy);
    if (!target || !existing.has(target) || !isAncestor(root, item.branch, authoritativeTarget(root, target))) continue;
    const active = item.branch === current;
    const checkedOut = worktrees.has(item.branch);
    merged.push({
      ...item,
      target,
      deletable: !active && !checkedOut,
      reason: active ? "active branch" : checkedOut ? "checked out in a worktree" : "fully merged",
    });
  }
  return { current, merged: merged.sort((a, b) => a.branch.localeCompare(b.branch)) };
}

function remoteTip(root, branch) {
  const value = run("git", ["-C", root, "ls-remote", "--heads", "origin", branch], root, { timeout: 30_000 });
  if (isFailure(value)) return "";
  return String(value).trim().split(/\s+/)[0] || "";
}

function mergedPullRequests(root, slug) {
  const value = run(
    "gh",
    ["pr", "list", "--repo", slug, "--state", "closed", "--json", "number,baseRefName,headRefName,headRefOid,mergedAt", "--limit", "1000"],
    root,
    { timeout: 30_000 },
  );
  if (isFailure(value)) return [];
  try {
    const pullRequests = JSON.parse(value);
    return Array.isArray(pullRequests) ? pullRequests.filter((pullRequest) => pullRequest.mergedAt) : [];
  } catch { return []; }
}

export function selectMergedRemoteBranches({
  remoteBranches = [],
  remoteBranchTips = {},
  pullRequests = [],
  desired,
  policy,
  activeBranches = new Set(),
}) {
  const merged = [];
  for (const branch of remoteBranches) {
    const target = branchTarget(branch, desired, policy);
    if (!target) continue;
    const tip = remoteBranchTips[branch] || "";
    const pullRequest = pullRequests.find((candidate) =>
      candidate.mergedAt &&
      candidate.headRefName === branch &&
      candidate.baseRefName === target &&
      candidate.headRefOid === tip,
    );
    if (!tip || !pullRequest) continue;
    const active = activeBranches.has(branch);
    merged.push({
      branch,
      tip,
      target,
      pullRequest: pullRequest.number,
      deletable: !active,
      reason: active ? "active in a local worktree" : "merged pull request with unchanged head",
    });
  }
  return merged.sort((left, right) => left.branch.localeCompare(right.branch));
}

export function inspectRemoteBranchHygiene(root, desired, provider, localHygiene = inspectLocalBranchHygiene(root, desired)) {
  if (!provider?.checked || !provider.connected || !provider.slug) return { checked: false, merged: [] };
  const policy = loadConfig(root);
  const activeBranches = new Set([
    localHygiene.current,
    ...localHygiene.merged.filter((item) => !item.deletable).map((item) => item.branch),
  ].filter(Boolean));
  const candidates = (provider.remoteBranches || []).filter((branch) => branchTarget(branch, desired, policy));
  if (!candidates.length) return { checked: true, slug: provider.slug, merged: [] };
  const pullRequests = mergedPullRequests(root, provider.slug);
  const remoteBranchTips = { ...(provider.remoteBranchTips || {}) };
  for (const branch of candidates) remoteBranchTips[branch] ||= remoteTip(root, branch);
  return {
    checked: true,
    slug: provider.slug,
    merged: selectMergedRemoteBranches({
      remoteBranches: candidates,
      remoteBranchTips,
      pullRequests,
      desired,
      policy,
      activeBranches,
    }),
  };
}

export function planBranchCleanup(root, desired, provider = null) {
  const local = inspectLocalBranchHygiene(root, desired);
  const remote = provider ? inspectRemoteBranchHygiene(root, desired, provider, local) : { checked: false, merged: [] };
  const draft = {
    kind: BRANCH_CLEANUP_KIND,
    schemaVersion: 1,
    root: path.resolve(root),
    local,
    remote,
  };
  const hash = sha256(stableJson(draft));
  const localApproval = local.merged.some((item) => item.deletable)
    ? { id: "r2-local-branches", hash: sha256(stableJson(local.merged.filter((item) => item.deletable))) }
    : null;
  const remoteApprovals = remote.merged.filter((item) => item.deletable).map((item) => ({
    id: `r3-delete-remote-${item.branch}`,
    hash: sha256(stableJson(item)),
  }));
  return { ...draft, createdAt: new Date().toISOString(), hash, approvals: { local: localApproval, remote: remoteApprovals } };
}

export function applyBranchCleanup(plan, desired, provider, {
  approval,
  localApproval = "",
  remoteApprovals = [],
} = {}) {
  if (approval !== plan.hash) throw new Error("Cleanup approval hash does not match the exact plan.");
  const refreshed = planBranchCleanup(plan.root, desired, provider);
  if (refreshed.hash !== plan.hash) throw new Error("Branch cleanup plan is stale; inspect branches again.");
  if (plan.approvals.local && localApproval !== `${plan.approvals.local.id}:${plan.approvals.local.hash}`) {
    throw new Error(`Local branch cleanup needs --approve-r2 ${plan.approvals.local.id}:${plan.approvals.local.hash}.`);
  }
  const approvedRemote = new Set(remoteApprovals);
  for (const item of plan.approvals.remote) {
    const token = `${item.id}:${item.hash}`;
    if (!approvedRemote.has(token)) throw new Error(`Remote branch cleanup needs --approve-r3 ${token}.`);
  }

  const deletedRemote = [];
  for (const item of plan.remote.merged.filter((candidate) => candidate.deletable)) {
    const result = run("git", ["-C", plan.root, "push", "origin", "--delete", item.branch], plan.root, { timeout: 60_000 });
    if (isFailure(result)) throw new Error(`Could not delete origin/${item.branch}: ${result.message}`);
    if (remoteTip(plan.root, item.branch)) throw new Error(`Remote deletion verification failed for origin/${item.branch}.`);
    deletedRemote.push(item);
  }
  if (deletedRemote.length) {
    const pruned = run("git", ["-C", plan.root, "remote", "prune", "origin"], plan.root, { timeout: 30_000 });
    if (isFailure(pruned)) throw new Error(`Remote-tracking prune failed: ${pruned.message}`);
  }

  const deletedLocal = [];
  for (const item of plan.local.merged.filter((candidate) => candidate.deletable)) {
    const result = run("git", ["-C", plan.root, "branch", "-d", item.branch], plan.root);
    if (isFailure(result)) throw new Error(`Could not delete local branch ${item.branch}: ${result.message}`);
    deletedLocal.push(item);
  }
  return { deletedLocal, deletedRemote, retained: [
    ...plan.local.merged.filter((item) => !item.deletable),
    ...plan.remote.merged.filter((item) => !item.deletable),
  ] };
}
