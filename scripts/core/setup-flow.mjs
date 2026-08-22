import { groupDescription } from "./human-output.mjs";
import { PROFILE_MODULES } from "./config.mjs";
import { sha256, stableJson } from "./contracts.mjs";

function withoutPlanIdentity(plan) {
  const value = structuredClone(plan);
  for (const key of ["id", "createdAt", "hash", "approvalGroups"]) delete value[key];
  return value;
}

export function planStateSignature(plan) {
  return sha256(stableJson(withoutPlanIdentity(plan)));
}

export function sameActionSurface(left, right) {
  const surface = (plan) => (plan.actions || []).map((action) => {
    const value = structuredClone(action);
    const remoteSlug = value.precondition?.slug || "";
    delete value.precondition;
    if (remoteSlug) value.approvalTarget = { remoteSlug };
    return value;
  });
  return stableJson(surface(left)) === stableJson(surface(right));
}

export function refreshSetupApprovals(previousPlan, refreshedPlan, approvals) {
  if (!sameActionSurface(previousPlan, refreshedPlan)) {
    throw new Error("The refreshed setup plan changed its action surface and requires a full review.");
  }
  const oldGroups = stableJson(previousPlan.approvalGroups || []);
  const newGroups = stableJson(refreshedPlan.approvalGroups || []);
  const oldRemote = stableJson((previousPlan.actions || []).filter((action) => action.risk === "R3").map((action) => action.id));
  const newRemote = stableJson((refreshedPlan.actions || []).filter((action) => action.risk === "R3").map((action) => action.id));
  if (oldGroups !== newGroups || oldRemote !== newRemote) {
    throw new Error("The refreshed setup approvals changed and require a full review.");
  }
  return { ...approvals, approval: refreshedPlan.hash };
}

export async function waitForStablePlan(create, {
  attempts = 3,
  delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  delayMs = 600,
} = {}) {
  let current = create();
  for (let attempt = 1; attempt < attempts; attempt += 1) {
    await delay(delayMs);
    const next = create();
    if (planStateSignature(current.plan) === planStateSignature(next.plan)) {
      return { ...next, stability: { stable: true, attempts: attempt + 1 } };
    }
    current = next;
  }
  return { ...current, stability: { stable: false, attempts } };
}

export async function collectInitialSetupDecisions({
  profile,
  modules = [],
  snapshot,
  options,
  ask,
  askText,
  askChoice,
}) {
  const selectedModules = profile === "custom" ? modules : PROFILE_MODULES[profile] || [];
  if (!selectedModules.includes("github") || snapshot.provider.github.slug) return options;
  const createGitHub = options.provided.createGitHub || await ask({
    kind: "github-create",
    defaultYes: false,
    message: "Créer aussi le dépôt GitHub pendant ce parcours ?",
  });
  if (!createGitHub) return options;
  const githubOwner = options.provided.githubOwner
    ? options.githubOwner
    : await askText({ kind: "github-owner", message: "Compte ou organisation GitHub propriétaire" });
  const visibility = options.provided.visibility
    ? options.visibility
    : await askChoice({
      kind: "github-visibility",
      message: "Visibilité du dépôt GitHub",
      choices: ["private", "public", "internal"],
      defaultValue: "private",
    });
  return {
    ...options,
    createGitHub: true,
    githubOwner,
    visibility,
    remote: true,
    provided: {
      ...options.provided,
      createGitHub: true,
      githubOwner: true,
      visibility: true,
    },
  };
}

export function withLocalGitPolicy(profile = "standard") {
  const modules = PROFILE_MODULES[profile];
  if (!modules?.length) throw new Error(`Profile ${profile} cannot be extended with local Git policy.`);
  return {
    profile,
    modules: [],
  };
}

export async function collectSetupApprovals(plan, ask) {
  if (!plan.actions.length) {
    return { approval: plan.hash, r2Approvals: [], r3Approvals: [] };
  }
  if (!await ask({
    kind: "plan",
    message: "Appliquer ce plan exact maintenant ?",
  })) return null;

  const r2Approvals = [];
  for (const group of plan.approvalGroups) {
    if (!await ask({
      kind: "r2",
      id: group.id,
      message: `Autoriser ${groupDescription(plan, group)} ?`,
    })) return null;
    r2Approvals.push(`${group.id}:${group.hash}`);
  }

  const r3Approvals = [];
  for (const action of plan.actions.filter((item) => item.risk === "R3")) {
    if (!await ask({
      kind: "r3",
      id: action.id,
      message: `Autoriser l'action GitHub suivante : ${action.description} ?`,
    })) return null;
    r3Approvals.push(action.id);
  }

  return { approval: plan.hash, r2Approvals, r3Approvals };
}
