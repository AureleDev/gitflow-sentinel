#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { existsSync } from "node:fs";
import { stdin as input, stdout as output } from "node:process";
import path from "node:path";
import { parseProjectArgs, createPlanFor } from "./core/command-helpers.mjs";
import { renderSetupCompletion, renderSetupSummary } from "./core/human-output.mjs";
import { renderPlan } from "./core/planner.mjs";
import { applyPlan } from "./core/transaction.mjs";
import { compactPlan, compactSnapshot } from "./core/public-output.mjs";
import { inspectProject } from "./core/inspect-project.mjs";
import {
  collectSetupApprovals,
  collectInitialSetupDecisions,
  refreshSetupApprovals,
  sameActionSurface,
  waitForStablePlan,
} from "./core/setup-flow.mjs";

async function main() {
  const args = parseProjectArgs(process.argv.slice(2), { setup: true });
  if (args.help) {
    console.log("Usage: gitflow-sentinel setup [path] [--profile minimal|standard|hardened|custom] [--strategy git-flow|trunk|detect] [--agents codex,claude,opencode] [--github-ruleset required|off] [--remote|--offline] [--plan-only] [--verbose] [--json [--compact]]");
    return;
  }

  const interactive = Boolean(input.isTTY && output.isTTY);
  let reader = null;
  const ask = async ({ message, defaultYes = false }) => {
    reader ||= createInterface({ input, output });
    const answer = (await reader.question(`${message} ${defaultYes ? "[O/n]" : "[o/N]"} `)).trim().toLowerCase();
    if (!answer) return defaultYes;
    return ["o", "oui", "y", "yes"].includes(answer);
  };
  const askText = async ({ message, defaultValue = "" }) => {
    reader ||= createInterface({ input, output });
    while (true) {
      const answer = (await reader.question(`${message}${defaultValue ? ` [${defaultValue}]` : ""} : `)).trim();
      if (answer) return answer;
      if (defaultValue) return defaultValue;
      console.log("Une valeur est nécessaire pour continuer.");
    }
  };
  const askChoice = async ({ message, choices, defaultValue }) => {
    reader ||= createInterface({ input, output });
    while (true) {
      const answer = (await reader.question(`${message} [${choices.join("/")}] (${defaultValue}) : `)).trim().toLowerCase();
      const value = answer || defaultValue;
      if (choices.includes(value)) return value;
      console.log(`Choisissez une valeur parmi : ${choices.join(", ")}.`);
    }
  };
  try {
    let selectedProfile = args.profile;
    let selectedModules = args.modules;
    let selectedStrategy = args.strategy;
    let strategyWasSelected = args.provided.strategy;
    const hasDesiredState = existsSync(path.join(args.projectRoot, "sentinel.config.json"));
    if (interactive && !args.json && !args.planOnly && !hasDesiredState && !args.provided.strategy) {
      const gitFlow = await ask({
        kind: "branch-strategy",
        defaultYes: true,
        message: "Utiliser le standard Git Flow avec main stable, dev pour l’intégration et des branches courtes ?",
      });
      selectedStrategy = gitFlow ? "git-flow" : "trunk";
      strategyWasSelected = true;
    }

    let planOptions = {
      ...args,
      strategy: selectedStrategy,
      provided: { ...args.provided, strategy: strategyWasSelected },
    };
    const preflight = inspectProject(args.projectRoot);
    if (interactive && !args.json && !args.planOnly && !hasDesiredState) {
      planOptions = await collectInitialSetupDecisions({
        profile: selectedProfile,
        modules: selectedModules,
        snapshot: preflight,
        options: planOptions,
        ask,
        askText,
        askChoice,
      });
    }
    if (interactive && !args.offline) planOptions.remote = true;

    const create = () => createPlanFor(args.projectRoot, selectedProfile, selectedModules, planOptions);
    let stability = null;
    if (interactive && preflight.git.dirty) {
      const localCreate = () => createPlanFor(
        args.projectRoot,
        selectedProfile,
        selectedModules,
        { ...planOptions, remote: false },
      );
      stability = (await waitForStablePlan(localCreate)).stability;
    }
    let current = { ...create(), ...(stability ? { stability } : {}) };
    if (
      interactive &&
      !args.planOnly &&
      !planOptions.provided.githubRuleset &&
      current.loaded.config.github.manageRuleset &&
      current.snapshot.provider.github.remotePolicy?.capability === "unavailable"
    ) {
      const limitedMode = await ask({
        kind: "github-limited-mode",
        defaultYes: false,
        message: "La protection GitHub partagée n’est pas disponible avec les capacités actuelles. Continuer en mode limité explicite (hooks + CI, sans blocage distant des fusions) ?",
      });
      if (limitedMode) {
        planOptions = {
          ...planOptions,
          githubRuleset: "off",
          provided: { ...planOptions.provided, githubRuleset: true },
        };
        current = { ...createPlanFor(args.projectRoot, selectedProfile, selectedModules, planOptions), ...(stability ? { stability } : {}) };
      }
    }
    if (current.stability?.stable === false) {
      console.log("Le dossier semble encore actif après la fenêtre de stabilité. Le plan reste protégé et sera revérifié juste avant toute application.");
    }
    let { snapshot, plan } = current;
    if (args.json) {
      console.log(JSON.stringify({
        snapshot: args.compact ? compactSnapshot(snapshot) : snapshot,
        plan: args.compact ? compactPlan(plan) : plan,
        applied: false,
      }, null, 2));
      return;
    }
    if (args.planOnly || !interactive) {
      console.log(renderSetupSummary(snapshot, plan));
      if (args.verbose) console.log(`\n${renderPlan(plan)}`);
      if (!plan.actions.length) {
        console.log(`\n${renderSetupCompletion(snapshot, plan)}`);
        return;
      }
      console.log("\nAucun changement appliqué. Relancez cette commande dans un terminal interactif pour approuver le plan.");
      return;
    }

    for (let cycle = 0; cycle < 6; cycle += 1) {
      ({ snapshot, plan } = current);
      console.log(`${cycle ? "\nÉtat actualisé :\n" : ""}${renderSetupSummary(snapshot, plan)}`);
      if (args.verbose) console.log(`\n${renderPlan(plan)}`);
      if (!plan.actions.length) {
        console.log(`\n${renderSetupCompletion(snapshot, plan)}`);
        return;
      }

      const approvals = await collectSetupApprovals(plan, ask);
      if (!approvals) {
        console.log("\nConfiguration annulée. Aucun changement appliqué.");
        return;
      }

      let appliedPlan = plan;
      let appliedApprovals = approvals;
      let transaction;
      try {
        transaction = applyPlan(appliedPlan, appliedApprovals);
      } catch (error) {
        if (!/stale|périm/i.test(error.message)) throw error;
        const refreshed = create();
        if (!sameActionSurface(plan, refreshed.plan)) {
          console.log("\nLe projet a changé et la surface d’actions n’est plus identique. Le nouveau plan va être présenté intégralement.");
          current = refreshed;
          continue;
        }
        console.log(`\nLe projet a changé, mais les actions restent identiques. Nouveau hash : ${refreshed.plan.hash}`);
        if (!await ask({ kind: "refreshed-plan", message: "Confirmer uniquement ce nouveau plan exact ?" })) {
          console.log("\nConfiguration annulée. Aucun nouveau changement appliqué.");
          return;
        }
        appliedPlan = refreshed.plan;
        appliedApprovals = refreshSetupApprovals(plan, refreshed.plan, approvals);
        transaction = applyPlan(appliedPlan, appliedApprovals);
      }

      console.log(`\nCycle terminé : ${transaction.completed.length} action(s) appliquée(s).`);
      console.log(`Restauration locale disponible : gitflow-sentinel rollback ${transaction.id}`);
      current = create();
    }
    throw new Error("Setup did not converge after six inspected and approved cycles.");
  } finally {
    reader?.close();
  }
}

main().catch((error) => {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
});
