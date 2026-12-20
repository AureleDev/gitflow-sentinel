// managed-by: gitflow-sentinel
// Translates Sentinel messages into the output each agent host really reads.
// On exit code 0, Claude Code and Codex both ignore a hook's stderr and, for
// PreToolUse, its plain stdout: only `additionalContext` reaches the agent and
// only `systemMessage` reaches the human. Sources:
//   https://code.claude.com/docs/en/hooks
//   https://learn.chatgpt.com/docs/hooks
import { writeSync } from "node:fs";
import { platform } from "./event.mjs";

export function contextOutput(hookEventName, additionalContext, { systemMessage, ...specific } = {}) {
  return JSON.stringify({
    ...(systemMessage ? { systemMessage } : {}),
    hookSpecificOutput: { hookEventName, additionalContext, ...specific },
  });
}

export function warningText(warns) {
  return warns
    .flatMap((w) => [`gitflow-sentinel WARNING [${w.code}]: ${w.message}`, ...w.details.map((d) => `  - ${d}`)])
    .join("\n");
}

// Returns what the guard prints for warnings that do not block the command.
// Codex reports `permissionDecision: "ask"` as a failed hook, so only Claude
// Code receives it.
export function renderWarnings(event, warns, delivery = "context") {
  if (!warns.length) return { stdout: "", stderr: "" };
  const text = warningText(warns);
  if (delivery === "stderr") return { stdout: "", stderr: text };
  const ask = delivery === "ask" && platform(event) === "claude";
  return {
    stdout: contextOutput("PreToolUse", text, {
      systemMessage: text,
      ...(ask ? { permissionDecision: "ask", permissionDecisionReason: text } : {}),
    }),
    stderr: "",
  };
}

// Synchronous on purpose: process.exit() can truncate an asynchronous pipe.
export function writeStdout(text) {
  if (text) writeSync(1, `${text}\n`);
}
