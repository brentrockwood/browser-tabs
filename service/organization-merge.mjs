const normalized = (title) => (title ?? "").trim().toLowerCase();

// Finds groups in the window that share a name (ignoring case and surrounding
// spaces). The group with the most tabs is kept, the first listed on a tie, so
// the fewest tabs move. Unnamed groups never match each other.
export function findSameNameGroups(snapshot) {
  const sizes = new Map();
  for (const tab of snapshot.tabs) sizes.set(tab.groupId, (sizes.get(tab.groupId) ?? 0) + 1);
  const byName = new Map();
  for (const group of snapshot.groups) {
    const name = normalized(group.title);
    if (!name || group.windowId !== snapshot.windowId || !sizes.has(group.groupId)) continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(group.groupId);
  }
  return [...byName.values()].filter((ids) => ids.length > 1).map((ids) => {
    const groupId = ids.reduce((best, id) => sizes.get(id) > sizes.get(best) ? id : best);
    return { groupId, fromGroupIds: ids.filter((id) => id !== groupId) };
  });
}
