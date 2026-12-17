import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadOrganizationCorpus, scoreOrganizationPlan } from "./evaluate-organization.mjs";
import { lexicalPlan, baselinePlan, sanitizedUrl, syntheticSnapshot } from "./experiment-organization.mjs";
import { validateOrganizationPlan } from "../service/organization-plan.mjs";
import { MAX_TAB_IDS, MAX_TAB_GROUPS_RETURNED } from "../extension/protocol.js";

const root = fileURLToPath(new URL("../", import.meta.url));
export const MODELS = ["sentence-transformers/all-MiniLM-L6-v2", "BAAI/bge-small-en-v1.5"];
const REVISIONS = ["1110a243fdf4706b3f48f1d95db1a4f5529b4d41", "5c38ec7c405ec4b44b94cc5a9bb96e735b38267a"];
export const GRID = Object.freeze({ representation: ["title", "title-url"], linkage: ["average", "complete", "single"], threshold: [0.3, 0.4, 0.5, 0.6, 0.7, 0.8] });
export function embeddingInput(snapshot, representation) {
  if (!GRID.representation.includes(representation)) throw new Error("Unknown representation");
  const tabText = (tab) => representation === "title" ? (tab.title ?? "").slice(0, 256) : `${(tab.title ?? "").slice(0, 256)}\n${sanitizedUrl(tab.url)}`;
  const tabs = snapshot.tabs.filter((tab) => tab.windowId === snapshot.windowId && !tab.pinned && tab.groupId === -1);
  const groups = snapshot.groups.filter((group) => group.windowId === snapshot.windowId);
  const texts = [...tabs.map(tabText), ...groups.map((group) => `${(group.title ?? "").slice(0, 100)}\n${snapshot.tabs.filter((tab) => tab.windowId === snapshot.windowId && tab.groupId === group.groupId).slice(0, 5).map(tabText).join("\n")}`)];
  return { tabs, groups, texts };
}
const cosine = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);

// Experiment only: no preference interpreter, browser client, or executor.
export function embeddingPlan(snapshot, vectors, config) {
  if (!GRID.linkage.includes(config.linkage) || !Number.isFinite(config.threshold) || config.threshold <= 0 || config.threshold > 1) throw new Error("Invalid clustering configuration");
  const { tabs, groups, texts } = embeddingInput(snapshot, config.representation);
  const vec = texts.map((text) => vectors.get(text));
  const dimension = vec[0]?.length;
  if (vec.some((v) => !Array.isArray(v) || !v.length || v.length !== dimension || !v.every(Number.isFinite) || Math.abs(Math.hypot(...v) - 1) > 0.01)) throw new Error("Missing or invalid normalized embedding");
  const plan = { newGroups: [], existingGroups: [], leaveUngrouped: [] };
  const leftovers = (ids) => plan.leaveUngrouped.push(...ids.map((tabId) => ({ tabId, reason: "No confident multi-tab semantic match" })));
  const destinations = groups.map(() => []); const remaining = [];
  tabs.forEach((tab, i) => {
    let best = -1; let score = config.threshold;
    groups.forEach((group, j) => {
      const similarity = cosine(vec[i], vec[tabs.length + j]);
      if (destinations[j].length < MAX_TAB_IDS && similarity >= score && (best === -1 || similarity > score)) { best = j; score = similarity; }
    });
    if (best < 0) remaining.push(i); else destinations[best].push(tab.tabId);
  });
  destinations.forEach((tabIds, i) => { if (tabIds.length) plan.existingGroups.push({ groupId: groups[i].groupId, tabIds }); });
  const clusters = remaining.map((i) => [i]);
  const similarity = clusters.map((a) => Float64Array.from(clusters, (b) => cosine(vec[a[0]], vec[b[0]])));
  // Same bounded, transparent clustering kernel as the lexical experiment; not an optimized library benchmark.
  while (true) {
    let best; let score = config.threshold;
    for (let i = 0; i < clusters.length; i++) for (let j = i + 1; j < clusters.length; j++) {
      if (!clusters[i].length || !clusters[j].length || clusters[i].length + clusters[j].length > MAX_TAB_IDS) continue;
      if (similarity[i][j] >= score && (!best || similarity[i][j] > score)) { best = [i, j]; score = similarity[i][j]; }
    }
    if (!best) break;
    const [i, j] = best; const a = clusters[i].length; const b = clusters[j].length;
    for (let k = 0; k < clusters.length; k++) if (k !== i && k !== j) {
      const x = similarity[i][k]; const y = similarity[j][k];
      similarity[i][k] = similarity[k][i] = config.linkage === "average" ? (a * x + b * y) / (a + b) : config.linkage === "complete" ? Math.min(x, y) : Math.max(x, y);
    }
    clusters[i].push(...clusters[j]); clusters[j] = [];
  }
  for (const cluster of clusters) {
    if (!cluster.length) continue;
    const tabIds = cluster.map((i) => tabs[i].tabId);
    if (cluster.length < 2 || snapshot.groups.length + plan.newGroups.length >= MAX_TAB_GROUPS_RETURNED) leftovers(tabIds);
    else plan.newGroups.push({ title: (tabs[cluster[0]].title ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 100) || "Related pages", color: "blue", tabIds });
  }
  return plan;
}

export function experimentScore(entry, plan) {
  const score = scoreOrganizationPlan(entry, plan);
  const required = entry.expected.existingDestinations ?? [];
  const violations = [...score.violations];
  let destinationPassed = 0;
  for (const { tabId, groupId } of required) {
    if (score.schemaValid && plan.existingGroups.some((group) => group.groupId === groupId && group.tabIds.includes(tabId))) destinationPassed++;
    else violations.push(`tab ${tabId} must join existing group ${groupId}`);
  }
  const passed = score.passed + destinationPassed; const total = score.total + required.length;
  return { ...score, passed, total, quality: score.schemaValid ? (total ? passed / total : 1) : 0, violations };
}
export function evaluatePlans(cases, planFor) {
  const results = cases.map((entry) => { const plan = planFor(entry); return { id: entry.id, plan, ...experimentScore(entry, plan) }; });
  return { cases: cases.length, validPlans: results.filter((r) => r.schemaValid).length, passed: results.reduce((n, r) => n + r.passed, 0), total: results.reduce((n, r) => n + r.total, 0), macroQuality: results.reduce((n, r) => n + r.quality, 0) / results.length, results };
}
function timedCluster(snapshot, vectors, config) {
  const samples = [];
  for (let i = 0; i < 8; i++) {
    const start = performance.now(); const plan = embeddingPlan(snapshot, vectors, config); const done = performance.now();
    const checked = validateOrganizationPlan(snapshot, plan);
    if (!checked.valid) throw new Error(checked.reason);
    if (i >= 3) samples.push({ clusterMs: done - start, validationMs: performance.now() - done });
  }
  return samples;
}

async function main(output, python) {
  if (!output || !python) throw new Error("Usage: node scripts/experiment-embeddings.mjs NEW_DIRECTORY /path/to/isolated/python");
  await mkdir(output);
  const corpus = await loadOrganizationCorpus();
  const challenge = await loadOrganizationCorpus(path.join(root, "test/fixtures/organization-challenge"));
  const development = corpus.filter((c) => c.split === "development"); const holdout = corpus.filter((c) => c.split === "holdout");
  const workloads = [[5, 0], [25, 0], [75, 0], [150, 0], [300, 0], [5, 295]].flatMap(([size, protectedCount]) => GRID.representation.map((representation) => {
    const snapshot = syntheticSnapshot(size, protectedCount); const { texts, tabs } = embeddingInput(snapshot, representation);
    return { id: `${size}-${protectedCount}-${representation}`, size, protectedCount, representation, snapshot, texts, ...(protectedCount ? { newTexts: texts.slice(0, tabs.length) } : {}) };
  }));
  const texts = [...new Set([...corpus, ...challenge].flatMap((entry) => GRID.representation.flatMap((representation) => embeddingInput(entry.snapshot, representation).texts)).concat(workloads.flatMap((w) => w.texts)))];
  const report = { createdAt: new Date().toISOString(), grid: GRID, selection: "Highest development mean per-case quality; tie higher threshold, then declared representation/linkage order. Frozen before holdout/challenge scoring; no preference interpretation.", sourceSha256: createHash("sha256").update(await readFile(new URL(import.meta.url))).digest("hex"), corpusSha256: createHash("sha256").update(JSON.stringify(corpus)).digest("hex"), challengeSha256: createHash("sha256").update(JSON.stringify(challenge)).digest("hex"), models: [] };
  for (const model of MODELS) {
    console.error(`Embedding synthetic text with ${model}`);
    const started = performance.now();
    const processResult = spawnSync(python, [path.join(root, "scripts/organization-embeddings.py")], { input: JSON.stringify({ model, revision: REVISIONS[MODELS.indexOf(model)], texts, timingWorkloads: workloads.map(({ id, texts, newTexts }) => ({ id, texts: newTexts ? texts.slice(newTexts.length) : texts, ...(newTexts ? { newTexts } : {}) })), repetitions: 5 }), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60 * 1000 });
    if (processResult.status !== 0) throw new Error(`Embedding process failed for ${model}: ${processResult.error?.code ?? processResult.status}. ${processResult.stderr.slice(-2000)}`);
    const embedded = JSON.parse(processResult.stdout); const wallMs = performance.now() - started;
    if (embedded.vectors.length !== texts.length) throw new Error("Embedding count mismatch");
    const vectors = new Map(texts.map((text, i) => [text, embedded.vectors[i]]));
    const trials = [];
    for (const representation of GRID.representation) for (const linkage of GRID.linkage) for (const threshold of GRID.threshold) {
      const config = { representation, linkage, threshold }; const quality = evaluatePlans(development, (entry) => embeddingPlan(entry.snapshot, vectors, config));
      trials.push({ config, ...quality });
    }
    trials.sort((a, b) => b.macroQuality - a.macroQuality || b.config.threshold - a.config.threshold);
    const selected = trials[0].config;
    const name = model.split("/").at(-1);
    await writeFile(path.join(output, `${name}-selection.json`), JSON.stringify({ model, revision: embedded.revision, selected, development: trials.map(({ results, ...trial }) => trial) }, null, 2), { flag: "wx" });
    const result = { model, selected, development: trials[0], holdout: evaluatePlans(holdout, (entry) => embeddingPlan(entry.snapshot, vectors, selected)), challenge: evaluatePlans(challenge, (entry) => embeddingPlan(entry.snapshot, vectors, selected)), runtime: { ...embedded, vectors: undefined, processWallMs: wallMs }, clustering: workloads.filter((w) => w.representation === selected.representation).map((w) => ({ id: w.id, eligible: w.size, protected: w.protectedCount, samples: timedCluster(w.snapshot, vectors, selected) })) };
    report.models.push(result);
    await writeFile(path.join(output, `${name}.json`), JSON.stringify(result, null, 2), { flag: "wx" });
  }
  report.challengeBaselines = Object.fromEntries(["leave-all", "hostname", "lexical"].map((method) => [method, evaluatePlans(challenge, (entry) => method === "lexical" ? lexicalPlan(entry.snapshot, 0.2) : baselinePlan(entry.snapshot, method))]));
  await writeFile(path.join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  console.log(JSON.stringify({ output, models: report.models.map(({ model, selected, development, holdout, challenge }) => ({ model, selected, development: `${development.passed}/${development.total}`, holdout: `${holdout.passed}/${holdout.total}`, challenge: `${challenge.passed}/${challenge.total}` })) }, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv[2], process.argv[3]).catch((error) => { console.error(error.message); process.exitCode = 1; });
