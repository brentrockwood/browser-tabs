import assert from "node:assert/strict";
import test from "node:test";
import { checkResidency, releaseExperimentModel, runChatCases } from "../scripts/experiment-ollama.mjs";
const owned = new Set(["ours"]);
const resident = (names) => ({ get: async () => ({ models: names.map((name) => ({ name })) }) });
test("warm residency checks refuse unrelated workloads and lost models", async () => {
  await checkResidency(resident([]), new Set());
  await checkResidency(resident(["ours"]), owned, "ours");
  await assert.rejects(checkResidency(resident(["other"]), owned), /Another workload/);
  await assert.rejects(checkResidency(resident([]), owned, "ours"), /no longer resident/);
});
test("cleanup releases only owned model after measurements, never a foreign workload", async () => {
  let calls = 0; let loaded = true;
  const client = { get: async () => ({ models: loaded ? [{ name: "ours" }] : [] }) };
  const fetchImpl = async (url, options) => {
    calls++; assert.equal(url, "http://example.test/api/embed");
    assert.deepEqual(JSON.parse(options.body), { model: "ours", keep_alive: 0, input: [] });
    loaded = false; return new Response("{}");
  };
  await releaseExperimentModel(client, owned, "ours", "embedding", "http://example.test/", fetchImpl);
  assert.equal(calls, 1);
  await assert.rejects(releaseExperimentModel(resident(["foreign"]), owned, "ours", "embedding", "http://example.test", fetchImpl), /Another workload/);
  assert.equal(calls, 1);
});
test("chat experiment records failures and request metrics without execution or silent retries", async () => {
  let calls = 0; let checks = 0;
  const entry = { id: "synthetic", split: "development", preferences: "Group", snapshot: { windowId: 1, tabs: [{ tabId: 1, windowId: 1, pinned: false, groupId: -1 }], groups: [] }, expected: { together: [], apart: [], leftUngrouped: [1] } };
  const client = { openModel: (model, { onMetrics }) => ({ model, complete: async () => {
    calls++; onMetrics({ metrics: { load_duration: 1000000 }, wallMs: 2 });
    return JSON.stringify({ newGroups: [], existingGroups: [], leaveUngrouped: [{ tabId: 1, reason: "Unclear" }] });
  }, close() {} }) };
  const report = await runChatCases(client, "ours", [entry], async () => { checks++; });
  assert.equal(report.passed, 1); assert.equal(calls, 1); assert.equal(checks, 1);
  assert.equal(report.results[0].requests[0].metrics.load_duration, 1000000);
  const bad = { openModel: () => ({ complete: async () => { throw new Error("Provider failed"); }, close() {} }) };
  const failure = await runChatCases(bad, "ours", [entry], async () => {});
  assert.equal(failure.validPlans, 0); assert.equal(failure.results[0].error, "Provider failed");
});
