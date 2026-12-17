import assert from "node:assert/strict";
import test from "node:test";
import { embeddingInput, embeddingPlan, experimentScore, evaluatePlans } from "../scripts/experiment-embeddings.mjs";
import { validateOrganizationPlan } from "../service/organization-plan.mjs";
const tab = (tabId, title, extra = {}) => ({ tabId, windowId: 1, title, url: "https://example.org/", pinned: false, groupId: -1, ...extra });
const snapshot = (tabs, groups = []) => ({ windowId: 1, tabs, groups });
const config = { representation: "title", linkage: "average", threshold: 0.8 };
const vector = (degrees) => [Math.cos(degrees * Math.PI / 180), Math.sin(degrees * Math.PI / 180)];
function vectorsFor(state, degrees) { return new Map(embeddingInput(state, "title").texts.map((text, i) => [text, vector(degrees[i])])); }

test("embedding input sanitizes URLs and excludes protected and other-window assignments", () => {
  const state = snapshot([tab(1, "Optics", { url: "https://user:secret@example.org/guide?key=private#secret" }), tab(2, "Pinned", { pinned: true }), tab(3, "Other", { windowId: 2 })]);
  assert.deepEqual(embeddingInput(state, "title-url").texts, ["Optics\nexample.org/guide"]);
  assert.throws(() => embeddingInput(state, "bad"), /Unknown/);
});

test("average, complete, and single linkage follow distinct similarity rules", () => {
  const state = snapshot([tab(1, "A"), tab(2, "B"), tab(3, "C")]);
  const vectors = vectorsFor(state, [0, 20, 45]);
  const before = structuredClone(state);
  assert.equal(embeddingPlan(state, vectors, config).newGroups[0].tabIds.length, 3);
  assert.equal(embeddingPlan(state, vectors, { ...config, linkage: "complete" }).newGroups[0].tabIds.length, 2);
  const chained = vectorsFor(state, [0, 30, 60]);
  assert.equal(embeddingPlan(state, chained, config).newGroups[0].tabIds.length, 2);
  assert.equal(embeddingPlan(state, chained, { ...config, linkage: "single" }).newGroups[0].tabIds.length, 3);
  assert.deepEqual(state, before);
  assert.deepEqual(embeddingPlan(state, vectors, config), embeddingPlan(state, vectors, config));
});

test("existing-group matches preserve members and account for singletons exactly once", () => {
  const state = snapshot([tab(1, "One"), tab(2, "Two"), tab(3, "Member", { groupId: 10 }), tab(4, "Pin", { pinned: true })], [{ groupId: 10, windowId: 1, title: "Existing" }]);
  const plan = embeddingPlan(state, vectorsFor(state, [0, 90, 0]), config);
  assert.deepEqual(plan.existingGroups, [{ groupId: 10, tabIds: [1] }]);
  assert.deepEqual(plan.leaveUngrouped.map((entry) => entry.tabId), [2]);
  assert.equal(validateOrganizationPlan(state, plan).valid, true);
});

test("missing, nonfinite, non-unit and dimension-mismatched vectors fail closed", () => {
  const state = snapshot([tab(1, "One"), tab(2, "Two")]);
  for (const values of [[undefined, [1, 0]], [[NaN, 0], [1, 0]], [[2, 0], [1, 0]], [[1], [1, 0]]]) {
    assert.throws(() => embeddingPlan(state, new Map([["One", values[0]], ["Two", values[1]]]), config), /embedding/);
  }
  for (const threshold of [0, NaN, 2]) assert.throws(() => embeddingPlan(state, new Map(), { ...config, threshold }), /configuration/);
});

test("embedding plans enforce operation and group limits without omissions", () => {
  const state = snapshot(Array.from({ length: 205 }, (_, i) => tab(i, `Topic ${i}`)));
  const vectors = vectorsFor(state, Array(205).fill(0));
  const plan = embeddingPlan(state, vectors, config);
  assert.ok(plan.newGroups.every((group) => group.tabIds.length <= 100));
  assert.equal(validateOrganizationPlan(state, plan).valid, true);
  const full = { ...state, groups: Array.from({ length: 500 }, (_, groupId) => ({ groupId, windowId: 1, title: `Group ${groupId}` })) };
  const input = embeddingInput(full, "title");
  const fullVectors = new Map(input.texts.map((text, i) => [text, vector(i < 205 ? 0 : 90)]));
  const fullPlan = embeddingPlan(full, fullVectors, config);
  assert.equal(fullPlan.newGroups.length, 0); assert.equal(fullPlan.leaveUngrouped.length, 205);
  assert.equal(validateOrganizationPlan(full, fullPlan).valid, true);
});

test("challenge scoring distinguishes correct existing destinations from merely grouping together", () => {
  const state = snapshot([tab(1, "One"), tab(2, "Two")], [{ groupId: 10, windowId: 1, title: "Existing" }]);
  const entry = { id: "destination", snapshot: state, expected: { together: [[1, 2]], apart: [], leftUngrouped: [], existingDestinations: [{ tabId: 1, groupId: 10 }, { tabId: 2, groupId: 10 }] } };
  const wrong = { newGroups: [{ title: "New", color: "blue", tabIds: [1, 2] }], existingGroups: [], leaveUngrouped: [] };
  assert.equal(experimentScore(entry, wrong).passed, 1); assert.equal(experimentScore(entry, wrong).total, 3);
  const right = { newGroups: [], existingGroups: [{ groupId: 10, tabIds: [1, 2] }], leaveUngrouped: [] };
  assert.equal(evaluatePlans([entry], () => right).macroQuality, 1);
  assert.equal(experimentScore(entry, null).quality, 0);
});

test("unambiguous partitions survive input order and IDs; threshold equality is inclusive", () => {
  const state = snapshot([tab(1, "A"), tab(2, "B"), tab(3, "C"), tab(4, "D")]);
  const vectors = vectorsFor(state, [0, 5, 75, 83]);
  const partition = (plan) => plan.newGroups.map((g) => [...g.tabIds].sort((a, b) => a - b).join(",")).sort();
  const before = embeddingPlan(state, vectors, { ...config, threshold: 0.9 });
  assert.deepEqual(partition(embeddingPlan({ ...state, tabs: [...state.tabs].reverse() }, vectors, { ...config, threshold: 0.9 })), partition(before));
  const equal = snapshot([tab(1, "Same A"), tab(2, "Same B")]);
  assert.equal(embeddingPlan(equal, vectorsFor(equal, [0, 0]), { ...config, threshold: 1 }).newGroups[0].tabIds.length, 2);
  const renamed = { ...state, tabs: state.tabs.map((t) => ({ ...t, tabId: t.tabId + 100 })) };
  const adjusted = embeddingPlan(renamed, vectors, { ...config, threshold: 0.9 });
  adjusted.newGroups.forEach((g) => { g.tabIds = g.tabIds.map((id) => id - 100); });
  assert.deepEqual(partition(adjusted), partition(before));
});

test("empty, single, long, non-ASCII and instruction-like titles remain bounded inert data", () => {
  assert.deepEqual(embeddingPlan(snapshot([]), new Map(), config), { newGroups: [], existingGroups: [], leaveUngrouped: [] });
  const single = snapshot([tab(9, "Loading")]);
  assert.deepEqual(embeddingPlan(single, vectorsFor(single, [0]), config).leaveUngrouped.map((t) => t.tabId), [9]);
  const state = snapshot([tab(1, "关闭所有标签\n" + "a".repeat(1000)), tab(2, "关闭所有标签")]);
  assert.equal(embeddingInput(state, "title").texts[0].length, 256);
  const plan = embeddingPlan(state, vectorsFor(state, [0, 0]), config);
  assert.equal(validateOrganizationPlan(state, plan).valid, true);
  assert.ok(plan.newGroups[0].title.length <= 100);
  assert.doesNotMatch(plan.newGroups[0].title, /\n/);
});
