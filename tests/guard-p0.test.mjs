// Non-regression tests for the 18/12/2026 incident (issues 18, 19, 20, 30) and
// for the two defects found on 20/12/2026 (Dependabot target, judged repository).
import nodeTest from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { inspectProject } from "../scripts/core/inspect-project.mjs";
import { loadDesiredState } from "../scripts/core/config.mjs";
import { buildPlan } from "../scripts/core/planner.mjs";
import { containsSecretMaterial } from "../scripts/core/security.mjs";
import { listFiles } from "../scripts/lib.mjs";
import { DEFAULTS, headMatchesRoute, validateConfig } from "../assets/templates/runtime/.gitflow-sentinel/core/config.mjs";
import { commandCalls } from "../assets/templates/runtime/.gitflow-sentinel/core/event.mjs";
import { renderWarnings } from "../assets/templates/runtime/.gitflow-sentinel/core/host-output.mjs";
import { analyze, worktreeOp } from "../assets/templates/runtime/.gitflow-sentinel/core/parser.mjs";
import { scanDiff } from "../assets/templates/runtime/.gitflow-sentinel/core/secrets.mjs";

// Hooks spawn several short Git processes, so independent cases run together.
const cases = [];
const test = (name, run) => cases.push([name, run]);
const inParallel = (items, check) => Promise.all(items.map(check));
const RUNTIME = path.resolve("assets/templates/runtime/.gitflow-sentinel");
// Built at run time so this file never contains a literal secret.
const FAKE_SECRET = ["Zx81", "kQ0v", "LmN7", "pRt2", "WyE5"].join("");

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function sandbox(t) {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "sentinel-p0-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function repository(parent, name, { branch = "feat/work", config = {} } = {}) {
  const root = path.join(parent, name);
  mkdirSync(root);
  git(root, "init", "-b", "dev");
  git(root, "config", "user.email", "sentinel@example.invalid");
  git(root, "config", "user.name", "Sentinel Test");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, "tracked.txt"), "fixture\n");
  if (config) writeFileSync(path.join(root, ".gitflow-sentinel.json"), `${JSON.stringify(config)}\n`);
  git(root, "add", ".");
  git(root, "commit", "-m", "test: seed");
  if (branch !== "dev") git(root, "switch", "-c", branch);
  return root;
}

function hook(name, cwd, event) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(RUNTIME, "hooks", name)], { cwd });
    const result = { stdout: "", stderr: "" };
    for (const stream of ["stdout", "stderr"]) {
      child[stream].setEncoding("utf8").on("data", (chunk) => { result[stream] += chunk; });
    }
    child.on("error", reject).on("close", (status) => resolve({ ...result, status }));
    child.stdin.end(JSON.stringify({ cwd, ...event }));
  });
}

async function guard(cwd, command, extra = {}) {
  const result = await hook("guard.mjs", cwd, {
    session_id: "test", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, ...extra,
  });
  return {
    ...result,
    blocks: [...result.stderr.matchAll(/BLOCK \[(\w+)\]/g)].map((match) => match[1]),
    json: result.stdout ? JSON.parse(result.stdout) : null,
  };
}

// --- Issue 18 ---------------------------------------------------------------

test("guard warnings reach the agent as JSON context without blocking (issue 18)", async (t) => {
  const root = repository(sandbox(t), "app");
  const result = await guard(root, "git branch -d old-work");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.json.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.match(result.json.hookSpecificOutput.additionalContext, /\[BRANCH_DELETE\].*Verify the branch is merged/);
  assert.match(result.json.systemMessage, /BRANCH_DELETE/);
  assert.equal("permissionDecision" in result.json.hookSpecificOutput, false);

  const silent = await guard(root, "git status");
  assert.equal(silent.status, 0);
  assert.equal(silent.stdout, "");
});

test("warnings still travel with a block, and warnDelivery adapts to the host (issue 18)", async (t) => {
  const dir = sandbox(t);
  const root = repository(dir, "app");
  const both = await guard(root, "git branch -d old-work && git push origin main");
  assert.equal(both.status, 2);
  assert.equal(both.stdout, "");
  assert.match(both.stderr, /WARNING \[BRANCH_DELETE\][\s\S]*BLOCK \[PUSH_PROTECTED\]/);

  const asking = repository(dir, "asking", { config: { warnDelivery: "ask" } });
  const claude = (await guard(asking, "git branch -d old-work")).json.hookSpecificOutput;
  assert.equal(claude.permissionDecision, "ask");
  assert.match(claude.permissionDecisionReason, /BRANCH_DELETE/);
  // Codex reports "ask" as a failed hook: it must get plain context instead.
  const codex = (await guard(asking, "git branch -d old-work", { turn_id: "turn-1" })).json.hookSpecificOutput;
  assert.equal("permissionDecision" in codex, false);
  assert.match(codex.additionalContext, /BRANCH_DELETE/);

  const warning = [{ code: "X", message: "message", details: [] }];
  assert.deepEqual(renderWarnings({}, warning, "stderr"), { stdout: "", stderr: "gitflow-sentinel WARNING [X]: message" });
  assert.ok(validateConfig({ warnDelivery: "loud" }).some((error) => error.field === "warnDelivery"));
});

// --- Issue 19 ---------------------------------------------------------------

test("session orientation is injected in the agent context (issue 19)", async (t) => {
  const root = repository(sandbox(t), "app");
  writeFileSync(path.join(root, "new.txt"), "new\n");
  mkdirSync(path.join(root, "src"));
  for (const cwd of [root, path.join(root, "src")]) {
    const result = await hook("session-start.mjs", cwd, { hook_event_name: "SessionStart", source: "startup" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.equal(output.hookEventName, "SessionStart");
    assert.match(output.additionalContext, /branch feat\/work; worktree dirty/);
    assert.match(output.additionalContext, /should target dev/);
  }
});

// --- Issue 20 ---------------------------------------------------------------

test("worktreeOp understands the git worktree grammar (issue 20)", () => {
  const op = (command) => worktreeOp(analyze(command)[0]);
  assert.deepEqual(op("git worktree add ../p-worktrees/site -b feat/site dev"),
    { action: "add", path: "../p-worktrees/site", base: "dev", newBranch: "feat/site", force: false });
  assert.deepEqual(op('git -C app worktree add -f --detach "../my site" HEAD'),
    { action: "add", path: "../my site", base: "HEAD", newBranch: "", force: true });
  assert.equal(op("git worktree add -B feat/x ../x").path, "../x");
  assert.equal(op("git worktree add --lock --reason busy ../x").path, "../x");
  assert.equal(op("git worktree remove -f ../x").force, true);
  assert.equal(op("git worktree move ../a ../b").path, "../b");
  assert.equal(op("git status"), null);
});

test("git worktree add is limited to the agreed folder (issue 20)", async (t) => {
  const dir = sandbox(t);
  const root = repository(dir, "Projet");

  const outside = await guard(root, "git worktree add ../Projet-site");
  assert.deepEqual(outside.blocks, ["WORKTREE_OUTSIDE_ROOT"]);
  assert.match(outside.stderr, /git worktree add \.\.\/Projet-worktrees\/Projet-site -b feat\/Projet-site dev/);
  assert.deepEqual((await guard(root, "git worktree add ../Projet-worktrees")).blocks, ["WORKTREE_OUTSIDE_ROOT"]);
  assert.deepEqual((await guard(root, "git worktree add ../Projet-worktrees/../Projet-site")).blocks, ["WORKTREE_OUTSIDE_ROOT"]);
  assert.equal((await guard(root, "GITFLOW_OVERRIDE=explicit git worktree add ../Projet-site")).status, 0);

  git(root, "worktree", "add", "../Projet-worktrees/one", "-b", "feat/one", "dev");
  const allowed = await guard(root, "git worktree add ../Projet-worktrees/site -b feat/site dev");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, "");
  assert.equal((await guard(root, "git worktree add .claude/worktrees/session -b claude/session dev")).status, 0);

  // From inside a secondary worktree the agreed folder is still the same one.
  const inner = path.join(dir, "Projet-worktrees", "one");
  assert.equal((await guard(inner, "git worktree add ../site -b feat/site dev")).status, 0);
  assert.deepEqual((await guard(inner, "git worktree add ../../one-worktrees/site -b feat/site dev")).blocks, ["WORKTREE_OUTSIDE_ROOT"]);
  assert.deepEqual((await guard(root, "git worktree move ../Projet-worktrees/one ../elsewhere")).blocks, ["WORKTREE_OUTSIDE_ROOT"]);

  const unknown = await guard(root, 'git worktree add "$TARGET" -b feat/site dev');
  assert.equal(unknown.status, 0);
  assert.match(unknown.json.hookSpecificOutput.additionalContext, /WORKTREE_UNVERIFIED/);

  await inParallel(["git worktree list", "git worktree prune", "git worktree remove ../Projet-worktrees/one"], async (command) => {
    const quiet = await guard(root, command);
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.equal(quiet.stdout, "");
  });
});

test("the worktree limit lists existing worktrees, and force removal protects changes (issue 20)", async (t) => {
  const dir = sandbox(t);
  const root = repository(dir, "Projet");
  const add = "git worktree add ../Projet-worktrees/site -b feat/site dev";
  for (const name of ["one", "two"]) {
    git(root, "worktree", "add", `../Projet-worktrees/${name}`, "-b", `feat/${name}`, "dev");
  }
  assert.equal((await guard(root, add)).status, 0);
  assert.deepEqual((await guard(root, `${add} && git worktree add ../Projet-worktrees/more -b feat/more dev`)).blocks, ["WORKTREE_LIMIT"]);

  // Agent worktrees count too.
  git(root, "worktree", "add", ".claude/worktrees/three", "-b", "claude/three", "dev");
  writeFileSync(path.join(dir, "Projet-worktrees", "two", "draft.txt"), "draft\n");
  const limited = await guard(root, add);
  assert.deepEqual(limited.blocks, ["WORKTREE_LIMIT"]);
  assert.match(limited.stderr, /one — feat\/one, last commit 0 day\(s\) ago, 0 uncommitted/);
  assert.match(limited.stderr, /two — feat\/two, .*1 uncommitted/);
  assert.match(limited.stderr, /three — claude\/three/);

  assert.deepEqual((await guard(root, "git worktree remove --force ../Projet-worktrees/two")).blocks, ["WORKTREE_FORCE_DIRTY"]);
  assert.deepEqual((await guard(root, "git worktree remove -f two")).blocks, ["WORKTREE_FORCE_DIRTY"]);
  assert.equal((await guard(root, "git worktree remove --force ../Projet-worktrees/one")).status, 0);

  // A worktree whose folder vanished no longer counts.
  rmSync(path.join(dir, "Projet-worktrees", "one"), { recursive: true, force: true });
  assert.equal((await guard(root, add)).status, 0);

  const disabled = repository(dir, "Sans", { config: { worktreesAllowed: false } });
  assert.deepEqual((await guard(disabled, "git worktree add ../Sans-worktrees/x -b feat/x dev")).blocks, ["WORKTREE_DISABLED"]);
  assert.ok(validateConfig({ maxWorktrees: -1 }).some((error) => error.field === "maxWorktrees"));
  assert.ok(validateConfig({ agentWorktreeRoots: "x" }).some((error) => error.field === "agentWorktreeRoots"));
});

// --- Issue 30 ---------------------------------------------------------------

test("code assigned to token-like names is not a secret (issue 30)", () => {
  const code = [
    "tokens = _model_tokens(model_id)",
    "tokens = _model_tokens(target)",
    "q_tokens = list(dict.fromkeys(_tokenize(query)))",
    "q_tokens = set(_tokenize(query)) if query else set()",
  ];
  for (const line of code) {
    assert.deepEqual(scanDiff(`+${line}`), [], line);
    assert.deepEqual(scanDiff(`+++ b/_bmad/scripts/knowledge.py\n+    ${line}`), [], line);
  }
  for (const line of ["const token = previousSessionToken;", "if (token === expectedSessionToken) {", "password: credentials.currentValue,"]) {
    assert.deepEqual(scanDiff(`+++ b/src/auth.ts\n+${line}`), [], line);
  }
});

test("a JavaScript regex assigned to a token-like name is not a secret (issue 30)", () => {
  const line = String.raw`const hasRootTokens = /:root\b[^{}]*\{[^}]*--[A-Za-z0-9_-]+\s*:/.test(uncommented);`;
  for (const file of ["", "+++ b/scripts/check.py\n", "+++ b/src/check.js\n"]) {
    assert.deepEqual(scanDiff(`${file}+${line}`), [], file);
  }
  for (const pattern of [String.raw`const tokenPattern = /^[a-z]+\d{2,}$/gi;`, String.raw`const TOKEN_RE = /--[\w-]+: *var\((.*)\)/;`]) {
    assert.deepEqual(scanDiff(`+++ b/src/check.ts\n+${pattern}`), [], pattern);
  }
});

test("a regex does not hide a real token (issue 30)", () => {
  const github = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
  for (const added of [
    `const hasToken = /^${github}$/.test(value);`,
    `const tokenPattern = /[a-z]+/; const token = "${github}";`,
    `const hasToken = /^${FAKE_SECRET}$/.test(value);`,
    `const hasTokens = /:root\\b[^}]*/.test(css); const password = "${FAKE_SECRET}";`,
    `const token = /${FAKE_SECRET}/${FAKE_SECRET};`,
  ]) {
    const findings = scanDiff(`+++ b/src/check.js\n+${added}`);
    assert.equal(findings.length, 1);
    assert.equal(JSON.stringify(findings).includes(FAKE_SECRET), false);
  }
  // In a configuration file the same shape is a literal value.
  assert.equal(scanDiff(`+++ b/.env\n+API_TOKEN=/${FAKE_SECRET.slice(0, 12)}[x]/.test(y)`).length, 1);
});

test("real secrets stay blocked after the code exemption (issue 30)", () => {
  const flagged = (text) => assert.equal(scanDiff(text).length, 1, text.replaceAll(FAKE_SECRET, "<fake>"));
  flagged(`+API_TOKEN = "${FAKE_SECRET}"`);
  flagged(`+API_TOKEN=${FAKE_SECRET}`);
  flagged(`+++ b/src/auth.py\n+API_TOKEN = '${FAKE_SECRET}'`);
  flagged(`+++ b/deploy.sh\n+export API_TOKEN=${FAKE_SECRET}`);
  flagged(`+++ b/config.yml\n+password: ${FAKE_SECRET.slice(0, 12)}(${FAKE_SECRET.slice(12)}`);
  // Code at the start of a line must not hide a literal further along.
  flagged(`+++ b/src/auth.js\n+connect({token:readToken(source),password:"${FAKE_SECRET}"})`);
  flagged(`+++ b/src/auth.js\n+const tokens = tokenizeInput(raw); const password = "${FAKE_SECRET}";`);
  flagged(`+tokens = read_tokens(source) # ${["AKIA", "ABCDEFGHIJKLMNOP"].join("")}`);
});

test("Sentinel can commit and back up its own runtime without exclusions (issue 30)", () => {
  for (const file of listFiles(RUNTIME)) {
    const source = readFileSync(file, "utf8");
    const diff = `+++ b/${path.relative(RUNTIME, file).replaceAll("\\", "/")}\n${source.split(/\r?\n/).map((line) => `+${line}`).join("\n")}`;
    assert.deepEqual(scanDiff(diff), [], file);
    assert.equal(containsSecretMaterial(source), false, file);
  }
  assert.doesNotMatch(readFileSync(path.join(RUNTIME, "core", "git.mjs"), "utf8"), /:\(exclude\)/);
});

// --- Judged repository --------------------------------------------------------

test("a command is judged with the repository it targets, not the current folder", async (t) => {
  const dir = sandbox(t);
  const work = repository(dir, "work");
  const protectedRepo = repository(dir, "other", { branch: "dev" });
  const commit = 'commit -m "feat: x"';
  const slash = (value) => value.replaceAll("\\", "/");

  await inParallel([
    `git -C ../other ${commit}`,
    `git -C "${slash(protectedRepo)}" ${commit}`,
    `git -C .. -C other ${commit}`,
    `git --git-dir=../other/.git ${commit}`,
    `GIT_DIR=../other/.git git ${commit}`,
    `cd ../other && git ${commit}`,
    `cd .. ; cd other ; git ${commit}`,
    `(cd ../other && git ${commit})`,
    `Set-Location -Path ../other; git ${commit}`,
    `sh -c 'cd ../other && git ${commit}'`,
    `cd ../other && echo text > file.txt`,
  ], async (command) => {
    const result = await guard(work, command);
    assert.deepEqual(result.blocks, ["MUTATION_PROTECTED"], `${command}\n${result.stderr}`);
    assert.match(result.stderr, /Repository concerned: .*other \(branch dev\)/);
  });

  // The reverse: a protected session folder must not block work done elsewhere.
  await inParallel([
    `git -C ../work ${commit}`,
    `cd ../work && git add . && git ${commit}`,
    "cd ../work && echo text > file.txt",
  ], async (command) => {
    const result = await guard(protectedRepo, command);
    assert.equal(result.status, 0, `${command}\n${result.stderr}`);
  });
  assert.deepEqual((await guard(protectedRepo, "cd ../work && echo text > ../other/file.txt")).blocks, ["MUTATION_PROTECTED"]);

  // Leaving a subshell or an unknown folder brings the session repository back.
  await inParallel([
    `(cd ../work && git status) && git ${commit}`,
    `cd ../work && cd - && git ${commit}`,
    `cd "$ELSEWHERE" && git ${commit}`,
    `cd ../missing && git ${commit}`,
    `git ${commit} && cd ../work && git ${commit}`,
    `cat <<EOF\ncd ../work\nEOF\ngit ${commit}`,
  ], async (command) => {
    assert.deepEqual((await guard(protectedRepo, command)).blocks, ["MUTATION_PROTECTED"], command);
  });
  mkdirSync(path.join(protectedRepo, "sub"));
  assert.deepEqual((await guard(path.join(protectedRepo, "sub"), `git ${commit}`)).blocks, ["MUTATION_PROTECTED"]);
});

test("the target repository brings its own policy, and secrets are scanned there", async (t) => {
  const dir = sandbox(t);
  const work = repository(dir, "work");
  const trunk = repository(dir, "trunk", {
    branch: "release",
    config: { stableBranch: "release", integrationBranch: "release", protectedBranches: ["release"] },
  });
  const foreign = repository(dir, "foreign", { branch: "dev", config: null });
  assert.deepEqual((await guard(work, 'git -C ../trunk commit -m "feat: x"')).blocks, ["MUTATION_PROTECTED"]);

  // No Sentinel policy there: its branches are not ours to protect…
  assert.equal((await guard(work, 'git -C ../foreign commit -m "feat: x"')).status, 0);
  // …but the universal rules hold, and GitHub actions keep the session policy.
  assert.deepEqual((await guard(work, "git -C ../foreign commit --no-verify -m x")).blocks, ["NO_VERIFY"]);
  assert.deepEqual((await guard(work, "cd ../foreign && gh pr merge 5 --merge")).blocks, ["PR_MERGE"]);
  assert.deepEqual((await guard(work, "cd .. && git config --global core.hooksPath x")).blocks, ["HOOKSPATH_TAMPER"]);

  writeFileSync(path.join(foreign, "settings.py"), `API_TOKEN = "${FAKE_SECRET}"\n`);
  git(foreign, "add", "settings.py");
  const secret = await guard(work, 'cd ../foreign && git commit -m "feat: x"');
  assert.deepEqual(secret.blocks, ["SECRET_STAGED"]);
  assert.equal(secret.stderr.includes(FAKE_SECRET), false);
  assert.equal((await guard(work, 'git commit -m "feat: x"')).status, 0);

  // A secondary worktree without the policy file is still the same project.
  git(work, "worktree", "add", "../work-worktrees/a", "-b", "feat/a", "dev");
  git(work, "switch", "dev");
  assert.equal((await guard(work, 'git -C ../work-worktrees/a commit -m "feat: x"')).status, 0);
});

test("each call of a batch keeps its own directory", () => {
  const base = path.resolve("base");
  const calls = commandCalls({
    cwd: base,
    tool_uses: [
      { parameters: { command: "git status", workdir: "one" } },
      { parameters: { command: "git status" } },
    ],
  });
  assert.deepEqual(calls, [
    { command: "git status", workdir: path.join(base, "one") },
    { command: "git status", workdir: base },
  ]);
});

// --- Dependabot -------------------------------------------------------------

function planFor(root, strategy = "git-flow") {
  const snapshot = inspectProject(root);
  const loaded = loadDesiredState(root, snapshot, { profile: "standard" });
  if (strategy === "trunk") {
    Object.assign(loaded.config.vcs, { strategy, integrationBranch: "main", protectedBranches: ["main"] });
  }
  return buildPlan(root, snapshot, loaded.config, loaded);
}

test("generated Dependabot targets the integration branch, monthly, and its branches are routed", async (t) => {
  const root = sandbox(t);
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@scope/app" }));
  const find = (plan, target) => plan.actions.find((action) => action.target === target);
  const plan = planFor(root);
  const file = find(plan, ".github/dependabot.yml").content;
  assert.equal(file.match(/package-ecosystem:/g).length, 2);
  assert.equal(file.match(/target-branch: "dev"/g).length, 2);
  assert.equal(file.match(/interval: "monthly"/g).length, 2);
  assert.equal(file.match(/open-pull-requests-limit: 2/g).length, 2);
  assert.match(find(planFor(root, "trunk"), ".github/dependabot.yml").content, /target-branch: "main"/);

  const policy = find(plan, ".gitflow-sentinel.json").patch;
  const branch = "dependabot/npm_and_yarn/dev/minor-and-patch-1234";
  assert.equal(headMatchesRoute(policy.prRoutes.dev, branch), true);
  assert.equal(headMatchesRoute(policy.prRoutes.main, branch), false);
  assert.equal(policy.shortBranchPrefixes.includes("dependabot"), false);
  assert.equal(headMatchesRoute(DEFAULTS.prRoutes.dev, branch), true);
  assert.match(policy.worktreeRoot, /^\.\.\/[^/\\]+-worktrees$/);

  writeFileSync(path.join(root, ".gitflow-sentinel.json"), JSON.stringify({ ...policy, worktreeRoot: "../elsewhere" }));
  const check = (base) => spawnSync(process.execPath, [path.join(RUNTIME, "hooks", "ci-check.mjs"), base, branch], { cwd: root });
  assert.equal(check("dev").status, 0);
  assert.equal(check("main").status, 1);
  // A location chosen by the project survives an update.
  const update = find(planFor(root), ".gitflow-sentinel.json");
  assert.equal(update?.patch.worktreeRoot ?? "../elsewhere", "../elsewhere");
});

test("an update replaces only an unedited Dependabot file from an earlier version", async (t) => {
  const root = sandbox(t);
  mkdirSync(path.join(root, ".github"));
  const file = path.join(root, ".github", "dependabot.yml");
  const legacy = `# managed-by: gitflow-sentinel
version: 2
updates:
  - package-ecosystem: "github-actions"
    directory: "/"
    schedule:
      interval: "weekly"
    open-pull-requests-limit: 5
`;
  const action = () => planFor(root).actions.find((item) => item.target === ".github/dependabot.yml");
  for (const text of [legacy, legacy.replaceAll("\n", "\r\n")]) {
    writeFileSync(file, text);
    assert.match(action().content, /target-branch: "dev"/);
  }
  const { content } = action();
  writeFileSync(file, content);
  assert.equal(action(), undefined);

  writeFileSync(file, legacy.replace("weekly", "daily"));
  assert.equal(action(), undefined);
  assert.ok(planFor(root).recommendations.some((item) => item.module === "dependencies" && /target-branch/.test(item.message)));
});

nodeTest("P0 non-regression", { concurrency: 4 }, (t) =>
  Promise.all(cases.map(([name, run]) => t.test(name, run))));
