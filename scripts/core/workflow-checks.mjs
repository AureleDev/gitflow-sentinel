import { readFileSync } from "node:fs";
import path from "node:path";

export function discoverLocalWorkflowChecks(root, workflowFiles) {
  const contexts = new Set();
  for (const relative of workflowFiles || []) {
    const file = path.join(root, ".github", "workflows", relative);
    let source;
    try { source = readFileSync(file, "utf8"); } catch { continue; }
    let inJobs = false;
    for (const line of source.split(/\r?\n/)) {
      if (/^jobs:\s*(?:#.*)?$/.test(line)) {
        inJobs = true;
        continue;
      }
      if (inJobs && /^\S/.test(line) && !/^\s*(?:#|$)/.test(line)) break;
      const job = inJobs ? line.match(/^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/)?.[1] : "";
      if (job) contexts.add(job);
    }
  }
  return [...contexts].sort();
}
