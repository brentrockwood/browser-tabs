import { DEFAULT_SERVICE_PORT, PROTOCOL_VERSION, isValidHandle } from "./protocol.js";

const active = (result) => ["capturing", "planning", "executing"].includes(result?.status);
const terminal = (result) => ["completed", "stopped", "failed"].includes(result?.status);
const failure = (code, detail, blocked = true) => ({ blocked, error: { code, detail } });

// Owns requests outside the popup; closing it never cancels or replays work.
export function createAgentSubmission({ browserApi, getBrowserSessionId, fetchImpl = globalThis.fetch }) {
  const inFlight = new Map();
  const keyFor = (windowId) => `agentSubmission:${windowId}`;
  const save = async (windowId, response) => {
    await browserApi.storage.session.set({ [keyFor(windowId)]: response });
    return response;
  };

  async function savedStatus(windowId) {
    const key = keyFor(windowId);
    const saved = (await browserApi.storage.session.get(key))[key];
    if (saved?.result?.sessionId || saved?.result?.sessionUrl) {
      return failure("prior_version", "This window has a Pi session from a prior version, not a current organization job. It will not be resumed. Inspect the window before starting a new organization job.", false);
    }
    if (saved?.pending) {
      return failure("outcome_unknown", "Submission was interrupted. Inspect the local service and browser state; no automatic retry was made.");
    }
    if (["outcome_unknown", "unknown_job"].includes(saved?.error?.code)) return { ...saved, blocked: true };
    return saved ?? {};
  }

  async function request(path, options, expectedJobId, requestId) {
    const { serviceToken } = await browserApi.storage.local.get("serviceToken");
    if (typeof serviceToken !== "string" || !serviceToken) return failure("not_paired", "Pair the extension in its options page first.", false);
    const http = await fetchImpl(`http://127.0.0.1:${DEFAULT_SERVICE_PORT}${path}`, {
      ...options,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceToken}`, "X-Protocol-Version": String(PROTOCOL_VERSION) },
      signal: AbortSignal.timeout(25000),
    });
    const body = await http.json();
    const text = (value) => {
      if (typeof value !== "string") throw new Error("Invalid text");
      return value.replaceAll(serviceToken, "[redacted]");
    };
    const error = (value) => {
      if (!value || typeof value !== "object" || typeof value.code !== "string" || !value.code) throw new Error("Invalid error");
      return { code: text(value.code), ...(value.detail !== undefined ? { detail: text(value.detail) } : {}) };
    };
    if (body?.protocolVersion !== PROTOCOL_VERSION || typeof body.requestId !== "string" || !body.requestId ||
        !Number.isInteger(http.status) || Boolean(body.result) === Boolean(body.error)) throw new Error("Invalid envelope");
    if (body.error) {
      if (http.status < 400 || http.status > 599) throw new Error("Invalid HTTP status");
      return { blocked: body.error.code === "unknown_job", error: error(body.error) };
    }
    const result = body.result;
    if (http.status !== (expectedJobId ? 200 : 202) ||
        (!expectedJobId && body.requestId !== requestId) ||
        typeof result.jobId !== "string" || !result.jobId.trim() || result.jobId.length > 200 || result.jobId.includes(serviceToken) ||
        (result.operations !== undefined && !Array.isArray(result.operations)) ||
        (expectedJobId && result.jobId !== expectedJobId) || (!active(result) && !terminal(result))) {
      throw new Error("Invalid job response");
    }
    // Store status only, never snapshots, plans, or operation payloads. The
    // summary names the groups that changed, but no tab titles or URLs.
    const clean = { jobId: result.jobId, status: result.status };
    for (const key of ["model", "warning", "summary"]) {
      if (result[key] !== undefined) clean[key] = text(result[key]);
    }
    for (const key of ["groupsCreated", "groupsMerged", "tabsAssigned", "tabsLeftUngrouped"]) {
      if (result[key] === undefined) continue;
      if (!(key === "tabsLeftUngrouped" && result[key] === null) &&
          (!Number.isSafeInteger(result[key]) || result[key] < 0)) throw new Error("Invalid count");
      clean[key] = result[key];
    }
    if (result.error !== undefined) clean.error = typeof result.error === "string" ? text(result.error) : error(result.error);
    return { protocolVersion: PROTOCOL_VERSION, requestId: text(body.requestId), result: clean, blocked: active(clean) };
  }

  async function status(windowId) {
    const saved = await savedStatus(windowId);
    if (!saved.result?.jobId || (terminal(saved.result) && !saved.error)) return saved;
    let response;
    try {
      response = await request(`/agent/status?jobId=${encodeURIComponent(saved.result.jobId)}`, { method: "GET" }, saved.result.jobId);
    } catch {
      response = failure("outcome_unknown", "Could not read job status. Check the local service and refresh; no automatic retry was made.");
    }
    if (response.error) response = { ...response, blocked: true, result: saved.result };
    else if (saved.result.warning && !response.result.warning) response.result.warning = saved.result.warning;
    return save(windowId, response);
  }

  async function clearStatus(message) {
    const saved = await savedStatus(message.windowId);
    const recoverable = saved.error?.code === "unknown_job" ||
      (saved.error?.code === "outcome_unknown" && !saved.result?.jobId);
    if (message.confirmed !== true || !recoverable) {
      return failure("reset_refused", "Refresh status first. Only an uncertain submission without a job handle or an unknown job can be cleared after inspection.");
    }
    // Forget status only; never replay, cancel, or infer that prior work had no effects.
    return save(message.windowId, {});
  }

  async function submit(message) {
    const { windowId, prompt, requestId } = message;
    const saved = await savedStatus(windowId);
    if (saved.blocked || active(saved.result)) return { ...saved, blocked: true };
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 8000 ||
        typeof requestId !== "string" || !requestId || requestId.length > 200) {
      return failure("invalid_params", "Enter organization preferences of 1–8,000 characters and a valid request ID.", false);
    }
    let response;
    try {
      await browserApi.windows.get(windowId);
      const browserSessionId = await getBrowserSessionId();
      await save(windowId, { pending: true });
      response = await request("/agent/submit", {
        method: "POST", body: JSON.stringify({ browserSessionId, windowId, prompt: prompt.trim(), requestId }),
      }, undefined, requestId);
    } catch {
      response = failure("outcome_unknown", "Could not confirm submission. Inspect the local service and browser state; the job may have started. No automatic retry was made.");
    }
    return save(windowId, response);
  }

  return async function route(message, sender) {
    // Only the extension's own popup can submit work, never a content script.
    if (sender?.id !== browserApi.runtime.id || sender?.url !== browserApi.runtime.getURL("popup.html")) {
      return failure("forbidden", "Organization requests are only accepted from the toolbar popup.");
    }
    if (!isValidHandle(message.windowId)) return failure("invalid_params", "A valid window ID is required.");
    if (!["agent.submit", "agent.status", "agent.clear"].includes(message.method)) return failure("invalid_params", "Unknown organization method.");
    if (inFlight.has(message.windowId)) return { pending: true };
    const work = message.method === "agent.status" ? status(message.windowId) :
      message.method === "agent.clear" ? clearStatus(message) : submit(message);
    inFlight.set(message.windowId, work);
    try { return await work; }
    finally { inFlight.delete(message.windowId); }
  };
}
