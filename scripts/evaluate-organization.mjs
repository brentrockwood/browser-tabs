import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateOrganizationPlan } from "../service/organization-plan.mjs";

const corpusDirectory = fileURLToPath(new URL("../test/fixtures/organization/", import.meta.url));

export async function loadOrganizationCorpus(directory = corpusDirectory) {
  const files = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  return Promise.all(files.map(async (name) => JSON.parse(await readFile(path.join(directory, name), "utf8"))));
}

export function scoreOrganizationPlan(organizationCase, plan) {
  const { snapshot, expected } = organizationCase;
  const pairs = expected.together.flatMap((ids) => ids.flatMap((id, index) =>
    ids.slice(index + 1).map((other) => [id, other])));
  const total = pairs.length + expected.apart.length + expected.leftUngrouped.length;
  const eligible = new Set(snapshot.tabs.filter((tab) =>
    tab.windowId === snapshot.windowId && !tab.pinned && tab.groupId === -1).map((tab) => tab.tabId));
  const mentioned = new Set();
  for (const key of ["newGroups", "existingGroups", "leaveUngrouped"]) {
    if (!Array.isArray(plan?.[key])) continue;
    for (const entry of plan[key]) {
      const ids = key === "leaveUngrouped" ? [entry?.tabId] : entry?.tabIds;
      if (Array.isArray(ids)) for (const id of ids) if (eligible.has(id)) mentioned.add(id);
    }
  }
  const coverage = { eligible: eligible.size, assigned: mentioned.size, missing: eligible.size - mentioned.size };
  const validation = validateOrganizationPlan(snapshot, plan);
  if (!validation.valid) {
    return { schemaValid: false, passed: 0, total, quality: 0, coverage, violations: [validation.reason] };
  }
  const destinations = new Map();
  plan.newGroups.forEach((group, index) => group.tabIds.forEach((id) => destinations.set(id, `new:${index}`)));
  plan.existingGroups.forEach((group) => group.tabIds.forEach((id) => destinations.set(id, `existing:${group.groupId}`)));
  const leftovers = new Set(plan.leaveUngrouped.map((entry) => entry.tabId));
  // Ungrouped tabs are independent, never a shared thematic destination.
  const together = (a, b) => destinations.has(a) && destinations.get(a) === destinations.get(b);
  const violations = [];
  for (const [a, b] of pairs) if (!together(a, b)) violations.push(`tabs ${a} and ${b} must be together`);
  for (const [a, b] of expected.apart) if (together(a, b)) violations.push(`tabs ${a} and ${b} must be apart`);
  for (const id of expected.leftUngrouped) if (!leftovers.has(id)) violations.push(`tab ${id} must remain ungrouped`);
  const passed = total - violations.length;
  return { schemaValid: true, passed, total, quality: total ? passed / total : 1, coverage, violations };
}

async function main(args) {
  let plansDirectory;
  let split = "all";
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!["--plans", "--split"].includes(flag) || !args[index + 1] || args[index + 1].startsWith("--")) {
      throw new Error("Usage: node scripts/evaluate-organization.mjs [--plans directory] [--split development|holdout|all]");
    }
    const value = args[++index];
    if (flag === "--plans") plansDirectory = value;
    else split = value;
  }
  if (!["development", "holdout", "all"].includes(split)) throw new Error(`Unknown split: ${split}`);
  const corpus = (await loadOrganizationCorpus()).filter((entry) => split === "all" || entry.split === split);
  const results = [];
  let loaded = 0;
  for (const entry of corpus) {
    let plan = entry.referencePlan;
    let outputError;
    if (plansDirectory) {
      try {
        plan = JSON.parse(await readFile(path.join(plansDirectory, `${entry.id}.json`), "utf8"));
        loaded++;
      } catch (error) {
        plan = null;
        outputError = error.code === "ENOENT" ? "missing plan output" : error instanceof SyntaxError ? "malformed JSON output" : "unreadable plan output";
      }
    } else loaded++;
    const score = scoreOrganizationPlan(entry, plan);
    if (outputError) score.violations = [outputError, ...score.violations];
    results.push({ id: entry.id, split: entry.split, ...score });
  }
  const summary = {
    mode: plansDirectory ? "OFFLINE replay of supplied plans" : "REFERENCE self-check — NOT a model benchmark",
    split,
    coverage: { selectedCases: corpus.length, loadedOutputs: loaded, validPlans: results.filter((result) => result.schemaValid).length,
      eligibleTabs: results.reduce((sum, result) => sum + result.coverage.eligible, 0),
      assignedTabs: results.reduce((sum, result) => sum + result.coverage.assigned, 0) },
    passed: results.reduce((sum, result) => sum + result.passed, 0),
    total: results.reduce((sum, result) => sum + result.total, 0),
    results,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (results.some((result) => !result.schemaValid || result.passed !== result.total)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
