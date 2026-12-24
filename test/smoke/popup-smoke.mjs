#!/usr/bin/env node
// Run: node test/smoke/popup-smoke.mjs
// Uses chrome-harness.mjs detection (CHROME_PATH / CHROMIUM_PATH) and
// SMOKE_HEADLESS=false for headed runs. No real model adapter is imported.
// Exit 2: missing runtime/browser; exit 1: smoke failure; exit 0: pass.
import { findSameNameGroups } from "../../service/organization-merge.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { DEFAULT_SERVICE_PORT } from "../../extension/protocol.js";
import { createService } from "../../service/server.mjs";
import { createTabMoveLog } from "../../service/tab-move-log.mjs";
import {
  connectCdp, createAndWaitForTab, evaluate, findChromeExecutable,
  findExtensionServiceWorker, findPageTarget, launchChrome, stageExtension,
  terminateChrome, waitForChromeReady,
} from "./chrome-harness.mjs";

async function waitFor(label, check) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function main() {
  const chromePath = findChromeExecutable();
  if (typeof WebSocket !== "function" || !chromePath) {
    console.error("SMOKE_BLOCKED: requires Node's native WebSocket and Chromium; set CHROME_PATH or CHROMIUM_PATH to an extension-capable binary.");
    process.exitCode = 2;
    return;
  }

  const workDir = await mkdtemp(join(tmpdir(), "browser-tabs-popup-smoke-"));
  const token = randomBytes(32).toString("hex");
  const expected = {
    model: "smoke/fallback-model",
    warning: "Preferred model unavailable; using smoke/fallback-model.",
  };
  const prompt = "Smoke test: organize only this isolated window";
  const dispatches = [];
  let finishDispatch;
  let successfulFixture;
  const dispatchGate = new Promise((resolve) => { finishDispatch = resolve; });
  const movesPath = join(workDir, "tab-moves.jsonl");
  const service = createService({
    credentialToken: token, host: "127.0.0.1", port: 0, saveTabMoves: createTabMoveLog({ path: movesPath }),
    planOrganization: async ({ snapshot, preferences, onSelection }) => {
      dispatches.push({ snapshot, preferences });
      onSelection(expected);
      await dispatchGate;
      if (successfulFixture) {
        const { newTabIds, existingGroupId, addedTabId } = successfulFixture;
        const assigned = new Set([...newTabIds, addedTabId]);
        return { ...expected, attempts: 1, merges: findSameNameGroups(snapshot), plan: {
          newGroups: [{ title: "Smoke topic", color: "blue", tabIds: newTabIds }],
          existingGroups: [{ groupId: existingGroupId, tabIds: [addedTabId] }],
          leaveUngrouped: snapshot.tabs.filter((tab) => !tab.pinned && tab.groupId === -1 && !assigned.has(tab.tabId))
            .map((tab) => ({ tabId: tab.tabId, reason: "Unrelated smoke tab" })),
        } };
      }
      return { ...expected, attempts: 1, plan: { newGroups: [], existingGroups: [],
        leaveUngrouped: snapshot.tabs.filter((tab) => !tab.pinned && tab.groupId === -1).map((tab) => ({ tabId: tab.tabId, reason: "Smoke test leaves tabs unchanged" })) } };
    },
  });
  let listening = false;
  let launched;
  let worker;
  let popup;
  try {
    const { port } = await service.listen();
    listening = true;
    assert.notEqual(port, DEFAULT_SERVICE_PORT, "must never use the user's service port");
    const stagingDir = await stageExtension(fileURLToPath(new URL("../../extension/", import.meta.url)), workDir);
    const protocolPath = join(stagingDir, "protocol.js");
    const protocol = await readFile(protocolPath, "utf8");
    const declaration = `export const DEFAULT_SERVICE_PORT = ${DEFAULT_SERVICE_PORT};`;
    assert.equal(protocol.split(declaration).length, 2, "expected one service-port declaration");
    await writeFile(protocolPath, protocol.replace(declaration, `export const DEFAULT_SERVICE_PORT = ${port};`));
    const manifest = JSON.parse(await readFile(join(stagingDir, "manifest.json"), "utf8"));
    const userDataDir = join(workDir, "profile");
    launched = launchChrome(chromePath, { userDataDir, stagingDir, headless: process.env.SMOKE_HEADLESS !== "false" });
    const ready = await waitForChromeReady(launched, userDataDir);
    assert.ok(ready.port, `Chrome did not start: ${ready.spawnError?.message ?? ready.exitCode}; ${launched.getStderr()}`);
    const found = await findExtensionServiceWorker(ready.port, manifest.name);
    worker = found.cdp;

    // Observe the real transport without replacing fetch, runtime messaging,
    // WebSocket handling, or any browser operation.
    const requests = [];
    const responses = [];
    const inbound = [];
    const outbound = [];
    const socketErrors = [];
    worker.on("Network.webSocketFrameError", ({ errorMessage }) => socketErrors.push(errorMessage));
    worker.on("Network.requestWillBeSent", ({ request }) => {
      if (request.url === `http://127.0.0.1:${port}/agent/submit`) requests.push(request);
    });
    worker.on("Network.responseReceived", ({ response }) => {
      if (response.url === `http://127.0.0.1:${port}/agent/submit`) responses.push(response);
    });
    for (const [event, frames] of [["Network.webSocketFrameReceived", inbound], ["Network.webSocketFrameSent", outbound]]) {
      worker.on(event, ({ response }) => {
        if (response.opcode === 1) frames.push(JSON.parse(response.payloadData));
      });
    }
    await worker.send("Network.enable");
    await evaluate(worker, `chrome.storage.local.set(${JSON.stringify({ serviceToken: token })})`);
    try {
      await waitFor("extension pairing", () => service.getState().extensionConnected);
    } catch (error) {
      const state = await evaluate(worker, "globalThis.__browserTabsServiceClientState?.()");
      throw new Error(`${error.message}; client state: ${state}; socket errors: ${JSON.stringify(socketErrors)}; inbound: ${JSON.stringify(inbound)}`, { cause: error });
    }

    const popupUrl = `chrome-extension://${new URL(found.target.url).hostname}/popup.html`;
    const openPopup = async () => {
      const tab = await createAndWaitForTab(worker, popupUrl);
      const target = await findPageTarget(ready.port, popupUrl);
      popup = await connectCdp(target.webSocketDebuggerUrl);
      await popup.send("Runtime.enable");
      return tab;
    };
    const tab = await openPopup();
    await waitFor("ready popup", () => evaluate(popup, 'document.getElementById("status").textContent === "Ready to organize this window."'));
    assert.equal(dispatches.length, 0);
    await evaluate(popup, `(() => {
      const input = document.getElementById("prompt");
      input.value = ${JSON.stringify(prompt)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const button = document.getElementById("submit");
      if (button.disabled) throw new Error("Submit is disabled");
      button.click();
    })()`);

    await waitFor("in-flight dispatch", () => dispatches.length === 1);
    popup.close();
    popup = undefined;
    await evaluate(worker, `chrome.tabs.remove(${tab.id})`);
    finishDispatch();
    await waitFor("saved response after popup closed", () => evaluate(worker, `chrome.storage.session.get("agentSubmission:${tab.windowId}").then(value => Boolean(value["agentSubmission:${tab.windowId}"]?.result))`));
    const activeTab = await openPopup();
    assert.equal(activeTab.windowId, tab.windowId);

    const readResult = () => evaluate(popup, `(() => {
      const status = document.getElementById("status");
      const warning = document.getElementById("warning");
      return { status: status.textContent, warning: warning.textContent,
        warningHidden: warning.hidden, hasSessionLink: Boolean(document.getElementById("session")) };
    })()`);
    const accepted = await waitFor("accepted popup result", async () => {
      const result = await readResult();
      if (!result.status.startsWith("Organization stopped.")) {
        await evaluate(popup, 'document.getElementById("refresh").click()');
        return false;
      }
      return result;
    });
    assert.ok(accepted.status.includes(expected.model));
    assert.ok(accepted.status.includes("Snapshot mismatch"), "closing the popup tab changes this synthetic window and must stop execution");
    assert.equal(accepted.warning, `Warning: ${expected.warning}`);
    assert.equal(accepted.warningHidden, false);
    assert.equal(accepted.hasSessionLink, false);

    const sessionId = await evaluate(worker, 'chrome.storage.session.get("browserSessionId").then(value => value.browserSessionId)');
    assert.equal(typeof sessionId, "string");
    assert.ok(sessionId.length > 0);
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].snapshot.browserSessionId, sessionId);
    assert.equal(dispatches[0].snapshot.windowId, tab.windowId);
    assert.equal(dispatches[0].preferences, prompt);
    await waitFor("HTTP and WebSocket observations", () => responses.length && outbound.some(frame => frame.type === "response"));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    const submitted = JSON.parse(requests[0].postData);
    assert.deepEqual(submitted, { browserSessionId: sessionId, windowId: tab.windowId, prompt, requestId: submitted.requestId });
    assert.match(submitted.requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(responses.map(response => response.status), [202]);
    const preflights = inbound.filter(frame => frame.type === "request");
    assert.ok(preflights.length >= 4);
    assert.ok(preflights.every(frame => ["browser.list_tabs", "browser.list_tab_groups"].includes(frame.method)), "no mutations expected");
    const firstTabs = preflights.find(frame => frame.method === "browser.list_tabs");
    assert.deepEqual(firstTabs.params, { browserSessionId: sessionId, windowId: tab.windowId });
    const replies = outbound.filter(frame => frame.type === "response" && frame.id === firstTabs.id);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].result.status, "ok");
    assert.equal(replies[0].result.browserSessionId, sessionId);
    assert.equal(replies[0].result.windowId, tab.windowId);
    assert.ok(replies[0].result.tabs.some(entry => entry.tabId === tab.id && entry.url === popupUrl));

    popup.close();
    popup = undefined;
    await evaluate(worker, `chrome.tabs.remove(${activeTab.id})`);
    const reopened = await openPopup();
    assert.equal(reopened.windowId, tab.windowId);
    await waitFor("persisted status after reopening", async () => {
      const result = await readResult();
      return result.status.startsWith("Organization stopped.") && result;
    });
    assert.deepEqual(await readResult(), accepted);
    assert.equal(dispatches.length, 1, "reopening must not dispatch again");
    assert.equal(requests.length, 1, "reopening must not POST again");
    assert.equal(inbound.filter(frame => frame.type === "request").length, preflights.length);
    // Exercise real execution only in this disposable profile, with a deterministic plan.
    successfulFixture = await evaluate(worker, `(async () => {
      const tabs = [];
      for (let i = 0; i < 7; i++) tabs.push(await chrome.tabs.create({ windowId: ${tab.windowId}, url: "about:blank", active: false, pinned: i === 4 }));
      const existingGroupId = await chrome.tabs.group({ tabIds: [tabs[2].id, tabs[5].id] });
      await chrome.tabGroups.update(existingGroupId, { title: "Existing smoke group", color: "green" });
      const duplicateGroupId = await chrome.tabs.group({ tabIds: [tabs[6].id] });
      await chrome.tabGroups.update(duplicateGroupId, { title: "existing smoke group", color: "red" });
      return { newTabIds: [tabs[0].id, tabs[1].id], existingGroupId, memberTabId: tabs[2].id, addedTabId: tabs[3].id, pinnedTabId: tabs[4].id, secondMemberTabId: tabs[5].id, duplicateGroupId, duplicateTabId: tabs[6].id };
    })()`);
    await waitFor("synthetic tabs loaded", () => evaluate(worker, `chrome.tabs.query({ windowId: ${tab.windowId} }).then(tabs => tabs.every(tab => tab.status === "complete"))`));
    const beforeIds = await evaluate(worker, `chrome.tabs.query({ windowId: ${tab.windowId} }).then(tabs => tabs.map(tab => tab.id).sort((a, b) => a - b))`);
    await evaluate(popup, 'document.getElementById("submit").click()');
    const completed = await waitFor("completed organization", async () => {
      const result = await readResult();
      if (!result.status.startsWith("Created 1 group")) {
        await evaluate(popup, 'document.getElementById("refresh").click()');
        return false;
      }
      return result;
    });
    assert.ok(completed.status.startsWith("Created 1 group: Smoke topic (2). Added loose tabs to existing groups: Existing smoke group (1). Merged same-name groups, tabs moved: Existing smoke group (1)."), completed.status);
    const afterTabs = await evaluate(worker, `chrome.tabs.query({ windowId: ${tab.windowId} })`);
    assert.deepEqual(afterTabs.map(tab => tab.id).sort((a, b) => a - b), beforeIds, "all tabs must survive");
    const findTab = id => afterTabs.find(tab => tab.id === id);
    const newGroupId = findTab(successfulFixture.newTabIds[0]).groupId;
    assert.notEqual(newGroupId, -1);
    assert.notEqual(newGroupId, successfulFixture.existingGroupId);
    assert.equal(findTab(successfulFixture.newTabIds[1]).groupId, newGroupId);
    assert.equal(findTab(successfulFixture.addedTabId).groupId, successfulFixture.existingGroupId);
    assert.equal(findTab(successfulFixture.memberTabId).groupId, successfulFixture.existingGroupId);
    assert.equal(findTab(successfulFixture.secondMemberTabId).groupId, successfulFixture.existingGroupId);
    assert.equal(findTab(successfulFixture.duplicateTabId).groupId, successfulFixture.existingGroupId, "the duplicate group must be merged");
    assert.equal(findTab(successfulFixture.pinnedTabId).pinned, true);
    assert.equal(findTab(successfulFixture.pinnedTabId).groupId, -1);
    const groups = await evaluate(worker, `chrome.tabGroups.query({ windowId: ${tab.windowId} })`);
    assert.equal(groups.find(group => group.id === newGroupId).title, "Smoke topic");
    assert.equal(groups.find(group => group.id === successfulFixture.existingGroupId).title, "Existing smoke group");
    assert.ok(!groups.some(group => group.id === successfulFixture.duplicateGroupId), "the emptied group must be gone");
    const assignedIds = new Set([successfulFixture.secondMemberTabId, successfulFixture.duplicateTabId, ...successfulFixture.newTabIds, successfulFixture.addedTabId, successfulFixture.memberTabId]);
    assert.ok(afterTabs.filter(tab => !assignedIds.has(tab.id)).every(tab => tab.groupId === -1));
    assert.equal(dispatches.length, 2);
    assert.equal(requests.length, 2, "each job must submit exactly once");

    // Manual tab moves. Calling the browser directly, not through the service,
    // is what a person's drag looks like to the extension.
    const listMoves = async () => {
      const text = await readFile(movesPath, "utf8").catch(() => "");
      return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    };
    const settled = () => delay(3000); // past the tracker's two-second quiet period
    const summary = (moves) => moves.map(({ tabId, from, to }) => [tabId, from.groupTitle, to.groupTitle, from.windowId === to.windowId]);
    await settled();
    assert.deepEqual(await listMoves(), [], "Organize's own changes must not be recorded as manual moves");

    await evaluate(worker, `chrome.tabs.remove([${successfulFixture.secondMemberTabId}, ${successfulFixture.duplicateTabId}])`);
    const [firstId, secondId] = successfulFixture.newTabIds;
    const { memberTabId, addedTabId, existingGroupId } = successfulFixture;
    const expectedMoves = [];
    const step = async (action, moves) => {
      const value = await evaluate(worker, action);
      await settled();
      expectedMoves.push(...moves);
      assert.deepEqual(summary(await listMoves()), expectedMoves, action);
      return value;
    };
    await step(`chrome.tabs.group({ groupId: ${existingGroupId}, tabIds: [${firstId}] })`, [[firstId, "Smoke topic", "Existing smoke group", true]]);
    await step(`chrome.tabs.ungroup(${firstId})`, [[firstId, "Existing smoke group", null, true]]);
    const otherWindowId = await step(`chrome.windows.create({ tabId: ${firstId} }).then(window => window.id)`, [[firstId, null, null, false]]);
    await step(`chrome.tabs.move(${secondId}, { windowId: ${otherWindowId}, index: -1 })`, [[secondId, "Smoke topic", null, false]]);
    // A whole group changing windows is one move per tab.
    await step(`chrome.tabGroups.move(${existingGroupId}, { windowId: ${otherWindowId}, index: -1 }).then(() => null)`,
      [memberTabId, addedTabId].map((id) => [id, "Existing smoke group", "Existing smoke group", false]));
    // Reordering within a group is not a move, nor is opening a tab.
    await step(`chrome.tabs.move(${addedTabId}, { index: -1 }).then(() => chrome.tabs.group({ groupId: ${existingGroupId}, tabIds: [${addedTabId}] })).then(() => chrome.tabs.create({ windowId: ${otherWindowId}, url: "about:blank", active: false })).then(() => null)`, []);
    await evaluate(worker, `chrome.storage.session.set({ "agentSubmission:${tab.windowId}": { blocked: true, error: { code: "outcome_unknown", detail: "Synthetic lost submission response" } } })`);
    await evaluate(popup, 'document.getElementById("refresh").click()');
    await waitFor("explicit recovery offered", () => evaluate(popup, '!document.getElementById("clearStatus").hidden && !document.getElementById("clearStatus").disabled'));
    await popup.send("Page.enable");
    let dialogHandled;
    popup.on("Page.javascriptDialogOpening", () => {
      dialogHandled = popup.send("Page.handleJavaScriptDialog", { accept: true });
    });
    await evaluate(popup, 'document.getElementById("clearStatus").click()');
    assert.ok(dialogHandled, "recovery must require the native confirmation dialog");
    await dialogHandled;
    await waitFor("recovered without replay", () => evaluate(popup, 'document.getElementById("status").textContent === "Ready to organize this window." && !document.getElementById("submit").disabled'));
    assert.equal(dispatches.length, 2);
    assert.equal(requests.length, 2, "clearing uncertain status must not POST");
    console.log("SMOKE_PASS: popup -> service -> planner -> executor; fallback warning, stale-state stop, closure survival, persisted status, successful create/add, protected pins/memberships, leftovers, tab conservation, confirmed recovery without replay, and capture of manual tab moves (but not Organize's own) verified in a disposable profile without model calls.");
  } finally {
    finishDispatch();
    popup?.close();
    worker?.close();
    try {
      if (launched?.chrome.pid) await terminateChrome(launched.chrome, launched.exitedEarly);
    } finally {
      try {
        if (listening) await service.close();
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    }
  }
}

main().catch((error) => {
  console.error("SMOKE_FAIL:", error);
  process.exitCode = 1;
});
