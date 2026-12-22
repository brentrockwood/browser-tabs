// Manual tab moves: capture (extension/tab-moves.js) through the real worker
// module, against a stateful mock browser that fires tab events; then the
// hand-over to the service and the file it writes.
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";

import { MAX_TAB_MOVES_HELD, MAX_TAB_MOVES_PER_MESSAGE, isValidTabMove } from "../extension/protocol.js";
import { createServiceClient } from "../extension/service-client.js";
import { createTabMoveTracker } from "../extension/tab-moves.js";
import { createService } from "../service/server.mjs";
import { createTabMoveLog } from "../service/tab-move-log.mjs";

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
    // Lets the comparison the timer started run to completion.
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  await settle(); // learns the starting placements
  return { worker, settle, moves: async () => browser.api.storage.local.data.tabMoves ?? [] };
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
  assert.equal(isValidTabMove(move), true);
  const { id, movedAt, browserSessionId, ...detail } = move;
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

const PLACE = { windowId: 1, groupId: -1, groupTitle: null, groupColor: null };
const makeMove = (id, extra = {}) => ({
  id, movedAt: "2026-01-01T00:00:00.000Z", browserSessionId: "s", tabId: 1, url: "https://example.com/", title: "t", from: PLACE, to: { ...PLACE, windowId: 2 }, ...extra,
});

moveTest("the oldest moves are dropped when too many are waiting", async ({ browser, settle, moves }) => {
  browser.api.storage.local.data.tabMoves = Array.from({ length: MAX_TAB_MOVES_HELD }, (_, i) => makeMove(`old-${i}`));
  browser.setWindow(4, 1);
  await settle();
  const held = await moves();
  assert.equal(held.length, MAX_TAB_MOVES_HELD);
  assert.deepEqual([held[0].id, held.at(-1).tabId], ["old-1", 4]);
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

test("a move is ready once its group is named, or a minute later, and is forgotten once saved", async () => {
  const unnamed = { ...PLACE, groupId: 5, groupTitle: "", groupColor: "grey" };
  const now = new Date().toISOString();
  const { api } = mockBrowser();
  api.storage.local.data.tabMoves = [makeMove("late", { to: unnamed }), makeMove("wait", { movedAt: now, to: unnamed }), makeMove("ready", { movedAt: now })];
  const tracker = createTabMoveTracker({ browserApi: api, getBrowserSessionId: async () => "s" });
  assert.deepEqual((await tracker.pending()).map((move) => move.id), ["late", "ready"]);
  await tracker.saved(["late", "ready"]);
  assert.deepEqual(api.storage.local.data.tabMoves.map((move) => move.id), ["wait"]);
});

test("isValidTabMove refuses malformed moves", () => {
  assert.equal(isValidTabMove(makeMove("a")), true);
  for (const bad of [null, makeMove(""), makeMove("a", { movedAt: "soon" }), makeMove("a", { to: null }), makeMove("a", { from: { ...PLACE, groupId: -2 } })]) {
    assert.equal(isValidTabMove(bad), false, JSON.stringify(bad));
  }
});

async function withLog(fn) {
  const dir = await mkdtemp(join(tmpdir(), "browser-tabs-moves-"));
  const path = join(dir, "data", "tab-moves.jsonl");
  const ids = async () => (await readFile(path, "utf8")).split("\n").slice(0, -1).map((line) => JSON.parse(line).id);
  try {
    await fn({ path, ids });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the move file is private, appended to, and never repeats a move, also after a restart", async () => {
  await withLog(async ({ path, ids }) => {
    const save = createTabMoveLog({ path });
    await Promise.all([save([makeMove("a"), makeMove("b")]), save([makeMove("b"), makeMove("c")])]);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await createTabMoveLog({ path })([makeMove("c"), makeMove("d")]);
    assert.deepEqual(await ids(), ["a", "b", "c", "d"]);
  });
});

test("a line cut short by a crash does not damage the next move", async () => {
  await withLog(async ({ path }) => {
    await createTabMoveLog({ path })([makeMove("a")]);
    await appendFile(path, '{"id":"b","mov');
    await createTabMoveLog({ path })([makeMove("b")]);
    const lines = (await readFile(path, "utf8")).split("\n");
    assert.deepEqual([lines.length, JSON.parse(lines[2]).id], [4, "b"]);
  });
});

// The real client and service over a real socket, with `held` standing in for
// the extension's storage.
async function handOver({ held, saveTabMoves }, fn) {
  const service = createService({ credentialToken: "t".repeat(64), saveTabMoves });
  const { port } = await service.listen();
  const client = createServiceClient({
    storage: { get: async () => ({ serviceToken: "t".repeat(64) }) },
    routeMessage: async () => ({}),
    WebSocketImpl: class extends WebSocket {
      constructor(url) {
        super(url, { origin: "chrome-extension://test" });
      }
    },
    serviceUrl: `ws://127.0.0.1:${port}/extension`,
    heartbeatIntervalMs: 20,
    tabMoves: {
      pending: async () => [...held],
      saved: async (ids) => void held.splice(0, held.length, ...held.filter((move) => !ids.includes(move.id))),
    },
  });
  const drained = async () => {
    for (let i = 0; held.length > 0; i += 1) {
      assert.ok(i < 200, "the moves were never handed over");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    client.start();
    await fn({ drained });
  } finally {
    client.stop();
    await service.close();
  }
}

test("held moves reach the file in order on connecting, across several messages, without malformed ones", async () => {
  await withLog(async ({ path, ids }) => {
    const held = Array.from({ length: MAX_TAB_MOVES_PER_MESSAGE + 5 }, (_, i) => makeMove(`m${i}`));
    const expected = held.map((move) => move.id).filter((id) => id !== "m3");
    held[3].to = null;
    await handOver({ held, saveTabMoves: createTabMoveLog({ path }) }, async ({ drained }) => {
      await drained();
      assert.deepEqual(await ids(), expected);
    });
  });
});

test("a move stays with the extension until the service has really saved it", async () => {
  const held = [makeMove("a")];
  let attempts = 0;
  const saveTabMoves = async () => {
    attempts += 1;
    assert.equal(held.length, 1);
    if (attempts < 3) throw new Error("disk full");
  };
  await handOver({ held, saveTabMoves }, async ({ drained }) => {
    await drained();
    assert.equal(attempts, 3);
  });
});
