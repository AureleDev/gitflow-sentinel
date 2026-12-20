#!/usr/bin/env node
// managed-by: gitflow-sentinel
// PreToolUse guard. Wired into both .codex/hooks.json and .claude/settings.json.
// Blocking uses exit code 2 + stderr, a convention both runtimes honor: the
// tool call is denied and the message is fed back to the agent so it can self-
// correct. Warnings let the command run and reach the agent as JSON on
// stdout (see core/host-output.mjs).
import { policyDoc } from "../core/config.mjs";
import { inspectWorktree, listWorktrees, stagedDiff } from "../core/git.mjs";
import { renderWarnings, warningText, writeStdout } from "../core/host-output.mjs";
import { analyze, isDirectEditTool, isShellFileWrite, worktreeOp } from "../core/parser.mjs";
import { evaluate, partition, UNIVERSAL_CODES } from "../core/policy.mjs";
import { groupByRepository } from "../core/target.mjs";
import { parseInput, toolName, commandCalls, filePaths, filePathsTouchRoot, cwd, readStdin } from "../core/event.mjs";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log("gitflow-sentinel PreToolUse hook. Reads a tool-call event as JSON on stdin; not meant to be run by hand.");
  process.exit(0);
}

const raw = await readStdin();
const event = parseInput(raw);
const name = toolName(event);
const calls = commandCalls(event);
const targets = filePaths(event);
if (!name && !calls.length) process.exit(0);

const workdir = cwd(event);
const segments = calls.flatMap((call) =>
  analyze(call.command).map((seg) => Object.assign(seg, { workdir: call.workdir })));

// Skip the git state read (several `git` spawns) for tool calls that cannot
// possibly trigger a rule: no git/gh subcommand, no raw shell file-write
// pattern, and not a direct-edit tool. This is the overwhelming majority of
// tool calls in a session (reads, non-git shell commands, etc.), so it keeps
// the hook fast on every PreToolUse instead of only when it actually matters.
const directEdit = isDirectEditTool(name);
const commandRelevant = segments.some((s) => s.git || s.gh || isShellFileWrite(s));
const relevant = directEdit || commandRelevant;
if (!relevant) process.exit(0);

const { home, groups } = groupByRepository(segments, workdir);
const directEditInWorktree = directEdit
  ? filePathsTouchRoot(targets, workdir, home.state.root)
  : false;
// A known direct-edit tool aimed wholly outside this repository is outside the
// repository policy. Unknown/missing targets still fail closed on protected
// branches, while any nested shell/git command remains independently checked.
if (directEdit && directEditInWorktree === false && !commandRelevant) process.exit(0);

const blocks = [];
const warns = [];
for (const group of groups) {
  const { config, state } = group;
  // Loudly surface a broken config instead of silently applying defaults — a typo
  // in protectedBranches must not quietly disable protection (mirrors the native
  // git layer's own check in githooks/native.mjs).
  if (config._valid === false) {
    console.error(`gitflow-sentinel BLOCK [CONFIG_INVALID]: .gitflow-sentinel.json is invalid${group.home ? "" : ` in ${state.root}`}.`);
    for (const error of config._errors || []) console.error(`  - ${error.field}: ${error.message}`);
    process.exit(2);
  }

  // Only honor the override marker when it appears in the COMMAND text (e.g. a
  // trailing `# GITFLOW_OVERRIDE=explicit: reason`). Matching the whole payload
  // would let any file/diff content that merely contains the marker string switch
  // the guard off — self-poisoning. The command is the deliberate, auditable spot.
  const overrideRe = new RegExp(config.overrideMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const needsDiff = group.segments.some((s) => s.git?.subcommand === "commit");
  const needsWorktrees = group.segments.some((s) => ["add", "move", "remove"].includes(worktreeOp(s)?.action));

  const decisions = evaluate({
    config,
    state,
    toolName: group.home ? name : "",
    directEditInWorktree: directEditInWorktree !== false,
    segments: group.segments,
    hasOverride: calls.some((call) => overrideRe.test(call.command)),
    stagedDiff: needsDiff ? stagedDiff(state.root) : "",
    worktrees: needsWorktrees ? listWorktrees(state.root) : [],
    inspectWorktree,
  }).filter((item) => group.managed || UNIVERSAL_CODES.has(item.code));

  if (!group.home) {
    for (const item of decisions) {
      item.details.push(`Repository concerned: ${state.root}${state.branch ? ` (branch ${state.branch})` : ""}.`);
    }
  }
  const split = partition(decisions);
  blocks.push(...split.blocks);
  warns.push(...split.warns);
}

if (blocks.length) {
  // Exit code 2 hands stderr to the agent, so warnings travel with the block.
  if (warns.length) console.error(warningText(warns));
  for (const b of blocks) {
    console.error(`gitflow-sentinel BLOCK [${b.code}]: ${b.message}`);
    for (const d of b.details) console.error(`  - ${d}`);
  }
  console.error(`Reference: ${policyDoc(home.config)}`);
  process.exit(2);
}

const output = renderWarnings(event, warns, home.config.warnDelivery);
if (output.stderr) console.error(output.stderr);
writeStdout(output.stdout);
process.exit(0);
