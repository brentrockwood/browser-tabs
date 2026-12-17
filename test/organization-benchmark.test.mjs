import assert from "node:assert/strict";
import test from "node:test";
import { benchmarkOrganization } from "../scripts/benchmark-organization.mjs";
import { loadOrganizationCorpus } from "../scripts/evaluate-organization.mjs";

test("benchmark runner records model outputs and quality without executing browser operations", async () => {
  const corpus = await loadOrganizationCorpus();
  const selected = corpus.filter((entry) => entry.split === "development");
  let index = 0;
  const report = await benchmarkOrganization(selected, async ({ snapshot, preferences }) => {
    const entry = selected[index++];
    assert.equal(snapshot, entry.snapshot); assert.equal(preferences, entry.preferences);
    return { plan: entry.referencePlan, model: "test/luna", attempts: 1, usage: { input: 1, output: 1 } };
  });
  assert.equal(report.validPlans, selected.length); assert.equal(report.passed, report.total);
  assert.match(report.mode, /no browser execution/); assert.equal(report.results[0].model, "test/luna");
  assert.ok(report.results.every((entry) => entry.elapsedMs >= 0 && entry.attempts === 1));
});

test("benchmark failures are counted, not retried or misreported as passes", async () => {
  const corpus = (await loadOrganizationCorpus()).slice(0, 2);
  let calls = 0;
  const report = await benchmarkOrganization(corpus, async () => { calls++; throw new Error("Model failed"); });
  assert.equal(calls, 2); assert.equal(report.validPlans, 0); assert.equal(report.passed, 0);
  assert.ok(report.results.every((entry) => entry.error === "Model failed" && !entry.plan));
});

test("synthetic benchmark reports planner stages on success and failure, excluding scoring", async (t) => {
  const { createOrganizationPlanner } = await import("../service/organization-planner.mjs");
  const cases = (await loadOrganizationCorpus()).filter((entry) => entry.split === "development");
  let clock = 0; let index = 0;
  t.mock.method(performance, "now", () => clock++);
  const planner = createOrganizationPlanner({ openModel: async () => {
    const entry = cases[index++];
    clock += 10;
    return { model: "test/model", complete: async () => {
      clock += 20;
      if (index === cases.length) throw new Error("offline test failure");
      // The planner shows the model sequential aliases, not snapshot IDs.
      const tab = (id) => entry.snapshot.tabs.findIndex((item) => item.tabId === id) + 1;
      const { newGroups, existingGroups, leaveUngrouped } = entry.referencePlan;
      return JSON.stringify({
        newGroups: newGroups.map((group) => ({ ...group, tabIds: group.tabIds.map(tab) })),
        existingGroups: existingGroups.map((group) => ({ groupId: entry.snapshot.groups.findIndex((item) => item.groupId === group.groupId) + 1, tabIds: group.tabIds.map(tab) })),
        leaveUngrouped: leaveUngrouped.map((item) => ({ ...item, tabId: tab(item.tabId) })),
      });
    }, close: async () => { clock += 3; } };
  } });
  const report = await benchmarkOrganization(cases, planner);
  assert.equal(report.validPlans, cases.length - 1);
  for (const [i, result] of report.results.entries()) {
    const failed = i === cases.length - 1;
    assert.deepEqual(result.timings, {
      captureMs: null, modelSetupMs: 11, inferenceMs: 21, validationMs: failed ? 0 : 1,
      executionMs: null, totalMs: failed ? 38 : 40,
    });
    assert.equal(result.elapsedMs, result.timings.totalMs);
  }
});
