import { MAX_TAB_MOVES_HELD, MAX_TAB_MOVE_TITLE_LENGTH, MAX_TAB_MOVE_URL_LENGTH, TAB_GROUP_ID_NONE, tabGroupMembership } from "./protocol.js";

const PLACEMENTS_KEY = "tabPlacements";
const MOVES_KEY = "tabMoves";
const DEFAULT_SETTLE_MS = 2000;
// How long a move into an unnamed group is held back for the group to be named.
const GROUP_NAME_WAIT_MS = 60_000;

// Records tabs moved between groups or windows by hand. Browser events say
// neither where a tab came from nor who moved it, and a single drag can pass
// through other groups and a temporary window. So events only trigger a
// comparison: once they have been quiet for `settleMs`, every tab's current
// window and group is compared with the last known placement, and each
// difference is one move.
//
// The extension's own changes go through `duringOwnChange`, which folds their
// effect into the known placements, so they never show up as a difference. A
// change made by another extension, or by the browser itself, cannot be told
// apart from a manual one.
//
// Placements live in storage.session: like tab IDs they mean nothing after a
// browser restart, but they must survive service-worker eviction. Moves wait in
// storage.local, oldest dropped first, until the service has saved them (see
// sendTabMoves in service-client.js).
export function createTabMoveTracker({ browserApi, getBrowserSessionId, settleMs = DEFAULT_SETTLE_MS, log = () => {} }) {
  const { local, session } = browserApi.storage;
  let timer = null;
  let ownChanges = 0;
  let manualMovesRecorded;
  let onRecorded = () => {};
  let queue = Promise.resolve();

  // Every read-modify-write of placements or moves runs one at a time.
  function enqueue(work) {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }

  function logFailure(error) {
    log(`tab move tracking failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  async function readBrowser() {
    const [tabs, groups] = await Promise.all([
      browserApi.tabs.query({ windowType: "normal" }),
      browserApi.tabGroups ? browserApi.tabGroups.query({}) : [],
    ]);
    // Private browsing is never written to disk.
    const tracked = tabs.filter((tab) => !tab.incognito);
    return {
      tabs: tracked,
      placements: {
        tabs: Object.fromEntries(tracked.map((tab) => [tab.id, { windowId: tab.windowId, groupId: tabGroupMembership(tab) }])),
        groups: Object.fromEntries(groups.map((group) => [group.id, { title: group.title ?? "", color: group.color ?? null }])),
      },
    };
  }

  async function readPlacements() {
    return (await session.get([PLACEMENTS_KEY]))[PLACEMENTS_KEY];
  }

  async function readMoves() {
    const moves = (await local.get([MOVES_KEY]))[MOVES_KEY];
    return Array.isArray(moves) ? moves : [];
  }

  function describe({ windowId, groupId }, groups) {
    const group = groupId === TAB_GROUP_ID_NONE ? undefined : groups[groupId];
    return { windowId, groupId, groupTitle: group?.title ?? null, groupColor: group?.color ?? null };
  }

  async function recordMoves() {
    const known = await readPlacements();
    const { tabs, placements } = await readBrowser();
    if (known) {
      const browserSessionId = await getBrowserSessionId();
      const moved = [];
      for (const tab of tabs) {
        const from = known.tabs[tab.id];
        const to = placements.tabs[tab.id];
        // A tab seen for the first time was opened, not moved.
        if (!from || (from.windowId === to.windowId && from.groupId === to.groupId)) continue;
        moved.push({
          id: crypto.randomUUID(),
          movedAt: new Date().toISOString(),
          browserSessionId,
          tabId: tab.id,
          url: tab.url?.slice(0, MAX_TAB_MOVE_URL_LENGTH) ?? null,
          title: tab.title?.slice(0, MAX_TAB_MOVE_TITLE_LENGTH) ?? null,
          from: describe(from, known.groups),
          to: describe(to, placements.groups),
        });
      }
      // A new group is usually named after the tab is already in it, so the
      // first name a group gets is added to the moves into it still held here.
      const named = (groupId) => known.groups[groupId]?.title === "" && placements.groups[groupId]?.title;
      const anyNamed = Object.keys(placements.groups).some(named);
      if (moved.length > 0 || anyNamed) {
        const earlier = (await readMoves()).map((move) =>
          anyNamed && move.browserSessionId === browserSessionId && move.to.groupTitle === "" && named(move.to.groupId)
            ? { ...move, to: { ...move.to, groupTitle: placements.groups[move.to.groupId].title } }
            : move,
        );
        await local.set({ [MOVES_KEY]: [...earlier, ...moved].slice(-MAX_TAB_MOVES_HELD) });
      }
    }
    await session.set({ [PLACEMENTS_KEY]: placements });
  }

  // Accepts the current placement of `tabIds` without recording a move. Group
  // names already known are left for recordMoves to compare.
  async function acceptPlacements(tabIds) {
    const known = await readPlacements();
    if (!known) return;
    const { placements } = await readBrowser();
    for (const id of tabIds) {
      if (placements.tabs[id]) known.tabs[id] = placements.tabs[id];
    }
    await session.set({ [PLACEMENTS_KEY]: { tabs: known.tabs, groups: { ...placements.groups, ...known.groups } } });
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (ownChanges > 0) schedule();
      else enqueue(recordMoves).then(onRecorded).catch(logFailure);
    }, settleMs);
  }

  // Runs one of the extension's own changes to `tabIds`. Manual moves still
  // waiting to settle are recorded first, so they are not absorbed with it.
  // Overlapping changes all wait for that one recording: a change made while it
  // is still reading the browser would be mistaken for a manual move.
  // Tracking problems are logged and never affect the change itself.
  async function duringOwnChange(tabIds, change) {
    ownChanges += 1;
    try {
      if (ownChanges === 1) manualMovesRecorded = enqueue(recordMoves).catch(logFailure);
      await manualMovesRecorded;
      return await change();
    } finally {
      await enqueue(() => acceptPlacements(tabIds)).catch(logFailure);
      ownChanges -= 1;
    }
  }

  // Must be called while the worker's script first runs, so that these events
  // can wake a terminated worker. `recorded` runs after each comparison.
  function start(recorded) {
    onRecorded = recorded;
    browserApi.tabs.onCreated?.addListener(schedule);
    browserApi.tabs.onAttached?.addListener(schedule);
    browserApi.tabs.onUpdated?.addListener((_tabId, changes) => {
      if (changes.groupId !== undefined) schedule();
    });
    browserApi.tabGroups?.onUpdated?.addListener(schedule);
    schedule();
  }

  // The held moves that are ready to be saved, oldest first.
  function pending() {
    return enqueue(async () =>
      (await readMoves()).filter((move) => move.to.groupTitle !== "" || Date.now() - Date.parse(move.movedAt) >= GROUP_NAME_WAIT_MS),
    );
  }

  // Forgets moves the service has saved.
  function saved(ids) {
    return enqueue(async () => {
      const done = new Set(ids);
      await local.set({ [MOVES_KEY]: (await readMoves()).filter((move) => !done.has(move.id)) });
    });
  }

  return { start, duringOwnChange, pending, saved };
}
