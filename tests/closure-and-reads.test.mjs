// Stop-hook reminder to delete a merged branch, and read-only commands that the
// guard must let through.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULTS } from "../assets/templates/runtime/.gitflow-sentinel/core/config.mjs";
import { analyze } from "../assets/templates/runtime/.gitflow-sentinel/core/parser.mjs";
import { evaluate, partition } from "../assets/templates/runtime/.gitflow-sentinel/core/policy.mjs";

const STOP_HOOK = path.resolve("assets/templates/runtime/.gitflow-sentinel/hooks/cycle-reminder.mjs");

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// A pushed short branch with a local bare remote, and a stand-in for `gh`
// preloaded into the hook so that no network or GitHub account is involved.
function mergedBranch(t, branch = "feat/work") {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "sentinel-closure-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = path.join(dir, "remote.git");
  const root = path.join(dir, "app");
  execFileSync("git", ["init", "--bare", remote], { stdio: "ignore" });
  mkdirSync(root);
  git(root, "init", "-b", "dev");
  git(root, "config", "user.email", "sentinel@example.invalid");
  git(root, "config", "user.name", "Sentinel Test");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "remote", "add", "origin", remote);
  writeFileSync(path.join(root, "tracked.txt"), "fixture\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "test: seed");
  git(root, "push", "-u", "origin", "dev");
  if (branch !== "dev") {
    git(root, "switch", "-c", branch);
    git(root, "commit", "--allow-empty", "-m", "test: work");
    git(root, "push", "-u", "origin", branch);
  }
  const stub = path.join(dir, "fake-gh.cjs");
  writeFileSync(stub, `
const childProcess = require("node:child_process");
const real = childProcess.execFileSync;
childProcess.execFileSync = (file, ...rest) => (file === "gh" ? process.env.FAKE_PR : real(file, ...rest));
require("node:module").syncBuiltinESMExports();
`);
  const tip = git(root, "rev-parse", "HEAD");
  const stop = (pr = {}) => spawnSync(process.execPath, ["--require", stub, STOP_HOOK], {
    cwd: root,
    encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "Stop", stop_hook_active: false }),
    env: {
      ...process.env,
      FAKE_PR: JSON.stringify({ number: 7, state: "MERGED", baseRefName: "dev", headRefOid: tip, ...pr }),
    },
  });
  return { root, stop };
}

const LOCAL_DELETE = /git branch -d feat\/work/;
const REMOTE_DELETE = /git push origin --delete feat\/work/;

test("merged and unchanged branch: reminder to delete it locally and on GitHub", (t) => {
  const { stop } = mergedBranch(t);
  const result = stop();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /git switch dev && git pull --ff-only/);
  assert.match(result.stderr, LOCAL_DELETE);
  assert.match(result.stderr, REMOTE_DELETE);
});

test("remote branch already deleted by GitHub: local reminder only, never 'push again'", (t) => {
  const { root, stop } = mergedBranch(t);
  git(root, "push", "origin", "--delete", "feat/work");
  git(root, "fetch", "--prune");
  const result = stop();
  assert.match(result.stderr, LOCAL_DELETE);
  assert.doesNotMatch(result.stderr, REMOTE_DELETE);
  assert.doesNotMatch(result.stderr, /has no upstream/);
});

test("remote branch moved after the merge: it is kept", (t) => {
  const { root, stop } = mergedBranch(t);
  const merged = git(root, "rev-parse", "HEAD");
  git(root, "commit", "--allow-empty", "-m", "test: later work");
  git(root, "push");
  git(root, "reset", "--hard", merged);
  const result = stop();
  assert.match(result.stderr, LOCAL_DELETE);
  assert.doesNotMatch(result.stderr, REMOTE_DELETE);
  assert.match(result.stderr, /Keep origin\/feat\/work/);
});

test("no deletion is suggested for a changed, dirty, unmerged or stacked branch", (t) => {
  const { root, stop } = mergedBranch(t);
  const silent = (result) => {
    assert.doesNotMatch(result.stderr, /git branch -[dD] |--delete/, result.stderr);
  };
  silent(stop({ state: "OPEN" }));
  silent(stop({ state: "CLOSED" }));
  silent(stop({ baseRefName: "feat/parent" }));

  writeFileSync(path.join(root, "draft.txt"), "draft\n");
  silent(stop());
  rmSync(path.join(root, "draft.txt"));

  const merged = git(root, "rev-parse", "HEAD");
  git(root, "commit", "--allow-empty", "-m", "test: after merge");
  git(root, "push");
  const moved = stop({ headRefOid: merged });
  silent(moved);
  assert.match(moved.stderr, /Keep feat\/work/);
});

test("a protected branch is never suggested for deletion", (t) => {
  const { stop } = mergedBranch(t, "dev");
  const result = stop({ baseRefName: "main" });
  assert.doesNotMatch(result.stderr, /git branch -[dD] |--delete/, result.stderr);
});

function blocks(command) {
  const state = { isRepo: true, branch: "feat/work", remotes: "origin", upstream: "origin/feat/work" };
  return partition(evaluate({ config: DEFAULTS, state, segments: analyze(command) })).blocks.map((d) => d.code);
}

test("an explicit GET through gh api is a read", () => {
  for (const command of [
    "gh api -X GET repos/o/r/git/refs/heads/main",
    "gh api repos/o/r/branches/main/protection --method GET",
    "gh api --method=get repos/o/r/releases",
    "gh api -XGET repos/o/r/pulls/7/merge",
    "gh api -X GET repos/o/r/releases -f per_page=5",
  ]) assert.deepEqual(blocks(command), [], command);
});

test("gh api writes stay blocked, wherever the method is written", () => {
  for (const command of [
    "gh api repos/o/r/git/refs/heads/main -X DELETE",
    "gh api -X DELETE repos/o/r/git/refs/heads/main",
    "gh api -XDELETE repos/o/r/git/refs/heads/main",
    "gh api --method PATCH repos/o/r",
    "gh api -H 'Accept: x' -X PUT repos/o/r/branches/main/protection",
    "gh api -X GET repos/o/r/git/refs/heads/main -X DELETE",
    "gh api repos/o/r/branches/main/protection",
  ]) assert.deepEqual(blocks(command), ["GH_API_WRITE"], command);
  assert.deepEqual(blocks("gh api -X PUT repos/o/r/pulls/7/merge"), ["PR_MERGE"]);
});

test("reading core.hooksPath is allowed", () => {
  for (const command of [
    "git config core.hooksPath",
    "git config --local core.hooksPath",
    "git config --show-origin core.hooksPath",
    "git config --get core.hooksPath",
    "git config get core.hooksPath",
    "git config core.hooksPath 2>/dev/null",
    "git config core.hooksPath 2>&1",
    "git config core.hooksPath > hooks.txt",
    "git config core.hooksPath || echo unset",
  ]) assert.deepEqual(blocks(command), [], command);
});

test("changing core.hooksPath stays blocked", () => {
  for (const command of [
    "git config core.hooksPath /dev/null",
    'git config core.hooksPath ""',
    "git config --global core.hooksPath x",
    "git config core.hooksPath=x",
    "git config --unset core.hooksPath",
    "git config unset core.hooksPath",
    "git config set core.hooksPath x",
    "git config --add core.hooksPath x",
    "git -c core.hooksPath=/dev/null commit -m 'chore: x'",
  ]) assert.ok(blocks(command).includes("HOOKSPATH_TAMPER"), command);
});
