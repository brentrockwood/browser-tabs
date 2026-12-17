import assert from "node:assert/strict";
import test from "node:test";
import { ORGANIZATION_PLAN_SCHEMA, validateOrganizationPlan } from "../service/organization-plan.mjs";

function snapshot() {
  return {
    browserSessionId: "s", windowId: 1,
    tabs: [1, 2, 3, 4].map((tabId) => ({ tabId, windowId: 1, pinned: tabId === 3, groupId: tabId === 4 ? 10 : -1 })),
    groups: [{ groupId: 10, windowId: 1, title: "Existing", color: "blue" }],
  };
}
function plan() {
  return { newGroups: [{ title: "New", color: "red", tabIds: [1] }], existingGroups: [], leaveUngrouped: [{ tabId: 2, reason: "Unrelated" }] };
}

test("validates without modifying or replacing the plan", () => {
  const input = plan();
  const before = structuredClone(input);
  assert.deepEqual(validateOrganizationPlan(snapshot(), input), { valid: true, plan: input });
  assert.equal(validateOrganizationPlan(snapshot(), input).plan, input);
  assert.deepEqual(input, before);
  assert.equal(ORGANIZATION_PLAN_SCHEMA.additionalProperties, false);
  input.existingGroups.push({ groupId: 10, tabIds: [2] });
  input.leaveUngrouped = [];
  assert.equal(validateOrganizationPlan(snapshot(), input).valid, true);
});

test("rejects missing, extra, and wrong-typed fields at every level", () => {
  for (const bad of [null, [], 1, "plan", {}, { ...plan(), extra: true }, { ...plan(), existingGroups: null }]) {
    assert.equal(validateOrganizationPlan(snapshot(), bad).valid, false);
  }
  for (const key of Object.keys(plan())) {
    const input = plan();
    delete input[key];
    assert.equal(validateOrganizationPlan(snapshot(), input).valid, false);
  }
  for (const [array, entry] of [
    ["newGroups", { title: "New", color: "red", tabIds: [1] }],
    ["existingGroups", { groupId: 10, tabIds: [1] }],
    ["leaveUngrouped", { tabId: 1, reason: "Later" }],
  ]) {
    for (const key of Object.keys(entry)) {
      for (const value of [undefined, null, {}, false]) {
        const input = { newGroups: [], existingGroups: [], leaveUngrouped: [{ tabId: 2, reason: "Later" }] };
        input[array].unshift({ ...entry, [key]: value });
        assert.equal(validateOrganizationPlan(snapshot(), input).valid, false, `${array}.${key}`);
        delete input[array][0][key];
        assert.equal(validateOrganizationPlan(snapshot(), input).valid, false);
      }
    }
    const input = plan();
    input[array] = [{ ...entry, extra: 1 }];
    assert.equal(validateOrganizationPlan(snapshot(), input).valid, false);
  }
});

test("rejects forged, protected, malformed, duplicated, and omitted tab IDs", () => {
  for (const tabIds of [[99], [3], [4], ["1"], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1], [], [1, 1], [1, 2]]) {
    const input = plan();
    input.newGroups[0].tabIds = tabIds;
    assert.equal(validateOrganizationPlan(snapshot(), input).valid, false, JSON.stringify(tabIds));
  }
  for (const modify of [
    (p) => { p.newGroups = []; },
    (p) => p.newGroups.push({ title: "Other", color: "blue", tabIds: [1] }),
    (p) => p.existingGroups.push({ groupId: 10, tabIds: [1] }),
    (p) => p.leaveUngrouped.push({ tabId: 1, reason: "Duplicate" }),
    (p) => p.leaveUngrouped.push({ tabId: 2, reason: "Duplicate" }),
  ]) {
    const input = plan(); modify(input);
    assert.equal(validateOrganizationPlan(snapshot(), input).valid, false);
  }
});

test("rejects invalid destinations and repeated existing destination entries", () => {
  for (const groupId of [99, null, "10", -1]) {
    const input = plan(); input.newGroups = []; input.existingGroups = [{ groupId, tabIds: [1] }];
    assert.equal(validateOrganizationPlan(snapshot(), input).valid, false);
  }
  const input = { newGroups: [], existingGroups: [{ groupId: 10, tabIds: [1] }, { groupId: 10, tabIds: [2] }], leaveUngrouped: [] };
  assert.equal(validateOrganizationPlan(snapshot(), input).valid, false);
  input.existingGroups = [{ groupId: 10, tabIds: [1, 2] }];
  const state = snapshot(); state.groups[0].windowId = 2;
  assert.equal(validateOrganizationPlan(state, input).valid, false);
});

test("uses protocol title/color rules and requires a leftover reason", () => {
  for (const title of ["", "   ", "x".repeat(101), "a\nb", "a\u009fb", null, 1]) {
    const input = plan(); input.newGroups[0].title = title;
    assert.equal(validateOrganizationPlan(snapshot(), input).valid, false);
  }
  for (const color of ["gray", "RED", "", null, 1]) {
    const input = plan(); input.newGroups[0].color = color;
    assert.equal(validateOrganizationPlan(snapshot(), input).valid, false);
  }
  for (const reason of ["", "   ", "x".repeat(201), "a\nb"]) {
    const input = plan(); input.leaveUngrouped[0].reason = reason;
    assert.equal(validateOrganizationPlan(snapshot(), input).valid, false);
  }
});

test("enforces 100 IDs per operation and 500 resulting groups inclusively", () => {
  for (const count of [100, 101]) {
    const state = snapshot();
    state.tabs = Array.from({ length: count }, (_, tabId) => ({ tabId, windowId: 1, pinned: false, groupId: -1 }));
    for (const kind of ["newGroups", "existingGroups"]) {
      const input = { newGroups: [], existingGroups: [], leaveUngrouped: [] };
      input[kind] = [{ ...(kind === "newGroups" ? { title: "New", color: "red" } : { groupId: 10 }), tabIds: state.tabs.map((t) => t.tabId) }];
      assert.equal(validateOrganizationPlan(state, input).valid, count === 100);
    }
  }
  for (const count of [499, 500]) {
    const state = snapshot();
    state.groups = Array.from({ length: count }, (_, groupId) => ({ groupId, windowId: 1 }));
    assert.equal(validateOrganizationPlan(state, plan()).valid, count === 499);
  }
});
