import { MAX_TAB_IDS, TAB_GROUP_ID_NONE, isValidHandle } from "../extension/protocol.js";
import { findSameNameGroups } from "./organization-merge.mjs";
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

const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const listed = (entries) => entries.map(({ title, tabs }) => `${title?.trim() || "Unnamed group"} (${tabs})`).join(", ");

// `merges` lists same-name groups to combine: {groupId, fromGroupIds}.
// `leftoverNote` says why the plan leaves tabs ungrouped.
export async function executeOrganization(snapshot, plan, { readSnapshot, call, merges = [], leftoverNote = "" }) {
  const checked = validateOrganizationPlan(snapshot, plan);
  const initial = relevant(snapshot);
  let expected = structuredClone(initial);
  let observed = initial;
  let groupsCreated = 0;
  let groupsMerged = 0;
  let emptiedGroups = 0; // counted as merged once a snapshot shows them gone
  let tabsAssigned = 0;
  // Acknowledged work by destination, for the summary.
  const done = { created: [], added: [], merged: [] };
  const operations = [];
  const eligible = new Set(initial.tabs.filter((tab) => !tab.pinned && tab.groupId === TAB_GROUP_ID_NONE).map((tab) => tab.tabId));

  function finish(status, error) {
    const sameScope = observed?.browserSessionId === initial.browserSessionId && observed?.windowId === initial.windowId;
    const tabsLeftUngrouped = sameScope
      ? observed.tabs.filter((tab) => eligible.has(tab.tabId) && tab.groupId === TAB_GROUP_ID_NONE).length
      : null;
    return {
      status,
      summary: summarize(status, tabsLeftUngrouped, error),
      groupsCreated, groupsMerged, tabsAssigned, tabsLeftUngrouped, operations,
      ...(error ? { error } : {}),
      ...(observed ? { observed } : {}),
    };
  }

  function summarize(status, tabsLeftUngrouped, error) {
    const completed = status === "completed";
    const parts = [];
    if (done.created.length) parts.push(`Created ${plural(done.created.length, "group")}: ${listed(done.created)}.`);
    if (done.added.length) parts.push(`Added loose tabs to existing groups: ${listed(done.added)}.`);
    if (done.merged.length) parts.push(`Merged same-name groups, tabs moved: ${listed(done.merged)}.`);
    if (!parts.length) parts.push(completed ? "Nothing changed." : "No changes were confirmed.");
    if (tabsLeftUngrouped === null) parts.push("Loose tabs remaining: unknown.");
    else if (completed && eligible.size === 0) parts.push("There were no loose tabs to sort: every tab is pinned or already in a group.");
    else if (tabsLeftUngrouped > 0) {
      parts.push(`${plural(tabsLeftUngrouped, "loose tab")} left ungrouped${completed && leftoverNote ? `: ${leftoverNote}` : ""}.`);
    }
    if (error) parts.push(error);
    return `${completed ? "" : "Stopped early. "}${parts.join(" ")}`;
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
  // Only the merges the snapshot itself implies are accepted.
  const allowedMerges = findSameNameGroups(snapshot).map((merge) => JSON.stringify(merge));
  if (new Set(merges.map((merge) => JSON.stringify(merge))).size !== merges.length ||
      !merges.every((merge) => allowedMerges.includes(JSON.stringify(merge)))) {
    return finish("stopped", "Invalid plan: merges must combine same-name groups in the window");
  }
  // Copy before the first await so caller-owned objects cannot change the validated work.
  const work = [
    ...plan.newGroups.map((group) => ({ method: "browser.create_tab_group", params: structuredClone(group) })),
    ...plan.existingGroups.map((group) => ({ method: "browser.move_tabs", params: structuredClone(group) })),
    // Loose tabs first, then merges. Moving a group's last tab removes the group.
    ...merges.flatMap(({ groupId, fromGroupIds }) => fromGroupIds.flatMap((fromGroupId) => {
      const tabIds = initial.tabs.filter((tab) => tab.groupId === fromGroupId).map((tab) => tab.tabId);
      return Array.from({ length: Math.ceil(tabIds.length / MAX_TAB_IDS) }, (_, part) => ({
        method: "browser.move_tabs", params: { groupId, tabIds: tabIds.slice(part * MAX_TAB_IDS, (part + 1) * MAX_TAB_IDS) },
        fromGroupId,
      }));
    })),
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
    groupsMerged += emptiedGroups;
    emptiedGroups = 0;
    if (index === work.length) return finish("completed");

    const { method, params, fromGroupId } = work[index];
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
    const record = (entries) => {
      const entry = entries.find((existing) => existing.groupId === destination);
      if (entry) entry.tabs += params.tabIds.length;
      else entries.push({ groupId: destination, title: metadata.title, tabs: params.tabIds.length });
    };
    if (fromGroupId === undefined) {
      tabsAssigned += params.tabIds.length;
      record(creating ? done.created : done.added);
    } else {
      record(done.merged);
      if (!expected.tabs.some((tab) => tab.groupId === fromGroupId)) {
        expected.groups = expected.groups.filter((entry) => entry.groupId !== fromGroupId);
        emptiedGroups++;
      }
    }
  }
}
