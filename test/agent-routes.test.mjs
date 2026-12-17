import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import WebSocket from "ws";

import { ERROR_CODES, PROTOCOL_VERSION, RESULT_SCHEMA_VERSION } from "../extension/protocol.js";
import { createService } from "../service/server.mjs";

const TOKEN = "mutation-test-token-0123456789";
const SESSION_ID = "session-1";

function httpRequest({ port, path, method = "POST", headers = {}, body }) {
  const finalHeaders = { "x-protocol-version": String(PROTOCOL_VERSION), authorization: `Bearer ${TOKEN}`, ...headers };
  for (const key of Object.keys(finalHeaders)) {
    if (finalHeaders[key] === undefined) delete finalHeaders[key];
  }
  const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: finalHeaders }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // leave json null
        }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function withService(options, run) {
  const service = createService({ credentialToken: TOKEN, port: 0, host: "127.0.0.1", ...options });
  const address = await service.listen();
  try {
    await run(address.port);
  } finally {
    await service.close().catch(() => {});
  }
}

async function openExtension(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/extension`, { origin: "chrome-extension://test" });
  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });
  const authOk = new Promise((resolve) => ws.once("message", resolve));
  ws.send(JSON.stringify({ type: "auth", protocolVersion: PROTOCOL_VERSION, token: TOKEN }));
  await authOk;
  return ws;
}

// Answers each forwarded request with `answer(request)` (or never, if it
// returns undefined) and records every request it received.
function respondWith(ws, answer) {
  const seen = [];
  ws.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.type !== "request") return;
    seen.push(message);
    const result = answer(message);
    if (result !== undefined) ws.send(JSON.stringify({ type: "response", protocolVersion: PROTOCOL_VERSION, id: message.id, result }));
  });
  return seen;
}

function envelope(sourceOperation, status = "ok", extra = {}) {
  return { schemaVersion: RESULT_SCHEMA_VERSION, browserSessionId: SESSION_ID, sourceOperation, capturedAt: 1_700_000_000_000, status, ...extra };
}



const submission = { browserSessionId: SESSION_ID, windowId: 2, prompt: "Organize tabs", requestId: "submit-1" };
const plan = { newGroups: [{ title: "Research", color: "blue", tabIds: [1, 2] }], existingGroups: [], leaveUngrouped: [] };
const planned = { plan, model: "test/luna", warning: "Fallback test", attempts: 1 };
function browserState(ws) {
  const tabs = [1, 2, 3].map((tabId) => ({ tabId, windowId: 2, index: tabId - 1, title: `Tab ${tabId}`, url: `https://example.com/${tabId}`, pinned: tabId === 3, groupId: -1, active: false, audible: false, discarded: false, status: "complete" }));
  const groups = [];
  const seen = respondWith(ws, ({ method, params }) => {
    if (params.browserSessionId !== SESSION_ID) return envelope(method, "error", { code: "stale_session" });
    if (method === "browser.list_tabs") return envelope(method, "ok", { windowId: 2, tabs, returnedCount: tabs.length, totalCount: tabs.length, truncated: false });
    if (method === "browser.list_tab_groups") return envelope(method, "ok", { windowId: 2, groups, returnedCount: groups.length, totalCount: groups.length, truncated: false });
    assert.equal(method, "browser.create_tab_group");
    const group = { groupId: groups.length + 10, windowId: 2, title: params.title, color: params.color, collapsed: false };
    groups.push(group);
    const members = tabs.filter((tab) => params.tabIds.includes(tab.tabId));
    for (const tab of members) tab.groupId = group.groupId;
    return envelope(method, "ok", { changed: true, group, tabs: members.map(({ tabId, windowId, groupId }) => ({ tabId, windowId, groupId })) });
  });
  return { seen, tabs, groups };
}
async function status(port, jobId) {
  return httpRequest({ port, path: `/agent/status?jobId=${encodeURIComponent(jobId)}`, method: "GET" });
}
async function settled(port, jobId) {
  for (let i = 0; i < 100; i++) {
    const answer = await status(port, jobId);
    if (!["capturing", "planning", "executing"].includes(answer.json.result?.status)) return answer.json.result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("job did not settle");
}
const submit = (port, body = submission, headers) => httpRequest({ port, path: "/agent/submit", body, headers });

test("organization submission authenticates and rejects malformed requests before planning", async () => {
  await withService({ planOrganization: () => assert.fail("must not plan") }, async (port) => {
    assert.equal((await submit(port, submission, { authorization: undefined })).status, 401);
    for (const body of [{ ...submission, windowId: -1 }, { ...submission, prompt: " " },
      { ...submission, prompt: "x".repeat(8001) }, { ...submission, model: "injected" },
      { ...submission, requestId: "" }, { ...submission, browserSessionId: "" }]) {
      assert.equal((await submit(port, body)).status, 400);
    }
    assert.equal((await submit(port, "{bad json")).status, 400);
    assert.equal((await submit(port, "x".repeat(17000))).status, 413);
    assert.equal((await httpRequest({ port, path: "/agent/status?jobId=missing", method: "GET", headers: { authorization: undefined } })).status, 401);
  });
});

test("accepted job captures, validates, applies and reports observed result with fallback warning", async () => {
  let plans = 0;
  await withService({ planOrganization: async ({ snapshot, preferences }) => {
    plans++;
    assert.equal(snapshot.browserSessionId, SESSION_ID); assert.equal(snapshot.windowId, 2);
    assert.equal(preferences, submission.prompt); return planned;
  } }, async (port) => {
    const ws = await openExtension(port); const state = browserState(ws);
    const accepted = await submit(port);
    assert.equal(accepted.status, 202); assert.ok(accepted.json.result.jobId);
    const result = await settled(port, accepted.json.result.jobId);
    assert.equal(result.status, "completed"); assert.equal(result.tabsAssigned, 2);
    assert.equal(result.groupsCreated, 1); assert.equal(result.tabsLeftUngrouped, 0);
    assert.equal(result.model, planned.model); assert.equal(result.warning, planned.warning);
    assert.equal(plans, 1); assert.equal(state.tabs[2].pinned, true); assert.equal(state.tabs[2].groupId, -1);
    assert.equal(state.seen.filter((m) => m.method === "browser.create_tab_group").length, 1);
    assert.ok(!Object.hasOwn(result, "observed"), "status must not retain browsing snapshots");
    ws.close();
  });
});

test("invalid plan causes zero browser mutations", async () => {
  await withService({ planOrganization: async () => ({ ...planned, plan: { ...plan, closeTabs: [3] } }) }, async (port) => {
    const ws = await openExtension(port); const state = browserState(ws);
    const accepted = await submit(port); const result = await settled(port, accepted.json.result.jobId);
    assert.equal(result.status, "stopped"); assert.match(result.summary, /Invalid plan/);
    assert.equal(state.seen.some((m) => m.method === "browser.create_tab_group"), false);
    ws.close();
  });
});

test("stale, disconnected, and timed-out captures never invoke the model", async () => {
  await withService({ requestTimeoutMs: 20, planOrganization: () => assert.fail("must not plan") }, async (port) => {
    const disconnected = await submit(port);
    assert.equal((await settled(port, disconnected.json.result.jobId)).status, "failed");
    const ws = await openExtension(port);
    respondWith(ws, ({ method, params }) => params.browserSessionId === "stale" ? envelope(method, "error", { code: "stale_session" }) : undefined);
    const stale = await submit(port, { ...submission, browserSessionId: "stale" });
    assert.match((await settled(port, stale.json.result.jobId)).error.detail, /stale_session/);
    const timeout = await submit(port);
    assert.match((await settled(port, timeout.json.result.jobId)).error.detail, /timed out/);
    ws.close();
  });
});

test("active job blocks duplicate window submissions; status does not reexecute", async () => {
  let release; const gate = new Promise((resolve) => { release = resolve; });
  await withService({ planOrganization: async () => { await gate; return planned; } }, async (port) => {
    const ws = await openExtension(port); const state = browserState(ws);
    const accepted = await submit(port);
    assert.equal((await submit(port)).status, 502);
    await status(port, accepted.json.result.jobId);
    release(); await settled(port, accepted.json.result.jobId);
    await status(port, accepted.json.result.jobId);
    assert.equal(state.seen.filter((m) => m.method === "browser.create_tab_group").length, 1);
    assert.equal((await status(port, "unknown")).json.error.code, "unknown_job");
    ws.close();
  });
});

test("missing planner configuration reports an explicit error", async () => {
  await withService({}, async (port) => {
    const answer = await submit(port);
    assert.equal(answer.status, 503); assert.equal(answer.json.error.code, "agent_not_configured");
  });
});
