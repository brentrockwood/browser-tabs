import {
  MAX_GROUP_TITLE_LENGTH, MAX_TAB_IDS, MAX_TAB_GROUPS_RETURNED,
  TAB_GROUP_COLORS, TAB_GROUP_ID_NONE, isValidHandle,
  normalizeCreateTabGroupRequest, normalizeMoveTabsRequest,
} from "../extension/protocol.js";

const object = (properties) => ({
  type: "object", additionalProperties: false, required: Object.keys(properties), properties,
});
const handle = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const tabIds = { type: "array", minItems: 1, maxItems: MAX_TAB_IDS, uniqueItems: true, items: handle };
export const ORGANIZATION_PLAN_SCHEMA = object({
  newGroups: { type: "array", items: object({
    title: { type: "string", minLength: 1, maxLength: MAX_GROUP_TITLE_LENGTH, pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f]+$" },
    color: { type: "string", enum: [...TAB_GROUP_COLORS] }, tabIds,
  }) },
  existingGroups: { type: "array", items: object({ groupId: handle, tabIds }) },
  leaveUngrouped: { type: "array", items: object({ tabId: handle, reason: { type: "string", minLength: 1, maxLength: 200 } }) },
});

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

// Snapshot completeness and provenance are checked by the capture boundary.
export function validateOrganizationPlan(snapshot, plan) {
  const invalid = (reason) => ({ valid: false, reason });
  if (!exactKeys(plan, ["newGroups", "existingGroups", "leaveUngrouped"]) ||
      ![plan.newGroups, plan.existingGroups, plan.leaveUngrouped].every(Array.isArray)) {
    return invalid("plan must contain exactly newGroups, existingGroups, and leaveUngrouped arrays");
  }
  if (snapshot.groups.length + plan.newGroups.length > MAX_TAB_GROUPS_RETURNED) {
    return invalid(`the resulting group count exceeds ${MAX_TAB_GROUPS_RETURNED}`);
  }
  const eligible = new Set(snapshot.tabs.filter((tab) =>
    tab.windowId === snapshot.windowId && !tab.pinned && tab.groupId === TAB_GROUP_ID_NONE,
  ).map((tab) => tab.tabId));
  const assigned = new Set();
  const destinations = new Set();
  const assignments = [];
  for (const group of plan.newGroups) {
    if (!exactKeys(group, ["title", "color", "tabIds"]) ||
        typeof group.title !== "string" || !group.title.trim() || typeof group.color !== "string") {
      return invalid("new groups require exactly title, color, and tabIds");
    }
    const checked = normalizeCreateTabGroupRequest(group);
    if (!checked.valid) return invalid(checked.reason);
    assignments.push(...group.tabIds);
  }
  for (const group of plan.existingGroups) {
    if (!exactKeys(group, ["groupId", "tabIds"]) || !isValidHandle(group.groupId)) {
      return invalid("existing groups require exactly groupId and tabIds");
    }
    const checked = normalizeMoveTabsRequest(group);
    if (!checked.valid) return invalid(checked.reason);
    if (!snapshot.groups.some((existing) => existing.groupId === group.groupId && existing.windowId === snapshot.windowId)) {
      return invalid("existing destination is not in the snapshot window");
    }
    if (destinations.has(group.groupId)) return invalid("existing destination must not repeat");
    destinations.add(group.groupId);
    assignments.push(...group.tabIds);
  }
  for (const entry of plan.leaveUngrouped) {
    if (!exactKeys(entry, ["tabId", "reason"]) || !isValidHandle(entry.tabId) ||
        typeof entry.reason !== "string" || !entry.reason.trim() || entry.reason.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(entry.reason)) {
      return invalid("leftovers require exactly tabId and a plain-text reason of 1–200 characters");
    }
    assignments.push(entry.tabId);
  }
  for (const tabId of assignments) {
    if (!eligible.has(tabId)) return invalid(`tab ${tabId} is not eligible`);
    if (assigned.has(tabId)) return invalid(`tab ${tabId} is assigned more than once`);
    assigned.add(tabId);
  }
  if (assigned.size !== eligible.size) return invalid("every eligible tab must be assigned exactly once");
  return { valid: true, plan };
}
