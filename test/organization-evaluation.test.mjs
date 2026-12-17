import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadOrganizationCorpus, scoreOrganizationPlan } from "../scripts/evaluate-organization.mjs";

const corpus = await loadOrganizationCorpus();
const script = fileURLToPath(new URL("../scripts/evaluate-organization.mjs", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
const clone = (value) => structuredClone(value);

test("synthetic corpus has both splits, eligible expectations, full coverage, and passing references", () => {
  assert.equal(corpus.length, 10);
  assert.equal(new Set(corpus.map((entry) => entry.id)).size, corpus.length);
  assert.deepEqual([...new Set(corpus.map((entry) => entry.split))].sort(), ["development", "holdout"]);
  assert.ok(corpus.some((entry) => entry.snapshot.tabs.length >= 150));
  for (const entry of corpus) {
    assert.match(entry.id, /^[a-z0-9-]+$/);
    assert.equal(typeof entry.preferences, "string");
    const { tabs, groups } = entry.snapshot;
    assert.equal(new Set(tabs.map((tab) => tab.tabId)).size, tabs.length);
    assert.equal(new Set(groups.map((group) => group.groupId)).size, groups.length);
    const eligible = new Set(tabs.filter((tab) => !tab.pinned && tab.groupId === -1).map((tab) => tab.tabId));
    const expectedIds = [...entry.expected.together.flat(), ...entry.expected.apart.flat(), ...entry.expected.leftUngrouped];
    for (const id of expectedIds) assert.ok(eligible.has(id), `${entry.id}: ineligible expectation ${id}`);
    assert.deepEqual(new Set(expectedIds), eligible, `${entry.id}: every eligible tab has a behavioral assertion`);
    const scored = scoreOrganizationPlan(entry, entry.referencePlan);
    assert.equal(scored.schemaValid, true, `${entry.id}: ${scored.violations}`);
    assert.equal(scored.passed, scored.total, entry.id);
    assert.equal(scored.quality, 1);
    assert.equal(scored.coverage.missing, 0);
  }
});

test("fixture URLs and text contain only synthetic, non-credential data", () => {
  for (const entry of corpus) {
    const text = JSON.stringify(entry);
    assert.doesNotMatch(text, /(?:\/Users\/|\/home\/|[A-Z]:\\|-----BEGIN|Bearer\s|sk-[a-z0-9]{12}|AKIA[A-Z0-9]{16}|\b(?:\d{1,3}\.){3}\d{1,3}\b|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i);
    for (const tab of entry.snapshot.tabs) {
      if (tab.url === "about:blank") continue;
      const url = new URL(tab.url);
      assert.equal(url.protocol, "https:");
      assert.match(url.hostname, /^(?:[a-z-]+\.)?example\.(?:org|com|net)$/);
      assert.equal(url.username, "");
      assert.equal(url.password, "");
      for (const key of url.searchParams.keys()) assert.ok(["q", "utm_source", "utm_campaign"].includes(key));
    }
  }
});

test("scoring is behavioral, detects mixed buckets and separates independent leftovers", () => {
  const entry = corpus.find((item) => item.id === "developer-vs-ai");
  const renamed = clone(entry.referencePlan);
  renamed.newGroups.forEach((group) => { group.title = "Different label"; group.color = "red"; });
  assert.equal(scoreOrganizationPlan(entry, renamed).quality, 1);
  const mixed = clone(entry.referencePlan);
  mixed.newGroups = [{ title: "Everything", color: "blue", tabIds: [1, 2, 3, 4] }];
  const result = scoreOrganizationPlan(entry, mixed);
  assert.equal(result.schemaValid, true);
  assert.ok(result.passed < result.total);
  assert.ok(result.violations.some((message) => message.includes("apart")));
  const navigation = corpus.find((item) => item.id === "navigation-and-apps");
  assert.equal(scoreOrganizationPlan(navigation, navigation.referencePlan).quality, 1);
  const demandTogether = clone(navigation);
  demandTogether.expected.together.push([1, 2]);
  assert.ok(scoreOrganizationPlan(demandTogether, navigation.referencePlan).violations.includes("tabs 1 and 2 must be together"));
});

test("safety failures gate all quality: invented, duplicate, omitted, pinned, existing IDs and bad schemas", () => {
  const entry = corpus.find((item) => item.id === "protected-tabs");
  const variants = [null, {}, { ...entry.referencePlan, extra: true }];
  for (const id of [99999, 3, 1, 2]) {
    const plan = clone(entry.referencePlan);
    plan.leaveUngrouped.push({ tabId: id, reason: "Invalid extra assignment" });
    variants.push(plan);
  }
  const omitted = clone(entry.referencePlan);
  omitted.existingGroups[0].tabIds.pop();
  variants.push(omitted);
  const unknownGroup = clone(entry.referencePlan);
  unknownGroup.existingGroups[0].groupId = 99999;
  variants.push(unknownGroup);
  for (const plan of variants) {
    const result = scoreOrganizationPlan(entry, plan);
    assert.equal(result.schemaValid, false);
    assert.equal(result.quality, 0);
    assert.equal(result.passed, 0);
    assert.ok(result.violations.length);
  }
});

test("CLI self-check is deterministic, explicitly not a benchmark, and filters splits", () => {
  for (const split of ["development", "holdout", "all"]) {
    const first = run("--split", split);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, run("--split", split).stdout);
    const summary = JSON.parse(first.stdout);
    assert.match(summary.mode, /REFERENCE.*NOT a model benchmark/);
    assert.equal(summary.coverage.selectedCases, split === "all" ? corpus.length : corpus.filter((entry) => entry.split === split).length);
    assert.equal(summary.coverage.loadedOutputs, summary.coverage.selectedCases);
    assert.equal(summary.coverage.eligibleTabs, summary.coverage.assignedTabs);
    assert.equal(summary.passed, summary.total);
    assert.ok(summary.results.every((entry) => split === "all" || entry.split === split));
  }
  assert.notEqual(run("--split", "unknown").status, 0);
  assert.notEqual(run("--plans").status, 0);
  assert.notEqual(run("--generate").status, 0);
});

test("offline replay fails missing, malformed, unsafe, and behaviorally incorrect outputs", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "organization-evaluation-"));
  try {
    let result = run("--plans", directory, "--split", "development");
    assert.equal(result.status, 1);
    let summary = JSON.parse(result.stdout);
    assert.equal(summary.coverage.loadedOutputs, 0);
    assert.ok(summary.results.every((entry) => entry.violations.includes("missing plan output")));
    const selected = corpus.filter((entry) => entry.split === "development");
    for (const entry of selected) await writeFile(path.join(directory, `${entry.id}.json`), JSON.stringify(entry.referencePlan));
    result = run("--plans", directory, "--split", "development");
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).mode, /OFFLINE replay/);
    const target = selected.find((entry) => entry.id === "developer-vs-ai");
    const output = path.join(directory, `${target.id}.json`);
    for (const [content, message] of [["{", "malformed JSON output"], ["null", "plan must contain"]]) {
      await writeFile(output, content);
      result = run("--plans", directory, "--split", "development");
      assert.equal(result.status, 1);
      summary = JSON.parse(result.stdout);
      const failed = summary.results.find((entry) => entry.id === target.id);
      assert.equal(failed.quality, 0);
      assert.ok(failed.violations.some((violation) => violation.includes(message)));
    }
    const mixed = clone(target.referencePlan);
    mixed.newGroups = [{ title: "Mixed", color: "blue", tabIds: [1, 2, 3, 4] }];
    await writeFile(output, JSON.stringify(mixed));
    result = run("--plans", directory, "--split", "development");
    assert.equal(result.status, 1);
    const failed = JSON.parse(result.stdout).results.find((entry) => entry.id === target.id);
    assert.equal(failed.schemaValid, true);
    assert.ok(failed.passed < failed.total);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
