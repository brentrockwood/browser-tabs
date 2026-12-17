import test from "node:test";
import assert from "node:assert/strict";
import { createOllamaClient } from "../scripts/ollama-organization-client.mjs";
import { ORGANIZATION_PLAN_SCHEMA } from "../service/organization-plan.mjs";

const reply = (overrides = {}) => ({ done: true, done_reason: "stop", message: { role: "assistant", content: '{"actual":true}' }, ...overrides });
function fixture(responses = [reply()], options = {}) {
  const calls = [];
  const client = createOllamaClient({ baseUrl: "https://ollama.invalid", fetchImpl: async (url, init) => {
    calls.push({ url, ...init, body: init.body && JSON.parse(init.body) });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  }, ...options });
  return { client, calls };
}
const code = (expected) => (error) => { assert.equal(error.code, expected); assert.ok(!error.message.includes("SECRET")); return true; };

test("exact read-only discovery requests and no authentication", async () => {
  const { client, calls } = fixture([{ version: "x" }, { models: [] }, { models: [] }, { capabilities: [] }]);
  assert.deepEqual(await client.get("/api/version"), { version: "x" });
  await client.get("/api/tags"); await client.get("/api/ps"); await client.show("test-model");
  assert.deepEqual(calls.map((c) => [c.url, c.method, c.body]), [
    ["https://ollama.invalid/api/version", "GET", undefined], ["https://ollama.invalid/api/tags", "GET", undefined],
    ["https://ollama.invalid/api/ps", "GET", undefined], ["https://ollama.invalid/api/show", "POST", { model: "test-model" }],
  ]);
  for (const call of calls) { assert.equal(call.redirect, "error"); assert.equal(call.headers?.Authorization, undefined); }
  await assert.rejects(client.get("/api/pull"), code("OLLAMA_INVALID_PATH"));
  assert.equal(calls.length, 4);
});

test("schema, flags, actual response context, two turns, raw metrics and close without unload", async () => {
  const { client, calls } = fixture([reply({ total_duration: 1234567890, load_duration: 0, prompt_eval_count: 7, prompt_eval_duration: 42, eval_count: 2, eval_duration: 9, prompt_eval_cached_count: 3 }), reply()], { contextSize: 32768, keepAlive: "45m" });
  const samples = [];
  const session = client.openModel("model:tag", { systemPrompt: "system", onMetrics: (m) => samples.push(m) });
  assert.equal(calls.length, 0);
  assert.equal(session.model, "ollama/model:tag");
  assert.equal(await session.complete("first"), '{"actual":true}');
  await session.complete("correction");
  assert.deepEqual(calls[0].body, {
    model: "model:tag", messages: [{ role: "system", content: "system" }, { role: "user", content: "first" }],
    format: ORGANIZATION_PLAN_SCHEMA, stream: false, think: false, tools: [], keep_alive: "45m", truncate: false, shift: false,
    options: { temperature: 0, num_ctx: 32768, num_predict: 4096 },
  });
  assert.deepEqual(calls[1].body.messages, [...calls[0].body.messages, { role: "assistant", content: '{"actual":true}' }, { role: "user", content: "correction" }]);
  assert.deepEqual(samples[0].metrics, { total_duration: 1234567890, load_duration: 0, prompt_eval_count: 7, prompt_eval_duration: 42, eval_count: 2, eval_duration: 9, prompt_eval_cached_count: 3 });
  assert.ok(Number.isFinite(samples[0].wallMs) && samples[0].wallMs >= 0);
  await assert.rejects(session.complete("third"), code("OLLAMA_SESSION_UNAVAILABLE"));
  await session.close(); await session.close();
  await assert.rejects(session.complete("closed"), code("OLLAMA_SESSION_UNAVAILABLE"));
  assert.equal(calls.length, 2);
});

test("embeddings normalized deterministically including extreme finite magnitudes", async () => {
  const { client, calls } = fixture([{ embeddings: [[3, 4], [Number.MAX_VALUE, Number.MAX_VALUE], [Number.MIN_VALUE, 0]], total_duration: 1000000, load_duration: -1, eval_count: "2", extra: 4 }]);
  const input = ["a", "b", "c"];
  const result = await client.embed("embedding", input);
  assert.deepEqual(calls[0].body, { model: "embedding", input, truncate: false, keep_alive: "30m" });
  assert.deepEqual(result.vectors[0], [0.6, 0.8]);
  assert.deepEqual(result.vectors[2], [1, 0]);
  for (const vector of result.vectors) assert.ok(Math.abs(Math.hypot(...vector) - 1) < 1e-12);
  assert.deepEqual(result.metrics, { total_duration: 1000000 });
  assert.ok(result.wallMs >= 0);
  const single = fixture([{ embeddings: [[1]] }]);
  await single.client.embed("embedding", "single"); assert.equal(single.calls[0].body.input, "single");
});

test("reject malformed embeddings, count and dimension mismatch", async () => {
  for (const embeddings of [null, [], [[0, 0]], [[]], [[null]], [["1"]], [[1], [1]], [[1], [1, 2]]]) {
    const { client, calls } = fixture([{ embeddings }]);
    await assert.rejects(client.embed("e", embeddings?.length === 2 && embeddings[1].length === 2 ? ["a", "b"] : ["a"]), code("OLLAMA_INVALID_EMBEDDINGS"));
    assert.equal(calls.length, 1);
  }
  const { client } = fixture([new Response('{"embeddings":[[1e999]]}')]);
  await assert.rejects(client.embed("e", "a"), code("OLLAMA_INVALID_EMBEDDINGS"));
});

test("bounded inputs reject before fetching", async () => {
  const { client, calls } = fixture();
  for (const input of [[], "", [""], [null], Array(2001).fill("a"), ["é".repeat(4097)], Array(300).fill("x".repeat(8192))]) {
    await assert.rejects(client.embed("e", input), code("OLLAMA_INVALID_INPUT"));
  }
  const session = client.openModel("m", { systemPrompt: "system" });
  await assert.rejects(session.complete("x".repeat(512 * 1024 + 1)), code("OLLAMA_INVALID_INPUT"));
  assert.throws(() => client.openModel("m", { systemPrompt: "" }), code("OLLAMA_INVALID_INPUT"));
  assert.equal(calls.length, 0);
});

test("unfinished, nontext, tool calls and oversized responses fail terminally even with JSON", async () => {
  const invalid = [reply({ done: false }), reply({ done_reason: "length" }), reply({ done_reason: undefined }),
    ...[null, { role: "user", content: "{}" }, { role: "assistant", content: {} }, { role: "assistant", content: " " },
      { role: "assistant", content: "{}", tool_calls: [{}] }, { role: "assistant", content: "{}", tool_calls: {} },
      { role: "assistant", content: "{}", thinking: "SECRET" },
      { role: "assistant", content: "{}", images: ["SECRET"] }, { role: "assistant", content: "é".repeat(128 * 1024 + 1) }].map((message) => reply({ message }))];
  for (const response of invalid) {
    const { client, calls } = fixture([response]); const session = client.openModel("m", { systemPrompt: "s" });
    await assert.rejects(session.complete("a"), code("OLLAMA_INVALID_COMPLETION"));
    await assert.rejects(session.complete("retry"), code("OLLAMA_SESSION_UNAVAILABLE")); assert.equal(calls.length, 1);
  }
});

test("HTTP errors and provider failures are sanitized with no retry or fallback", async () => {
  for (const status of [400, 401, 404, 500, 302]) {
    const { client, calls } = fixture([new Response("SECRET", { status })]);
    await assert.rejects(client.show("m"), (error) => { code("OLLAMA_HTTP_ERROR")(error); assert.equal(error.status, status); return true; });
    assert.equal(calls.length, 1);
  }
  for (const response of [new Error("SECRET"), new Response("SECRET"), { error: "SECRET" }]) {
    const { client, calls } = fixture([response]);
    await assert.rejects(client.get("/api/version"), (error) => { assert.ok(!error.message.includes("SECRET")); return true; });
    assert.equal(calls.length, 1);
  }
});

test("HTTP body limit checks declared and actual streamed bytes", async () => {
  for (const response of [new Response("{}", { headers: { "content-length": String(32 * 1024 * 1024 + 1) } }),
    new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(32 * 1024 * 1024)); c.enqueue(new Uint8Array(1)); c.close(); } }))]) {
    const { client } = fixture([response]); await assert.rejects(client.get("/api/version"), code("OLLAMA_BODY_LIMIT"));
  }
});

test("timeouts, aborts, close and concurrency are bounded even for uncooperative fetch", async () => {
  let seenSignal; let count = 0;
  const { client } = fixture([], { timeoutMs: 15, fetchImpl: (_url, init) => { count++; seenSignal = init.signal; return new Promise(() => {}); } });
  await assert.rejects(client.get("/api/version"), code("OLLAMA_TIMEOUT")); assert.ok(seenSignal.aborted);
  const controller = new AbortController();
  const session = client.openModel("m", { systemPrompt: "s", signal: controller.signal });
  const pending = session.complete("a");
  await assert.rejects(session.complete("parallel"), code("OLLAMA_SESSION_UNAVAILABLE"));
  controller.abort(new Error("SECRET")); await assert.rejects(pending, code("OLLAMA_ABORTED"));
  const closed = client.openModel("m", { systemPrompt: "s" }); const closing = closed.complete("a"); closed.close();
  await assert.rejects(closing, code("OLLAMA_ABORTED"));
  const preAborted = client.openModel("m", { systemPrompt: "s", signal: controller.signal });
  await assert.rejects(preAborted.complete("a"), code("OLLAMA_ABORTED")); assert.equal(count, 3);
});

test("timeout covers stalled response bodies and cancels the reader", async () => {
  let cancelled = false;
  const { client } = fixture([new Response(new ReadableStream({ cancel() { cancelled = true; } }))], { timeoutMs: 15 });
  await assert.rejects(client.get("/api/version"), code("OLLAMA_TIMEOUT"));
  assert.equal(cancelled, true);
});

test("explicit safe URLs and configuration required", () => {
  for (const baseUrl of [undefined, "", "relative", "file:///tmp/x", "ftp://host", "http://user:SECRET@host", "https://host/?SECRET", "https://host/#SECRET", "http://host/?", "http://host/#"]) {
    assert.throws(() => createOllamaClient({ baseUrl }), code("OLLAMA_INVALID_URL"));
  }
  for (const options of [{ timeoutMs: 0 }, { timeoutMs: Infinity }, { contextSize: 0 }, { contextSize: 1.5 }, { fetchImpl: null }]) {
    assert.throws(() => createOllamaClient({ baseUrl: "http://host", ...options }), code("OLLAMA_INVALID_CONFIG"));
  }
});

test("JSON-only comparison changes format but preserves safety flags; failed completion retains metrics", async () => {
  let body; const samples = [];
  const client = createOllamaClient({ baseUrl: "http://example.test", structuredOutput: false, fetchImpl: async (url, options) => {
    body = JSON.parse(options.body);
    return new Response(JSON.stringify({ done: true, done_reason: "length", message: { role: "assistant", content: "{}" }, eval_count: 4096, load_duration: 123 }));
  } });
  const session = client.openModel("test", { systemPrompt: "system", onMetrics: (sample) => samples.push(sample) });
  await assert.rejects(session.complete("input"), /OLLAMA_INVALID_COMPLETION/);
  assert.equal(body.format, "json"); assert.equal(body.think, false); assert.deepEqual(body.tools, []);
  assert.equal(samples[0].completion.reason, "length"); assert.equal(samples[0].metrics.eval_count, 4096);
});

test("explicit sampling profiles prevent inherited penalties in the neutral comparison", async () => {
  for (const [samplingProfile, temperature, penalty] of [["neutral", 0, 0], ["qwen-instruct", 0.7, 1.5]]) {
    let body;
    const client = createOllamaClient({ baseUrl: "http://example.test", samplingProfile, fetchImpl: async (url, options) => {
      body = JSON.parse(options.body);
      return new Response(JSON.stringify({ done: true, done_reason: "stop", message: { role: "assistant", content: "{}" } }));
    } });
    await client.openModel("test", { systemPrompt: "system" }).complete("input");
    assert.equal(body.options.temperature, temperature); assert.equal(body.options.presence_penalty, penalty);
    assert.equal(body.options.repeat_penalty, 1); assert.equal(body.options.num_ctx, 16384); assert.equal(body.think, false);
  }
  assert.throws(() => createOllamaClient({ baseUrl: "http://example.test", samplingProfile: "unknown" }), /INVALID_CONFIG/);
});
