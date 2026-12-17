import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const script = fileURLToPath(new URL("../scripts/experiment-embedding-followup.mjs", import.meta.url));

test("followup sweeps runtime options offline without invoking Luna unless explicitly requested", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "embedding-followup-test-"));
  try {
    const prior = path.join(directory, "prior.json");
    const fake = path.join(directory, "fake-python");
    await writeFile(prior, JSON.stringify({ models: [{ model: "test/model", selected: { representation: "title" }, runtime: { revision: "a".repeat(40) } }] }));
    await writeFile(fake, `#!/usr/bin/env node
let input = ""; for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
if (!request.offline || request.revision !== "a".repeat(40) || request.texts.length !== 5 || request.timingWorkloads.length !== 4) process.exit(1);
const vector = process.env.BAD_VECTOR && request.threads === 2 ? [1, 0] : [0.6, 0.8];
console.log(JSON.stringify({ model: request.model, threads: request.threads, batchSize: request.batchSize, offline: request.offline, vectors: request.texts.map(() => vector) }));
`, { mode: 0o700 });
    const output = path.join(directory, "result");
    const run = spawnSync(process.execPath, [script, prior, output, fake], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(await readFile(path.join(output, "report.json"), "utf8"));
    assert.equal(report.runs.length, 6); assert.deepEqual(report.luna, []);
    assert.deepEqual(report.runs.map(({ threads, batchSize }) => [threads, batchSize]), [[1, 16], [1, 32], [2, 16], [2, 32], [4, 16], [4, 32]]);
    assert.ok(report.runs.every((run) => run.maximumVectorDelta === 0 && run.processWallMs >= 0 && !Object.hasOwn(run, "vectors")));
    const changed = spawnSync(process.execPath, [script, prior, path.join(directory, "changed"), fake], { encoding: "utf8", env: { ...process.env, BAD_VECTOR: "1" } });
    assert.equal(changed.status, 1); assert.match(changed.stderr, /changed sample embeddings materially/);
    const overwrite = spawnSync(process.execPath, [script, prior, output, fake], { encoding: "utf8" });
    assert.equal(overwrite.status, 1); assert.match(overwrite.stderr, /EEXIST/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
