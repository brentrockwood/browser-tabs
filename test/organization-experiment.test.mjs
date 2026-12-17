import test from "node:test";
import assert from "node:assert/strict";
import { lexicalPlan, baselinePlan, sanitizedUrl, syntheticSnapshot } from "../scripts/experiment-organization.mjs";
import { validateOrganizationPlan } from "../service/organization-plan.mjs";
import { loadOrganizationCorpus } from "../scripts/evaluate-organization.mjs";

const tab = (tabId, title, url, extra = {}) => ({ tabId, title, url, windowId: 1, groupId: -1, pinned: false, ...extra });
const snapshot = (tabs, groups = []) => ({ windowId: 1, tabs, groups });
const assignments = (plan) => [...plan.newGroups.flatMap((g) => g.tabIds), ...plan.existingGroups.flatMap((g) => g.tabIds), ...plan.leaveUngrouped.map((t) => t.tabId)].sort((a, b) => a - b);

function check(input, plan, before) {
  assert.deepEqual(validateOrganizationPlan(input, plan), { valid: true, plan });
  assert.deepEqual(assignments(plan), input.tabs.filter((t) => t.windowId === input.windowId && !t.pinned && t.groupId === -1).map((t) => t.tabId).sort((a, b) => a - b));
  assert.deepEqual(input, before);
}

test("development plans have exact coverage, protected invariants, repeatability, and no mutation", async () => {
  for (const entry of (await loadOrganizationCorpus()).filter((c) => c.split === "development")) {
    const before = structuredClone(entry.snapshot);
    for (const threshold of [0.1, 0.2, 0.3]) {
      const plan = lexicalPlan(entry.snapshot, threshold);
      check(entry.snapshot, plan, before);
      assert.deepEqual(lexicalPlan(entry.snapshot, threshold), plan);
    }
    for (const method of ["leave-all", "hostname"]) check(entry.snapshot, baselinePlan(entry.snapshot, method), before);
  }
});

test("cross-domain common terms merge, unrelated terms stay separate", () => {
  const input = snapshot([
    tab(11, "Telescope optics calibration", "https://alpha.invalid/lenses"),
    tab(42, "Telescope optics alignment", "https://beta.test/mirrors"),
    tab(73, "Pastry butter croissants", "https://gamma.local/recipes"),
  ]);
  const plan = lexicalPlan(input, 0.2);
  assert.deepEqual(plan.newGroups.map((g) => g.tabIds), [[11, 42]]);
  assert.deepEqual(plan.leaveUngrouped.map((t) => t.tabId), [73]);
});

test("existing destination match uses threshold, protects members, ignores other windows", () => {
  const input = snapshot([
    tab(1, "Telescope optics calibration", "https://alpha.invalid/lenses"),
    tab(2, "Telescope optics alignment", "https://beta.test/mirrors", { groupId: 9 }),
    tab(3, "Telescope optics calibration", "https://alpha.invalid/lenses", { pinned: true }),
    tab(4, "Telescope optics calibration", "https://alpha.invalid/lenses", { windowId: 2 }),
  ], [{ groupId: 9, windowId: 1, title: "Telescope optics" }, { groupId: 10, windowId: 2, title: "Telescope optics calibration" }]);
  const before = structuredClone(input);
  const low = lexicalPlan(input, 0.2);
  assert.deepEqual(low.existingGroups, [{ groupId: 9, tabIds: [1] }]);
  const high = lexicalPlan(input, 0.99);
  assert.deepEqual(high.existingGroups, []);
  assert.deepEqual(high.leaveUngrouped.map((t) => t.tabId), [1]);
  check(input, low, before); check(input, high, before);
});

test("URLs discard credentials, queries, fragments, and unsupported schemes", () => {
  assert.equal(sanitizedUrl("https://user:secret@site.test/path?token=private#hidden"), "site.test/path");
  assert.equal(sanitizedUrl("file:///private/folder/document.pdf?q=secret"), "document.pdf");
  for (const value of ["about:blank", "javascript:secret", "malformed"]) assert.equal(sanitizedUrl(value), "");
  const clean = snapshot([tab(1, "Optics", "https://alpha.test/a"), tab(2, "Baking", "https://beta.test/b")]);
  const noisy = structuredClone(clean);
  noisy.tabs.forEach((t) => { t.url += "?topic=optics-baking#optics-baking"; });
  assert.deepEqual(lexicalPlan(clean, 0.3), lexicalPlan(noisy, 0.3));
});

test("empty input and no lexical evidence stay valid", () => {
  assert.deepEqual(lexicalPlan(snapshot([]), 0.2), { newGroups: [], existingGroups: [], leaveUngrouped: [] });
  const input = snapshot([tab(1, "", "about:blank"), tab(2, "", "bad")]);
  const plan = lexicalPlan(input, 0.1);
  assert.equal(plan.newGroups.length, 0);
  check(input, plan, structuredClone(input));
  for (const value of [0, -1, NaN, Infinity, 1.1]) assert.throws(() => lexicalPlan(input, value), /threshold/);
});

test("all timing sizes and incremental protected workload produce valid plans", () => {
  for (const [size, protectedCount] of [[5, 0], [25, 0], [75, 0], [150, 0], [300, 0], [5, 295]]) {
    const input = syntheticSnapshot(size, protectedCount);
    const before = structuredClone(input);
    check(input, lexicalPlan(input, 0.2), before);
    for (const method of ["leave-all", "hostname"]) check(input, baselinePlan(input, method), before);
  }
});

test("large identical topic and existing destinations respect 100-ID cap", () => {
  const input = snapshot(Array.from({ length: 205 }, (_, i) => tab(i, "Telescope optics", "https://alpha.test/optics")), [{ groupId: 9, windowId: 1, title: "Telescope optics" }]);
  const plan = lexicalPlan(input, 0.1);
  assert.equal(plan.existingGroups[0].tabIds.length, 100);
  check(input, plan, structuredClone(input));
  const full = { ...input, groups: Array.from({ length: 500 }, (_, groupId) => ({ groupId, windowId: 1, title: "" })) };
  check(full, lexicalPlan(full, 0.2), structuredClone(full));
});
