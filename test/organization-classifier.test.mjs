import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCategoryPlanner, searchQuery, classifierSystemPrompt } from "../service/organization-classifier.mjs";
import { createCategoryConfig, loadCategoryConfig, NO_CATEGORY } from "../service/organization-categories.mjs";
import { createClassificationCache } from "../service/classification-cache.mjs";
import { organizationTimings } from "../service/organization-timing.mjs";

const tab = (tabId, title, url, extra = {}) => ({ tabId, windowId: 1, title, url, pinned: false, groupId: -1, ...extra });

function snapshotOf(tabs, groups = []) {
  return { browserSessionId: "browser-test", windowId: 1, tabs, groups };
}

// A fake model that answers from a title → label table and records every call.
function fakeModel(table, { fail = () => false, reply } = {}) {
  const calls = [];
  let opened = 0; let closed = 0;
  const openModel = async ({ systemPrompt }) => {
    opened++;
    assert.match(systemPrompt, /no tools/);
    return {
      model: "test/luna",
      usage: { input: 10, output: 2, totalTokens: 12 },
      complete: async (message) => {
        calls.push(message);
        if (reply) return reply(message);
        const input = JSON.parse(message);
        if (fail(input)) throw new Error("Model deadline exceeded");
        return JSON.stringify(Object.fromEntries(input.tabs.map((t) => [t.n, table[t.title] ?? NO_CATEGORY])));
      },
      close: async () => { closed++; },
    };
  };
  return { openModel, calls, counts: () => ({ opened, closed }) };
}

test("host rules settle known sites without any model call", async () => {
  const model = fakeModel({});
  const planner = createCategoryPlanner({ openModel: model.openModel });
  const snapshot = snapshotOf([
    tab(1, "Benchy", "https://www.printables.com/model/3161"),
    tab(2, "Gridfinity bins", "https://www.thingiverse.com/thing:1"),
    tab(3, "Inbox", "https://mail.google.com/mail/u/0/"),
    tab(4, "Proxmox", "https://pve.lab:8006/"),
    tab(5, "Filament dryer", "https://store.bambulab.com/products/dryer"),
    tab(6, "Bambu wiki", "https://wiki.bambulab.com/en/p1"),
  ]);
  const result = await planner({ snapshot, preferences: "ignored" });
  assert.equal(model.calls.length, 0);
  assert.equal(result.model, "none (rules and cache only)");
  assert.deepEqual(result.classification, { rules: 6, cache: 0, model: 0, unclassified: 0 });
  assert.deepEqual(result.plan.newGroups, [
    { title: "Lab", color: "grey", tabIds: [4] },
    { title: "Shopping", color: "yellow", tabIds: [5] },
    { title: "3D Models", color: "orange", tabIds: [1, 2] },
    { title: "CAD & Printing", color: "red", tabIds: [6] },
  ]);
  assert.deepEqual(result.plan.leaveUngrouped, [{ tabId: 3, reason: "Host rule: daily app, left ungrouped." }]);
});

test("the model only sees batch numbers, never tab IDs, and code builds the groups", async () => {
  const model = fakeModel({ "ESP32 deep sleep": "Electronics", "Transformer circuits": "AI", "Watercolour basics": "Crafts" });
  const planner = createCategoryPlanner({ openModel: model.openModel });
  const snapshot = snapshotOf([
    tab(987654321, "ESP32 deep sleep", "https://blog.example/esp32-sleep?utm=secret"),
    tab(987654322, "Transformer circuits", "https://research.example/circuits"),
    tab(987654323, "Watercolour basics", "https://art.example/wc"),
    tab(987654324, "Random page", "https://random.example/"),
    tab(987654325, "Pinned", "https://pinned.example/", { pinned: true }),
    tab(987654326, "Grouped", "https://grouped.example/", { groupId: 5 }),
  ], [{ groupId: 5, windowId: 1, title: "Other", color: "blue" }]);
  const result = await planner({ snapshot });
  assert.equal(model.calls.length, 1);
  const sent = model.calls[0];
  assert.ok(!/98765432/.test(sent), "tab IDs must not reach the model");
  assert.ok(!sent.includes("secret"), "query strings are stripped");
  assert.deepEqual(JSON.parse(sent).tabs.map((t) => t.n), [1, 2, 3, 4]);
  assert.deepEqual(result.plan, {
    newGroups: [
      { title: "AI", color: "purple", tabIds: [987654322] },
      { title: "Electronics", color: "pink", tabIds: [987654321] },
      { title: "Crafts", color: "cyan", tabIds: [987654323] },
    ],
    existingGroups: [],
    leaveUngrouped: [{ tabId: 987654324, reason: "No category fits." }],
  });
  assert.equal(result.model, "test/luna");
  assert.equal(result.attempts, 1);
  assert.deepEqual(result.usage, { input: 10, output: 2, totalTokens: 12 });
  assert.deepEqual(model.counts(), { opened: 1, closed: 1 });
});

test("labels outside the closed set leave the tab unclassified instead of failing", async () => {
  const model = fakeModel({}, { reply: () => "```json\n{\"1\":\"electronics\",\"2\":\"Gardening\",\"3\":7}\n```" });
  const planner = createCategoryPlanner({ openModel: model.openModel });
  const snapshot = snapshotOf([tab(1, "a", "https://a.example/"), tab(2, "b", "https://b.example/"), tab(3, "c", "https://c.example/"), tab(4, "d", "https://d.example/")]);
  const result = await planner({ snapshot });
  assert.deepEqual(result.plan.newGroups, [{ title: "Electronics", color: "pink", tabIds: [1] }]);
  assert.deepEqual(result.plan.leaveUngrouped.map((e) => e.tabId), [2, 3, 4]);
  assert.match(result.plan.leaveUngrouped[0].reason, /Not classified/);
  assert.equal(result.classification.unclassified, 3);
});

test("a non-JSON reply gets one correction, then the batch fails", async () => {
  let replies = ["sure, here you go", "{\"1\":\"Dev\"}"];
  let model = fakeModel({}, { reply: () => replies.shift() });
  let result = await createCategoryPlanner({ openModel: model.openModel })({ snapshot: snapshotOf([tab(1, "x", "https://x.example/")]) });
  assert.equal(result.attempts, 2);
  assert.match(model.calls[1], /not a JSON object/);
  replies = ["nope", "still nope"];
  model = fakeModel({}, { reply: () => replies.shift() });
  await assert.rejects(createCategoryPlanner({ openModel: model.openModel })({ snapshot: snapshotOf([tab(1, "x", "https://x.example/")]) }), /not JSON after one correction/);
  assert.deepEqual(model.counts(), { opened: 1, closed: 1 });
});

test("batches run in parallel and a failed batch only leaves its own tabs ungrouped", async () => {
  const tabs = Array.from({ length: 45 }, (_, i) => tab(i + 1, `topic ${i + 1}`, `https://site${i + 1}.example/`));
  const table = Object.fromEntries(tabs.map((t) => [t.title, "Reading"]));
  let inFlight = 0; let peak = 0;
  const base = fakeModel(table, { fail: (input) => input.tabs.length === 5 });
  const openModel = async (options) => {
    const session = await base.openModel(options);
    return { ...session, complete: async (message) => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      try { return await session.complete(message); } finally { inFlight--; }
    } };
  };
  const timings = organizationTimings();
  const result = await createCategoryPlanner({ openModel, batchSize: 20, concurrency: 3 })({ snapshot: snapshotOf(tabs), timings });
  assert.equal(base.calls.length, 3);
  assert.equal(peak, 3);
  assert.equal(result.plan.newGroups[0].tabIds.length, 40);
  assert.equal(result.plan.leaveUngrouped.length, 5);
  assert.match(result.warning, /1 of 3 classifier batches failed \(Model deadline exceeded\)/);
  assert.ok(timings.inferenceMs > 0);
});

test("every batch failing fails the job, as before", async () => {
  const model = fakeModel({}, { fail: () => true });
  await assert.rejects(createCategoryPlanner({ openModel: model.openModel })({ snapshot: snapshotOf([tab(1, "x", "https://x.example/")]) }), /deadline exceeded/);
});

test("cached labels skip the model, duplicates are classified once, and failures are not cached", async () => {
  const cache = createClassificationCache();
  const model = fakeModel({ "Klipper input shaping": "CAD & Printing" });
  const planner = createCategoryPlanner({ openModel: model.openModel, cache });
  const tabs = [tab(1, "Klipper input shaping", "https://blog.example/shaping"), tab(2, "Klipper input shaping", "https://blog.example/shaping")];
  const first = await planner({ snapshot: snapshotOf(tabs) });
  assert.equal(JSON.parse(model.calls[0]).tabs.length, 1);
  assert.deepEqual(first.plan.newGroups, [{ title: "CAD & Printing", color: "red", tabIds: [1, 2] }]);
  const second = await planner({ snapshot: snapshotOf(tabs) });
  assert.equal(model.calls.length, 1);
  assert.deepEqual(second.classification, { rules: 0, cache: 2, model: 0, unclassified: 0 });

  const failing = fakeModel({}, { reply: () => "{}" });
  const other = createCategoryPlanner({ openModel: failing.openModel, cache });
  await other({ snapshot: snapshotOf([tab(3, "new", "https://new.example/")]) });
  await other({ snapshot: snapshotOf([tab(3, "new", "https://new.example/")]) });
  assert.equal(failing.calls.length, 2);
});

test("existing groups with a category's name receive its tabs", async () => {
  const planner = createCategoryPlanner({ openModel: fakeModel({}).openModel });
  const snapshot = snapshotOf([tab(1, "Model", "https://makerworld.com/en/models/1"), tab(2, "Old", "https://old.example/", { groupId: 9 })],
    [{ groupId: 9, windowId: 1, title: "3d models", color: "blue" }]);
  const result = await planner({ snapshot });
  assert.deepEqual(result.plan.existingGroups, [{ groupId: 9, tabIds: [1] }]);
  assert.deepEqual(result.plan.newGroups, []);
});

test("same-name groups merge into the largest, which also receives loose tabs", async () => {
  const planner = createCategoryPlanner({ openModel: fakeModel({}).openModel });
  const member = (tabId, groupId) => tab(tabId, `t${tabId}`, `https://old.example/${tabId}`, { groupId });
  const group = (groupId, title) => ({ groupId, windowId: 1, title, color: "blue" });
  const result = await planner({ snapshot: snapshotOf(
    [tab(1, "Repo", "https://github.com/a/b"), tab(2, "Inbox", "https://mail.google.com/"), member(3, 10), member(4, 11), member(5, 11),
      member(6, 12), member(7, 13), member(8, 14), member(9, 15)],
    [group(10, "Dev"), group(11, "dev "), group(12, "Developer Tools"), group(13, ""), group(14, ""), group(15, "Dev")]) });
  assert.deepEqual(result.merges, [{ groupId: 11, fromGroupIds: [10, 15] }]);
  assert.deepEqual(result.plan.existingGroups, [{ groupId: 11, tabIds: [1] }]);
  assert.deepEqual(result.plan.newGroups, []);
  assert.equal(result.leftoverNote, "1 left loose by a site rule");
});

test("search pages are classified by their query, including Google's rate-limit page", () => {
  assert.equal(searchQuery("https://www.google.com/search?q=esp32+rotary+encoder&oq=x"), "esp32 rotary encoder");
  const sorry = `https://www.google.com/sorry/index?continue=${encodeURIComponent("https://www.google.com/search?q=gridfinity+baseplate")}&q=EgQ`;
  assert.equal(searchQuery(sorry), "gridfinity baseplate");
  assert.equal(searchQuery("https://example.com/search?q=private"), undefined);
  assert.equal(searchQuery("https://duckduckgo.com/?q=wled+segments"), "wled segments");
  assert.equal(searchQuery("https://www.google.ca/search?q=klipper"), "klipper");
});

test("queries outside recognised search-result endpoints stay stripped", () => {
  for (const url of [
    "https://google.accounts.example/private?q=private-value",
    "https://accounts.google.com/search?q=private-value",
    "https://www.google.com/maps?q=home+address",
    "https://www.bing.com/maps?q=home+address",
    "https://www.google.com.evil.example/search?q=x",
    `https://www.google.com/sorry/index?continue=${encodeURIComponent("https://evil.example/search?q=private")}`,
    `https://www.google.com/sorry/index?continue=${encodeURIComponent("https://www.google.com/maps?q=private")}`,
    `https://evil.example/sorry/index?continue=${encodeURIComponent("https://www.google.com/search?q=x")}`,
    "https://google.co.nl/search?q=private-value",
    "https://www.google.com.de/search?q=private-value",
    `https://www.google.com/sorry/index?continue=${encodeURIComponent("https://google.co.nl/search?q=private-value")}`,
  ]) assert.equal(searchQuery(url), undefined, url);
});

test("concurrent cold-cache reads wait for the persisted labels", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cache-race-"));
  const path = join(dir, "classification-cache.json");
  const first = createClassificationCache({ path });
  await first.set("a", "Dev");
  await first.save();
  const cold = createClassificationCache({ path });
  assert.deepEqual(await Promise.all([cold.get("a"), cold.get("a")]), ["Dev", "Dev"]);
});

test("category mode records setup, inference and validation separately", async () => {
  const slow = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const openModel = async () => {
    await slow(15);
    return { model: "test/luna", complete: async () => { await slow(15); return "{\"1\":\"Dev\"}"; }, close: async () => {} };
  };
  const timings = organizationTimings();
  await createCategoryPlanner({ openModel })({ snapshot: snapshotOf([tab(1, "x", "https://x.example/")]), timings });
  assert.ok(timings.modelSetupMs >= 10, `setup ${timings.modelSetupMs}`);
  assert.ok(timings.inferenceMs >= 10, `inference ${timings.inferenceMs}`);
  assert.ok(timings.validationMs > 0);
});

test("categories config validates and custom categories drop default rules that no longer apply", async () => {
  assert.throws(() => createCategoryConfig({ categories: [{ name: "none", color: "blue", description: "" }] }), /reserved/);
  assert.throws(() => createCategoryConfig({ categories: [{ name: "A", color: "black", description: "" }] }), /colour/);
  assert.throws(() => createCategoryConfig({ hostRules: { "x.example": "Nope" } }), /unknown category/);
  const dir = await mkdtemp(join(tmpdir(), "categories-"));
  assert.equal((await loadCategoryConfig(dir)).categories.length, 10);
  await writeFile(join(dir, "categories.json"), JSON.stringify({ categories: [{ name: "Garden", color: "green", description: "Plants." }] }));
  const custom = await loadCategoryConfig(dir);
  assert.equal(custom.ruleFor("https://www.printables.com/"), null);
  assert.equal(custom.ruleFor("http://192.168.1.5/"), null);
  assert.match(classifierSystemPrompt(custom), /\["Garden","none"\]/);
  await writeFile(join(dir, "categories.json"), "{ nope");
  await assert.rejects(loadCategoryConfig(dir), /not valid JSON/);
});

test("the cache persists hashed keys only and survives a restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cache-"));
  const path = join(dir, "classification-cache.json");
  const model = fakeModel({ "Secret project page": "Dev" });
  await createCategoryPlanner({ openModel: model.openModel, cache: createClassificationCache({ path }) })({
    snapshot: snapshotOf([tab(1, "Secret project page", "https://private.example/project")]),
  });
  const stored = await readFile(path, "utf8");
  assert.ok(!stored.includes("private.example") && !stored.includes("Secret"));
  const again = await createCategoryPlanner({ openModel: model.openModel, cache: createClassificationCache({ path }) })({
    snapshot: snapshotOf([tab(1, "Secret project page", "https://private.example/project")]),
  });
  assert.equal(model.calls.length, 1);
  assert.equal(again.classification.cache, 1);
});
