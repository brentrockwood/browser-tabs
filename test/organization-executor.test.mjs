import assert from "node:assert/strict";
import test from "node:test";
import { executeOrganization } from "../service/organization-executor.mjs";

function fixture() {
  const snapshot = {
    browserSessionId: "session", windowId: 7,
    tabs: Array.from({ length: 7 }, (_, i) => ({
      tabId: i + 1, windowId: 7, title: `Tab ${i + 1}`, url: `https://example.com/${i + 1}`,
      pinned: i === 5, groupId: i === 6 ? 20 : -1,
      index: i, active: false, audible: false, discarded: false, status: "complete",
    })),
    groups: [{ groupId: 20, windowId: 7, title: "Existing", color: "blue", collapsed: false }],
  };
  const plan = {
    newGroups: [{ title: "First", color: "red", tabIds: [1, 2] }, { title: "Second", color: "green", tabIds: [3] }],
    existingGroups: [{ groupId: 20, tabIds: [4] }],
    leaveUngrouped: [{ tabId: 5, reason: "Unrelated" }],
  };
  const state = structuredClone(snapshot);
  const writes = [];
  let reads = 0;
  const io = {
    async readSnapshot() { reads++; return structuredClone(state); },
    async call(method, params) {
      writes.push({ method, params: structuredClone(params) });
      assert.equal(params.browserSessionId, snapshot.browserSessionId);
      let group;
      if (method === "browser.create_tab_group") {
        group = { groupId: 20 + writes.length, windowId: 7, title: params.title, color: params.color, collapsed: false };
        state.groups.push(group);
      } else {
        assert.equal(method, "browser.move_tabs");
        group = state.groups.find((g) => g.groupId === params.groupId);
      }
      const tabs = state.tabs.filter((t) => params.tabIds.includes(t.tabId));
      for (const tab of tabs) tab.groupId = group.groupId;
      return structuredClone({ status: "ok", changed: true, group, tabs });
    },
  };
  return { snapshot, plan, state, writes, io, reads: () => reads };
}

test("creates several groups, adds to existing group, preserves protected tabs and discloses leftovers", async () => {
  const f = fixture();
  const before = structuredClone(f.snapshot);
  const result = await executeOrganization(f.snapshot, f.plan, f.io);
  assert.equal(result.status, "completed");
  assert.equal(result.groupsCreated, 2);
  assert.equal(result.tabsAssigned, 4);
  assert.equal(result.tabsLeftUngrouped, 1);
  assert.match(result.summary, /1 eligible tabs left ungrouped/);
  assert.equal(result.operations.length, 3);
  assert.equal(f.reads(), 4);
  assert.deepEqual(f.writes.map((w) => w.method), ["browser.create_tab_group", "browser.create_tab_group", "browser.move_tabs"]);
  assert.deepEqual(f.writes.map((w) => w.params.tabIds), [[1, 2], [3], [4]]);
  assert.deepEqual(f.state.tabs.slice(4), before.tabs.slice(4));
  assert.deepEqual(f.state.groups[0], before.groups[0]);
  assert.deepEqual(f.snapshot, before);
  const again = fixture();
  assert.equal((await executeOrganization(again.snapshot, again.plan, again.io)).summary, result.summary);
});

test("invalid and duplicated plans cause zero writes and zero reads", async () => {
  for (const modify of [
    (p) => p.existingGroups.push({ groupId: 20, tabIds: [1] }),
    (p) => p.newGroups[0].tabIds.push(6),
    (p) => p.newGroups[0].tabIds.push(7),
    (p) => p.newGroups[0].tabIds.push(999),
    (p) => { p.extra = true; },
  ]) {
    const f = fixture(); modify(f.plan);
    const result = await executeOrganization(f.snapshot, f.plan, f.io);
    assert.equal(result.status, "stopped");
    assert.match(result.error, /Invalid plan/);
    assert.equal(f.writes.length, 0);
    assert.equal(f.reads(), 0);
  }
});

const drifts = [
  (s) => { s.browserSessionId = "other"; },
  (s) => { s.windowId = 8; },
  (s) => { s.tabs[0].tabId = 99; },
  (s) => { s.tabs[0].windowId = 8; },
  (s) => { s.tabs[0].title = "Changed"; },
  (s) => { s.tabs[0].url = "https://changed.test"; },
  (s) => { s.tabs[5].pinned = false; },
  (s) => { s.tabs[6].groupId = -1; },
  (s) => { s.groups[0].title = "Changed"; },
  (s) => { s.groups[0].color = "red"; },
  (s) => { s.groups[0].windowId = 8; },
  (s) => { s.groups[0].groupId = 99; },
  (s) => { s.tabs.pop(); },
  (s) => { s.tabs.push({ ...s.tabs[0], tabId: 99 }); },
  (s) => { s.groups.push({ ...s.groups[0], groupId: 99 }); },
];

test("all relevant drift before first or later operation stops without further writes", async () => {
  for (const drift of drifts) {
    for (const afterFirst of [false, true]) {
      const f = fixture();
      const read = f.io.readSnapshot;
      f.io.readSnapshot = async () => {
        if (!afterFirst || f.writes.length === 1) drift(f.state);
        return read();
      };
      const result = await executeOrganization(f.snapshot, f.plan, f.io);
      assert.equal(result.status, "stopped");
      assert.match(result.error, /Snapshot mismatch/);
      assert.equal(f.writes.length, afterFirst ? 1 : 0);
    }
  }
});

test("ignores focus, status, ordering, index, and collapsed state", async () => {
  const f = fixture(); const read = f.io.readSnapshot;
  f.io.readSnapshot = async () => {
    f.state.tabs.reverse(); f.state.groups.reverse();
    for (const tab of f.state.tabs) { tab.active = !tab.active; tab.index += 10; tab.status = "loading"; }
    for (const group of f.state.groups) group.collapsed = !group.collapsed;
    return read();
  };
  assert.equal((await executeOrganization(f.snapshot, f.plan, f.io)).status, "completed");
});

test("definite, partial, unknown, and thrown failures have one bounded readback and no retry", async () => {
  for (const kind of ["definite", "partial", "unknown", "throw"]) {
    for (const readFails of [false, true]) {
      const f = fixture(); const call = f.io.call; const read = f.io.readSnapshot;
      let attempts = 0; let readbacks = 0;
      f.io.call = async (...args) => {
        attempts++;
        if (kind === "partial") await call(...args);
        if (kind === "throw") throw new Error("Disconnected");
        return { status: kind === "partial" ? "incomplete" : "error", changed: kind === "definite" ? false : kind === "partial" ? true : null };
      };
      f.io.readSnapshot = async () => {
        if (attempts) { readbacks++; if (readFails) throw new Error("Unavailable"); }
        return read();
      };
      const result = await executeOrganization(f.snapshot, f.plan, f.io);
      assert.equal(result.status, "stopped");
      assert.equal(attempts, 1);
      assert.equal(readbacks, 1);
      assert.equal(result.operations.length, 1);
      assert.equal(result.groupsCreated, 0, "counts only acknowledged operations");
      assert.equal(result.tabsAssigned, 0);
      assert.equal(result.tabsLeftUngrouped, readFails ? null : kind === "partial" ? 3 : 5);
      assert.match(result.error, kind === "definite" ? /no change/ : kind === "partial" ? /partial change/ : /unknown/);
      if (readFails) assert.match(result.summary, /Readback unavailable/);
    }
  }
});

test("failure after success retains acknowledged progress without rollback", async () => {
  const f = fixture(); const call = f.io.call;
  let attempts = 0;
  f.io.call = async (...args) => ++attempts === 1 ? call(...args) : { status: "error", changed: false };
  const result = await executeOrganization(f.snapshot, f.plan, f.io);
  assert.equal(result.status, "stopped");
  assert.equal(result.groupsCreated, 1);
  assert.equal(result.tabsAssigned, 2);
  assert.equal(attempts, 2);
  assert.equal(result.operations.length, 2);
  assert.equal(f.state.tabs[0].groupId, 21);
});

test("final snapshot detects missing assignments or altered protected state", async () => {
  for (const drift of [
    (s) => { s.tabs[3].groupId = -1; },
    (s) => { s.tabs[5].pinned = false; },
    (s) => { s.tabs[6].groupId = 21; },
    (s) => { s.groups[1].title = "Wrong"; },
  ]) {
    const f = fixture(); const read = f.io.readSnapshot;
    f.io.readSnapshot = async () => { if (f.writes.length === 3) drift(f.state); return read(); };
    const result = await executeOrganization(f.snapshot, f.plan, f.io);
    assert.equal(result.status, "stopped");
    assert.match(result.error, /Snapshot mismatch/);
    assert.equal(f.writes.length, 3);
  }
});

test("mismatched mutation observation stops and reads back without retry", async () => {
  const f = fixture(); const call = f.io.call;
  f.io.call = async (...args) => { const result = await call(...args); result.group.title = "Wrong"; return result; };
  const result = await executeOrganization(f.snapshot, f.plan, f.io);
  assert.equal(result.status, "stopped");
  assert.match(result.error, /observation did not match/);
  assert.equal(f.writes.length, 1);
  assert.equal(f.reads(), 2);
});

test("read failure stops before the next mutation, including the final verification", async () => {
  for (const failAt of [0, 1, 3]) {
    const f = fixture(); const read = f.io.readSnapshot;
    f.io.readSnapshot = async () => { if (f.writes.length === failAt) throw new Error("Offline"); return read(); };
    const result = await executeOrganization(f.snapshot, f.plan, f.io);
    assert.equal(result.status, "stopped");
    assert.equal(result.tabsLeftUngrouped, null);
    assert.equal(f.writes.length, failAt);
    assert.match(result.error, /Snapshot unavailable/);
  }
});

test("all-leftover plan verifies state without writes", async () => {
  const f = fixture();
  f.plan = { newGroups: [], existingGroups: [], leaveUngrouped: [1, 2, 3, 4, 5].map((tabId) => ({ tabId, reason: "Later" })) };
  const result = await executeOrganization(f.snapshot, f.plan, f.io);
  assert.equal(result.status, "completed");
  assert.equal(result.tabsLeftUngrouped, 5);
  assert.equal(f.writes.length, 0);
  assert.equal(f.reads(), 1);
});

test("caller mutation of the original plan during a read cannot alter validated work", async () => {
  const f = fixture(); const read = f.io.readSnapshot;
  f.io.readSnapshot = async () => { f.plan.newGroups[0].tabIds = [6]; return read(); };
  const result = await executeOrganization(f.snapshot, f.plan, f.io);
  assert.equal(result.status, "completed");
  assert.deepEqual(f.writes[0].params.tabIds, [1, 2]);
});
