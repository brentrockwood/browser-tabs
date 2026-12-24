import assert from "node:assert/strict";
import test from "node:test";
import { createAgentSubmission } from "../extension/agent-submission.js";
import { PROTOCOL_VERSION } from "../extension/protocol.js";

function setup(fetchImpl) {
  const stored = {};
  const browserApi = {
    runtime: { id: "extension-id", getURL: (file) => `chrome-extension://extension-id/${file}` },
    windows: { get: async (id) => ({ id }) },
    storage: {
      local: { get: async () => ({ serviceToken: "test-only-token" }) },
      session: {
        get: async (key) => ({ [key]: stored[key] }),
        set: async (values) => Object.assign(stored, values),
      },
    },
  };
  const reopen = () => createAgentSubmission({ browserApi, getBrowserSessionId: async () => "session-1", fetchImpl });
  return { stored, browserApi, route: reopen(), reopen };
}
const sender = { id: "extension-id", url: "chrome-extension://extension-id/popup.html" };
const message = { method: "agent.submit", windowId: 2, prompt: "Organize this window", requestId: "request-1" };
const statusMessage = { method: "agent.status", windowId: 2 };
const job = (status, extra = {}) => ({ jobId: "job-1", status, ...extra });
const http = (result, status = 202, extra = {}) => ({ status, json: async () => ({ protocolVersion: PROTOCOL_VERSION, requestId: "request-1", result, ...extra }) });

test("only the own popup can submit or read status; invalid input never reaches HTTP", async () => {
  const { route } = setup(() => assert.fail("must not fetch"));
  for (const request of [message, statusMessage, { method: "agent.clear", windowId: 2, confirmed: true }]) {
    assert.equal((await route(request, { ...sender, url: "https://example.com/" })).error.code, "forbidden");
    assert.equal((await route(request, { ...sender, id: "other" })).error.code, "forbidden");
    assert.equal((await route({ ...request, windowId: -1 }, sender)).error.code, "invalid_params");
  }
  assert.equal((await route({ ...message, prompt: " " }, sender)).error.code, "invalid_params");
  assert.equal((await route({ ...message, method: "other" }, sender)).error.code, "invalid_params");
});

test("captured request progresses via authenticated GET; reopening cannot submit an active job", async () => {
  let next = "planning";
  let posts = 0;
  let gets = 0;
  const { route, reopen, stored } = setup(async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer test-only-token");
    assert.equal(options.headers["X-Protocol-Version"], String(PROTOCOL_VERSION));
    if (options.method === "POST") {
      posts++;
      assert.equal(url, "http://127.0.0.1:8743/agent/submit");
      assert.deepEqual(JSON.parse(options.body), { browserSessionId: "session-1", windowId: 2, prompt: message.prompt, requestId: "request-1" });
      return http(job("capturing", { warning: "Fallback selected", tabs: [{ title: "private", url: "https://private/" }], operations: [{ title: "private" }] }));
    }
    gets++;
    assert.equal(url, "http://127.0.0.1:8743/agent/status?jobId=job-1");
    assert.equal(options.body, undefined);
    return http(job(next), 200, { requestId: "status-request" });
  });
  assert.equal((await route(message, sender)).result.status, "capturing");
  const reopened = reopen();
  assert.equal((await reopened(message, sender)).blocked, true);
  assert.equal((await reopened(statusMessage, sender)).result.status, "planning");
  next = "executing";
  assert.equal((await reopened(statusMessage, sender)).result.status, "executing");
  next = "completed";
  const complete = await reopened(statusMessage, sender);
  assert.equal(complete.blocked, false);
  assert.equal(complete.result.warning, "Fallback selected");
  assert.deepEqual(await reopen()(statusMessage, sender), complete);
  assert.equal(posts, 1);
  assert.equal(gets, 3);
  assert.doesNotMatch(JSON.stringify(stored), /private|test-only-token|Organize this window/);
});

for (const state of ["completed", "stopped", "failed"]) {
  test(`${state} is cached with counts, summary and failure detail; explicit new submission is allowed`, async () => {
    let calls = 0;
    const result = job(state, { groupsCreated: 2, groupsMerged: 1, tabsAssigned: 5, tabsLeftUngrouped: null,
      summary: "Deterministic summary", ...(state === "completed" ? {} : { error: { code: "stopped", detail: "Window changed" } }) });
    const { route, reopen } = setup(async () => { calls++; return http(result); });
    assert.deepEqual((await route(message, sender)).result, result);
    assert.deepEqual((await reopen()(statusMessage, sender)).result, result);
    assert.equal(calls, 1);
    await reopen()(message, sender);
    assert.equal(calls, 2);
  });
}

test("unknown job keeps handle and warning, blocks resubmission, and never replays after restart", async () => {
  let calls = 0;
  const { route, reopen, stored } = setup(async (_url, options) => {
    calls++;
    if (calls === 1) return http(job("planning", { warning: "Fallback selected" }));
    assert.equal(options.method, "GET");
    return http(undefined, 404, { error: { code: "unknown_job", detail: "Service restarted or status expired" } });
  });
  await route(message, sender);
  const unknown = await reopen()(statusMessage, sender);
  assert.equal(unknown.error.code, "unknown_job");
  assert.equal(unknown.blocked, true);
  assert.equal(stored["agentSubmission:2"].result.jobId, "job-1");
  assert.equal(unknown.result.warning, "Fallback selected");
  await reopen()(message, sender);
  assert.equal(calls, 2);
  await reopen()(statusMessage, sender);
  assert.equal(calls, 3);
});

test("concurrent clicks and interrupted requests do not dispatch twice, even with a fresh background owner", async () => {
  let finish;
  let calls = 0;
  const { route, reopen, stored } = setup(async () => {
    calls++;
    await new Promise((resolve) => { finish = resolve; });
    throw new Error("connection lost test-only-token");
  });
  const first = route(message, sender);
  assert.deepEqual(await route(message, sender), { pending: true });
  await new Promise(setImmediate);
  assert.equal((await reopen()(message, sender)).error.code, "outcome_unknown");
  finish();
  assert.equal((await first).error.code, "outcome_unknown");
  await reopen()(message, sender);
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(stored), /test-only-token/);
});

for (const response of [
  http(job("planning"), 200), http(job("bogus")), http({ status: "planning" }),
  http(job("planning"), 202, { protocolVersion: -1 }),
  http(job("planning"), 202, { requestId: "wrong-request" }),
  http(job("completed", { groupsCreated: -1 })), http(job("planning", { warning: {} })),
  http(job("planning", { operations: {} })), http(job("planning", { jobId: "test-only-token" })),
  http(job("failed", { error: {} })), http(job("planning"), 202, { error: { code: "both" } }),
]) {
  test("malformed submission fails closed with no retry", async () => {
    let calls = 0;
    const { route, reopen } = setup(async () => { calls++; return response; });
    assert.equal((await route(message, sender)).error.code, "outcome_unknown");
    await reopen()(message, sender);
    await reopen()(statusMessage, sender);
    assert.equal(calls, 1);
  });
}

test("malformed or lost status retains the original handle and warning until recovery", async () => {
  let response = http(job("planning", { warning: "fallback" }));
  const { route, stored } = setup(async () => response);
  await route(message, sender);
  response = http(job("completed", { jobId: "different-job" }), 200);
  assert.equal((await route(statusMessage, sender)).error.code, "outcome_unknown");
  assert.equal(stored["agentSubmission:2"].result.jobId, "job-1");
  response = { status: 200, json: async () => { throw new Error("offline"); } };
  assert.equal((await route(statusMessage, sender)).blocked, true);
  response = http(job("stopped", { error: "Window changed" }), 200);
  const recovered = await route(statusMessage, sender);
  assert.equal(recovered.result.warning, "fallback");
  assert.equal(recovered.result.error, "Window changed");
  assert.equal(recovered.blocked, false);
});

test("prior Pi records are explicitly identified, not executed or exposed as session links", async () => {
  const { route, stored } = setup(() => assert.fail("must not fetch"));
  stored["agentSubmission:2"] = { result: { sessionId: "old", sessionUrl: "https://old/" } };
  const response = await route(statusMessage, sender);
  assert.equal(response.error.code, "prior_version");
  assert.match(response.error.detail, /prior version.*not a current organization job/);
  assert.equal(response.blocked, false);
  assert.equal(response.result, undefined);
});

test("service errors redact credentials; missing pairing never fetches", async () => {
  const { route, browserApi } = setup(async () => http(undefined, 503, { error: { code: "unavailable", detail: "test-only-token must not appear" } }));
  const response = await route(message, sender);
  assert.equal(response.error.detail, "[redacted] must not appear");
  browserApi.storage.local.get = async () => ({});
  assert.equal((await route(message, sender)).error.code, "not_paired");
});

test("old uncertain records remain blocked rather than silently submitting again", async () => {
  const { route, stored } = setup(() => assert.fail("must not fetch"));
  for (const saved of [{ pending: true }, { error: { code: "outcome_unknown", detail: "Old request interrupted" } }]) {
    stored["agentSubmission:2"] = saved;
    assert.equal((await route(statusMessage, sender)).blocked, true);
    assert.equal((await route(message, sender)).blocked, true);
  }
});

test("job handles are per-window and a new submission clears the previous fallback warning", async () => {
  let calls = 0;
  const { route, stored } = setup(async () => {
    calls++;
    return http(job(calls === 1 ? "completed" : "planning", calls === 1 ? { warning: "fallback" } : {}));
  });
  await route(message, sender);
  await route({ ...message, windowId: 3 }, sender);
  assert.equal(stored["agentSubmission:2"].result.warning, "fallback");
  assert.equal(stored["agentSubmission:3"].result.warning, undefined);
  await route(message, sender);
  assert.equal(calls, 3);
  assert.equal(stored["agentSubmission:2"].result.warning, undefined);
});

test("explicit acknowledged recovery clears only uncertain status, never replays or forgets a known active job", async () => {
  let calls = 0;
  const { route, stored } = setup(async () => { calls++; throw new Error("offline"); });
  const clear = { method: "agent.clear", windowId: 2, confirmed: true };
  await route(message, sender);
  assert.equal((await route({ ...clear, confirmed: false }, sender)).error.code, "reset_refused");
  assert.equal((await route(message, sender)).blocked, true);
  assert.deepEqual(await route(clear, sender), {});
  assert.equal(calls, 1, "clearing must not contact the service");
  assert.deepEqual(await route(statusMessage, sender), {});
  await route(message, sender);
  assert.equal(calls, 2, "only a later explicit submission may POST again");
  stored["agentSubmission:2"] = { result: job("planning"), blocked: true };
  assert.equal((await route(clear, sender)).error.code, "reset_refused");
  stored["agentSubmission:2"].error = { code: "outcome_unknown" };
  assert.equal((await route(clear, sender)).error.code, "reset_refused", "a retained handle must be refreshed instead");
  stored["agentSubmission:2"].error = { code: "unknown_job" };
  stored["agentSubmission:3"] = { result: job("planning") };
  assert.deepEqual(await route(clear, sender), {});
  assert.ok(stored["agentSubmission:3"].result, "other windows remain untouched");
  assert.equal(calls, 2);
});

test("clear cannot race an in-flight submission", async () => {
  let finish;
  const { route } = setup(async () => new Promise(resolve => { finish = () => resolve(http(job("planning"))); }));
  const pending = route(message, sender);
  await new Promise(setImmediate);
  assert.deepEqual(await route({ method: "agent.clear", windowId: 2, confirmed: true }, sender), { pending: true });
  finish(); await pending;
});
