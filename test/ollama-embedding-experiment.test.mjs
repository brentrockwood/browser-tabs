import assert from "node:assert/strict";
import test from "node:test";
import { batchEmbed, formatEmbeddingInput, MODELS, runOllamaEmbeddingExperiment } from "../scripts/experiment-ollama-embeddings.mjs";
import { embeddingInput } from "../scripts/experiment-embeddings.mjs";
import { loadOrganizationCorpus } from "../scripts/evaluate-organization.mjs";
import { syntheticSnapshot } from "../scripts/experiment-organization.mjs";

function fakeClient(vector = () => [1, 0]) {
  const calls = [];
  return { calls, async embed(model, input) {
    calls.push({ model, input: [...input] });
    return { vectors: input.map(vector), metrics: { total_duration: 20, load_duration: 2, prompt_eval_count: input.length, ignored: 999 }, wallMs: 3 };
  } };
}
const expected = { together: [[1, 2]], apart: [], leftUngrouped: [] };
function fixture(id, split = "development", preferences = "together") {
  const snapshot = syntheticSnapshot(2);
  snapshot.tabs[0].title = "A"; snapshot.tabs[1].title = "B";
  return { id, split, preferences, snapshot, expected: structuredClone(expected) };
}

test("exact symmetric prefixes and existing sanitization exclude secret URL fields", () => {
  for (const model of MODELS.slice(0, 2)) {
    assert.equal(formatEmbeddingInput(model, "A"), "Instruct: Identify the primary topic of this browser tab for grouping.\nQuery: A");
    assert.equal(formatEmbeddingInput(model, "A", "preferences", "separate"), "Instruct: Group browser tabs according to these preferences: separate\nQuery: A");
  }
  assert.equal(formatEmbeddingInput(MODELS[2], "A"), "task: clustering | query: A");
  assert.throws(() => formatEmbeddingInput(MODELS[2], "A", "preferences"), /only/);
  assert.throws(() => formatEmbeddingInput("unknown", "A"), /Invalid/);
  const snapshot = syntheticSnapshot(1);
  snapshot.tabs[0].url = "https://user:password@example.org/path?token=secret#private";
  const text = embeddingInput(snapshot, "title-url").texts[0];
  assert.match(formatEmbeddingInput(MODELS[0], text), /example.org\/path$/);
  assert.doesNotMatch(text, /user|password|token|secret|private/);
});

test("batching is serial, guarded per batch, and retains bounded metric sums", async () => {
  const client = fakeClient(); let checks = 0;
  const result = await batchEmbed({ client, model: MODELS[0], texts: Array.from({ length: 65 }, (_, i) => `${i}`), checkResident: async () => { assert.equal(client.calls.length, checks++); } });
  assert.deepEqual(client.calls.map((call) => call.input.length), [32, 32, 1]);
  assert.equal(checks, 3); assert.equal(result.wallMs, 9); assert.equal(result.vectors.length, 65);
  assert.deepEqual(result.metrics, { total_duration: 60, load_duration: 6, prompt_eval_count: 65 });
  await assert.rejects(batchEmbed({ client, model: MODELS[0], texts: ["x"], checkResident: async () => { throw new Error("foreign load"); } }), /foreign load/);
  assert.equal(client.calls.length, 3);
  const bad = { embed: async () => ({ vectors: [[1]], wallMs: Infinity }) };
  await assert.rejects(batchEmbed({ client: bad, model: MODELS[0], texts: ["x"] }), /metric/);
  await assert.rejects(batchEmbed({ client: { embed: async () => ({ vectors: [] }) }, model: MODELS[0], texts: ["x"] }), /count/);
  assert.equal((await batchEmbed({ client, model: MODELS[0], texts: [] })).batchCount, 0);
});

test("preference cache isolation, compact selection, frozen configs, and full versus incremental timing", async () => {
  const corpus = [fixture("dev"), fixture("regression", "holdout")];
  const challenge = [fixture("paired-together", "challenge"), fixture("paired-apart", "challenge", "apart")];
  challenge[1].expected = { together: [], apart: [[1, 2]], leftUngrouped: [] };
  const before = structuredClone({ corpus, challenge });
  const makeClient = () => fakeClient((text) => text.includes("preferences: apart\n") && /Query: B(?:\n|$)/.test(text) ? [0, 1] : [1, 0]);
  const client = makeClient();
  const report = await runOllamaEmbeddingExperiment({ client, model: MODELS[0], corpus, challenge });
  assert.deepEqual({ corpus, challenge }, before);
  assert.equal(report.regimes.length, 2);
  assert.equal(report.regimes[0].challenge.passed, 1);
  assert.equal(report.regimes[1].challenge.passed, 2);
  for (const result of report.regimes) {
    assert.equal(result.developmentTrials.length, 36);
    assert.ok(result.developmentTrials.every((trial) => !Object.hasOwn(trial, "results")));
    assert.ok(Object.isFrozen(result.selected));
    assert.deepEqual(result.selected, { representation: "title", linkage: "average", threshold: 0.8 });
    assert.equal(result.challenge.validPlans, 2);
  }
  assert.ok(Object.isFrozen(report.frozenConfigs));
  assert.equal(report.frozenConfigs[0].config, report.regimes[0].selected);
  assert.equal(report.timings.config, report.regimes[0].selected);
  assert.equal(report.timings.regime, "task");
  assert.deepEqual(report.timings.workloads.map((w) => w.eligible), [5, 25, 75, 150, 300, 5]);
  for (const workload of report.timings.workloads) {
    assert.equal(workload.fullWarm.length, 3); assert.equal(workload.cached.length, 3);
    assert.ok(workload.fullWarm.every((s) => s.batchCount === Math.ceil(workload.inputCount / 32) && s.load_duration === undefined && s.metrics.load_duration > 0));
    assert.ok(workload.cached.every((s) => s.clusterMs >= 0 && s.validationMs >= 0 && s.wallMs === undefined));
  }
  const incremental = report.timings.workloads.at(-1);
  assert.equal(incremental.inputCount, 10);
  assert.ok(incremental.fullWarm.every((s) => s.inputCount === 10));
  assert.ok(incremental.incremental.every((s) => s.inputCount === 5));
  assert.ok(client.calls.every((call) => call.input.length <= 32));
  assert.doesNotMatch(JSON.stringify(report), /"vectors"/);
  // Change held-out answers, not development: neither regime may be reselected.
  const changed = structuredClone(before);
  changed.corpus[1].expected = { together: [], apart: [[1, 2]], leftUngrouped: [] };
  changed.challenge.forEach((entry) => { entry.expected = changed.corpus[1].expected; });
  const rerun = await runOllamaEmbeddingExperiment({ client: makeClient(), model: MODELS[0], ...changed, repetitions: 1 });
  assert.deepEqual(rerun.frozenConfigs, report.frozenConfigs);
  assert.deepEqual(rerun.regimes.map((r) => r.developmentTrials), report.regimes.map((r) => r.developmentTrials));
});

test("all models use the extended 48-check scorer with valid mock plans and leave fixture references unchanged", async () => {
  const corpus = await loadOrganizationCorpus();
  const challenge = await loadOrganizationCorpus(new URL("./fixtures/organization-challenge/", import.meta.url).pathname);
  const before = structuredClone({ corpus, challenge });
  for (const model of MODELS) {
    const report = await runOllamaEmbeddingExperiment({ client: fakeClient(), model, corpus, challenge, repetitions: 1 });
    assert.equal(report.regimes.length, model === MODELS[2] ? 1 : 2);
    for (const regime of report.regimes) {
      assert.equal(regime.challenge.total, 48);
      for (const split of ["development", "holdout", "challenge"]) {
        assert.equal(regime[split].validPlans, regime[split].cases);
        assert.ok(Number.isFinite(regime[split].macroQuality));
      }
    }
  }
  assert.deepEqual({ corpus, challenge }, before);
});

test("invalid model, repetition bounds and missing development fail before embedding", async () => {
  const client = fakeClient();
  const args = { client, model: MODELS[0], corpus: [fixture("dev")], challenge: [] };
  for (const repetitions of [0, 4, 1.5]) await assert.rejects(runOllamaEmbeddingExperiment({ ...args, repetitions }), /Repetitions/);
  await assert.rejects(runOllamaEmbeddingExperiment({ ...args, model: "unknown" }), /Unsupported/);
  await assert.rejects(runOllamaEmbeddingExperiment({ ...args, corpus: [] }), /Development/);
  assert.equal(client.calls.length, 0);
});
