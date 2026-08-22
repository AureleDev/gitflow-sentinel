#!/usr/bin/env node
import { parseProjectArgs, createPlanFor } from "./core/command-helpers.mjs";
import { rulesetMatches } from "./core/providers/github.mjs";
import { modulesFor } from "./core/config.mjs";
import { compactPendingActions } from "./core/public-output.mjs";
import { discoverLocalWorkflowChecks } from "./core/workflow-checks.mjs";
import { inspectLocalBranchHygiene, inspectRemoteBranchHygiene } from "./core/branch-hygiene.mjs";

function verifyRequiredCheckSources(root, snapshot, config) {
  const expected = config.github.requiredStatusChecks || [];
  if (!expected.length) return { status: "pass", detail: "No required CI contexts are configured." };
  const discovered = new Set(discoverLocalWorkflowChecks(root, snapshot.automation.workflows));
  const missing = expected.filter((context) => !discovered.has(context));
  return missing.length
    ? { status: "fail", detail: `Required check source(s) are missing from local workflows: ${missing.join(", ")}.` }
    : { status: "pass", detail: `Local workflow jobs exist for: ${expected.join(", ")}.` };
}

function verifyRuleset(snapshot, config) {
  if (!snapshot.provider.github.checked) return { status: "pending", detail: "GitHub was not queried; rerun with --remote." };
  if (!snapshot.provider.github.connected) return { status: "pending", detail: "GitHub remote is not connected." };
  const ruleset = snapshot.provider.github.ruleset;
  if (snapshot.provider.github.remotePolicy?.capability === "unavailable") {
    return { status: "fail", detail: `Shared remote enforcement unavailable: ${snapshot.provider.github.remotePolicy.reason}` };
  }
  if (!ruleset.readable) return { status: "error", detail: "GitHub ruleset state could not be read." };
  const remoteBranches = new Set(snapshot.provider.github.remoteBranches);
  const missing = config.vcs.protectedBranches.filter((branch) => !remoteBranches.has(branch));
  if (missing.length) return { status: "fail", detail: `Required remote branch(es) are missing: ${missing.join(", ")}.` };
  return rulesetMatches(
    ruleset,
    config.vcs.protectedBranches,
    config.github.reviewers,
    config.github.adminBypass,
    config.github.requiredStatusChecks,
  )
    ? { status: "pass", detail: `ruleset ${ruleset.id}; required checks: ${config.github.requiredStatusChecks.join(", ") || "none"}` }
    : { status: "fail", detail: "GitHub ruleset differs in branches, enforcement, pull-request policy, bypass policy, or required status checks." };
}

function verifyRemoteBranches(snapshot, config) {
  if (!snapshot.provider.github.checked) return { status: "pending", detail: "GitHub was not queried; rerun with --remote." };
  if (!snapshot.provider.github.connected) return { status: "pending", detail: "GitHub remote is not connected." };
  const available = new Set(snapshot.provider.github.remoteBranches);
  const missing = config.vcs.protectedBranches.filter((branch) => !available.has(branch));
  return missing.length
    ? { status: "fail", detail: `Required remote branch(es) are missing: ${missing.join(", ")}.` }
    : { status: "pass", detail: `Required remote branches exist: ${config.vcs.protectedBranches.join(", ")}.` };
}

function verifyDefaultBranch(snapshot, config) {
  if (!snapshot.provider.github.checked) return { status: "pending", detail: "GitHub was not queried; rerun with --remote." };
  if (!snapshot.provider.github.connected) return { status: "pending", detail: "GitHub remote is not connected." };
  const expected = config.vcs.integrationBranch;
  return snapshot.provider.github.defaultBranch === expected
    ? { status: "pass", detail: expected }
    : { status: "fail", detail: `GitHub default branch is ${snapshot.provider.github.defaultBranch || "unknown"}; expected ${expected}.` };
}

function verifyMergedBranchCleanup(snapshot, config) {
  if (!config.github.deleteBranchOnMerge) return { status: "pass", detail: "Automatic merged-branch deletion is not requested." };
  if (!snapshot.provider.github.checked) return { status: "pending", detail: "GitHub was not queried; rerun with --remote." };
  if (!snapshot.provider.github.connected) return { status: "pending", detail: "GitHub remote is not connected." };
  return snapshot.provider.github.deleteBranchOnMerge
    ? { status: "pass", detail: "GitHub deletes pull-request head branches after merge." }
    : { status: "fail", detail: "GitHub automatic deletion of merged pull-request branches is disabled." };
}

try {
  const args = parseProjectArgs(process.argv.slice(2), { output: false });
  if (args.help) {
    console.log("Usage: gitflow-sentinel verify [path] [--remote|--offline] [--json [--compact]]");
  } else {
    const { snapshot, loaded, plan } = createPlanFor(args.projectRoot, args.profile, args.modules, args);
    const localActions = plan.actions.filter((action) => !action.type.startsWith("github-"));
    const localBranchHygiene = snapshot.git.isRepo
      ? inspectLocalBranchHygiene(args.projectRoot, loaded.config)
      : { merged: [] };
    const remoteBranchHygiene = snapshot.provider.github.checked
      ? inspectRemoteBranchHygiene(args.projectRoot, loaded.config, snapshot.provider.github, localBranchHygiene)
      : { checked: false, merged: [] };
    const deadLocalBranches = localBranchHygiene.merged.filter((item) => item.deletable);
    const deadRemoteBranches = remoteBranchHygiene.merged.filter((item) => item.deletable);
    const checks = [
      { id: "config", status: loaded.source === "file" ? "pass" : "fail", detail: loaded.source },
      { id: "local-foundations", status: localActions.length ? "fail" : "pass", detail: `${localActions.length} pending action(s)` },
      {
        id: "merged-local-branches",
        status: deadLocalBranches.length ? "fail" : "pass",
        detail: deadLocalBranches.length
          ? `${deadLocalBranches.length} merged short-lived branch(es) need cleanup: ${deadLocalBranches.map((item) => item.branch).join(", ")}.`
          : "No merged short-lived local branch remains.",
      },
    ];
    if (modulesFor(loaded.config).includes("github")) {
      checks.push({ id: "github-branches", ...verifyRemoteBranches(snapshot, loaded.config) });
      if (loaded.config.vcs.strategy === "git-flow") {
        checks.push({ id: "github-default-branch", ...verifyDefaultBranch(snapshot, loaded.config) });
      }
      checks.push({ id: "github-merged-branch-cleanup", ...verifyMergedBranchCleanup(snapshot, loaded.config) });
      checks.push({
        id: "merged-remote-branches",
        status: !remoteBranchHygiene.checked ? "pending" : deadRemoteBranches.length ? "fail" : "pass",
        detail: !remoteBranchHygiene.checked
          ? "GitHub branch hygiene could not be checked; rerun with --remote and verify authentication."
          : deadRemoteBranches.length
            ? `${deadRemoteBranches.length} merged remote branch(es) need cleanup: ${deadRemoteBranches.map((item) => item.branch).join(", ")}.`
            : "No merged short-lived remote branch remains.",
      });
      if (loaded.config.github.manageRuleset) {
        checks.push({ id: "ci-required-check-sources", ...verifyRequiredCheckSources(args.projectRoot, snapshot, loaded.config) });
        checks.push({ id: "github-ruleset", ...verifyRuleset(snapshot, loaded.config) });
      } else {
        checks.push({
          id: "github-ruleset",
          status: "warning",
          detail: "Remote merge enforcement is explicitly disabled; CI reports results but is not a merge gate.",
        });
      }
    }
    const failed = checks.some((check) => ["fail", "error"].includes(check.status));
    const pending = checks.some((check) => check.status === "pending");
    const value = {
      root: args.projectRoot,
      compliant: !failed && !pending,
      complete: !pending,
      checks,
      pendingActions: args.compact ? compactPendingActions(plan.actions) : plan.actions,
    };
    if (args.json) console.log(JSON.stringify(value, null, 2));
    else {
      console.log(`Sentinel verification: ${value.compliant ? "PASS" : pending && !failed ? "INCOMPLETE" : "FAIL"}`);
      for (const check of checks) console.log(`- ${check.status.toUpperCase()} ${check.id}: ${check.detail}`);
    }
    if (failed) process.exitCode = 1;
    else if (pending) process.exitCode = 2;
  }
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
}
