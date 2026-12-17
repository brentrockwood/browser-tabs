import { TAB_GROUP_ID_NONE, isValidHandle } from "../extension/protocol.js";
import { validateOrganizationPlan } from "./organization-plan.mjs";

function relevant(snapshot) {
  return {
    browserSessionId: snapshot.browserSessionId,
    windowId: snapshot.windowId,
    tabs: snapshot.tabs.map(({ tabId, windowId, title, url, pinned, groupId }) =>
      ({ tabId, windowId, title, url, pinned, groupId })).sort((a, b) => a.tabId - b.tabId),
    groups: snapshot.groups.map(({ groupId, windowId, title, color }) =>
      ({ groupId, windowId, title, color })).sort((a, b) => a.groupId - b.groupId),
  };
}

export async function executeOrganization(snapshot, plan, { readSnapshot, call }) {
  const checked = validateOrganizationPlan(snapshot, plan);
  const initial = relevant(snapshot);
  let expected = structuredClone(initial);
  let observed = initial;
  let groupsCreated = 0;
  let tabsAssigned = 0;
  const operations = [];
  const eligible = new Set(initial.tabs.filter((tab) => !tab.pinned && tab.groupId === TAB_GROUP_ID_NONE).map((tab) => tab.tabId));

  function finish(status, error) {
    const sameScope = observed?.browserSessionId === initial.browserSessionId && observed?.windowId === initial.windowId;
    const tabsLeftUngrouped = sameScope
      ? observed.tabs.filter((tab) => eligible.has(tab.tabId) && tab.groupId === TAB_GROUP_ID_NONE).length
      : null;
    const leftovers = tabsLeftUngrouped === null ? "unknown" : String(tabsLeftUngrouped);
    return {
      status,
      summary: `${status === "completed" ? "Completed" : "Stopped"}: ${groupsCreated} groups created and ${tabsAssigned} tabs assigned by acknowledged operations; ${leftovers} eligible tabs left ungrouped in the last observation.${error ? ` ${error}` : ""}`,
      groupsCreated, tabsAssigned, tabsLeftUngrouped, operations,
      ...(error ? { error } : {}),
      ...(observed ? { observed } : {}),
    };
  }

  async function read() {
    observed = null;
    observed = relevant(await readSnapshot());
  }

  async function failedMutation(error) {
    try {
      await read();
    } catch {
      error += " Readback unavailable; current state is unknown.";
    }
    return finish("stopped", error);
  }

  if (!checked.valid) return finish("stopped", `Invalid plan: ${checked.reason}`);
  // Copy before the first await so caller-owned objects cannot change the validated work.
  const work = [
    ...plan.newGroups.map((group) => ({ method: "browser.create_tab_group", params: structuredClone(group) })),
    ...plan.existingGroups.map((group) => ({ method: "browser.move_tabs", params: structuredClone(group) })),
  ];
  for (let index = 0; index <= work.length; index++) {
    try {
      await read();
    } catch {
      return finish("stopped", "Snapshot unavailable; current state is unknown.");
    }
    if (JSON.stringify(observed) !== JSON.stringify(relevant(expected))) {
      return finish("stopped", "Snapshot mismatch: relevant browser state changed; no further mutations attempted.");
    }
    if (index === work.length) return finish("completed");

    const { method, params } = work[index];
    params.browserSessionId = initial.browserSessionId;
    const operation = { method, params: structuredClone(params) };
    operations.push(operation);
    let result;
    try {
      result = await call(method, structuredClone(params));
      operation.result = result;
    } catch (error) {
      operation.error = String(error?.message ?? error);
      return failedMutation("Mutation threw; its effect is unknown. No retry attempted.");
    }
    if (result?.status !== "ok") {
      const effect = result?.changed === false ? "reported no change" : result?.changed === true ? "reported a partial change" : "has an unknown effect";
      return failedMutation(`Mutation ${effect}. No retry attempted.`);
    }

    const creating = method === "browser.create_tab_group";
    const group = result.group;
    const destination = creating ? group?.groupId : params.groupId;
    const metadata = creating ? params : expected.groups.find((entry) => entry.groupId === destination);
    if (!group || !isValidHandle(destination) || group.groupId !== destination ||
        group.windowId !== initial.windowId || group.title !== metadata.title || group.color !== metadata.color ||
        (creating && expected.groups.some((entry) => entry.groupId === destination)) ||
        !Array.isArray(result.tabs) || result.tabs.length !== params.tabIds.length ||
        new Set(result.tabs.map((tab) => tab.tabId)).size !== params.tabIds.length ||
        !result.tabs.every((tab) => params.tabIds.includes(tab.tabId) && tab.groupId === destination && tab.windowId === initial.windowId)) {
      return failedMutation("Mutation observation did not match the plan; its effect is unconfirmed. No retry attempted.");
    }
    if (creating) {
      expected.groups.push({ groupId: destination, windowId: initial.windowId, title: params.title, color: params.color });
      groupsCreated++;
    }
    for (const tab of expected.tabs) {
      if (params.tabIds.includes(tab.tabId)) tab.groupId = destination;
    }
    tabsAssigned += params.tabIds.length;
  }
}
