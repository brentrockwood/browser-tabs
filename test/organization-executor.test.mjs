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
      state.groups = state.groups.filter((g) => state.tabs.some((t) => t.groupId === g.groupId)); // Chrome removes emptied groups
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
  assert.equal(result.summary, "Created 2 groups: First (2), Second (1). Added loose tabs to existing groups: Existing (1). 1 loose tab left ungrouped.");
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

// Groups 20 and 21 share a name; 21 holds `extra` tabs.
function duplicateGroups(extra = 2) {
  const f = fixture();
  const group = { groupId: 21, windowId: 7, title: " existing ", color: "red", collapsed: true };
  const tabs = Array.from({ length: extra }, (_, i) => ({ ...f.snapshot.tabs[6], tabId: 100 + i, groupId: 21 }));
  for (const target of [f.snapshot, f.state]) {
    target.groups.push(structuredClone(group));
    target.tabs.push(...structuredClone(tabs));
  }
  return f;
}
const nothingToAssign = { newGroups: [], existingGroups: [], leaveUngrouped: [1, 2, 3, 4, 5].map((tabId) => ({ tabId, reason: "Later" })) };

test("merges same-name groups after sorting loose tabs and reports where they went", async () => {
  const f = duplicateGroups();
  f.plan = { ...nothingToAssign, existingGroups: [{ groupId: 21, tabIds: [1] }], leaveUngrouped: nothingToAssign.leaveUngrouped.slice(1) };
  const result = await executeOrganization(f.snapshot, f.plan, { ...f.io, merges: [{ groupId: 21, fromGroupIds: [20] }], leftoverNote: "4 fit no category" });
  assert.equal(result.status, "completed");
  assert.deepEqual(f.writes.map((w) => [w.params.groupId, w.params.tabIds]), [[21, [1]], [21, [7]]]);
  assert.equal(result.groupsMerged, 1);
  assert.equal(result.tabsAssigned, 1, "tabs moved by a merge are not counted as loose tabs");
  assert.deepEqual(f.state.groups.map((g) => g.groupId), [21]);
  assert.equal(result.summary, "Added loose tabs to existing groups: existing (1). Merged same-name groups, tabs moved: existing (1). 4 loose tabs left ungrouped: 4 fit no category.");
});

test("a merge above the per-operation tab limit is split and counted once", async () => {
  const f = duplicateGroups(150);
  f.plan = nothingToAssign;
  for (const target of [f.snapshot, f.state]) {
    target.tabs.push(...Array.from({ length: 160 }, (_, i) => ({ ...f.snapshot.tabs[6], tabId: 500 + i, groupId: 20 })));
  }
  const result = await executeOrganization(f.snapshot, f.plan, { ...f.io, merges: [{ groupId: 20, fromGroupIds: [21] }] });
  assert.equal(result.status, "completed");
  assert.deepEqual(f.writes.map((w) => w.params.tabIds.length), [100, 50]);
  assert.equal(result.groupsMerged, 1);
});

test("merges of differently named, unknown or repeated groups cause zero writes", async () => {
  for (const merges of [
    [{ groupId: 20, fromGroupIds: [22] }], [{ groupId: 20, fromGroupIds: [99] }], [{ groupId: 20, fromGroupIds: [20] }],
    [{ groupId: 21, fromGroupIds: [20] }, { groupId: 21, fromGroupIds: [20] }],
  ]) {
    const f = duplicateGroups();
    f.plan = nothingToAssign;
    for (const target of [f.snapshot, f.state]) {
      target.groups.push({ groupId: 22, windowId: 7, title: "Different", color: "red" });
      target.tabs.push({ ...f.snapshot.tabs[6], tabId: 300, groupId: 22 });
    }
    const result = await executeOrganization(f.snapshot, f.plan, { ...f.io, merges });
    assert.equal(result.status, "stopped");
    assert.match(result.error, /same-name groups/);
    assert.equal(f.writes.length, 0);
  }
});

test("a run that changes nothing says so and why", async () => {
  const f = fixture();
  f.plan = nothingToAssign;
  assert.equal((await executeOrganization(f.snapshot, f.plan, { ...f.io, leftoverNote: "5 fit no category" })).summary,
    "Nothing changed. 5 loose tabs left ungrouped: 5 fit no category.");
  const g = fixture();
  for (const target of [g.snapshot, g.state]) target.tabs = target.tabs.slice(5);
  g.plan = { newGroups: [], existingGroups: [], leaveUngrouped: [] };
  assert.equal((await executeOrganization(g.snapshot, g.plan, g.io)).summary,
    "Nothing changed. There were no loose tabs to sort: every tab is pinned or already in a group.");
});

test("an unnamed destination group is labelled in the summary", async () => {
  const f = fixture();
  for (const target of [f.snapshot, f.state]) target.groups[0].title = null;
  const result = await executeOrganization(f.snapshot, f.plan, f.io);
  assert.equal(result.status, "completed");
  assert.match(result.summary, /existing groups: Unnamed group \(1\)\./);
});

test("a source group that survives its merge is not counted as merged", async () => {
  const f = duplicateGroups(); const read = f.io.readSnapshot;
  f.plan = nothingToAssign;
  f.io.readSnapshot = async () => {
    if (f.writes.length === 1) f.state.groups.push(structuredClone(f.snapshot.groups[0]));
    return read();
  };
  const result = await executeOrganization(f.snapshot, f.plan, { ...f.io, merges: [{ groupId: 21, fromGroupIds: [20] }] });
  assert.equal(result.status, "stopped");
  assert.equal(result.groupsMerged, 0);
});
