import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../extension/popup.js", import.meta.url), "utf8");
const html = await readFile(new URL("../extension/popup.html", import.meta.url), "utf8");
const accepted = { result: { jobId: "job-1", status: "completed", model: "test-model", summary: "Created 2 groups: Dev (3), AI (2).", groupsCreated: 2, tabsAssigned: 5, tabsLeftUngrouped: 1 } };
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function popup(respond = () => ({ pending: false }), namespace = "browser", getCurrent = async () => ({ id: 42 }), confirm = () => false) {
  const elements = Object.fromEntries(["promptForm", "prompt", "submit", "refresh", "clearStatus", "status", "warning"].map((id) => [id, {
    value: id === "prompt" ? "Organize the tabs in this window" : "",
    textContent: "", hidden: false, disabled: ["submit", "refresh"].includes(id), listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
  }]));
  const messages = [];
  let windowReads = 0;
  let uuid = 0;
  vm.runInNewContext(source, {
    document: { getElementById: (id) => elements[id] },
    confirm,
    crypto: { randomUUID: () => `uuid-${++uuid}` },
    [namespace]: {
      windows: { getCurrent: () => { windowReads++; return getCurrent(); } },
      runtime: { sendMessage: (message) => { messages.push(JSON.parse(JSON.stringify(message))); return respond(message); } },
    },
  });
  await settle();
  return { elements, messages, windowReads: () => windowReads,
    submit: () => elements.promptForm.listeners.submit({ preventDefault() {} }),
    refresh: () => elements.refresh.listeners.click(),
  };
}

test("popup describes organization only, preserves tabs, and has no session links", () => {
  assert.match(html, /<label for="prompt">Organization preferences/);
  assert.match(html, /<textarea[^>]*required[^>]*>Organize the tabs in this window<\/textarea>/);
  assert.match(html, /Pinned tabs stay put, and tabs already in a group stay in it unless groups with the same name are merged/);
  assert.match(html, /model labels tabs without tools/);
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(html, /src="popup.js" defer/);
  assert.doesNotMatch(html, /id="session"|Open agent session/);
});

for (const namespace of ["browser", "chrome"]) {
  test(`${namespace}: captures window once, submits edited preferences and unique request IDs`, async () => {
    const ui = await popup((message) => message.method === "agent.status" ? {} : accepted, namespace);
    assert.deepEqual(ui.messages, [{ method: "agent.status", windowId: 42 }]);
    assert.equal(ui.elements.submit.disabled, false);
    ui.elements.prompt.value = "  Group my research  ";
    await ui.submit();
    assert.deepEqual(ui.messages[1], { method: "agent.submit", windowId: 42, prompt: "Group my research", requestId: "uuid-1" });
    assert.match(ui.elements.status.textContent, /^Created 2 groups: Dev \(3\), AI \(2\)\. Model: test-model\.$/);
    await ui.submit();
    assert.equal(ui.messages[2].requestId, "uuid-2");
    assert.equal(ui.windowReads(), 1);
  });
}

test("blocks duplicates while awaiting response and while restored pending; refresh is read-only", async () => {
  let resolveSubmit;
  let status = {};
  const ui = await popup((message) => message.method === "agent.status" ? status : new Promise((resolve) => { resolveSubmit = resolve; }));
  const pending = ui.submit();
  await ui.submit();
  await ui.refresh();
  assert.equal(ui.messages.length, 2);
  assert.equal(ui.elements.submit.disabled, true);
  resolveSubmit({ pending: true });
  await pending;
  await ui.submit();
  assert.equal(ui.messages.length, 2);
  status = accepted;
  await ui.refresh();
  assert.equal(ui.messages[2].method, "agent.status");
  assert.equal(ui.elements.submit.disabled, false);
});

for (const stage of ["capturing", "planning", "executing"]) {
  test(`reopened popup shows ${stage} and blocks a second job until completion`, async () => {
    let response = { result: { jobId: "job-1", status: stage } };
    const ui = await popup(() => response);
    assert.match(ui.elements.status.textContent, new RegExp(`Organization ${stage}`));
    assert.equal(ui.elements.submit.disabled, true);
    await ui.submit();
    assert.equal(ui.messages.length, 1);
    response = accepted;
    await ui.refresh();
    assert.equal(ui.elements.submit.disabled, false);
    assert.match(ui.elements.status.textContent, /^Created 2 groups/);
  });
}

for (const stage of ["stopped", "failed"]) {
  test(`${stage} shows counts, leftovers and service detail as text`, async () => {
    const ui = await popup(() => ({ result: { ...accepted.result, status: stage,
      error: { code: "changed", detail: "<script>window changed</script>" }, tabsLeftUngrouped: null } }));
    assert.match(ui.elements.status.textContent, new RegExp(`Organization ${stage}`));
    assert.match(ui.elements.status.textContent, /left ungrouped: unknown.*<script>window changed<\/script>/);
    assert.equal(ui.elements.submit.disabled, false);
  });
}

test("a completed job that changed nothing says so instead of reporting completion", async () => {
  const summary = "Nothing changed. There were no loose tabs to sort: every tab is pinned or already in a group.";
  const ui = await popup(() => ({ result: { ...accepted.result, summary, groupsCreated: 0, tabsAssigned: 0, tabsLeftUngrouped: 0 } }));
  assert.equal(ui.elements.status.textContent, `${summary} Model: test-model.`);
});

test("a completed job without a summary falls back to counts", async () => {
  const { summary, ...result } = accepted.result;
  const ui = await popup(() => ({ result }));
  assert.match(ui.elements.status.textContent, /^Organization completed\..*Groups created: 2.*Tabs assigned: 5.*left ungrouped: 1/);
});

test("unknown job shows lost-status detail and saved warning, blocks submission", async () => {
  const ui = await popup(() => ({ blocked: true, result: { jobId: "job-1", status: "planning", warning: "fallback" },
    error: { code: "unknown_job", detail: "Service restarted or status expired; no replay" } }));
  assert.match(ui.elements.status.textContent, /unknown_job.*Service restarted or status expired/);
  assert.equal(ui.elements.warning.textContent, "Warning: fallback");
  await ui.submit();
  assert.equal(ui.messages.length, 1);
  assert.equal(ui.elements.submit.disabled, true);
});

test("fallback warning is text only and persists across refresh failures until a new submission", async () => {
  const warning = "<img src=x onerror=alert(1)> fallback model selected";
  let response = { result: { ...accepted.result, warning } };
  const ui = await popup(() => response);
  assert.equal(ui.elements.warning.textContent, `Warning: ${warning}`);
  assert.equal(ui.elements.warning.hidden, false);
  assert.equal(ui.elements.warning.innerHTML, undefined);
  response = { blocked: true, error: { code: "unavailable", detail: "Service unavailable" } };
  await ui.refresh();
  assert.equal(ui.elements.warning.textContent, `Warning: ${warning}`);
  response = undefined;
  await ui.refresh();
  assert.equal(ui.elements.warning.hidden, false);
  response = accepted;
  await ui.refresh();
  assert.equal(ui.elements.warning.textContent, `Warning: ${warning}`);
  await ui.submit();
  assert.equal(ui.elements.warning.hidden, true);
  assert.equal(ui.elements.warning.textContent, "");
});

test("prior-version records are explained without session links", async () => {
  const ui = await popup(() => ({ blocked: false, error: { code: "prior_version", detail: "Pi session from a prior version, not a current organization job." } }));
  assert.match(ui.elements.status.textContent, /prior version.*not a current organization job/);
  assert.equal(ui.elements.submit.disabled, false);
});

test("error envelopes display text without markup and empty preferences cannot submit", async () => {
  const ui = await popup(() => ({ blocked: false, error: { code: "unavailable", detail: "<script>bad()</script>" } }));
  assert.match(ui.elements.status.textContent, /unavailable.*<script>bad\(\)<\/script>/);
  ui.elements.prompt.value = " \n ";
  ui.elements.prompt.listeners.input();
  assert.equal(ui.elements.submit.disabled, true);
  await ui.submit();
  assert.equal(ui.messages.length, 1);
});

test("unknown submission outcome blocks retries until explicit status recovery", async () => {
  let status = {};
  const ui = await popup((message) => {
    if (message.method === "agent.status") return status;
    throw new Error("Message port closed");
  });
  await ui.submit();
  assert.match(ui.elements.status.textContent, /unknown.*No automatic retry/);
  assert.equal(ui.elements.submit.disabled, true);
  await ui.submit();
  assert.equal(ui.messages.length, 2);
  status = accepted;
  await ui.refresh();
  assert.equal(ui.elements.submit.disabled, false);
});

for (const response of [undefined, { unexpected: true }, { result: {} },
  { result: { sessionId: "old", sessionUrl: "javascript:alert(1)" } },
  { result: { ...accepted.result, warning: {} } }, { result: { ...accepted.result, groupsCreated: -1 } },
  { result: { ...accepted.result, status: "unknown" } }]) {
  test(`malformed status fails closed: ${JSON.stringify(response)}`, async () => {
    const ui = await popup(() => response);
    assert.equal(ui.elements.submit.disabled, true);
    assert.match(ui.elements.status.textContent, /unknown/);
  });
}

test("window capture failure never sends a message", async () => {
  const ui = await popup(undefined, "browser", async () => { throw new Error("Window closed"); });
  assert.equal(ui.messages.length, 0);
  assert.match(ui.elements.status.textContent, /Cannot identify this window/);
  assert.equal(ui.elements.submit.disabled, true);
});

test("empty saved status is idle", async () => {
  const ui = await popup(() => ({}));
  assert.equal(ui.elements.submit.disabled, false);
});

test("uncertain recovery requires confirmation and never submits a replacement job", async () => {
  let approved = false;
  const p = await popup(message => message.method === "agent.clear" ? {} : {
    blocked: true, error: { code: "outcome_unknown", detail: "Inspect the window" },
  }, "browser", async () => ({ id: 42 }), () => approved);
  assert.equal(p.elements.clearStatus.hidden, false);
  assert.equal(p.elements.submit.disabled, true);
  await p.elements.clearStatus.listeners.click();
  assert.equal(p.messages.length, 1, "cancelled confirmation changes nothing");
  approved = true;
  await p.elements.clearStatus.listeners.click();
  assert.deepEqual(p.messages.at(-1), { method: "agent.clear", windowId: 42, confirmed: true });
  assert.equal(p.messages.some(message => message.method === "agent.submit"), false);
  assert.equal(p.elements.clearStatus.hidden, true);
  assert.equal(p.elements.submit.disabled, false);
});

test("known handles require refresh rather than forgetting an unreachable active job", async () => {
  for (const response of [{ result: { jobId: "job-1", status: "planning" } }, {
    result: { jobId: "job-1", status: "planning" }, blocked: true, error: { code: "outcome_unknown" },
  }]) {
    const p = await popup(() => response);
    assert.equal(p.elements.clearStatus.hidden, true);
  }
  const p = await popup(() => ({ result: { jobId: "job-1", status: "planning" }, blocked: true, error: { code: "unknown_job" } }));
  assert.equal(p.elements.clearStatus.hidden, false);
});
