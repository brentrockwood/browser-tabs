import { ORGANIZATION_PLAN_SCHEMA } from "../service/organization-plan.mjs";

export const OLLAMA_SAMPLING = Object.freeze({
  greedy: Object.freeze({ temperature: 0 }),
  neutral: Object.freeze({ temperature: 0, top_p: 1, top_k: 0, min_p: 0, presence_penalty: 0, repeat_penalty: 1 }),
  "qwen-instruct": Object.freeze({ temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5, repeat_penalty: 1 }),
});
const MiB = 1024 * 1024;
const metricKeys = ["total_duration", "load_duration", "prompt_eval_count", "prompt_eval_duration", "eval_count", "eval_duration", "prompt_eval_cached_count"];
class OllamaError extends Error {
  constructor(code, status) { super(status ? `${code} (${status})` : code); this.code = code; if (status) this.status = status; }
}
const fail = (code, status) => new OllamaError(code, status);
function text(value, limit) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > limit) throw fail("OLLAMA_INVALID_INPUT");
  return value;
}

export function createOllamaClient({ baseUrl, fetchImpl = fetch, keepAlive = "30m", timeoutMs = 180000, contextSize = 16384, structuredOutput = true, samplingProfile = "greedy" } = {}) {
  let base;
  try { base = new URL(baseUrl); } catch { throw fail("OLLAMA_INVALID_URL"); }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.href.includes("?") || base.href.includes("#")) throw fail("OLLAMA_INVALID_URL");
  if (!Object.hasOwn(OLLAMA_SAMPLING, samplingProfile) || typeof structuredOutput !== "boolean" || typeof fetchImpl !== "function" || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1 || !Number.isSafeInteger(contextSize) || contextSize <= 0) throw fail("OLLAMA_INVALID_CONFIG");
  text(keepAlive, 128);
  async function request(path, body, signal) {
    const controller = new AbortController();
    const started = performance.now();
    let rejectAbort;
    const aborted = new Promise((_, reject) => { rejectAbort = reject; });
    const abort = (code) => { controller.abort(); rejectAbort(fail(code)); };
    const onAbort = () => abort("OLLAMA_ABORTED");
    const timer = setTimeout(() => abort("OLLAMA_TIMEOUT"), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal?.aborted) throw fail("OLLAMA_ABORTED");
      return await Promise.race([aborted, (async () => {
        const response = await fetchImpl(`${base.href.replace(/\/$/, "")}${path}`, {
          method: body === undefined ? "GET" : "POST", redirect: "error", signal: controller.signal,
          ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
        });
        controller.signal.throwIfAborted();
        if (!response.ok || response.redirected) throw fail("OLLAMA_HTTP_ERROR", response.status);
        if (Number(response.headers.get("content-length")) > 32 * MiB) throw fail("OLLAMA_BODY_LIMIT");
        const reader = response.body.getReader();
        const cancel = () => { void reader.cancel().catch(() => {}); };
        controller.signal.addEventListener("abort", cancel, { once: true });
        const chunks = []; let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > 32 * MiB) throw fail("OLLAMA_BODY_LIMIT");
            chunks.push(value);
          }
        } finally { controller.signal.removeEventListener("abort", cancel); cancel(); }
        controller.signal.throwIfAborted();
        const data = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
        if (!data || typeof data !== "object" || Array.isArray(data) || Object.hasOwn(data, "error")) throw fail("OLLAMA_INVALID_RESPONSE");
        const metrics = Object.fromEntries(metricKeys.filter((key) => Number.isFinite(data[key]) && data[key] >= 0).map((key) => [key, data[key]]));
        return { data, metrics, wallMs: performance.now() - started };
      })()]);
    } catch (error) {
      controller.abort();
      throw error instanceof OllamaError ? error : fail("OLLAMA_REQUEST_FAILED");
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
  }
  return {
    async get(path) {
      if (!["/api/version", "/api/tags", "/api/ps"].includes(path)) throw fail("OLLAMA_INVALID_PATH");
      return (await request(path)).data;
    },
    async show(model) { return (await request("/api/show", { model: text(model, 1024) })).data; },
    async embed(model, input) {
      text(model, 1024);
      const inputs = typeof input === "string" ? [input] : input;
      if (!Array.isArray(inputs) || !inputs.length || inputs.length > 2000) throw fail("OLLAMA_INVALID_INPUT");
      let bytes = 0;
      for (const item of inputs) bytes += Buffer.byteLength(text(item, 8192));
      if (bytes > 2 * MiB) throw fail("OLLAMA_INVALID_INPUT");
      const { data, metrics, wallMs } = await request("/api/embed", { model, input, truncate: false, keep_alive: keepAlive });
      if (!Array.isArray(data.embeddings) || data.embeddings.length !== inputs.length) throw fail("OLLAMA_INVALID_EMBEDDINGS");
      const dimension = data.embeddings[0]?.length;
      const vectors = data.embeddings.map((vector) => {
        if (!Array.isArray(vector) || !dimension || vector.length !== dimension || !vector.every(Number.isFinite)) throw fail("OLLAMA_INVALID_EMBEDDINGS");
        let scale = 0;
        for (const value of vector) scale = Math.max(scale, Math.abs(value));
        if (!scale) throw fail("OLLAMA_INVALID_EMBEDDINGS");
        const norm = Math.sqrt(vector.reduce((sum, value) => sum + (value / scale) ** 2, 0));
        return vector.map((value) => (value / scale) / norm);
      });
      return { vectors, metrics, wallMs };
    },
    openModel(model, { systemPrompt, signal, onMetrics } = {}) {
      text(model, 1024); text(systemPrompt, 512 * 1024);
      let messages = [{ role: "system", content: systemPrompt }];
      let calls = 0; let busy = false; let closed = false;
      const controller = new AbortController();
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const close = () => { closed = true; messages = []; controller.abort(); };
      return {
        model: `ollama/${model}`,
        async complete(message) {
          if (closed || busy || calls >= 2) throw fail("OLLAMA_SESSION_UNAVAILABLE");
          text(message, 512 * 1024);
          busy = true; calls++;
          try {
            const user = { role: "user", content: message };
            const { data, metrics, wallMs } = await request("/api/chat", {
              model, messages: [...messages, user], format: structuredOutput ? ORGANIZATION_PLAN_SCHEMA : "json",
              stream: false, think: false, tools: [], keep_alive: keepAlive, truncate: false, shift: false,
              options: { ...OLLAMA_SAMPLING[samplingProfile], num_ctx: contextSize, num_predict: 4096 },
            }, combined);
            const reply = data.message;
            onMetrics?.({ metrics, wallMs, completion: { done: data.done === true,
              reason: typeof data.done_reason === "string" && /^[a-z_]{1,32}$/.test(data.done_reason) ? data.done_reason : "unknown",
              contentBytes: typeof reply?.content === "string" ? Buffer.byteLength(reply.content) : null } });
            if (data.done !== true || data.done_reason !== "stop" || (reply?.thinking != null && reply.thinking !== "") || reply?.role !== "assistant" || typeof reply.content !== "string" || !reply.content.trim() || Buffer.byteLength(reply.content) > 256 * 1024 || (reply.tool_calls != null && (!Array.isArray(reply.tool_calls) || reply.tool_calls.length)) || (reply.images != null && (!Array.isArray(reply.images) || reply.images.length))) throw fail("OLLAMA_INVALID_COMPLETION");
            messages.push(user, { role: "assistant", content: reply.content });
            return reply.content;
          } catch (error) { close(); throw error instanceof OllamaError ? error : fail("OLLAMA_REQUEST_FAILED"); }
          finally { busy = false; }
        },
        close,
      };
    },
  };
}
