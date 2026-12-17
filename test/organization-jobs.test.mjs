import assert from "node:assert/strict";
import test from "node:test";
import { createOrganizationJobs, readOrganizationSnapshot } from "../service/organization-jobs.mjs";

const target = { browserSessionId: "synthetic", windowId: 1, prompt: "Organize", requestId: "one" };
function call(method, params) {
  const common = { status: "ok", browserSessionId: params.browserSessionId, windowId: params.windowId, truncated: false };
  if (method === "browser.list_tabs") return { ...common, tabs: [{ tabId: 1, windowId: params.windowId, title: "Synthetic", url: "https://example.org/", pinned: false, groupId: -1 }], returnedCount: 1, totalCount: 1 };
  if (method === "browser.list_tab_groups") return { ...common, groups: [], returnedCount: 0, totalCount: 0 };
  assert.fail("unexpected mutation");
}
const planned = { plan: { newGroups: [], existingGroups: [], leaveUngrouped: [{ tabId: 1, reason: "Unclear topic" }] }, model: "test/luna", attempts: 1 };
async function settle(jobs, id) {
  for (let i = 0; i < 30; i++) {
    const state = jobs.get(id);
    if (!["capturing", "planning", "executing"].includes(state.status)) return state;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("job did not settle");
}

test("capture refuses incomplete, stale and internally inconsistent snapshots", async () => {
  for (const corrupt of [
    (r, method) => { if (method === "browser.list_tabs") r.truncated = true; },
    (r) => { r.totalCount++; },
    (r) => { r.browserSessionId = "other"; },
    (r) => { r.windowId++; },
    (r) => { if (r.tabs) r.tabs[0].windowId++; },
    (r) => { if (r.tabs) r.tabs[0].groupId = 5; },
    (r) => { if (r.tabs) r.tabs.push(r.tabs[0]); },
    (r) => { r.status = "error"; r.code = "stale_session"; },
  ]) {
    await assert.rejects(readOrganizationSnapshot(target, (method, params) => { const r = call(method, params); corrupt(r, method); return r; }));
  }
});

test("jobs enforce one active job per window and four globally", async () => {
  let release; const waiting = new Promise((resolve) => { release = resolve; });
  const jobs = createOrganizationJobs({ call, planner: async () => { await waiting; return planned; } });
  const started = [];
  for (let windowId = 1; windowId <= 4; windowId++) started.push(await jobs.start({ ...target, windowId }));
  await assert.rejects(jobs.start(target), /already running for this window/);
  await assert.rejects(jobs.start({ ...target, windowId: 5 }), /Four/);
  release();
  for (const job of started) assert.equal((await settle(jobs, job.jobId)).status, "completed");
  const next = await jobs.start(target);
  assert.equal((await settle(jobs, next.jobId)).status, "completed"); jobs.close();
});

test("shutdown cancels planning and prevents any mutation or resumed job", async () => {
  let entered; const planning = new Promise((resolve) => { entered = resolve; });
  const jobs = createOrganizationJobs({ call, planner: async ({ signal }) => {
    entered(); await new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  const accepted = await jobs.start(target); await planning; jobs.close();
  const result = await settle(jobs, accepted.jobId);
  assert.equal(result.status, "failed"); assert.match(result.error.detail, /shut down/);
  await assert.rejects(jobs.start(target), /shutting down/);
});

test("status retains bounded metadata, not snapshots or preferences, and cannot mutate saved results", async () => {
  const jobs = createOrganizationJobs({ call, planner: async ({ onSelection }) => { onSelection({ model: "test/luna", warning: "Fallback test" }); return planned; } });
  let first;
  for (let i = 0; i < 101; i++) {
    const accepted = await jobs.start(target); first ??= accepted.jobId;
    const result = await settle(jobs, accepted.jobId);
    assert.equal(result.warning, "Fallback test"); assert.equal(result.tabsLeftUngrouped, 1);
    assert.equal(Object.hasOwn(result, "snapshot"), false); assert.equal(Object.hasOwn(result, "observed"), false);
    assert.equal(Object.hasOwn(result, "prompt"), false);
    result.status = "tampered"; assert.equal(jobs.get(accepted.jobId).status, "completed");
  }
  assert.equal(jobs.get(first), null); assert.equal(jobs.get("unknown"), null); jobs.close();
});

test("job timings separate initial capture, model stages and execution rechecks", async (t) => {
  const { createOrganizationPlanner } = await import("../service/organization-planner.mjs");
  let clock = 0; let completions = 0;
  t.mock.method(performance, "now", () => clock++);
  const planner = createOrganizationPlanner({ openModel: async () => {
    clock += 10;
    return { model: "test/model", complete: async () => {
      clock += 20;
      return ++completions === 1 ? "invalid JSON" : JSON.stringify(planned.plan);
    }, close: async () => { clock += 3; } };
  } });
  const jobs = createOrganizationJobs({ planner, call: (method, params) => { clock += 5; return call(method, params); } });
  const accepted = await jobs.start(target);
  assert.equal(accepted.timings.totalMs, null);
  const result = await settle(jobs, accepted.jobId);
  assert.equal(result.status, "completed");
  const { totalMs, ...stages } = result.timings;
  assert.deepEqual(stages, { captureMs: 11, modelSetupMs: 11, inferenceMs: 42, validationMs: 2, executionMs: 11 });
  assert.ok(totalMs >= Object.values(stages).reduce((sum, ms) => sum + ms, 0) + 3, "total includes cleanup, without counting it as inference");
  result.timings.captureMs = -1;
  assert.equal(jobs.get(accepted.jobId).timings.captureMs, 11);
  jobs.close();
});

test("failed capture retains elapsed time and leaves unreached stages at zero", async (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock++);
  const jobs = createOrganizationJobs({ planner: () => assert.fail("must not plan"), call: () => { throw new Error("Offline"); } });
  const accepted = await jobs.start(target);
  const result = await settle(jobs, accepted.jobId);
  assert.equal(result.status, "failed");
  assert.deepEqual(result.timings, { captureMs: 1, modelSetupMs: 0, inferenceMs: 0, validationMs: 0, executionMs: 0, totalMs: 3 });
  jobs.close();
});

test("category planner label counts are reported in the job summary", async () => {
  const classification = { rules: 3, cache: 2, model: 1, unclassified: 0 };
  const jobs = createOrganizationJobs({ call, planner: async () => ({ ...planned, classification }) });
  const result = await settle(jobs, (await jobs.start(target)).jobId);
  assert.equal(result.status, "completed");
  assert.deepEqual(result.classification, classification);
  assert.match(result.summary, /Labels: 3 by host rule, 2 from cache, 1 by model, 0 unclassified\.$/);
  jobs.close();
});
