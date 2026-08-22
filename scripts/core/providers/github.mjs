import { createHash } from "node:crypto";
import { run, isFailure } from "../../lib.mjs";

export const RULESET_NAME = "gitflow-sentinel";
export const DEFAULT_REMOTE_TIMEOUT_MS = 15_000;
export const ADMIN_REPOSITORY_ROLE_ID = 5;

export function githubRepoSlug(remote) {
  const match = String(remote).match(/github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
  return match ? `${match[1]}/${match[2]}` : "";
}

export function githubLocalState(remote) {
  return {
    checked: false,
    available: false,
    authenticated: false,
    slug: githubRepoSlug(remote),
    connected: false,
    visibility: "",
    defaultBranch: "",
    deleteBranchOnMerge: null,
    remotePolicy: { capability: "unchecked", reason: "Remote inspection was not requested." },
    permissions: {},
    remoteBranches: [],
    remoteBranchTips: {},
    ruleset: { readable: false, present: false },
  };
}

function parseJsonResult(result, fallback) {
  if (isFailure(result)) return { ok: false, value: fallback };
  try { return { ok: true, value: JSON.parse(result || "null") ?? fallback }; }
  catch { return { ok: false, value: fallback }; }
}

export function normalizeRuleset(value) {
  if (!value) return { readable: true, present: false };
  const pullRequest = (value.rules || []).find((rule) => rule.type === "pull_request");
  const statusChecks = (value.rules || []).find((rule) => rule.type === "required_status_checks");
  const bypassActors = (value.bypass_actors || []).map((actor) => ({
    actorId: actor.actor_id,
    actorType: actor.actor_type,
    bypassMode: actor.bypass_mode,
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const fingerprintSource = {
    name: value.name,
    target: value.target,
    enforcement: value.enforcement,
    conditions: value.conditions,
    rules: value.rules,
    bypass_actors: value.bypass_actors,
  };
  return {
    readable: true,
    present: true,
    id: value.id,
    enforcement: value.enforcement || "",
    include: value.conditions?.ref_name?.include || [],
    ruleTypes: (value.rules || []).map((rule) => rule.type).sort(),
    reviewers: pullRequest?.parameters?.required_approving_review_count ?? null,
    requiredStatusChecks: (statusChecks?.parameters?.required_status_checks || [])
      .map((check) => check.context)
      .filter(Boolean)
      .sort(),
    bypassActors,
    fingerprint: createHash("sha256").update(JSON.stringify(fingerprintSource)).digest("hex"),
  };
}

function adminBypassActor(adminBypass) {
  return adminBypass === "pull_request"
    ? { actor_id: ADMIN_REPOSITORY_ROLE_ID, actor_type: "RepositoryRole", bypass_mode: "pull_request" }
    : null;
}

function preservedBypassActors(currentRuleset, adminBypass) {
  const actors = (currentRuleset?.bypass_actors || []).filter((actor) => !(
    actor.actor_type === "RepositoryRole" && actor.actor_id === ADMIN_REPOSITORY_ROLE_ID
  ));
  const managed = adminBypassActor(adminBypass);
  return managed ? [...actors, managed] : actors;
}

export function buildRulesetPayload(branches, reviewers, {
  adminBypass = "none",
  currentRuleset = null,
  requiredStatusChecks = [],
} = {}) {
  const currentRules = Array.isArray(currentRuleset?.rules) ? currentRuleset.rules : [];
  const currentPullRequest = currentRules.find((rule) => rule.type === "pull_request");
  const unmanagedRules = currentRules.filter((rule) => ![
    "deletion",
    "non_fast_forward",
    "pull_request",
    "required_status_checks",
  ].includes(rule.type));
  const managedStatusChecks = requiredStatusChecks.length
    ? [{
      type: "required_status_checks",
      parameters: {
        do_not_enforce_on_create: true,
        required_status_checks: [...new Set(requiredStatusChecks)].sort().map((context) => ({ context })),
        strict_required_status_checks_policy: true,
      },
    }]
    : [];
  return {
    name: RULESET_NAME,
    target: "branch",
    enforcement: "active",
    conditions: {
      ref_name: {
        exclude: [],
        include: branches.map((branch) => `refs/heads/${branch}`),
      },
    },
    rules: [
      { type: "deletion" },
      { type: "non_fast_forward" },
      {
        type: "pull_request",
        parameters: {
          ...(currentPullRequest?.parameters || {}),
          dismiss_stale_reviews_on_push: true,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_approving_review_count: reviewers,
          required_review_thread_resolution: true,
        },
      },
      ...managedStatusChecks,
      ...unmanagedRules,
    ],
    bypass_actors: preservedBypassActors(currentRuleset, adminBypass),
  };
}

export function rulesetMatches(current, branches, reviewers, adminBypass = "none", requiredStatusChecks = []) {
  if (!current?.readable || !current.present || current.enforcement !== "active") return false;
  const types = new Set(current.ruleTypes || []);
  if (!["deletion", "non_fast_forward", "pull_request"].every((type) => types.has(type))) return false;
  if (current.reviewers !== reviewers) return false;
  const actualChecks = [...new Set(current.requiredStatusChecks || [])].sort();
  const expectedChecks = [...new Set(requiredStatusChecks)].sort();
  if (JSON.stringify(actualChecks) !== JSON.stringify(expectedChecks)) return false;
  const adminActor = (current.bypassActors || []).find((actor) =>
    actor.actorType === "RepositoryRole" && actor.actorId === ADMIN_REPOSITORY_ROLE_ID);
  if (adminBypass === "pull_request" && adminActor?.bypassMode !== "pull_request") return false;
  if (adminBypass === "none" && adminActor) return false;
  const included = new Set(current.include || []);
  const expected = branches.map((branch) => `refs/heads/${branch}`);
  return expected.length > 0 && expected.every((branch) => included.has(branch));
}

export function listRulesets(root, slug, { timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS } = {}) {
  const result = run("gh", ["api", "-H", "Accept: application/vnd.github+json", `repos/${slug}/rulesets`], root, { timeout: timeoutMs });
  if (isFailure(result)) return result;
  const parsed = parseJsonResult(result, []);
  return parsed.ok && Array.isArray(parsed.value)
    ? parsed.value
    : { error: new Error("invalid JSON"), message: "GitHub returned invalid ruleset JSON." };
}

export function readRuleset(root, slug, id, { timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS } = {}) {
  const result = run("gh", ["api", "-H", "Accept: application/vnd.github+json", `repos/${slug}/rulesets/${id}`], root, { timeout: timeoutMs });
  if (isFailure(result)) return result;
  const parsed = parseJsonResult(result, null);
  return parsed.ok && parsed.value
    ? parsed.value
    : { error: new Error("invalid JSON"), message: "GitHub returned invalid ruleset JSON." };
}

export function applyRuleset(root, slug, existingId, payload) {
  const endpoint = existingId ? `repos/${slug}/rulesets/${existingId}` : `repos/${slug}/rulesets`;
  return run(
    "gh",
    ["api", "--method", existingId ? "PUT" : "POST", "-H", "Accept: application/vnd.github+json", endpoint, "--input", "-"],
    root,
    { input: JSON.stringify(payload), timeout: 30_000 },
  );
}

function remoteBranchState(root, timeoutMs) {
  const result = run("git", ["-C", root, "ls-remote", "--heads", "origin"], root, { timeout: timeoutMs });
  if (isFailure(result)) return { branches: [], tips: {} };
  const entries = String(result)
    .split(/\r?\n/)
    .map((line) => line.match(/^(\S+)\s+refs\/heads\/(.+)$/))
    .filter(Boolean)
    .map((match) => ({ tip: match[1], branch: match[2] }))
    .sort((left, right) => left.branch.localeCompare(right.branch));
  return {
    branches: entries.map((entry) => entry.branch),
    tips: Object.fromEntries(entries.map((entry) => [entry.branch, entry.tip])),
  };
}

function inspectRuleset(root, slug, timeoutMs) {
  const listed = listRulesets(root, slug, { timeoutMs });
  if (isFailure(listed)) return { readable: false, present: false };
  const summary = listed.find((item) => item.name === RULESET_NAME);
  if (!summary) return { readable: true, present: false };
  const detail = readRuleset(root, slug, summary.id, { timeoutMs });
  if (isFailure(detail)) return { readable: false, present: true, id: summary.id };
  return normalizeRuleset(detail);
}

export function inspectGitHubProvider(root, remote, { timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS } = {}) {
  const slug = githubRepoSlug(remote);
  const version = run("gh", ["--version"], root, { timeout: timeoutMs });
  const available = !isFailure(version);
  const authenticated = available && !isFailure(run("gh", ["auth", "status"], root, { timeout: timeoutMs }));
  const base = {
    checked: true,
    available,
    authenticated,
    slug,
    connected: false,
    visibility: "",
    defaultBranch: "",
    deleteBranchOnMerge: null,
    remotePolicy: { capability: "unknown", reason: "Repository capability has not been resolved." },
    permissions: {},
    remoteBranches: [],
    remoteBranchTips: {},
    ruleset: { readable: false, present: false },
  };
  if (!authenticated || !slug) return base;
  const result = run(
    "gh",
    ["repo", "view", slug, "--json", "nameWithOwner,visibility,defaultBranchRef,viewerPermission,deleteBranchOnMerge"],
    root,
    { timeout: timeoutMs },
  );
  if (isFailure(result)) return base;
  const parsed = parseJsonResult(result, null);
  if (!parsed.ok || !parsed.value) return base;
  const value = parsed.value;
  const resolvedSlug = value.nameWithOwner || slug;
  const visibility = String(value.visibility || "").toLowerCase();
  const ruleset = inspectRuleset(root, resolvedSlug, timeoutMs);
  const branches = remoteBranchState(root, timeoutMs);
  const remotePolicy = ruleset.readable
    ? { capability: "ruleset", reason: "Repository rulesets are readable." }
    : {
      capability: "unavailable",
      reason: visibility === "public"
        ? "Rulesets should be available for public repositories; check repository permissions and GitHub API access."
        : "Rulesets and protected branches for private repositories require GitHub Pro, Team, or Enterprise; the API may also be refusing the current permission.",
    };
  return {
    ...base,
    connected: true,
    slug: resolvedSlug,
    visibility,
    defaultBranch: value.defaultBranchRef?.name || "",
    deleteBranchOnMerge: Boolean(value.deleteBranchOnMerge),
    permissions: { viewer: value.viewerPermission || "" },
    remoteBranches: branches.branches,
    remoteBranchTips: branches.tips,
    ruleset,
    remotePolicy,
  };
}

export const githubProviderAdapter = {
  id: "github",
  inspect: inspectGitHubProvider,
  buildRulesetPayload,
  diffRuleset(current, branches, reviewers, adminBypass, requiredStatusChecks = []) {
    return rulesetMatches(current, branches, reviewers, adminBypass, requiredStatusChecks) ? [] : [{ type: "github-ruleset" }];
  },
  applyRuleset,
  verifyRuleset(value, branches, reviewers, adminBypass, requiredStatusChecks = []) {
    return rulesetMatches(normalizeRuleset(value), branches, reviewers, adminBypass, requiredStatusChecks);
  },
};
