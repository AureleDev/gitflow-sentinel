#!/usr/bin/env node
import { nextValue, resolveProjectRoot } from "./lib.mjs";
import { inspectProject } from "./core/inspect-project.mjs";
import { loadDesiredState } from "./core/config.mjs";
import { applyBranchCleanup, planBranchCleanup } from "./core/branch-hygiene.mjs";

function parseArgs(argv) {
  const args = { projectRoot: ".", remote: false, apply: false, approval: "", localApproval: "", remoteApprovals: [], json: false };
  let positional = false;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--project-root") { args.projectRoot = nextValue(argv, index, value); index += 1; }
    else if (value === "--remote") args.remote = true;
    else if (value === "--apply") args.apply = true;
    else if (value === "--approve") { args.approval = nextValue(argv, index, value); index += 1; }
    else if (value === "--approve-r2") { args.localApproval = nextValue(argv, index, value); index += 1; }
    else if (value === "--approve-r3") { args.remoteApprovals.push(nextValue(argv, index, value)); index += 1; }
    else if (value === "--json") args.json = true;
    else if (value === "--help" || value === "-h") args.help = true;
    else if (!value.startsWith("-") && !positional) { args.projectRoot = value; positional = true; }
    else throw new Error(`Unknown argument: ${value}`);
  }
  args.projectRoot = resolveProjectRoot(args.projectRoot);
  return args;
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: gitflow-sentinel cleanup [path] [--remote] [--apply --approve <hash> --approve-r2 <token> --approve-r3 <token>] [--json]");
  } else {
    const snapshot = inspectProject(args.projectRoot, { remote: args.remote });
    const desired = loadDesiredState(args.projectRoot, snapshot).config;
    const provider = args.remote ? snapshot.provider.github : null;
    const plan = planBranchCleanup(args.projectRoot, desired, provider);
    if (!args.apply) {
      if (args.json) console.log(JSON.stringify(plan, null, 2));
      else {
        console.log(`Branch cleanup plan: ${plan.hash}`);
        for (const item of plan.local.merged) console.log(`- LOCAL ${item.deletable ? "delete" : "keep"} ${item.branch}: ${item.reason}`);
        for (const item of plan.remote.merged) console.log(`- REMOTE ${item.deletable ? "delete" : "keep"} ${item.branch}: ${item.reason}`);
        if (!plan.local.merged.length && !plan.remote.merged.length) console.log("No merged short-lived branches need cleanup.");
        if (plan.approvals.local) console.log(`R2 approval: ${plan.approvals.local.id}:${plan.approvals.local.hash}`);
        for (const item of plan.approvals.remote) console.log(`R3 approval: ${item.id}:${item.hash}`);
        console.log("No branch was deleted.");
      }
    } else {
      const result = applyBranchCleanup(plan, desired, provider, {
        approval: args.approval,
        localApproval: args.localApproval,
        remoteApprovals: args.remoteApprovals,
      });
      console.log(args.json ? JSON.stringify(result, null, 2) : `Deleted ${result.deletedLocal.length} local and ${result.deletedRemote.length} remote merged branch(es); retained ${result.retained.length}.`);
    }
  }
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
}
