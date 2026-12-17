import { embeddingInput, embeddingPlan, GRID, evaluatePlans } from "./experiment-embeddings.mjs";
import { syntheticSnapshot } from "./experiment-organization.mjs";
import { validateOrganizationPlan } from "../service/organization-plan.mjs";

export const MODELS = Object.freeze(["qwen3-embedding:0.6b", "qwen3-embedding:4b", "embeddinggemma:latest"]);
const metricKeys = ["total_duration", "load_duration", "prompt_eval_count", "prompt_eval_duration", "eval_count", "eval_duration", "prompt_eval_cached_count"];

export function formatEmbeddingInput(model, text, regime = "task", preferences = "") {
  if (!MODELS.includes(model) || !["task", "preferences"].includes(regime)) throw new Error("Invalid embedding model or regime");
  if (model === "embeddinggemma:latest") {
    if (regime !== "task") throw new Error("Gemma supports only the task regime");
    return `task: clustering | query: ${text}`;
  }
  return regime === "task"
    ? `Instruct: Identify the primary topic of this browser tab for grouping.\nQuery: ${text}`
    : `Instruct: Group browser tabs according to these preferences: ${preferences}\nQuery: ${text}`;
}

// The injected client owns normalization and request timeouts; no retries or lifecycle operations here.
export async function batchEmbed({ client, model, texts, checkResident = async () => {} }) {
  const vectors = []; const metrics = {}; let wallMs = 0; let batchCount = 0;
  const add = (a, b) => {
    if (!Number.isFinite(b) || b < 0 || a + b > Number.MAX_SAFE_INTEGER) throw new Error("Invalid embedding timing metric");
    return a + b;
  };
  for (let i = 0; i < texts.length; i += 32) {
    await checkResident();
    const batch = texts.slice(i, i + 32);
    const result = await client.embed(model, batch);
    if (!Array.isArray(result.vectors) || result.vectors.length !== batch.length) throw new Error("Embedding count mismatch");
    vectors.push(...result.vectors);
    wallMs = add(wallMs, result.wallMs);
    for (const key of metricKeys) if (result.metrics?.[key] !== undefined) metrics[key] = add(metrics[key] ?? 0, result.metrics[key]);
    batchCount++;
  }
  return { vectors, metrics, wallMs, batchCount, inputCount: texts.length };
}
const timingOnly = ({ vectors, ...timing }) => timing;
function clusterSample(snapshot, vectors, config) {
  const start = performance.now();
  const plan = embeddingPlan(snapshot, vectors, config);
  const clustered = performance.now();
  const checked = validateOrganizationPlan(snapshot, plan);
  const validated = performance.now();
  if (!checked.valid) throw new Error(checked.reason);
  return { clusterMs: clustered - start, validationMs: validated - clustered };
}

export async function runOllamaEmbeddingExperiment({ client, model, corpus, challenge, checkResident = async () => {}, repetitions = 3 }) {
  if (!MODELS.includes(model)) throw new Error("Unsupported embedding model");
  if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 3) throw new Error("Repetitions must be between 1 and 3");
  const development = corpus.filter((entry) => entry.split === "development");
  const holdout = corpus.filter((entry) => entry.split === "holdout");
  if (!development.length) throw new Error("Development cases required");
  const regimes = model.startsWith("qwen3-") ? ["task", "preferences"] : ["task"];
  const transform = (text, regime, preferences) => formatEmbeddingInput(model, text, regime, preferences);
  const entries = [...corpus, ...challenge];
  // Deduplicate only fully transformed inputs: preference pairs must never share the wrong vector.
  const texts = [...new Set(entries.flatMap((entry) => regimes.flatMap((regime) => GRID.representation.flatMap((representation) =>
    embeddingInput(entry.snapshot, representation).texts.map((text) => transform(text, regime, entry.preferences))))))];
  const prepared = await batchEmbed({ client, model, texts, checkResident });
  const cache = new Map(texts.map((text, i) => [text, prepared.vectors[i]]));
  const planFor = (regime, config) => (entry) => {
    const raw = embeddingInput(entry.snapshot, config.representation).texts;
    const vectors = new Map(raw.map((text) => [text, cache.get(transform(text, regime, entry.preferences))]));
    return embeddingPlan(entry.snapshot, vectors, config);
  };
  const report = {
    model, grid: GRID,
    selection: "Each regime independently maximizes development macro quality; ties prefer higher threshold, then declared representation/linkage order. All configs frozen before regression holdout/challenge scoring; no winning regime selected.",
    qualityPrecompute: timingOnly(prepared), regimes: [],
  };
  for (const regime of regimes) {
    const trials = [];
    for (const representation of GRID.representation) for (const linkage of GRID.linkage) for (const threshold of GRID.threshold) {
      const config = { representation, linkage, threshold };
      const { results, ...score } = evaluatePlans(development, planFor(regime, config));
      trials.push({ config, ...score });
    }
    trials.sort((a, b) => b.macroQuality - a.macroQuality || b.config.threshold - a.config.threshold);
    report.regimes.push({ regime, selected: Object.freeze({ ...trials[0].config }), developmentTrials: trials });
  }
  report.frozenConfigs = Object.freeze(report.regimes.map(({ regime, selected }) => Object.freeze({ regime, config: selected })));
  for (const result of report.regimes) {
    const planner = planFor(result.regime, result.selected);
    result.development = evaluatePlans(development, planner);
    result.holdout = evaluatePlans(holdout, planner);
    result.challenge = evaluatePlans(challenge, planner);
  }
  const { regime, selected: config } = report.regimes[0];
  report.timings = {
    regime, config, repetitions,
    notes: "Caller preloads/warms model. Provider wallMs sums HTTP roundtrips; server durations are nanoseconds. Quality/workload precompute and residency checks excluded. Full warm samples encode every input without vector-cache lookup. Cached samples measure clustering/validation only. Incremental samples encode new tabs only with existing profiles cached. No capture/execution timing.",
    workloads: [],
  };
  for (const [size, protectedCount] of [[5, 0], [25, 0], [75, 0], [150, 0], [300, 0], [5, 295]]) {
    const snapshot = syntheticSnapshot(size, protectedCount);
    const { texts: raw, tabs } = embeddingInput(snapshot, config.representation);
    const inputs = raw.map((text) => transform(text, regime, ""));
    const precomputed = await batchEmbed({ client, model, texts: inputs, checkResident });
    const cached = new Map(raw.map((text, i) => [text, precomputed.vectors[i]]));
    const workload = { eligible: size, protected: protectedCount, inputCount: inputs.length, precompute: timingOnly(precomputed), fullWarm: [], cached: [], ...(protectedCount ? { incremental: [] } : {}) };
    for (let i = 0; i < repetitions; i++) {
      const full = await batchEmbed({ client, model, texts: inputs, checkResident });
      const fullVectors = new Map(raw.map((text, j) => [text, full.vectors[j]]));
      workload.fullWarm.push({ ...timingOnly(full), ...clusterSample(snapshot, fullVectors, config) });
      workload.cached.push(clusterSample(snapshot, cached, config));
      if (protectedCount) {
        const fresh = await batchEmbed({ client, model, texts: inputs.slice(0, tabs.length), checkResident });
        const combined = new Map(cached);
        raw.slice(0, tabs.length).forEach((text, j) => combined.set(text, fresh.vectors[j]));
        workload.incremental.push({ ...timingOnly(fresh), ...clusterSample(snapshot, combined, config) });
      }
    }
    report.timings.workloads.push(workload);
  }
  return report;
}
