import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { embeddingInput, evaluatePlans } from "./experiment-embeddings.mjs";
import { syntheticSnapshot } from "./experiment-organization.mjs";
import { loadOrganizationCorpus } from "./evaluate-organization.mjs";
import { benchmarkOrganization } from "./benchmark-organization.mjs";
import { createOrganizationPlanner } from "../service/organization-planner.mjs";

// Follow-up timing only: no quality parameter is selected or changed here.
async function main(priorPath, output, python, flag) {
  if (!priorPath || !output || !python || (flag && flag !== "--with-luna")) throw new Error("Usage: node scripts/experiment-embedding-followup.mjs PRIOR_REPORT NEW_DIRECTORY PYTHON [--with-luna]");
  await mkdir(output);
  const prior = JSON.parse(await readFile(priorPath, "utf8"));
  const report = { createdAt: new Date().toISOString(), sourceSha256: createHash("sha256").update(await readFile(new URL(import.meta.url))).digest("hex"), backendSha256: createHash("sha256").update(await readFile(new URL("./organization-embeddings.py", import.meta.url))).digest("hex"), priorSha256: createHash("sha256").update(await readFile(priorPath)).digest("hex"), notes: "Fresh Python processes with cached model weights, offline. CPU threads/batch grid tests performance only; quality configs remain frozen. coldRequestMs includes imports, loading, and first encode of five tabs, not process startup. processWallMs includes all workload repetitions, not just the first request. Warm/cached timings exclude clustering. No browser access.", runs: [], luna: [] };
  for (const model of prior.models) {
    const representation = model.selected.representation;
    const texts = embeddingInput(syntheticSnapshot(5), representation).texts;
    const timingWorkloads = [5, 150, 300].map((size) => ({ id: `${size}`, texts: embeddingInput(syntheticSnapshot(size), representation).texts }));
    const incremental = embeddingInput(syntheticSnapshot(5, 295), representation);
    timingWorkloads.push({ id: "incremental-5-295", texts: incremental.texts.slice(5), newTexts: incremental.texts.slice(0, 5) });
    for (const threads of [1, 2, 4]) for (const batchSize of [16, 32]) {
      console.error(`Offline CPU timing: ${model.model}, threads=${threads}, batch=${batchSize}`);
      const started = performance.now();
      const result = spawnSync(python, [fileURLToPath(new URL("./organization-embeddings.py", import.meta.url))], { input: JSON.stringify({ model: model.model, revision: model.runtime.revision, offline: true, threads, batchSize, texts, timingWorkloads, repetitions: 3 }), encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 180_000 });
      if (result.status !== 0) throw new Error(`Offline embedding process failed: ${result.error?.code ?? result.status}`);
      const runtime = JSON.parse(result.stdout);
      // Cross-thread reproducibility check on the same five synthetic titles.
      const first = report.runs.find((run) => run.model === model.model);
      const maximumVectorDelta = first ? Math.max(...runtime.vectors.flatMap((v, i) => v.map((value, j) => Math.abs(value - first.vectors[i][j])))) : 0;
      if (maximumVectorDelta > 0.0001) throw new Error("CPU setting changed sample embeddings materially");
      report.runs.push({ ...runtime, maximumVectorDelta, processWallMs: performance.now() - started });
    }
  }
  if (flag === "--with-luna") {
    const { createPiModel } = await import("../service/pi-model.mjs");
    const cases = await loadOrganizationCorpus(fileURLToPath(new URL("../test/fixtures/organization-challenge/", import.meta.url)));
    for (let repetition = 1; repetition <= 2; repetition++) {
      console.error(`Luna challenge replication ${repetition}; no prompt changes`);
      const run = await benchmarkOrganization(cases, createOrganizationPlanner({ openModel: createPiModel() }));
      const plans = new Map(run.results.map((result) => [result.id, result.plan]));
      run.challengeScores = evaluatePlans(cases, (entry) => plans.get(entry.id));
      report.luna.push(run);
    }
  }
  // Vectors were used only for reproducibility; reports retain no redundant arrays.
  report.runs = report.runs.map(({ vectors, ...run }) => run);
  await writeFile(path.join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  console.log(JSON.stringify({ output, cpuRuns: report.runs.length, luna: report.luna.map((run) => ({ passed: run.challengeScores.passed, total: run.challengeScores.total, failures: run.results.filter((r) => r.error).map(({ id, error }) => ({ id, error })) })) }, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(...process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
