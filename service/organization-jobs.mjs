import { organizationTimings, timeOrganizationStage } from "./organization-timing.mjs";
import { randomUUID } from "node:crypto";
import { executeOrganization } from "./organization-executor.mjs";

export async function readOrganizationSnapshot(target, call) {
  const params = { browserSessionId: target.browserSessionId, windowId: target.windowId };
  const [tabs, groups] = await Promise.all([
    call("browser.list_tabs", params), call("browser.list_tab_groups", params),
  ]);
  for (const result of [tabs, groups]) {
    if (result.status !== "ok") throw new Error(`Cannot capture window: ${result.code ?? result.status}`);
    if (result.truncated || result.returnedCount !== result.totalCount) throw new Error("Cannot organize a truncated window snapshot");
    if (result.browserSessionId !== params.browserSessionId || result.windowId !== params.windowId) throw new Error("Browser session/window changed during capture");
  }
  const groupIds = new Set(groups.groups.map((group) => group.groupId));
  if (groupIds.size !== groups.groups.length || new Set(tabs.tabs.map((tab) => tab.tabId)).size !== tabs.tabs.length ||
      groups.groups.some((group) => group.windowId !== params.windowId) ||
      tabs.tabs.some((tab) => tab.windowId !== params.windowId || (tab.groupId !== -1 && !groupIds.has(tab.groupId)))) {
    throw new Error("Inconsistent window snapshot; nothing changed");
  }
  return { ...params, tabs: tabs.tabs, groups: groups.groups };
}

// Retain only bounded job metadata, never window snapshots or browsing history.
export function createOrganizationJobs({ planner, call }) {
  const jobs = new Map();
  const activeWindows = new Map();
  let closed = false;
  const view = (job) => structuredClone(job.result);

  async function start(target) {
    if (closed) throw new Error("Service is shutting down");
    const key = `${target.browserSessionId}:${target.windowId}`;
    if (activeWindows.has(key)) throw new Error("An organization job is already running for this window");
    if (activeWindows.size >= 4) throw new Error("Four organization jobs are already running; try again after one finishes");
    const jobId = randomUUID();
    const controller = new AbortController();
    const timings = organizationTimings();
    const result = { jobId, status: "capturing", requestId: target.requestId, timings };
    const job = { result, controller };
    activeWindows.set(key, job);
    jobs.set(jobId, job);
    if (jobs.size > 100) {
      for (const [id, old] of jobs) {
        if (!["capturing", "planning", "executing"].includes(old.result.status)) { jobs.delete(id); break; }
      }
    }
    const guardedCall = async (method, params) => {
      controller.signal.throwIfAborted();
      if (closed) throw new Error("Service is shutting down");
      return call(method, params);
    };
    const readSnapshot = () => readOrganizationSnapshot(target, guardedCall);
    // Keep capture/model/execution outside the HTTP request lifetime.
    job.work = (async () => {
      const started = performance.now();
      try {
        const snapshot = await timeOrganizationStage(timings, "captureMs", readSnapshot);
        result.status = "planning";
        const planned = await planner({ snapshot, preferences: target.prompt, signal: controller.signal, timings,
          onSelection: ({ model, warning }) => Object.assign(result, { model, ...(warning ? { warning } : {}) }),
        });
        controller.signal.throwIfAborted();
        Object.assign(result, { model: planned.model, attempts: planned.attempts, ...(planned.warning ? { warning: planned.warning } : {}),
          ...(planned.classification ? { classification: planned.classification } : {}) });
        result.status = "executing";
        const execution = await timeOrganizationStage(timings, "executionMs", () =>
          executeOrganization(snapshot, planned.plan, {
            readSnapshot, call: guardedCall, merges: planned.merges, leftoverNote: planned.leftoverNote,
          }));
        const { status, summary, groupsCreated, groupsMerged, tabsAssigned, tabsLeftUngrouped, operations, error } = execution;
        const counts = planned.classification;
        const labelled = counts ? ` Labels: ${counts.rules} by host rule, ${counts.cache} from cache, ${counts.model} by model, ${counts.unclassified} unclassified.` : "";
        Object.assign(result, { status, summary: `${summary}${labelled}`, groupsCreated, groupsMerged, tabsAssigned, tabsLeftUngrouped, operations, ...(error ? { error } : {}) });
      } catch (error) {
        Object.assign(result, { status: "failed", error: { code: "organization_failed", detail: error.message },
          summary: "Organization stopped. No automatic retry was made. Refresh browser state before submitting again." });
      } finally {
        timings.totalMs = Math.max(0, performance.now() - started);
        activeWindows.delete(key);
      }
    })();
    return view(job);
  }

  function get(jobId) {
    const job = jobs.get(jobId);
    return job ? view(job) : null;
  }

  function close() {
    closed = true;
    for (const job of activeWindows.values()) job.controller.abort(new Error("Service shut down; job will not resume"));
  }
  return { start, get, close };
}
