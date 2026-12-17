import assert from "node:assert/strict";
import { test } from "node:test";
import { SettingsManager, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createPiModel } from "../service/pi-model.mjs";

const preferred = { provider: "openai", id: "gpt-6-luna", reasoning: false };
const fallback = { provider: "other", id: "nested/model", reasoning: false };
const name = (model) => `${model.provider}/${model.id}`;
const answer = (overrides = {}) => ({
  role: "assistant", content: [{ type: "text", text: '{"ok":true}' }], stopReason: "stop",
  usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 0, totalTokens: 18, cost: { total: 0.1 } },
  ...overrides,
});
function harness(options = {}) {
  const state = { available: [preferred, fallback], defaultModel: fallback, calls: [], setups: [], settings: [], ...options };
  const open = createPiModel({
    ...options.adapter,
    runtimeFactory: async (config) => {
      state.setups.push(config);
      if (state.setup) return state.setup(config);
      return {
        getError: () => state.configError,
        getAvailable: async (provider, authOptions) => {
          assert.equal(provider, undefined);
          assert.equal(authOptions.signal, config.signal);
          state.checked = true;
          if (state.availabilityError) throw state.availabilityError;
          return state.available;
        },
        completeSimple: async (model, context, request) => {
          assert.equal(state.checked, true);
          state.calls.push({ model, context: structuredClone(context), request });
          return state.respond ? state.respond(request) : answer();
        },
      };
    },
    settingsFactory: (cwd, directory, config) => {
      state.settings.push({ cwd, directory, config });
      if (state.settingsError) throw state.settingsError;
      return SettingsManager.inMemory({
        defaultProvider: state.defaultModel?.provider, defaultModel: state.defaultModel?.id,
        defaultThinkingLevel: "high",
      }, config);
    },
  });
  return { state, open: (options = {}) => open({ systemPrompt: "system contract", ...options }) };
}

test("preferred exact selection, no tools/thinking/retries, correction context and cumulative usage", async () => {
  const { open, state } = harness({ adapter: { preferredModel: name(preferred) } });
  const session = await open();
  try {
    assert.equal(session.model, name(preferred));
    assert.equal(session.warning, undefined);
    await session.complete("initial JSON");
    await session.complete("validator correction");
    assert.deepEqual(state.calls.map((call) => call.context.messages.map((message) => message.role)), [["user"], ["user", "assistant", "user"]]);
    assert.equal(state.calls[1].context.messages[0].content, "initial JSON");
    assert.equal(state.calls[1].context.messages[2].content, "validator correction");
    for (const { context, request } of state.calls) {
      assert.equal(context.systemPrompt, "system contract");
      assert.deepEqual(context.tools, []);
      assert.deepEqual(Object.keys(request).sort(), ["maxRetries", "signal", "toolChoice", "transport"]);
      assert.equal(request.toolChoice, "none");
      assert.equal(request.transport, "sse");
      assert.equal(request.maxRetries, 0);
      assert.equal(Object.hasOwn(request, "reasoning"), false);
    }
    assert.equal(session.usage.input, 20);
    assert.equal(session.usage.totalTokens, 36);
    assert.equal(session.usage.cost.total, 0.2);
    await assert.rejects(session.complete("third"), /one sequential correction/);
    assert.equal(state.settings[0].directory, getAgentDir());
    assert.deepEqual(state.settings[0].config, { projectTrusted: false });
    assert.equal(state.setups[0].allowModelNetwork, false);
  } finally { await session.close(); }
  assert.equal(state.setups[0].signal.aborted, true);
  await assert.rejects(session.complete("closed"), /closed/);
  await session.close();
});

test("fallback and global default refresh on every open, including missing authentication", async () => {
  const { open, state } = harness({ available: [fallback], adapter: { preferredModel: name(preferred), agentDir: "/custom/pi" } });
  const first = await open();
  assert.equal(first.warning, "Preferred model unavailable. Started with Pi's default: other/nested/model.");
  await first.close();
  const next = { ...fallback, id: "new-default" };
  state.defaultModel = next;
  state.available = [next];
  const second = await open();
  assert.equal(second.model, name(next));
  await second.close();
  state.available = [preferred, next];
  const third = await open();
  assert.equal(third.model, name(preferred));
  assert.equal(third.warning, undefined);
  await third.close();
  assert.equal(state.setups.length, 3);
  assert.equal(state.setups[0].authPath, "/custom/pi/auth.json");
  assert.equal(state.setups[0].modelsPath, "/custom/pi/models.json");
  assert.notEqual(state.setups[0].signal, state.setups[1].signal);
});

test("environment preferred is exact, no prefix or automatic default selection", async () => {
  const previous = process.env.BROWSER_TABS_AGENT_MODEL;
  try {
    process.env.BROWSER_TABS_AGENT_MODEL = name(fallback);
    const session = await harness().open();
    assert.equal(session.model, name(fallback));
    await session.close();
    process.env.BROWSER_TABS_AGENT_MODEL = "other/nested";
    await assert.rejects(harness({ defaultModel: undefined }).open(), /global default are unavailable/);
  } finally {
    if (previous === undefined) delete process.env.BROWSER_TABS_AGENT_MODEL;
    else process.env.BROWSER_TABS_AGENT_MODEL = previous;
  }
});

for (const defaultModel of [undefined, preferred, { provider: "missing", id: "missing" }]) {
  test(`missing/identical unavailable default fails before inference: ${defaultModel?.provider}`, async () => {
    const { open, state } = harness({ available: [], defaultModel });
    await assert.rejects(open(), /global default are unavailable/);
    assert.equal(state.calls.length, 0);
  });
}
for (const useFallback of [false, true]) {
  test(`thinking off unsupported fails visibly, fallback=${useFallback}`, async () => {
    const model = { ...(useFallback ? fallback : preferred), reasoning: true, thinkingLevelMap: { off: null } };
    const { open, state } = harness({ available: [model], defaultModel: model, adapter: { preferredModel: name(preferred) } });
    await assert.rejects(open(), /does not support thinking off/);
    assert.equal(state.calls.length, 0);
  });
}

for (const response of [
  ...["length", "toolUse", "error", "aborted", "pending", "deferred"].map((stopReason) => answer({ stopReason, errorMessage: "SECRET provider detail" })),
  answer({ content: [{ type: "toolCall", name: "shell", arguments: { command: "SECRET" } }] }),
  answer({ content: [{ type: "text", text: "ok" }, { type: "toolCall", name: "shell" }] }),
  answer({ content: [{ type: "thinking", thinking: "SECRET" }] }),
  answer({ content: [{ type: "text", text: "é".repeat(128 * 1024) }] }),
  answer({ content: [{ type: "text", text: "" }] }),
  answer({ errorMessage: "SECRET refusal" }),
  answer({ content: [{ type: "text", text: "{}" }, { type: "refusal", refusal: "SECRET" }] }),
]) {
  test(`reject unsafe/incomplete response ${response.stopReason}/${response.content[0]?.type}/${response.content[0]?.text?.length}`, async () => {
    const { open, state } = harness({ respond: () => response });
    const session = await open();
    await assert.rejects(session.complete("input"), (error) => {
      assert.doesNotMatch(error.stack, /SECRET/);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(state.calls.length, 1);
    assert.equal(state.setups[0].signal.aborted, true);
    assert.equal(session.usage.totalTokens, 18);
    await session.close();
  });
}

test("provider failure never falls back and never leaks secrets", async () => {
  const { open, state } = harness({ respond: () => { throw new Error("SECRET api key and prompt"); } });
  const session = await open();
  await assert.rejects(session.complete("input"), { message: "Model request failed" });
  await assert.rejects(session.complete("retry"), { message: "Model request failed" });
  assert.equal(state.calls.length, 1);
  await session.close();
});

for (const problem of ["configError", "settingsError", "availabilityError"]) {
  test(`setup errors sanitized: ${problem}`, async () => {
    const { open, state } = harness({ [problem]: new Error("SECRET") });
    await assert.rejects(open(), (error) => !error.stack.includes("SECRET") && !error.cause);
    assert.equal(state.calls.length, 0);
  });
}

test("pre-aborted input never creates runtime and does not expose abort reason", async () => {
  const { open, state } = harness();
  await assert.rejects(open({ signal: AbortSignal.abort(new Error("SECRET")) }), { message: "Model request cancelled" });
  assert.equal(state.setups.length, 0);
});

test("abort closes active request even if provider ignores signal", async () => {
  const controller = new AbortController();
  const { open, state } = harness({ respond: () => new Promise(() => {}) });
  const session = await open({ signal: controller.signal });
  const pending = session.complete("input");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.calls.length, 1);
  controller.abort(new Error("SECRET"));
  await assert.rejects(pending, /cancelled/);
  assert.equal(state.setups[0].signal.aborted, true);
  await assert.rejects(session.complete("next"), /cancelled/);
  await session.close();
});

for (const stage of ["setup", "first", "correction", "idle"]) {
  test(`whole-stage deadline covers ${stage}`, async () => {
    const { open, state } = harness({ adapter: { timeoutMs: 30 }, ...(stage === "setup" ? { setup: () => new Promise(() => {}) } : {}) });
    if (stage === "setup") {
      await assert.rejects(open(), /deadline exceeded/);
    } else {
      const session = await open();
      if (stage === "correction") await session.complete("first");
      if (stage === "idle") await new Promise((resolve) => setTimeout(resolve, 50));
      state.respond = () => new Promise(() => {});
      await assert.rejects(session.complete("input"), /deadline exceeded/);
      await session.close();
    }
    assert.equal(state.setups[0].signal.aborted, true);
  });
}

test("close aborts in-flight completion and concurrent calls cannot enter context", async () => {
  const { open } = harness({ respond: () => new Promise(() => {}) });
  const session = await open();
  const pending = session.complete("first");
  await assert.rejects(session.complete("parallel"), /sequential correction/);
  await session.close();
  await assert.rejects(pending, /closed/);
});

test("installed 1.5.2 ModelRuntime forwards tool-free/off options to an offline provider", async () => {
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { createProvider, envApiKeyAuth, InMemoryCredentialStore, InMemoryModelsStore, createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("offline-test", async () => ({ type: "api_key", key: "offline-only" }));
  const model = {
    provider: "offline-test", id: "chat", name: "Offline", api: "openai-completions",
    reasoning: true, thinkingLevelMap: { off: "none" }, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000,
  };
  const outgoing = [];
  const runtime = await ModelRuntime.create({
    credentials, modelsPath: null, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false, allowModelNetwork: false,
  });
  runtime.registerNativeProvider(createProvider({
    id: model.provider, models: [model], auth: { apiKey: envApiKeyAuth("Offline", []) },
    api: {
      stream() { assert.fail("Only completeSimple is allowed"); },
      streamSimple(selected, transcript, options) {
        outgoing.push({ selected, transcript, options });
        const stream = createAssistantMessageEventStream();
        stream.end(answer({ api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() }));
        return stream;
      },
    },
  }));
  await runtime.refresh({ allowNetwork: false });
  const open = createPiModel({
    preferredModel: name(model), runtimeFactory: () => runtime,
    settingsFactory: () => SettingsManager.inMemory({}, { projectTrusted: false }),
  });
  const session = await open({ systemPrompt: "Only JSON" });
  try {
    await session.complete("input");
    await session.complete("correction");
    assert.equal(outgoing.length, 2);
    for (const { transcript, options } of outgoing) {
      assert.equal(options.toolChoice, "none");
      assert.equal(options.transport, "sse");
      assert.equal(options.maxRetries, 0);
      assert.equal(Object.hasOwn(options, "reasoning"), false);
      assert.equal(transcript.messages[0].role, "system");
      assert.equal(transcript.messages[0].content, "Only JSON");
      assert.deepEqual(transcript.messages.flatMap((message) => message.toolsAdded ?? []), []);
      assert.equal(transcript.messages.some((message) => message.role === "toolResult"), false);
    }
  } finally { await session.close(); }
});
