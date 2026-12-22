# Architecture and security

## Components

```text
local programs <-> HTTP service <-> WebSocket <-> WebExtension <-> browser
```

The WebExtension is the browser adapter. It owns every browser API call, session and handle checks, and the state rules for the five browser changes. The Node.js service (`service/`) owns the local boundary: authentication, protocol checks, request bounds, and validation of everything the extension sends back. The service persists the pairing token, the label cache, and the manual tab moves. The popup keeps the last submission status per window in browser-session storage. The optional [toolbar organization path](toolbar-agent.md) calls a tool-free model through the Pi SDK, then applies only a validated grouping plan. Job records are bounded and memory-only.

The request and result contract lives in `extension/protocol.js` and is shared by both sides: the service applies the same request validators before forwarding a change, and the extension applies them again before acting.

## Local boundary

The service binds to `127.0.0.1` and accepts only the exact `Host: 127.0.0.1:<listening port>`, which defeats DNS rebinding before any route runs. Every `/api/*` request needs the pairing token and the protocol version. The extension's WebSocket must present a Chrome or Firefox extension origin and authenticate with the same token before any request is sent to it.

There is one credential and one permission level. The token is 32 random bytes stored in `~/.browser-tabs/credential` with user-only permissions, created race-safely on first start and reused afterwards. It is never embedded in extension or release artifacts.

The extension's `runtime.onMessage` listener serves the five reads, plus `agent.submit` and `agent.status` restricted to its own toolbar popup. Direct browser changes still arrive only over the authenticated service connection. The pairing token also authorizes organization jobs. The model receives no browser credential or tools. Window scope and allowed grouping operations are enforced by the planner validator and deterministic executor, not merely by model instructions.

## Untrusted content

Titles, URLs, page text, history entries, and extension responses are untrusted input. Browser results carry a schema version, the browser-session ID, the source operation, a capture timestamp, and an explicit status with a stable code when it is not `ok`. The service checks each result's envelope and method-specific shape before returning it. For a change, it also checks that a reported change belongs to the requested session, tab identity, destination window/group, and pinned state; anything else becomes `invalid_extension_response` with an unknown outcome.

## Sessions and bounds

Window, tab, and group IDs are handles within one browser session. The session ID lives in `storage.session`, so a browser restart rotates it. Requests with an old or missing session get `stale_session`; handles that no longer resolve get `stale_handle`. Neither is ever retargeted.

Lists, history scans, page text, request bodies, response sizes, and the request rate are bounded (see the README for the numbers). History pagination is deterministic while history is unchanged, and reports `incomplete` rather than silently omitting entries when its scan ceiling is reached.

## Change model

The five changes share one contract:

1. The service authenticates the request, bounds and validates its body, and forwards it once.
2. The extension checks the session, re-validates the request, and re-reads the tabs and group involved.
3. Current-state rules are applied: grouping rejects pinned tabs, pinning rejects grouped tabs, and a destination group must be in the requested window. No-op updates are refused.
4. Each mutation call is attempted once. Creating a tab in a group requires `tabs.create` then `tabs.group`; creating a group may require a follow-up `tabGroups.update` for title/color. Follow-up failure reports the existing change as incomplete, without retry or rollback.
5. It reads the result back and reports what the browser shows.

Every outcome says whether the browser changed: `false` (refused before the call), `true` (the call resolved; `incomplete` if a follow-up step or the read-back did not complete), or `null` (attempted, effect unknown). Nothing is retried, because a lost answer may hide a change that already happened.

## Manual tab moves

`extension/tab-moves.js` records tabs moved by hand. Browser events carry neither the old group nor who made the change, so they only schedule a comparison. After two quiet seconds the tracker compares every tab's window and group with the placements it last stored in `storage.session`, and adds the differences to a bounded list in `storage.local`.

The extension sends that list over the authenticated WebSocket after each comparison, on connecting, and with each heartbeat. `service/tab-move-log.mjs` appends the moves to `tab-moves.jsonl` in the data directory, and the service then answers with their IDs. Only then does the extension forget them. A lost message or answer means they are sent again, and the service skips IDs already in the file.

The dispatcher runs the extension's own grouping changes inside the tracker. It first records any manual move still waiting, then accepts the changed tabs' new placements without recording them. A manual move of the same tab during that one call is absorbed with it. Tracking failures are logged and never affect the change.

## Toolbar organization pipeline

`service/organization-jobs.mjs` captures complete tab/group state and owns asynchronous jobs. `organization-planner.mjs` compacts the input and requests JSON; `organization-plan.mjs` requires exactly-once coverage of unpinned, ungrouped tabs. Plans can create groups, add eligible tabs to existing groups, or leave them alone. Existing memberships and pinned tabs are protected. Full validation, with at most one correction, finishes before execution.

`service/pi-model.mjs` uses Pi SDK `ModelRuntime.completeSimple`, not an agent session. It loads existing global Pi config/auth from the normal agent directory, without agent resources, extensions, shell, tools, or Pi Web. The preferred model is `BROWSER_TABS_AGENT_MODEL` (default `openai/gpt-6-luna`). Only missing/unavailable preference before inference permits the current global default, with a visible warning. Thinking off is required for either selection; there is no inference retry or fallback after inference begins. Trusted Pi credential/configuration commands and credential refresh remain normal authentication behavior.

The compact input strips URL credentials, queries, and fragments, but still sends preferences, titles, host/path metadata, and group context to the provider. Browser Tabs writes no snapshots, transcripts, or temporary files. In-flight model context and job records stay in memory; retained operation results may contain browser metadata. Provider retention is outside this local guarantee.

`organization-executor.mjs` validates the plan again and compares relevant browser state before every mutation and after the last. Mismatch or uncertain/partial failure stops execution, with readback after a failed mutation and no replay or rollback. A sequence is not atomic; the check-to-write race remains.

Authenticated `POST /agent/submit` accepts the unchanged `{browserSessionId, windowId, prompt, requestId}` body and returns HTTP 202 with `{jobId, status, requestId}`. Authenticated `GET /agent/status?jobId=...` returns progress and optional model, warning, attempts, summary, counts, operations, and error. Statuses are `capturing`, `planning`, `executing`, `completed`, `stopped`, and `failed`. At most four jobs run globally, one per window, with 100 records retained. Restart or eviction returns `unknown_job`; no work resumes. The popup shows service-owned status only, without a Pi link.

## Known limits

- One local user and one connected browser profile.
- No remote access or multi-user hosting.
- Tab-group changes depend on Chromium's tab-group APIs; Firefox reports them unsupported.
- Browser APIs offer no atomic read-and-change. The extension re-reads immediately before its one call, but a change made by hand in between is not detected.
- Tabs cannot be moved between windows or reordered, and a group's collapsed state cannot be changed.
