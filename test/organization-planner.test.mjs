import assert from "node:assert/strict";
import test from "node:test";
import { createOrganizationPlanner, organizationInput, ORGANIZATION_PROMPT_VERSION } from "../service/organization-planner.mjs";

const snapshot = {
  browserSessionId: "browser-test", windowId: 1,
  tabs: [
    { tabId: 1, windowId: 1, title: "Home automation guide", url: "https://user:password@docs.example/guide?token=secret#private", pinned: false, groupId: -1 },
    { tabId: 2, windowId: 1, title: "Wiring", url: "https://hardware.example/wiring", pinned: false, groupId: -1 },
    { tabId: 3, windowId: 1, title: "Inbox", url: "https://mail.example/", pinned: true, groupId: -1 },
    { tabId: 4, windowId: 1, title: "Existing grouped tab", url: "https://docs.example/", pinned: false, groupId: 7 },
  ],
  groups: [{ groupId: 7, windowId: 1, title: "Project", color: "blue", collapsed: false }],
};
const plan = { newGroups: [{ title: "Home Lab", color: "green", tabIds: [1, 2] }], existingGroups: [], leaveUngrouped: [] };

function setup(outputs) {
  const prompts = []; const selections = []; let closed = 0; let opened = 0;
  const planner = createOrganizationPlanner({ openModel: async ({ systemPrompt }) => {
    opened++;
    assert.match(systemPrompt, /no tools/);
    return { model: "test/luna", warning: "Fallback test", complete: async (text) => { prompts.push(text); return outputs.shift(); }, close: async () => { closed++; } };
  } });
  return { run: () => planner({ snapshot, preferences: "Group by topic", onSelection: (value) => selections.push(value) }), prompts, selections, counts: () => ({ opened, closed }) };
}

test("planner sends compact data, validates JSON and closes tool-free model session", async () => {
  const f = setup([JSON.stringify(plan)]);
  const result = await f.run();
  assert.deepEqual(result, { plan, model: "test/luna", warning: "Fallback test", attempts: 1 });
  assert.deepEqual(f.counts(), { opened: 1, closed: 1 });
  const input = JSON.parse(f.prompts[0]);
  assert.equal(input.promptVersion, ORGANIZATION_PROMPT_VERSION);
  assert.deepEqual(input.candidates.map((t) => t.tabId), [1, 2]);
  assert.equal(input.candidates[0].url, "https://docs.example/guide");
  assert.ok(!f.prompts[0].includes("secret"));
  assert.deepEqual(f.selections, [{ model: "test/luna", warning: "Fallback test" }]);
});

test("only one correction of an invalid plan is allowed, with no browser capability", async () => {
  const f = setup([JSON.stringify({ ...plan, closeTabs: [3] }), JSON.stringify(plan)]);
  assert.equal((await f.run()).attempts, 2);
  assert.match(f.prompts[1], /failed deterministic validation/);
  assert.equal(f.prompts.length, 2);
  const bad = setup(["not json", "```json\n{}\n```", JSON.stringify(plan)]);
  await assert.rejects(bad.run(), /after one correction/);
  assert.equal(bad.prompts.length, 2);
  assert.equal(bad.counts().closed, 1);
});

test("model failures and oversized output are not retried", async () => {
  let calls = 0; let closed = false;
  const planner = createOrganizationPlanner({ openModel: async () => ({ model: "test/model", complete: async () => { calls++; throw new Error("provider unavailable"); }, close: async () => { closed = true; } }) });
  await assert.rejects(planner({ snapshot, preferences: "Organize" }), /provider unavailable/);
  assert.equal(calls, 1); assert.equal(closed, true);
  const f = setup([" ".repeat(256 * 1024 + 1)]);
  await assert.rejects(f.run(), /response limit/);
  assert.equal(f.prompts.length, 1);
});

test("no eligible tabs avoids inference; cancellation never starts an execution", async () => {
  const planner = createOrganizationPlanner({ openModel: () => assert.fail("must not open model") });
  const result = await planner({ snapshot: { ...snapshot, tabs: snapshot.tabs.slice(2) }, preferences: "Organize" });
  assert.equal(result.attempts, 0);
  assert.deepEqual(result.plan, { newGroups: [], existingGroups: [], leaveUngrouped: [] });
});

test("nullable titles and local-file URLs are compacted without private directories", () => {
  const input = organizationInput({ ...snapshot, tabs: [{ ...snapshot.tabs[0], title: null, url: "file:///private/example-person/notes.md" }], groups: [{ ...snapshot.groups[0], title: null }] }, "Organize");
  assert.equal(input.candidates[0].title, "");
  assert.equal(input.candidates[0].url, "file:///notes.md");
  assert.equal(input.existingGroups[0].title, "");
});

test("embedded page contents are never sent as URL paths and pre-aborted work never opens a model", async () => {
  for (const url of ["data:text/plain,private-page-content", "javascript:privateCode()", "blob:https://example.org/private-handle"]) {
    const input = organizationInput({ ...snapshot, tabs: [{ ...snapshot.tabs[0], url }] }, "Organize");
    assert.equal(input.candidates[0].url, url.split(":")[0] + ":");
  }
  const planner = createOrganizationPlanner({ openModel: () => assert.fail("must not open model") });
  await assert.rejects(planner({ snapshot, preferences: "Organize", signal: AbortSignal.abort(new Error("Cancelled")) }), /Cancelled/);
});

test("timings retain failed setup, inference and validation; skipped inference stays zero", async (t) => {
  const { organizationTimings } = await import("../service/organization-timing.mjs");
  let clock = 0;
  t.mock.method(performance, "now", () => clock++);
  for (const failure of ["setup", "inference", "validation", "empty"]) {
    const timings = organizationTimings();
    const planner = createOrganizationPlanner({ openModel: async () => {
      if (failure === "setup") throw new Error("setup");
      assert.notEqual(failure, "empty");
      return { model: "test/model", complete: async () => {
        if (failure === "inference") throw new Error("inference");
        return "invalid JSON";
      }, close: async () => {} };
    } });
    const work = planner({ snapshot: failure === "empty" ? { ...snapshot, tabs: [] } : snapshot, preferences: "Organize", timings });
    if (failure === "empty") await work; else await assert.rejects(work);
    assert.equal(timings.modelSetupMs, failure === "empty" ? 0 : 1);
    assert.equal(timings.inferenceMs, failure === "validation" ? 2 : failure === "inference" ? 1 : 0);
    assert.equal(timings.validationMs, failure === "validation" ? 2 : 0);
  }
});
