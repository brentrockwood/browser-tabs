# Browser Tabs

Browser Tabs makes a person's own browser available to local programs as a small, typed interface. A WebExtension exposes browser state; a service running as the same user on loopback authenticates callers and validates everything that crosses between them. The browser stays the place where the person browses, and the optional toolbar organizer uses a tool-free model to propose groups for deterministic validation and execution.

The project started larger: a SQLite store of captures and derived records, a review UI, a second scoped token for agents, and preview-then-approve browser actions. In practice that machinery was more than any consumer needed. The [refocus](refocus-plan.md) reduced it to what a caller actually uses: read the browser, and organize tabs into groups directly. The earlier design and its verification record are kept, as history only, in [docs/implementation-history.md](implementation-history.md).

## Scope

Eleven browser methods, one pairing token, the operational `health`, `status`, and `stop`, and an optional [toolbar organization job API](toolbar-agent.md):

```text
browser.list_windows        browser.create_tab_group
browser.list_tabs           browser.update_tab_group
browser.read_tab            browser.move_tabs
browser.list_tab_groups     browser.create_tab
browser.query_history       browser.set_tab_pinned
browser.list_tab_moves
```

The [README](../README.md) documents each request and result. Chrome and Chromium support all eleven; Firefox supports reads (recording only moves between windows), tab creation, and pinning and reports tab-group methods unsupported.

## Trust model

The local service is a trusted, same-user component. It binds only to loopback and keeps its token with user-only permissions. Loopback alone is not authentication — browser pages can reach localhost — so every API request carries the token, the `Host` header must be the exact loopback address, and the extension's WebSocket must come from an extension origin.

The browser is different. Every title, URL, page body, and history entry is untrusted input, returned as data and never treated as instructions. The extension's responses are validated at the service boundary like any other untrusted input.

The organizer sends compact titles, URL host/path metadata, and group context to the configured model provider. URL credentials, queries, and fragments are removed, not all sensitive data. It uses global Pi config/auth through `ModelRuntime.completeSimple`, with no agent sessions, resources, extensions, shell, tools, or Pi Web. Normal trusted Pi authentication commands and credential refresh still apply.

Only unpinned, ungrouped tabs can be assigned, exactly once, to new groups, existing groups, or explicit leftovers. Complete plan validation and at most one correction precede changes. State is rechecked before each write and after the last; failures stop with readback and no retry or rollback. Multi-write jobs are not atomic.

## Protocol rules

- Every request carries a protocol version; incompatible changes require a new one.
- Every named request gets a request ID and either a typed result or a stable error code.
- Browser results carry a browser-session ID, capture time, source operation, and status.
- Window, tab, and group IDs are browser-session handles, never durable identities. Stale sessions and handles are rejected, not retargeted.
- Lists, text, history, and request bodies are bounded.
- Unsupported, not-ready, stale, partial, failed, unknown, disconnected, and internal outcomes stay distinguishable.
- A change is attempted at most once and reports what the browser shows afterwards, including whether anything changed.
- No API accepts page JavaScript, cookies, or debugger commands.

## Status

The refocus is complete; see the plan for its historical verification. The working tree now contains organization-only toolbar jobs, not Pi Web dispatch. The Luna-backed service is active. The updated extension is built; its reload in the user browser remains unverified.

Jobs are asynchronous and nonpersistent, bounded to four active globally, one per window, and 100 retained records. Restarted or expired jobs return `unknown_job` and are not replayed. The model defaults to `openai/gpt-6-luna`; only pre-inference unavailability allows the current global Pi default with a visible warning and thinking off required.

The synthetic evaluation corpus has ten cases (six development, four holdout), 260 quality assertions, and 209 eligible tabs. Reference checks are not model benchmark results. The explicit manual benchmark sends only synthetic fixtures to the actual model, never the browser or executor. Holdout results must not be used for tuning. SDK dependencies are pinned to patched 1.5.2; the reported current npm audit count is zero. Luna/off passed the current development set (178/178) and the unchanged holdout (82/82), without corrections; see the saved synthetic reports in `test/results/organization/`. This does not establish live-browser quality. Deferred until a concrete request defines its browser-state contract:

- moving tabs between windows;
- moving a whole group between windows;
- ordering tabs within a window or group;
- changing a group's collapsed state.
