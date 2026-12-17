import { join } from "node:path";
import { ModelRuntime, SettingsManager, getAgentDir } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";

const OUTPUT_LIMIT = 256 * 1024;
class ModelError extends Error {}
const fail = (message) => new ModelError(message);
const modelName = (model) => `${model.provider}/${model.id}`;

function addUsage(total, usage) {
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning", "totalTokens"]) {
    if (Number.isFinite(usage?.[key])) total[key] = (total[key] ?? 0) + usage[key];
  }
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"]) {
    if (Number.isFinite(usage?.cost?.[key])) {
      total.cost ??= {};
      total.cost[key] = (total.cost[key] ?? 0) + usage.cost[key];
    }
  }
}

// Factories use the public ModelRuntime.create / SettingsManager.create signatures.
export function createPiModel({
  preferredModel,
  agentDir,
  runtimeFactory = (options) => ModelRuntime.create(options),
  settingsFactory = (cwd, directory, options) => SettingsManager.create(cwd, directory, options),
  timeoutMs = 90_000,
} = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) throw fail("Invalid model deadline");
  return async function openModel({ systemPrompt, signal } = {}) {
    const controller = new AbortController();
    let messages = [];
    let prompt = systemPrompt;
    let timer;
    let terminalError;
    const stop = (error) => {
      terminalError ??= error;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      messages = [];
      prompt = undefined;
      controller.abort();
    };
    const onAbort = () => stop(fail("Model request cancelled"));
    timer = setTimeout(() => stop(fail("Model deadline exceeded")), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    // Race even factories/providers that fail to honor cancellation; never expose their errors.
    async function bounded(operation) {
      if (terminalError) throw terminalError;
      let abort;
      try {
        return await Promise.race([
          Promise.resolve().then(() => {
            if (terminalError) throw terminalError;
            return operation();
          }),
          new Promise((_, reject) => {
            abort = () => reject(terminalError);
            controller.signal.addEventListener("abort", abort, { once: true });
          }),
        ]);
      } finally {
        controller.signal.removeEventListener("abort", abort);
      }
    }

    try {
      if (typeof prompt !== "string") throw fail("Invalid model system prompt");
      const directory = agentDir ?? getAgentDir();
      const settings = await bounded(() => settingsFactory(process.cwd(), directory, { projectTrusted: false }));
      if (settings.drainErrors().length) throw fail("Pi settings configuration is invalid");
      const runtime = await bounded(() => runtimeFactory({
        authPath: join(directory, "auth.json"),
        modelsPath: join(directory, "models.json"),
        modelsStorePath: join(directory, "models-store.json"),
        allowModelNetwork: false,
        signal: controller.signal,
      }));
      if (runtime.getError()) throw fail("Pi model configuration is invalid");
      const available = await bounded(() => runtime.getAvailable(undefined, { signal: controller.signal }));
      if (runtime.getError()) throw fail("Pi model configuration is invalid");
      const preferred = preferredModel ?? process.env.BROWSER_TABS_AGENT_MODEL ?? "openai/gpt-6-luna";
      let selected = available.find((model) => modelName(model) === preferred);
      let warning;
      if (!selected) {
        const { defaultProvider, defaultModel } = settings.getGlobalSettings();
        selected = available.find((model) => model.provider === defaultProvider && model.id === defaultModel);
        if (!selected) throw fail("Preferred model and Pi's global default are unavailable");
        warning = `Preferred model unavailable. Started with Pi's default: ${modelName(selected)}.`;
      }
      if (!getSupportedThinkingLevels(selected).includes("off")) throw fail(`${warning ? "Preferred model unavailable. Pi's global default" : "Preferred model"} ${modelName(selected)} does not support thinking off; no inference started`);
      const usage = {};
      let calls = 0;
      let busy = false;
      return {
        model: modelName(selected),
        ...(warning ? { warning } : {}),
        usage,
        async complete(message) {
          if (terminalError) throw terminalError;
          if (busy || calls >= 2) throw fail("Model allows only an initial request and one sequential correction");
          if (typeof message !== "string") throw fail("Invalid model message");
          busy = true;
          calls++;
          messages = [...messages, { role: "user", content: message, timestamp: Date.now() }];
          try {
            const response = await bounded(() => runtime.completeSimple(selected, {
              systemPrompt: prompt, messages, tools: [],
            }, {
              signal: controller.signal, toolChoice: "none", transport: "sse", maxRetries: 0,
              // In Pi's simple API, omitted reasoning means off (not the string "off").
            }));
            addUsage(usage, response?.usage);
            if (response?.stopReason !== "stop" || response.errorMessage) throw fail("Model did not return a complete response");
            if (!Array.isArray(response.content) || response.content.some((part) => !["text", "thinking"].includes(part.type))) throw fail("Model returned an invalid or tool-call response");
            if (Buffer.byteLength(JSON.stringify(response.content)) > OUTPUT_LIMIT) throw fail("Model output exceeded the response limit");
            const text = response.content.filter((part) => part.type === "text").map((part) => {
              if (typeof part.text !== "string") throw fail("Model returned invalid text");
              return part.text;
            }).join("");
            if (!text.trim()) throw fail("Model returned no text");
            messages = [...messages, response];
            return text;
          } catch (error) {
            const safe = terminalError ?? (error instanceof ModelError ? error : fail("Model request failed"));
            stop(safe);
            throw safe;
          } finally {
            busy = false;
          }
        },
        async close() {
          // ModelRuntime has no session or dispose API; abort owns its request lifetime.
          stop(fail("Model is closed"));
        },
      };
    } catch (error) {
      const safe = terminalError ?? (error instanceof ModelError ? error : fail("Pi model setup failed"));
      stop(safe);
      throw safe;
    }
  };
}
