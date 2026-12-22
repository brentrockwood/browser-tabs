#!/usr/bin/env node
// Development service CLI: `start` (foreground), `status`, `stop`, and
// `show-token` (re-display the pairing credential).
//
// `status` and `stop` identify a running service by actually probing the
// port recorded at `start` (GET /health), and `stop` tears it down through
// the authenticated POST /control/stop endpoint — never by signaling a
// recorded PID, which could have been reused by an unrelated process since
// the service that wrote it exited. `start`/`status` are stale-state-safe:
// a port file left over from a crashed/killed previous run is detected by
// the probe failing, not trusted at face value, and is cleaned up.
//
// Usage: node service/cli.mjs <start|status|stop|show-token>

import http from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createService } from "./server.mjs";
import { createPiModel } from "./pi-model.mjs";
import { createOrganizationPlanner } from "./organization-planner.mjs";
import { createCategoryPlanner } from "./organization-classifier.mjs";
import { loadCategoryConfig } from "./organization-categories.mjs";
import { createClassificationCache } from "./classification-cache.mjs";
import { createTabMoveLog } from "./tab-move-log.mjs";
import { getDataDir, loadOrCreateCredential } from "./credential.mjs";
import { DEFAULT_SERVICE_PORT, PROTOCOL_VERSION } from "../extension/protocol.js";

// Shared with the extension's fixed WebSocket target (see
// extension/service-client.js) so the two can never drift apart.
const DEFAULT_PORT = DEFAULT_SERVICE_PORT;
const dataDir = getDataDir();
const pidPath = join(dataDir, "service.pid"); // diagnostic only; never trusted for identity/liveness
const portPath = join(dataDir, "service.port");

async function readNumberFile(path) {
  try {
    const value = Number((await readFile(path, "utf8")).trim());
    return Number.isInteger(value) ? value : null;
  } catch {
    return null;
  }
}

function httpGetJson(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: "127.0.0.1", port, path, timeout: 2000, headers: { "x-protocol-version": String(PROTOCOL_VERSION) } },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timed out waiting for the service")));
  });
}

// Confirms a /health body is actually *this project's* service, not merely
// some JSON-returning process that happens to occupy the recorded port:
// requires the matching protocol version, `ok === true`, and the specific
// shape handleHealth() in service/server.mjs actually returns. start/
// status/stop all route through this rather than trusting "valid JSON" or
// "HTTP 200" alone.
export function isOurServiceHealth(body) {
  // Wrapped in Boolean(...) so this always returns a strict boolean (never
  // `undefined`) regardless of how a malformed/unrelated shape short-
  // circuits the chain below — the validation itself is unchanged.
  return Boolean(
    body !== null &&
      typeof body === "object" &&
      body.protocolVersion === PROTOCOL_VERSION &&
      body.ok === true &&
      body.service !== null &&
      typeof body.service === "object" &&
      typeof body.service.startedAt === "number" &&
      body.extension !== null &&
      typeof body.extension === "object" &&
      typeof body.extension.connected === "boolean",
  );
}

async function httpGetOurHealth(port) {
  const body = await httpGetJson(port, "/health");
  if (!isOurServiceHealth(body)) {
    throw new Error(
      `port ${port} answered with JSON that is not this project's service health shape: ${JSON.stringify(body).slice(0, 200)}`,
    );
  }
  return body;
}

function httpControlStop(port, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/control/stop",
        method: "POST",
        timeout: 2000,
        headers: { authorization: `Bearer ${token}`, "x-protocol-version": String(PROTOCOL_VERSION) },
      },
      (res) => {
        res.on("data", () => {});
        res.on("end", () => {
          if (res.statusCode === 200) resolve();
          else reject(new Error(`service responded with status ${res.statusCode}`));
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timed out waiting for the service")));
    req.end();
  });
}

async function cleanupStateFiles() {
  await rm(pidPath, { force: true });
  await rm(portPath, { force: true });
}

async function cmdStart() {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  const existingPort = await readNumberFile(portPath);
  if (existingPort) {
    try {
      await httpGetOurHealth(existingPort);
      console.log(`Service already running on port ${existingPort}. Use "status" or "stop".`);
      return;
    } catch {
      console.log(
        `Found a stale port file for ${existingPort} (nothing responded there, or it is not this project's ` +
          "service); starting fresh.",
      );
      await cleanupStateFiles();
    }
  }
  await runService();
}

// BROWSER_TABS_ORGANIZER selects the planner: "categories" (default) sorts
// tabs into the fixed category list; "freeform" is the original planner that
// follows the popup's preferences text.
async function createPlanner() {
  // Per-session model deadline: the whole job in freeform mode, one batch in
  // categories mode. Defaults to 90 s.
  const openModel = createPiModel({ timeoutMs: Number(process.env.BROWSER_TABS_MODEL_TIMEOUT_MS) || undefined });
  const mode = process.env.BROWSER_TABS_ORGANIZER || "categories";
  if (mode === "freeform") return createOrganizationPlanner({ openModel });
  if (mode !== "categories") throw new Error(`Unknown BROWSER_TABS_ORGANIZER: ${mode}`);
  return createCategoryPlanner({
    openModel,
    config: await loadCategoryConfig(dataDir),
    cache: createClassificationCache({ path: join(dataDir, "classification-cache.json") }),
  });
}

async function runService() {
  const port = Number(process.env.BROWSER_TABS_PORT) || DEFAULT_PORT;

  const { token, created } = await loadOrCreateCredential(dataDir);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("Shutting down...");
    await service.close();
    await cleanupStateFiles();
    process.exit(0);
  };

  const saveTabMoves = createTabMoveLog({ path: join(dataDir, "tab-moves.jsonl") });
  const service = createService({
    credentialToken: token,
    port,
    host: "127.0.0.1",
    onControlStop: shutdown,
    planOrganization: await createPlanner(),
    saveTabMoves: (moves) =>
      saveTabMoves(moves).catch((error) => {
        console.error(`Could not save tab moves; the extension will send them again: ${error.message}`);
        throw error;
      }),
  });
  const address = await service.listen();

  await writeFile(portPath, String(address.port), "utf8");
  await writeFile(pidPath, String(process.pid), "utf8");

  console.log(`Browser Tabs service listening on http://127.0.0.1:${address.port} (loopback only).`);
  if (created) {
    console.log("First run: generated a new pairing credential.");
    console.log(`Pairing token (paste into the extension's options page): ${token}`);
    console.log('Not printed again by default; re-display it with "show-token" if needed.');
  } else {
    console.log("Using the existing pairing credential; the extension does not need to re-pair.");
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function cmdStatus() {
  const port = await readNumberFile(portPath);
  if (!port) {
    console.log("Service: not running");
    return;
  }
  try {
    const body = await httpGetOurHealth(port);
    console.log(`Service: running (port ${port})`);
    console.log(`Extension connected: ${body.extension.connected}`);
  } catch (error) {
    console.log(`Service: not running (stale state for port ${port} cleaned up: ${error.message})`);
    await cleanupStateFiles();
  }
}

async function cmdStop() {
  const port = await readNumberFile(portPath);
  if (!port) {
    console.log("Service: not running");
    await cleanupStateFiles();
    return;
  }

  // Confirm it is actually this project's service before doing anything
  // else: an arbitrary JSON-returning process sitting on the recorded port
  // is treated the same as nothing being there at all, not as "our
  // service responded 200 so the stop worked."
  try {
    await httpGetOurHealth(port);
  } catch (error) {
    console.log(`Service: not running (port ${port} is not this project's service: ${error.message})`);
    await cleanupStateFiles();
    return;
  }

  const { token } = await loadOrCreateCredential(dataDir);
  try {
    await httpControlStop(port, token);
    console.log(`Stop requested on port ${port}; the service is shutting itself down.`);
    await cleanupStateFiles();
  } catch (error) {
    // The service was just confirmed to be ours and running; a failed stop
    // request here is transient (auth hiccup, timeout, etc.), not evidence
    // it is gone. Leave the recorded port/pid in place so a retry (or
    // `status`) still has something accurate to work with, rather than
    // discarding state that may still be the only record of a service
    // that is, in fact, still running.
    console.log(
      `Found the service on port ${port} but could not complete an authenticated stop request (${error.message}); ` +
        "it is probably still running. Not clearing recorded state; try again, or end it manually.",
    );
  }
}

async function cmdShowToken() {
  const { token } = await loadOrCreateCredential(dataDir);
  console.log(token);
}

const [, , command] = process.argv;
switch (command) {
  case "start":
    await cmdStart();
    break;
  case "status":
    await cmdStatus();
    break;
  case "stop":
    await cmdStop();
    break;
  case "show-token":
    await cmdShowToken();
    break;
  default:
    console.error("Usage: node service/cli.mjs <start|status|stop|show-token>");
    process.exitCode = 1;
}
