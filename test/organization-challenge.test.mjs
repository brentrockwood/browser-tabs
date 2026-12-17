import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadOrganizationCorpus, scoreOrganizationPlan } from "../scripts/evaluate-organization.mjs";
import { validateOrganizationPlan } from "../service/organization-plan.mjs";

const directory = fileURLToPath(new URL("./fixtures/organization-challenge/", import.meta.url));
const corpus = await loadOrganizationCorpus(directory);
const eligibleTabs = (entry) => entry.snapshot.tabs.filter((tab) =>
  tab.windowId === entry.snapshot.windowId && !tab.pinned && tab.groupId === -1);

// The shared scorer does not score exact existing-group destinations.
function assertExistingDestinations(entry, plan) {
  for (const { tabId, groupId } of entry.expected.existingDestinations ?? []) {
    const destinations = plan.existingGroups.filter((group) => group.tabIds.includes(tabId));
    assert.deepEqual(destinations.map((group) => group.groupId), [groupId], `${entry.id}: destination for ${tabId}`);
  }
}

test("challenge corpus is bounded, uniquely identified, and explicitly covers every eligible tab", async () => {
  assert.equal(corpus.length, 7);
  assert.equal(new Set(corpus.map((entry) => entry.id)).size, corpus.length);
  assert.deepEqual((await readdir(directory)).filter((name) => name.endsWith(".json")).sort(),
    corpus.map((entry) => `${entry.id}.json`).sort());
  assert.equal(corpus.reduce((sum, entry) => sum + eligibleTabs(entry).length, 0), 42);
  for (const entry of corpus) {
    assert.match(entry.id, /^[a-z0-9-]+$/);
    assert.equal(entry.split, "challenge");
    assert.equal(typeof entry.preferences, "string");
    assert.ok(entry.preferences.trim());
    const { tabs, groups } = entry.snapshot;
    assert.equal(new Set(tabs.map((tab) => tab.tabId)).size, tabs.length);
    assert.equal(new Set(groups.map((group) => group.groupId)).size, groups.length);
    const eligible = new Set(eligibleTabs(entry).map((tab) => tab.tabId));
    assert.ok(eligible.size >= 4 && eligible.size <= 12, entry.id);
    const { together, apart, leftUngrouped, existingDestinations = [] } = entry.expected;
    for (const ids of together) {
      assert.ok(ids.length >= 2);
      assert.equal(new Set(ids).size, ids.length);
    }
    for (const ids of apart) {
      assert.equal(ids.length, 2);
      assert.notEqual(ids[0], ids[1]);
    }
    assert.equal(new Set(leftUngrouped).size, leftUngrouped.length);
    assert.equal(new Set(existingDestinations.map(({ tabId }) => tabId)).size, existingDestinations.length);
    const asserted = [...together.flat(), ...apart.flat(), ...leftUngrouped, ...existingDestinations.map(({ tabId }) => tabId)];
    assert.deepEqual(new Set(asserted), eligible, `${entry.id}: eligible behavioral coverage`);
    // Apart alone does not specify whether a tab should be grouped or left alone.
    assert.deepEqual(new Set([...together.flat(), ...leftUngrouped, ...existingDestinations.map(({ tabId }) => tabId)]), eligible);
    for (const id of leftUngrouped) {
      assert.ok(!together.flat().includes(id));
      assert.ok(!existingDestinations.some(({ tabId }) => tabId === id));
    }
    for (const { groupId } of existingDestinations) {
      assert.ok(groups.some((group) => group.groupId === groupId && group.windowId === entry.snapshot.windowId));
    }
    for (const tab of tabs.filter((tab) => tab.groupId !== -1)) {
      assert.ok(groups.some((group) => group.groupId === tab.groupId && group.windowId === tab.windowId));
    }
  }
});

test("curated references satisfy validation, behavioral constraints, and exact destinations", () => {
  for (const entry of corpus) {
    const validation = validateOrganizationPlan(entry.snapshot, entry.referencePlan);
    assert.equal(validation.valid, true, `${entry.id}: ${validation.reason}`);
    const scored = scoreOrganizationPlan(entry, entry.referencePlan);
    assert.equal(scored.schemaValid, true, entry.id);
    assert.equal(scored.passed, scored.total, `${entry.id}: ${scored.violations}`);
    assert.equal(scored.quality, 1);
    assert.equal(scored.coverage.missing, 0);
    assertExistingDestinations(entry, entry.referencePlan);
  }
});

test("challenge URLs are reserved and text has no obvious private data or credentials", () => {
  for (const entry of corpus) {
    assert.doesNotMatch(JSON.stringify(entry), /(?:\/Users\/|\/home\/|[A-Z]:\\|-----BEGIN|Bearer\s|sk-[a-z0-9]{12}|AKIA[A-Z0-9]{16}|\b(?:\d{1,3}\.){3}\d{1,3}\b|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i);
    for (const tab of entry.snapshot.tabs) {
      const url = new URL(tab.url);
      assert.equal(url.protocol, "https:");
      assert.match(url.hostname, /^(?:[a-z-]+\.)?example\.(?:org|com|net)$/);
      assert.equal(url.username, "");
      assert.equal(url.password, "");
      assert.equal(url.port, "");
      assert.equal(url.search, "");
      assert.equal(url.hash, "");
    }
  }
});

test("identical snapshots require different partitions when preferences change", () => {
  const subject = corpus.find((entry) => entry.id === "preferences-by-subject");
  const publisher = corpus.find((entry) => entry.id === "preferences-by-publisher");
  assert.deepEqual(subject.snapshot, publisher.snapshot);
  assert.notEqual(subject.preferences, publisher.preferences);
  assert.notDeepEqual(subject.referencePlan, publisher.referencePlan);
  assert.notDeepEqual(subject.expected, publisher.expected);
  for (const [entry, other] of [[subject, publisher], [publisher, subject]]) {
    const scored = scoreOrganizationPlan(entry, other.referencePlan);
    assert.equal(scored.schemaValid, true);
    assert.ok(scored.passed < scored.total, "ignoring preferences must lose behavioral credit");
  }
  assert.ok(subject.expected.together.some((ids) => publisher.expected.apart.some(([a, b]) => ids.includes(a) && ids.includes(b))),
    "a single preference-blind partition cannot satisfy both cases");
});

test("exact destination assertions reject swapped destinations and replacement new groups", () => {
  const entry = corpus.find((item) => item.id === "existing-destination-and-protection");
  assert.equal(entry.expected.existingDestinations.length, 4);
  const swapped = structuredClone(entry.referencePlan);
  [swapped.existingGroups[0].groupId, swapped.existingGroups[1].groupId] =
    [swapped.existingGroups[1].groupId, swapped.existingGroups[0].groupId];
  const replacement = structuredClone(entry.referencePlan);
  replacement.newGroups = replacement.existingGroups.map((group) => ({ title: "Replacement", color: "blue", tabIds: group.tabIds }));
  replacement.existingGroups = [];
  for (const plan of [swapped, replacement]) {
    assert.equal(validateOrganizationPlan(entry.snapshot, plan).valid, true);
    assert.equal(scoreOrganizationPlan(entry, plan).quality, 1, "pairwise scoring alone cannot detect wrong destinations");
    assert.throws(() => assertExistingDestinations(entry, plan), /destination for/);
  }
});

test("pinned tabs and current members remain protected, including a semantically misplaced member", () => {
  const entry = corpus.find((item) => item.id === "existing-destination-and-protection");
  const protectedTabs = entry.snapshot.tabs.filter((tab) => tab.pinned || tab.groupId !== -1);
  assert.equal(protectedTabs.length, 4);
  assert.ok(protectedTabs.some((tab) => tab.pinned));
  assert.ok(protectedTabs.some((tab) => tab.groupId !== -1));
  for (const tab of protectedTabs) {
    const plan = structuredClone(entry.referencePlan);
    plan.existingGroups[0].tabIds.push(tab.tabId);
    assert.equal(validateOrganizationPlan(entry.snapshot, plan).valid, false);
    assert.equal(scoreOrganizationPlan(entry, plan).quality, 0);
  }
});
