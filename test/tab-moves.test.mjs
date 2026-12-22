// Manual tab-move capture: extension/tab-moves.js through the real worker
// module, against a stateful mock browser that fires tab events.
import assert from "node:assert/strict";
import test from "node:test";

import { MAX_TAB_MOVES_STORED, validateMethodResult } from "../extension/protocol.js";

const LIST = "browser.list_tab_moves";
const SETTLE_MS = 2000;

function event() {
  const listeners = [];
  return { addListener: (fn) => listeners.push(fn), fire: (...args) => listeners.forEach((fn) => fn(...args)) };
}

function storageArea(data = {}) {
  return {
    data,
    get: async (keys) => structuredClone(Object.fromEntries([keys].flat().filter((key) => key in data).map((key) => [key, data[key]]))),
    set: async (patch) => void Object.assign(data, structuredClone(patch)),
  };
}

// Window 1 holds tab 1 in Reading (10), tab 2 in Dev (20) and tab 3 in no
// group; window 2 holds tab 4.
function mockBrowser({ tabGroups = true } = {}) {
  const tabs = new Map();
  const addTab = (id, props) => tabs.set(id, { id, windowId: 1, groupId: -1, pinned: false, incognito: false, title: `Tab ${id}`, url: `https://example.com/${id}`, ...props });
  addTab(1, { groupId: 10 });
  addTab(2, { groupId: 20 });
  addTab(3);
  addTab(4, { windowId: 2 });
  const groups = new Map([
    [10, { id: 10, windowId: 1, title: "Reading", color: "green", collapsed: false }],
    [20, { id: 20, windowId: 1, title: "Dev", color: "blue", collapsed: false }],
  ]);
  const events = { created: event(), updated: event(), attached: event(), groupUpdated: event() };
  const setGroup = (id, groupId) => {
    tabs.get(id).groupId = groupId;
    events.updated.fire(id, { groupId }, tabs.get(id));
  };
  const api = {
    windows: { getAll: async () => [], get: async (id) => ({ id }) },
    scripting: {},
    runtime: { onMessage: { addListener: () => {} } },
    storage: { local: storageArea(), session: storageArea() },
    tabs: {
      onCreated: events.created,
      onUpdated: events.updated,
      onAttached: events.attached,
      query: async () => [...tabs.values()].map((tab) => ({ ...tab })),
      get: async (id) => ({ ...tabs.get(id) }),
      group: async ({ tabIds, groupId = 99 }) => {
        if (!groups.has(groupId)) groups.set(groupId, { id: groupId, windowId: 1, title: "", color: "grey", collapsed: false });
        for (const id of tabIds) setGroup(id, groupId);
        return groupId;
      },
      ungroup: async (tabIds) => tabIds.forEach((id) => setGroup(id, -1)),
    },
  };
  if (tabGroups) {
    api.tabGroups = {
      onUpdated: events.groupUpdated,
      query: async () => [...groups.values()].map((group) => ({ ...group })),
      get: async (id) => ({ ...groups.get(id) }),
      update: async (id, props) => {
        Object.assign(groups.get(id), props);
        events.groupUpdated.fire(groups.get(id));
      },
    };
  }
  const setWindow = (id, windowId) => {
    tabs.get(id).windowId = windowId;
    events.attached.fire(id, { newWindowId: windowId, newPosition: 0 });
  };
  return { api, tabs, groups, events, addTab, setGroup, setWindow };
}

let caseId = 0;
async function loadWorker(t, browser) {
  globalThis.chrome = browser.api;
  caseId += 1;
  const worker = await import(`../extension/service-worker.js?moves=${caseId}`);
  const settle = async () => {
    t.mock.timers.tick(SETTLE_MS);
    await worker.listTabMoves(); // waits for the comparison the timer started
  };
  await settle(); // learns the starting placements
  return { worker, settle, moves: async () => (await worker.listTabMoves({ maxResults: 500 })).moves };
}

function moveTest(name, fn, options) {
  test(name, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const browser = mockBrowser(options);
    await fn({ t, browser, ...(await loadWorker(t, browser)) });
  });
}

moveTest("a tab moved between groups is recorded once, with where it was and went", async ({ browser, worker, settle, moves }) => {
  assert.deepEqual(await moves(), [], "starting placements are not moves");
  browser.setGroup(1, 20);
  await settle();
  const [move, ...rest] = await moves();
  assert.deepEqual(rest, []);
  const { movedAt, browserSessionId, ...detail } = move;
  assert.equal(typeof movedAt, "number");
  assert.equal(browserSessionId, (await worker.listWindows()).browserSessionId);
  assert.deepEqual(detail, {
    tabId: 1,
    url: "https://example.com/1",
    title: "Tab 1",
    from: { windowId: 1, groupId: 10, groupTitle: "Reading", groupColor: "green" },
    to: { windowId: 1, groupId: 20, groupTitle: "Dev", groupColor: "blue" },
  });
  await settle();
  assert.equal((await moves()).length, 1);
});

moveTest("a drag's intermediate stops are not recorded, nor is a tab put back where it was", async ({ t, browser, settle, moves }) => {
  browser.setGroup(1, -1);
  t.mock.timers.tick(SETTLE_MS - 1);
  browser.setWindow(1, 7);
  t.mock.timers.tick(SETTLE_MS - 1);
  browser.setWindow(1, 2);
  browser.setGroup(2, -1);
  browser.setGroup(2, 20);
  await settle();
  const recorded = await moves();
  assert.equal(recorded.length, 1);
  assert.deepEqual(recorded[0].from, { windowId: 1, groupId: 10, groupTitle: "Reading", groupColor: "green" });
  assert.deepEqual(recorded[0].to, { windowId: 2, groupId: -1, groupTitle: null, groupColor: null });
});

moveTest("new and private tabs are not moves", async ({ browser, settle, moves }) => {
  browser.addTab(5, { groupId: 20 });
  browser.addTab(6, { incognito: true });
  browser.events.created.fire(browser.tabs.get(5));
  await settle();
  browser.setWindow(6, 2);
  await settle();
  assert.deepEqual(await moves(), []);
  assert.equal(JSON.stringify(browser.api.storage.session.data).includes('"6"'), false);
});

moveTest("the extension's own changes are not recorded, and later manual ones are", async ({ browser, worker, settle, moves }) => {
  const { browserSessionId } = await worker.listWindows();
  const run = (method, params) => worker.routeServiceMessage({ method, browserSessionId, ...params });
  assert.equal((await run("browser.create_tab_group", { tabIds: [3], title: "AI", color: "purple" })).status, "ok");
  assert.equal((await run("browser.move_tabs", { tabIds: [1], groupId: 20 })).status, "ok");
  assert.equal((await run("browser.move_tabs", { tabIds: [2], groupId: null })).status, "ok");
  await settle();
  assert.deepEqual(await moves(), []);

  browser.setGroup(3, 20);
  await settle();
  const recorded = await moves();
  assert.deepEqual(recorded.map((move) => [move.tabId, move.from.groupTitle, move.to.groupTitle]), [[3, "AI", "Dev"]]);
});

moveTest("overlapping changes by the extension are not recorded", async ({ browser, worker, settle, moves }) => {
  const { browserSessionId } = await worker.listWindows();
  const { query } = browser.api.tabs;
  browser.api.tabs.query = async (...args) => {
    await new Promise((resolve) => setImmediate(resolve)); // long enough for a second change to overtake
    return query(...args);
  };
  await Promise.all([1, 3].map((id) => worker.routeServiceMessage({ method: "browser.move_tabs", browserSessionId, tabIds: [id], groupId: 20 })));
  await settle();
  assert.deepEqual(await moves(), []);
});

moveTest("a manual move still settling when the extension changes the same tab is kept", async ({ browser, worker, settle, moves }) => {
  const { browserSessionId } = await worker.listWindows();
  browser.setGroup(1, -1);
  await worker.routeServiceMessage({ method: "browser.move_tabs", browserSessionId, tabIds: [1], groupId: 20 });
  await settle();
  assert.deepEqual((await moves()).map((move) => [move.from.groupId, move.to.groupId]), [[10, -1]]);
});

moveTest("a group named after the tab was put in it still names the move", async ({ browser, settle, moves }) => {
  await browser.api.tabs.group({ tabIds: [3] });
  await settle();
  assert.equal((await moves())[0].to.groupTitle, "");
  await browser.api.tabGroups.update(99, { title: "Crafts" });
  await settle();
  assert.equal((await moves())[0].to.groupTitle, "Crafts");
  await browser.api.tabGroups.update(99, { title: "Sewing" });
  await settle();
  assert.equal((await moves())[0].to.groupTitle, "Crafts", "a later rename does not rewrite history");
});

moveTest("a move that restarts the worker is recorded against the stored placements", async ({ t, browser, moves }) => {
  assert.deepEqual(await moves(), []);
  browser.tabs.get(1).groupId = 20;
  const restarted = await loadWorker(t, browser);
  assert.equal((await restarted.moves()).length, 1);
});

moveTest("a browser restart keeps recorded moves and starts from fresh placements", async ({ t, browser, settle }) => {
  browser.setGroup(1, 20);
  await settle();
  browser.api.storage.session = storageArea();
  browser.tabs.get(2).windowId = 9; // IDs mean nothing across a restart
  const restarted = await loadWorker(t, browser);
  assert.deepEqual((await restarted.moves()).map((move) => move.tabId), [1]);
});

moveTest("the log is bounded and paged newest first", async ({ browser, worker, settle }) => {
  const place = { windowId: 1, groupId: -1, groupTitle: null, groupColor: null };
  browser.api.storage.local.data.tabMoves = Array.from({ length: MAX_TAB_MOVES_STORED }, (_, i) => ({
    movedAt: i, browserSessionId: "old", tabId: i, url: null, title: null, from: place, to: { ...place, windowId: 2 },
  }));
  browser.setWindow(4, 1);
  await settle();
  const first = await worker.listTabMoves({ maxResults: 2 });
  assert.equal(validateMethodResult(LIST, first).valid, true);
  assert.equal(first.totalCount, MAX_TAB_MOVES_STORED);
  assert.deepEqual([first.moves[0].tabId, first.moves[1].tabId, first.nextCursor], [4, MAX_TAB_MOVES_STORED - 1, 2]);
  const last = await worker.listTabMoves({ maxResults: 500, cursor: MAX_TAB_MOVES_STORED - 1 });
  assert.deepEqual([last.moves[0].movedAt, last.truncated, last.nextCursor], [1, false, null], "the oldest move was dropped");
  for (const bad of [{ maxResults: 0 }, { maxResults: 501 }, { maxResults: NaN }, { cursor: -1 }, { cursor: NaN }]) {
    assert.equal((await worker.listTabMoves(bad)).code, "invalid_params", JSON.stringify(bad));
  }
});

moveTest("window moves are recorded in a browser without tab groups", async ({ browser, settle, moves }) => {
  browser.setWindow(3, 2);
  await settle();
  assert.deepEqual((await moves()).map((move) => [move.from.windowId, move.to.windowId, move.to.groupTitle]), [[1, 2, null]]);
}, { tabGroups: false });

moveTest("a tracking failure is logged and never affects a change", async ({ t, browser, worker }) => {
  const warn = t.mock.method(console, "warn", () => {});
  const { browserSessionId } = await worker.listWindows();
  browser.api.storage.session.get = async () => { throw new Error("storage unavailable"); };
  const result = await worker.routeServiceMessage({ method: "browser.move_tabs", browserSessionId, tabIds: [1], groupId: 20 });
  assert.equal(result.status, "ok");
  assert.match(warn.mock.calls[0].arguments[0], /storage unavailable/);
});

test("validateMethodResult checks each recorded move", () => {
  const place = { windowId: 1, groupId: -1, groupTitle: null, groupColor: null };
  const move = { movedAt: 1, browserSessionId: "s", tabId: 1, url: "u", title: "t", from: place, to: { ...place, windowId: 2 } };
  const result = (moves, extra = {}) => ({
    schemaVersion: 1, browserSessionId: "s", sourceOperation: LIST, capturedAt: 1, status: "ok",
    moves, returnedCount: moves.length, totalCount: moves.length, truncated: false, nextCursor: null, ...extra,
  });
  assert.equal(validateMethodResult(LIST, result([move])).valid, true);
  for (const bad of [{ ...move, movedAt: "1" }, { ...move, to: null }, { ...move, from: { ...place, groupId: -2 } }, null]) {
    assert.equal(validateMethodResult(LIST, result([bad])).valid, false);
  }
  assert.equal(validateMethodResult(LIST, result([move], { returnedCount: 0 })).valid, false);
});
