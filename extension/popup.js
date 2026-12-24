const browserApi = globalThis.browser ?? globalThis.chrome;
const form = document.getElementById("promptForm");
const promptInput = document.getElementById("prompt");
const submitButton = document.getElementById("submit");
const refreshButton = document.getElementById("refresh");
const clearStatusButton = document.getElementById("clearStatus");
const statusEl = document.getElementById("status");
const warningEl = document.getElementById("warning");
let windowId;
let busy = true;
let blocked = true;

function updateControls() {
  submitButton.disabled = busy || blocked || !promptInput.value.trim();
  refreshButton.disabled = busy || windowId === undefined;
  clearStatusButton.disabled = busy || clearStatusButton.hidden;
}

function render(response, isStatus) {
  if (!response || typeof response !== "object") throw new Error("Missing background response.");
  blocked = true;
  const result = response.result;
  clearStatusButton.hidden = !(response.error?.code === "unknown_job" ||
    (response.error?.code === "outcome_unknown" && !result?.jobId));
  if (result?.warning !== undefined) {
    if (typeof result.warning !== "string") throw new Error("Invalid warning.");
    warningEl.textContent = `Warning: ${result.warning}`;
    warningEl.hidden = false;
  }
  if (response.pending === true) {
    statusEl.textContent = "Request pending. Refresh status to check progress; do not submit again.";
  } else if (response.error) {
    if (typeof response.error.code !== "string" ||
        (response.error.detail !== undefined && typeof response.error.detail !== "string")) throw new Error("Invalid error.");
    blocked = response.blocked !== false;
    statusEl.textContent = `Organization error (${response.error.code}): ${response.error.detail ?? "No further detail available."}`;
  } else if (result) {
    if (typeof result.jobId !== "string" || !result.jobId ||
        !["capturing", "planning", "executing", "completed", "stopped", "failed"].includes(result.status)) {
      throw new Error("Invalid job response.");
    }
    blocked = ["capturing", "planning", "executing"].includes(result.status) || response.blocked === true;
    // A completed job's summary already says what changed, or that nothing did.
    const summarized = result.status === "completed" && typeof result.summary === "string" && result.summary !== "";
    statusEl.textContent = summarized ? result.summary : `Organization ${result.status}.`;
    if (result.model !== undefined) {
      if (typeof result.model !== "string") throw new Error("Invalid model.");
      statusEl.textContent += ` Model: ${result.model}.`;
    }
    if (blocked) statusEl.textContent += " Refresh status to check progress. You can close this popup without cancelling the job.";
    else {
      if (result.summary !== undefined) {
        if (typeof result.summary !== "string") throw new Error("Invalid summary.");
        if (!summarized) statusEl.textContent += ` ${result.summary}`;
      }
      const count = (value) => {
        if (value === undefined || value === null) return "unknown";
        if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid count.");
        return value;
      };
      const counts = ` Groups created: ${count(result.groupsCreated)}. Tabs assigned: ${count(result.tabsAssigned)}. Eligible tabs left ungrouped: ${count(result.tabsLeftUngrouped)}.`;
      if (!summarized) statusEl.textContent += counts;
      if (result.error !== undefined) {
        const detail = typeof result.error === "string" ? result.error : result.error?.detail ?? result.error?.code;
        if (typeof detail !== "string") throw new Error("Invalid job error.");
        statusEl.textContent += ` ${detail}`;
      }
    }
  } else if (isStatus && (response.pending === false || Object.keys(response).length === 0)) {
    blocked = false;
    statusEl.textContent = "Ready to organize this window.";
  } else {
    throw new Error("Unrecognized background response.");
  }
}

async function send(message, isStatus = false) {
  busy = true;
  updateControls();
  if (!isStatus || message.method === "agent.clear") {
    warningEl.textContent = "";
    warningEl.hidden = true;
  }
  statusEl.textContent = isStatus ? "Checking organization status…" : "Submitting organization preferences…";
  try {
    render(await browserApi.runtime.sendMessage(message), isStatus);
  } catch {
    blocked = true;
    statusEl.textContent = "Organization status unknown. Refresh status before submitting again. No automatic retry was made.";
  } finally {
    busy = false;
    updateControls();
  }
}

promptInput.addEventListener("input", updateControls);
refreshButton.addEventListener("click", () => {
  if (!busy && windowId !== undefined) return send({ method: "agent.status", windowId }, true);
});
clearStatusButton.addEventListener("click", () => {
  if (busy || clearStatusButton.hidden || windowId === undefined) return;
  if (!confirm("Have you inspected the service and this window? Clear the saved uncertain status only? This does not cancel or undo prior work, and will not retry it. Organize tabs will start a new job.")) return;
  return send({ method: "agent.clear", windowId, confirmed: true }, true);
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  const prompt = promptInput.value.trim();
  if (busy || blocked || !prompt) return;
  return send({ method: "agent.submit", windowId, prompt, requestId: crypto.randomUUID() });
});

async function openPopup() {
  try {
    const currentWindow = await browserApi.windows.getCurrent();
    if (!Number.isInteger(currentWindow.id) || currentWindow.id < 0) throw new Error("No current window.");
    windowId = currentWindow.id;
    await send({ method: "agent.status", windowId }, true);
  } catch {
    statusEl.textContent = "Cannot identify this window. Reopen the popup to try again.";
  }
}
openPopup();
