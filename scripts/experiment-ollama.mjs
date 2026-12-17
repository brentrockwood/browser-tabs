import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOllamaClient } from "./ollama-organization-client.mjs";
import { createOrganizationPlanner, ORGANIZATION_SYSTEM_PROMPT } from "../service/organization-planner.mjs";
import { organizationTimings } from "../service/organization-timing.mjs";
import { loadOrganizationCorpus } from "./evaluate-organization.mjs";
import { experimentScore } from "./experiment-embeddings.mjs";

export async function checkResidency(client, owned, expected) {
  const models = (await client.get("/api/ps")).models;
  if (!Array.isArray(models)) throw new Error("Invalid resident-model inventory");
  if (models.some((m) => !owned.has(m.name ?? m.model))) throw new Error("Another workload is resident; stop without replacing it");
  if (expected && !models.some((m) => (m.name ?? m.model) === expected)) throw new Error("Expected warm model is no longer resident; stop without reloading it");
  return models;
}
export async function releaseExperimentModel(client, owned, model, kind, baseUrl, fetchImpl = fetch) {
  await checkResidency(client, owned, model);
  const response = await fetchImpl(`${baseUrl.replace(/\/$/, "")}${kind === "chat" ? "/api/generate" : "/api/embed"}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(30000),
    body: JSON.stringify({ model, keep_alive: 0, ...(kind === "chat" ? { stream: false } : { input: [] }) }),
  });
  if (!response.ok) throw new Error("Could not release experiment model; inspect residency before another run");
  await response.arrayBuffer();
  const remaining = await checkResidency(client, owned);
  if (remaining.some((m) => (m.name ?? m.model) === model)) throw new Error("Experiment model is still resident; inspect before another run");
}
export async function runChatCases(client, model, cases, checkResident) {
  const results = [];
  for (const entry of cases) {
    await checkResident();
    const timings = { ...organizationTimings(), captureMs: null, executionMs: null }; const requests = [];
    const planner = createOrganizationPlanner({ openModel: ({ systemPrompt, signal }) => client.openModel(model, { systemPrompt, signal, onMetrics: (metrics) => requests.push(metrics) }) });
    const started = performance.now(); let planned; let error;
    try { planned = await planner({ snapshot: entry.snapshot, preferences: entry.preferences, timings }); }
    catch (failure) { error = failure.message; }
    timings.totalMs = performance.now() - started;
    results.push({ id: entry.id, split: entry.split, ...(planned ?? {}), ...(error ? { error } : {}), timings, requests, ...experimentScore(entry, planned?.plan) });
  }
  return { cases: cases.length, validPlans: results.filter((r) => r.schemaValid).length, passed: results.reduce((n, r) => n + r.passed, 0), total: results.reduce((n, r) => n + r.total, 0), results };
}

async function main(output, kind, model, flag) {
  if ((flag && (!["--json-only", "--neutral", "--qwen-instruct"].includes(flag) || kind !== "chat")) || !output || !["chat", "embedding"].includes(kind) || !model || !process.env.OLLAMA_BASE_URL) throw new Error("Usage: OLLAMA_BASE_URL=http://host:11434 node scripts/experiment-ollama.mjs NEW_DIRECTORY chat|embedding MODEL [--json-only|--neutral|--qwen-instruct]");
  await mkdir(output);
  const samplingProfile = flag === "--neutral" ? "neutral" : flag === "--qwen-instruct" ? "qwen-instruct" : "greedy";
  const client = createOllamaClient({ baseUrl: process.env.OLLAMA_BASE_URL, structuredOutput: flag !== "--json-only", samplingProfile });
  const owned = new Set();
  // A one-model run never assumes that an already resident model belongs to us.
  await checkResidency(client, owned);
  const version = await client.get("/api/version"); const inventory = await client.get("/api/tags"); const detail = await client.show(model);
  const artifact = inventory.models.find((m) => m.name === model);
  if (!artifact) throw new Error("Selected model must be downloaded before starting this experiment");
  const capability = kind === "chat" ? "completion" : "embedding";
  if (!detail.capabilities?.includes(capability)) throw new Error("Model lacks requested capability");
  owned.add(model);
  const warmupStarted = performance.now(); let warmup;
  if (kind === "chat") {
    const session = client.openModel(model, { systemPrompt: ORGANIZATION_SYSTEM_PROMPT, onMetrics: (metrics) => { warmup = metrics; } });
    try { await session.complete(JSON.stringify({ preferences: "Organize these synthetic tabs", candidates: [], existingGroups: [] })); }
    finally { session.close(); }
  } else {
    const response = await client.embed(model, [model.startsWith("embeddinggemma") ? "task: clustering | query: synthetic astronomy reference" : "Instruct: Identify the primary topic of this browser tab for grouping.\nQuery: synthetic astronomy reference"]);
    warmup = { metrics: response.metrics, wallMs: response.wallMs, dimensions: response.vectors[0].length };
  }
  const warmupMs = performance.now() - warmupStarted;
  const resident = await checkResidency(client, owned, model);
  const corpus = await loadOrganizationCorpus(); const challenge = await loadOrganizationCorpus(fileURLToPath(new URL("../test/fixtures/organization-challenge/", import.meta.url)));
  const metadata = { createdAt: new Date().toISOString(), kind, model, ollamaVersion: version.version, artifact: { digest: artifact.digest, size: artifact.size, details: artifact.details }, capabilities: detail.capabilities,
    contextMetadata: Object.fromEntries(Object.entries(detail.model_info ?? {}).filter(([key]) => key.endsWith("context_length") || key.endsWith("embedding_length"))), resident,
    settings: { keepAlive: "30m", contextSize: kind === "chat" ? 16384 : undefined, think: false, samplingProfile, structuredSchema: kind === "chat" && flag !== "--json-only" }, warmupMs, warmup,
    sourceSha256: createHash("sha256").update(await readFile(new URL(import.meta.url))).digest("hex"), corpusSha256: createHash("sha256").update(JSON.stringify(corpus)).digest("hex"), challengeSha256: createHash("sha256").update(JSON.stringify(challenge)).digest("hex"),
    notes: "Synthetic inputs only. Warmup/load excluded from measured cases. Resident model checked before jobs/batches; load_duration retained, never silently subtracted. One server model slot, one experiment model per run. No service changes or automatic retry. Shared endpoint is not an exclusive reservation." };
  await writeFile(path.join(output, "metadata.json"), JSON.stringify(metadata, null, 2), { flag: "wx" });
  const checkResident = () => checkResidency(client, owned, model);
  let result;
  if (kind === "chat") {
    result = {};
    for (const [split, cases] of [["development", corpus.filter((c) => c.split === "development")], ["holdout", corpus.filter((c) => c.split === "holdout")], ["challenge", challenge]]) {
      console.error(`${model}: ${split}`);
      result[split] = await runChatCases(client, model, cases, checkResident);
      await writeFile(path.join(output, `${split}.json`), JSON.stringify(result[split], null, 2), { flag: "wx" });
    }
    // Replicate the challenge unchanged; do not select a prompt from test outcomes.
    result.challengeReplication = await runChatCases(client, model, challenge, checkResident);
  } else {
    const { runOllamaEmbeddingExperiment } = await import("./experiment-ollama-embeddings.mjs");
    result = await runOllamaEmbeddingExperiment({ client, model, corpus, challenge, checkResident, repetitions: 3 });
  }
  await checkResident();
  await writeFile(path.join(output, "report.json"), `${JSON.stringify({ ...metadata, result }, null, 2)}\n`, { flag: "wx" });
  await releaseExperimentModel(client, owned, model, kind, process.env.OLLAMA_BASE_URL);
  console.log(JSON.stringify({ output, model, kind, warmupMs, ...(kind === "chat" ? Object.fromEntries(Object.entries(result).map(([split, r]) => [split, `${r.passed}/${r.total}`])) : {}) }, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(...process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
