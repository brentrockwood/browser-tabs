import { organizationTimings } from "../service/organization-timing.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOrganizationPlanner, ORGANIZATION_PROMPT_VERSION } from "../service/organization-planner.mjs";
import { loadOrganizationCorpus, scoreOrganizationPlan } from "./evaluate-organization.mjs";

// Synthetic inputs only. No browser client or executor is imported by this runner.
export async function benchmarkOrganization(cases, planner) {
  const results = [];
  for (const entry of cases) {
    const timings = { ...organizationTimings(), captureMs: null, executionMs: null };
    const started = performance.now();
    let planned; let error;
    try {
      planned = await planner({ snapshot: entry.snapshot, preferences: entry.preferences, timings });
    } catch (failure) {
      error = failure.message;
    }
    timings.totalMs = Math.max(0, performance.now() - started);
    results.push({ id: entry.id, split: entry.split, elapsedMs: Math.round(timings.totalMs), timings,
      ...(planned ?? {}), ...(error ? { error } : {}), ...scoreOrganizationPlan(entry, planned?.plan) });
  }
  return { mode: "MODEL benchmark — synthetic windows, no browser execution", promptVersion: ORGANIZATION_PROMPT_VERSION,
    createdAt: new Date().toISOString(), cases: results.length,
    validPlans: results.filter((result) => result.schemaValid).length,
    passed: results.reduce((sum, result) => sum + result.passed, 0),
    total: results.reduce((sum, result) => sum + result.total, 0), results };
}

async function main(args) {
  let split = "development"; let output;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]; const value = args[++i];
    if (!["--split", "--out"].includes(flag) || !value || value.startsWith("--")) throw new Error("Usage: node scripts/benchmark-organization.mjs --out directory [--split development|holdout|all]");
    if (flag === "--out") output = value; else split = value;
  }
  if (!output || !["development", "holdout", "all"].includes(split)) throw new Error("Specify --out directory and a valid split");
  // Refuse to overwrite earlier measurements, including holdout runs.
  await mkdir(output);
  const { createPiModel } = await import("../service/pi-model.mjs");
  const cases = (await loadOrganizationCorpus()).filter((entry) => split === "all" || entry.split === split);
  const report = await benchmarkOrganization(cases, createOrganizationPlanner({ openModel: createPiModel() }));
  for (const result of report.results) {
    if (result.plan) await writeFile(path.join(output, `${result.id}.json`), `${JSON.stringify(result.plan, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  }
  await writeFile(path.join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
  if (report.validPlans !== report.cases || report.passed !== report.total) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
