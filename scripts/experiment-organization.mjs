import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { MAX_TAB_IDS, MAX_TAB_GROUPS_RETURNED } from "../extension/protocol.js";
import { validateOrganizationPlan } from "../service/organization-plan.mjs";
import { loadOrganizationCorpus, scoreOrganizationPlan } from "./evaluate-organization.mjs";

const stop = new Set("a an the and or of for to in on with is are how www http https com org net".split(" "));
const words = (text) => (text.toLowerCase().match(/[\p{L}]{2,}/gu) ?? []).filter((word) => !stop.has(word));
export function sanitizedUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "file:") return url.pathname.split("/").at(-1).slice(0, 512);
    return ["http:", "https:"].includes(url.protocol) ? `${url.hostname}${url.pathname}`.slice(0, 512) : "";
  } catch { return ""; }
}
const tokens = (tab) => [...words((tab.title ?? "").slice(0, 256)), ...words((tab.title ?? "").slice(0, 256)), ...words(sanitizedUrl(tab.url))];
const eligibleTabs = (snapshot) => snapshot.tabs.filter((tab) => tab.windowId === snapshot.windowId && !tab.pinned && tab.groupId === -1);
const emptyPlan = () => ({ newGroups: [], existingGroups: [], leaveUngrouped: [] });
const leave = (plan, ids) => plan.leaveUngrouped.push(...ids.map((tabId) => ({ tabId, reason: "No supported multi-tab lexical match" })));

function vectors(documents) {
  const frequency = new Map();
  for (const doc of documents) for (const word of new Set(doc)) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  return documents.map((doc) => {
    const counts = new Map();
    for (const word of doc) counts.set(word, (counts.get(word) ?? 0) + 1);
    for (const [word, count] of counts) counts.set(word, (1 + Math.log(count)) * (1 + Math.log((documents.length + 1) / (frequency.get(word) + 1))));
    const norm = Math.hypot(...counts.values()) || 1;
    return new Map([...counts].map(([word, weight]) => [word, weight / norm]));
  });
}
function cosine(a, b) {
  let value = 0;
  for (const [word, weight] of a) value += weight * (b.get(word) ?? 0);
  return value;
}
function addNew(plan, snapshot, tabs) {
  for (let i = 0; i < tabs.length; i += MAX_TAB_IDS) {
    const chunk = tabs.slice(i, i + MAX_TAB_IDS);
    if (chunk.length < 2 || snapshot.groups.length + plan.newGroups.length >= MAX_TAB_GROUPS_RETURNED) {
      leave(plan, chunk.map((tab) => tab.tabId));
    } else {
      const title = words(chunk[0].title ?? "").slice(0, 5).join(" ").slice(0, 100) || "Related pages";
      plan.newGroups.push({ title, color: "blue", tabIds: chunk.map((tab) => tab.tabId) });
    }
  }
}

// Offline experiment only: preferences are not interpreted, and no actions are executed.
export function lexicalPlan(snapshot, threshold) {
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) throw new Error("threshold must be in (0, 1]");
  const tabs = eligibleTabs(snapshot);
  const groups = snapshot.groups.filter((group) => group.windowId === snapshot.windowId);
  const documents = tabs.map(tokens);
  for (const group of groups) documents.push([
    ...words((group.title ?? "").slice(0, 100)),
    ...snapshot.tabs.filter((tab) => tab.windowId === snapshot.windowId && tab.groupId === group.groupId).slice(0, 5).flatMap(tokens),
  ]);
  const vec = vectors(documents);
  const plan = emptyPlan();
  const destinations = groups.map(() => []);
  const remaining = [];
  tabs.forEach((tab, i) => {
    let best = -1; let similarity = threshold;
    groups.forEach((group, j) => {
      const score = cosine(vec[i], vec[tabs.length + j]);
      if (destinations[j].length < MAX_TAB_IDS && score >= similarity && (best === -1 || score > similarity)) { best = j; similarity = score; }
    });
    if (best === -1) remaining.push(i); else destinations[best].push(tab.tabId);
  });
  destinations.forEach((tabIds, i) => { if (tabIds.length) plan.existingGroups.push({ groupId: groups[i].groupId, tabIds }); });
  const clusters = remaining.map((i) => [i]);
  // Quadratic similarity storage; repeated best-pair scans are cubic in the worst case.
  const similarity = clusters.map((a) => Float64Array.from(clusters, (b) => cosine(vec[a[0]], vec[b[0]])));
  while (true) {
    let best = null; let score = threshold;
    for (let i = 0; i < clusters.length; i++) for (let j = i + 1; j < clusters.length; j++) {
      if (!clusters[i].length || !clusters[j].length || clusters[i].length + clusters[j].length > MAX_TAB_IDS) continue;
      if (similarity[i][j] >= score && (!best || similarity[i][j] > score)) { best = [i, j]; score = similarity[i][j]; }
    }
    if (!best) break;
    const [i, j] = best;
    const a = clusters[i].length; const b = clusters[j].length;
    for (let k = 0; k < clusters.length; k++) if (k !== i && k !== j) {
      similarity[i][k] = similarity[k][i] = (a * similarity[i][k] + b * similarity[j][k]) / (a + b);
    }
    clusters[i].push(...clusters[j]); clusters[j] = [];
  }
  for (const cluster of clusters) if (cluster.length) addNew(plan, snapshot, cluster.map((i) => tabs[i]));
  return plan;
}

export function baselinePlan(snapshot, method) {
  const plan = emptyPlan();
  const tabs = eligibleTabs(snapshot);
  if (method === "leave-all") { leave(plan, tabs.map((tab) => tab.tabId)); return plan; }
  if (method !== "hostname") throw new Error("Unknown baseline");
  const buckets = new Map();
  for (const tab of tabs) {
    let host;
    try { const url = new URL(tab.url); if (["http:", "https:"].includes(url.protocol)) host = url.hostname; } catch {}
    if (!host) { leave(plan, [tab.tabId]); continue; }
    if (!buckets.has(host)) buckets.set(host, []);
    buckets.get(host).push(tab);
  }
  for (const bucket of buckets.values()) addNew(plan, snapshot, bucket);
  return plan;
}
const planFor = (snapshot, method, threshold) => method === "lexical" ? lexicalPlan(snapshot, threshold) : baselinePlan(snapshot, method);

// Timing workloads only: shared vocabulary is intentional, not evidence of topic quality.
export function syntheticSnapshot(size, protectedCount = 0) {
  const topics = ["volcano magma geology", "violin bow strings", "rowing oar regatta", "orchid petal greenhouse", "ceramic glaze kiln"];
  const variations = ["practical introduction", "troubleshooting unusual failures", "historical perspectives", "measurement techniques", "advanced workshop", "beginner questions", "field observations"];
  const tab = (i) => ({ tabId: i + 1, windowId: 1, groupId: -1, pinned: false,
    title: `${topics[i % topics.length]}: ${variations[Math.floor(i / topics.length) % variations.length]} ${i + 1}`,
    url: `https://source-${i % 11}.example.org/articles/${i + 1}` });
  const tabs = Array.from({ length: size }, (_, i) => tab(i));
  for (let i = 0; i < protectedCount; i++) tabs.push({ ...tab(size + i), groupId: 100 + i % topics.length });
  return { windowId: 1, tabs, groups: protectedCount ? topics.map((title, i) => ({ groupId: 100 + i, windowId: 1, title, color: "blue" })) : [] };
}
function measured(snapshot, method, threshold) {
  const started = performance.now();
  const plan = planFor(snapshot, method, threshold);
  const planned = performance.now();
  const checked = validateOrganizationPlan(snapshot, plan);
  const validated = performance.now();
  if (!checked.valid) throw new Error(checked.reason);
  return { algorithmMs: planned - started, validationMs: validated - planned };
}
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2, p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}
async function timingWorkload(size, protectedCount, method, threshold) {
  const samples = [];
  for (let i = 0; i < 12; i++) samples.push(await new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { size, protectedCount, method, threshold } });
    worker.once("message", resolve); worker.once("error", reject);
    worker.once("exit", (code) => { if (code !== 0) reject(new Error(`Worker exit ${code}`)); });
  }));
  const summary = {};
  for (const phase of ["firstCall", "warm"]) summary[phase] = Object.fromEntries(["algorithmMs", "validationMs"].map((stage) => [stage, stats(samples.map((sample) => sample[phase][stage]))]));
  return { method, eligible: size, protected: protectedCount, totalTabs: size + protectedCount, ...summary, samples };
}
function evaluate(cases, method, threshold) {
  const results = cases.map((entry) => {
    const plan = planFor(entry.snapshot, method, threshold);
    return { id: entry.id, plan, ...scoreOrganizationPlan(entry, plan) };
  });
  return { method, threshold, cases: results.length, validPlans: results.filter((r) => r.schemaValid).length,
    passed: results.reduce((s, r) => s + r.passed, 0), total: results.reduce((s, r) => s + r.total, 0),
    macroQuality: results.reduce((s, r) => s + r.quality, 0) / results.length, results };
}
async function main(output) {
  if (!output) throw new Error("Usage: node scripts/experiment-organization.mjs NEW_OUTPUT.json");
  // Reserve before evaluating; never silently overwrite a prior holdout run.
  await writeFile(output, "", { flag: "wx" });
  const corpus = await loadOrganizationCorpus();
  const development = corpus.filter((c) => c.split === "development");
  const grid = [0.1, 0.2, 0.3];
  const trials = grid.map((threshold) => evaluate(development, "lexical", threshold));
  // Equal case weighting prevents the repetitive stress fixture dominating selection.
  const selected = [...trials].sort((a, b) => b.macroQuality - a.macroQuality || b.threshold - a.threshold)[0];
  const frozen = Object.freeze({ threshold: selected.threshold, selection: "maximum development macro quality; tie chooses higher threshold", grid });
  const methods = ["leave-all", "hostname", "lexical"];
  const holdout = corpus.filter((c) => c.split === "holdout");
  const quality = { development: [...trials, ...methods.filter((m) => m !== "lexical").map((m) => evaluate(development, m))],
    holdout: methods.map((m) => evaluate(holdout, m, m === "lexical" ? frozen.threshold : undefined)) };
  const timings = [];
  for (const [size, protectedCount] of [[5, 0], [25, 0], [75, 0], [150, 0], [300, 0], [5, 295]]) {
    for (const method of methods) timings.push(await timingWorkload(size, protectedCount, method, frozen.threshold));
  }
  const prior = JSON.parse(await readFile(new URL("../test/results/organization/v1-development-timings.json", import.meta.url), "utf8"));
  const sha256 = (text) => createHash("sha256").update(text).digest("hex");
  const report = {
    experiment: "offline non-LLM organization v1", createdAt: new Date().toISOString(),
    environment: { node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model },
    sourceSha256: sha256(await readFile(new URL(import.meta.url))), corpusSha256: sha256(JSON.stringify(corpus)), frozen,
    methodology: { quality: "Curated corpus only; holdout evaluated once per method after freezing. No preference interpretation. Labels not scored. Synthetic workload timings are not quality evidence.",
      timing: "12 fresh workers per method/workload, sequential. First call after imports/input construction (NOT process startup); three unmeasured warmup calls then one warm measurement. No cached vectors/plans. Median and nearest-rank p95; raw samples retained. Algorithm and deterministic validator timed separately; no capture, provider, or execution.",
      complexity: "Lexical pairwise Float64 matrix uses O(n^2) memory for remaining eligible tabs; best-pair scanning O(n^3) worst case. Existing prototypes use up to five members, but snapshot scanning still sees protected tabs.",
      embeddings: "Not tested: no installed embedding model/runtime identified; no dependencies or network added.",
      baselines: "leave-all is a conservative control; hostname groups only identical HTTP(S) hosts and does not reuse existing groups. Lexical uses title weighted twice plus sanitized URL, log TF/smoothed IDF, cosine, existing prototype match then average-link merges at the selected threshold; singleton leftovers. Maximum 100 per destination/new cluster; group-count limit respected." },
    quality, timings,
    priorLuna: { source: "test/results/organization/v1-development-timings.json", passed: prior.passed, total: prior.total,
      note: "Historical provider round-trip vs current local algorithm: NOT apples-to-apples compute or end-to-end browser latency; different workloads, no live rerun or speedup ratio.",
      results: prior.results.map((r) => ({ id: r.id, eligible: r.coverage.eligible, model: r.model, providerRoundTripMs: r.timings.inferenceMs, validationMs: r.timings.validationMs })) },
  };
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ output, frozen, holdout: quality.holdout.map(({ method, passed, total, validPlans }) => ({ method, passed, total, validPlans })), timings: timings.map(({ samples, ...result }) => result) }, null, 2));
}
if (!isMainThread) {
  const { size, protectedCount, method, threshold } = workerData;
  const snapshot = syntheticSnapshot(size, protectedCount);
  const firstCall = measured(snapshot, method, threshold);
  for (let i = 0; i < 3; i++) measured(snapshot, method, threshold);
  parentPort.postMessage({ firstCall, warm: measured(snapshot, method, threshold) });
} else if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2]).catch((error) => { console.error(error); process.exitCode = 1; });
}
