# Toolbar organization

Click the Browser Tabs toolbar button to organize the window that opened the popup. The editable prompt starts with **Organize the tabs in this window**. It supplies grouping preferences, not instructions for a general-purpose agent. The popup displays service-owned job status, the selected model, any fallback warning, and the final counts. There is no Pi session or session link. Closing the popup does not cancel the job; reopen it and use **Refresh status**.

## Setup and model selection

The service uses the Pi SDK with the existing global Pi configuration and authentication in Pi's normal agent directory. No Pi Web server, registered workspace, or agent session is required. `BROWSER_TABS_AGENT_MODEL` selects an exact provider/model ID; its default is `openai/gpt-6-luna`.

If the preferred model is missing or unavailable in the configured model catalog **before inference**, the adapter selects Pi's current global default and exposes a warning:

> Preferred model unavailable. Started with Pi's default: provider/model.

There is no separate fallback setting and no change to the global default. If no usable default exists, planning fails. Thinking must be **off**, including on fallback; a model that cannot support off is rejected. Configured availability does not establish provider uptime, quota, or entitlement. After inference starts, a provider failure causes no retry or model fallback. One correction of an invalid JSON plan is a separate, bounded planning step, not a transport retry.

`service/pi-model.mjs` uses `ModelRuntime.completeSimple`, with no agent sessions, resource loading, extensions, shell, or tools. Normal Pi authentication may refresh global credentials or run trusted credential/configuration commands. This is not model-granted shell access.

The Luna-backed service is active: its organization status endpoint and Luna selection were verified without inference. Release artifacts and unpacked extensions are built. Reload Browser Tabs on `chrome://extensions` to activate the updated popup and background code; that browser reload remains unverified. Pi Web was not restarted.

## Submission contract

Both routes require the same bearer token and `X-Protocol-Version: 7` as the browser API. `POST /agent/submit` accepts exactly:

```json
{
  "browserSessionId": "CURRENT_BROWSER_SESSION",
  "windowId": 2,
  "prompt": "Organize the tabs in this window",
  "requestId": "unique-submission-id"
}
```

The prompt must be nonblank and at most 8,000 characters; the request ID is 1–200 characters. The 16 KiB body limit can be reached earlier with multibyte text. Authentication and request validation happen before acceptance. Browser capture and validation happen asynchronously: HTTP 202 means a job was accepted, not that the target was valid or that anything changed.

```json
{
  "protocolVersion": 7,
  "requestId": "unique-submission-id",
  "result": {
    "jobId": "JOB_ID",
    "status": "capturing",
    "requestId": "unique-submission-id"
  }
}
```

Poll `GET /agent/status?jobId=JOB_ID`. HTTP 200 returns the usual envelope with this result shape (a `?` marks an optional field):

```text
{result: {jobId, status, requestId, timings, model?, warning?, attempts?, summary?,
          groupsCreated?, groupsMerged?, tabsAssigned?, tabsLeftUngrouped?, operations?, error?}}
```

The envelope request ID identifies the status request; `result.requestId` identifies the original submission. Status is `capturing`, `planning`, `executing`, `completed`, `stopped`, or `failed`. Model selection and planning fields appear as work progresses. Execution counts describe acknowledged operations; `tabsAssigned` counts loose tabs only, not tabs moved by a merge; `tabsLeftUngrouped` describes the last observation and can be `null` when unknown. An execution error can be text; a job failure can carry `{code, detail}`. A stopped or failed job can have partial effects: inspect browser state rather than treating it as a rollback.

`timings` contains nonnegative milliseconds measured with monotonic `performance.now()`:

- `captureMs`: initial tab/group snapshot, including its consistency checks (parallel reads timed together).
- `modelSetupMs`: opening the model adapter, including configuration, authentication availability and selection; no model calls.
- `inferenceMs`: model completion calls, including any correction and adapter response handling; excludes setup and planner validation.
- `validationMs`: planner output-size checks, JSON parsing and deterministic plan validation, summed across attempts.
- `executionMs`: the entire executor, including defensive plan validation, snapshot rechecks, browser round trips and failure readback. These are not counted again in capture or planner validation.
- `totalMs`: elapsed job work from initial capture through completion/failure, including input preparation, cleanup and other overhead. It is not another stage to add to the others.

In category mode, batches run in parallel, so `modelSetupMs`, `inferenceMs` and per-batch `validationMs` are summed across batches and can exceed the elapsed time; `validationMs` also includes final plan assembly and validation. Stage counters update when each measured operation settles, including failures or cancellation; zero means no settled work yet (or below clock resolution). `totalMs` is `null` until the job settles. Timings do not change execution or appear in the popup.

The service allows four active jobs globally and one per browser-session/window, retaining at most 100 job records in memory. Jobs are nonpersistent. Missing or expired IDs, including after a restart, return HTTP 404 with `error.code: "unknown_job"`; jobs are never replayed. Request IDs are correlation IDs, not durable idempotency keys. If submission or status becomes uncertain, inspect the service and browser before submitting again. The popup blocks blind resubmission and retains only the last status per window in browser-session storage, not a job history, snapshot, or plan. If a submission has no recoverable job handle, or the service confirms `unknown_job`, **Clear uncertain status…** becomes available. After inspecting the service and window, confirm to clear only the saved status. This does not cancel, undo, or retry prior work; starting another job requires a separate click. Known active jobs and unreachable jobs with retained handles must be refreshed, not cleared.

Authentication, protocol, body-size, and rate-limit errors follow the browser API. An unconfigured planner returns `agent_not_configured`; start rejection returns `agent_dispatch_failed`. These routes do not use the browser mutation `changed` field. The ten browser methods are unchanged.

## Category mode (default)

By default the service sorts tabs into a fixed list of categories instead of asking the model to design groups. The popup's preferences text is not used in this mode. Set `BROWSER_TABS_ORGANIZER=freeform` to return to the planner described under "Planning and execution", which follows that text.

The model's only job is to pick one label per tab from a closed list. Identity and structure stay in code:

1. **Host rules.** A table of host suffixes (optionally with a path prefix, longest match wins) labels known sites with no inference: Printables is 3D Models, `store.bambulab.com` is Shopping, `wiki.bambulab.com` is CAD & Printing. Hosts on the home network (`.lab`, `.local`, `.lan`, `.home.arpa`, `.internal`, `.ts.net`, `localhost` and private IPv4 ranges) are Lab. Daily apps such as Gmail and Google Calendar are ruled `none` and stay ungrouped.
2. **Cache.** Each model label is stored under a hash of the category list, compact URL, title and search query, in `classification-cache.json` in the data directory. A page is classified once; changing a category's name or description invalidates the cache. Unusable replies are not cached. To reset it, stop the service, delete the file, then start the service again; deleting it while the service runs does not clear the labels already loaded, and the next save writes them back.
3. **Classifier.** Remaining tabs are deduplicated by page, split into batches of 20 and sent to the model four batches at a time, each in its own tool-free session. Each tab is numbered 1–20 within its batch; the model never sees a tab or group ID. It replies with a JSON object mapping each number to one label. A label outside the list leaves that tab unclassified (ungrouped) rather than failing the batch. A reply that is not JSON at all gets one correction. A failed batch leaves only its own tabs ungrouped and adds a warning; the job fails only if every batch fails.
4. **Assembly.** Code builds the plan: one group per category in list order, with the category's fixed name and colour. If the window already has a group with that name (case-insensitive), tabs are added to it instead. The plan is validated with the same validator and applied by the same executor as the free-form planner.

5. **Merging.** Groups in the window with the same name (ignoring case and surrounding spaces) are combined after the loose tabs are sorted. The group with the most tabs keeps its name and colour and receives the others' tabs; Chrome removes the emptied groups. Unnamed groups and groups with different names are left alone, so "Dev" and "Developer Tools" stay separate. The free-form planner does not merge groups.

The popup says which groups were created, added to or merged, with the number of tabs moved to each. If nothing changed it says so, and why: no loose tabs, or how many matched no category, were left loose by a site rule, or got no usable label.

`BROWSER_TABS_MODEL_TIMEOUT_MS` applies per batch in this mode. The job summary ends with how many tabs were labelled by host rule, from cache, by the model, and left unclassified.

Default categories: Lab (grey), Dev (blue), AI (purple), Job (cyan), Shopping (yellow), Reading (green), 3D Models (orange), CAD & Printing (red), Electronics (pink), Crafts (cyan). Chrome has nine colours; Job and Crafts share cyan because they usually live in different windows.

To customise, create `categories.json` in the data directory. Any key left out keeps its default; a malformed file stops the service from starting.

```json
{
  "categories": [{ "name": "Garden", "color": "green", "description": "Plants, seeds, garden tools." }],
  "hostRules": { "westcoastseeds.com": "Garden", "mail.google.com": "none" },
  "localHostCategory": null
}
```

Custom categories without custom `hostRules` keep the default rules whose category still exists.

## Planning and execution

The service captures complete tab and group lists for the specified browser session and window. Truncated, inconsistent, stale, or unsupported captures fail before planning. Only unpinned, ungrouped tabs are eligible. Existing memberships and pinned tabs are protected, apart from the same-name merges described above.

The model returns bounded JSON with exactly three arrays:

- `newGroups`: `{title, color, tabIds}` to create groups.
- `existingGroups`: `{groupId, tabIds}` to add eligible tabs to existing groups.
- `leaveUngrouped`: `{tabId, reason}` to leave eligible tabs alone.

Every eligible tab must occur exactly once. No other tabs, destinations, fields, or actions are accepted. The complete plan is validated before any mutation, with at most one model correction. This path cannot open, close, navigate, pin, unpin, rename existing groups, or move already-grouped tabs. The one exception is category mode merging same-name groups, which code derives from the snapshot, never from model output.

The deterministic executor validates again, then rechecks relevant state before each mutation and after the last. A mismatch stops further changes. Failed, partial, or uncertain mutations trigger readback and stop; there is no retry, replay, or rollback. Multiple writes are not atomic, and the browser's check-to-write race remains.

## Privacy and trust

The planner sends compact metadata and the grouping preferences to the selected provider, not page bodies or history. It strips URL credentials, queries, and fragments; titles, hostnames, URL paths, group names, and example member titles still leave the machine and can contain sensitive data. This is data reduction, not anonymization. Input is bounded to 512 KiB and model output to 256 KiB.

Browser metadata and preferences are untrusted data. The model has no browser or host tools; deterministic validation and execution enforce window scope and allowed operations. Browser Tabs writes no organization snapshots, transcripts, or temporary files. In category mode it keeps `classification-cache.json`, whose keys are hashes and whose values are category labels; it reveals whether a known page was seen, so it lives in the private data directory. Category mode also sends the query (`q`) of a recognised search-results page (an allowlist of Google domains with `/search`, Bing `/search`, DuckDuckGo `/`, Kagi `/search`, Brave Search `/search`), since that query is what the page is about. Google's rate-limit page contributes the query only when its `continue` target is itself a Google search. All other query strings are still stripped. In-flight context and bounded job records are held in memory; operation results can include browser metadata until the job record expires. Provider retention policies and normal Pi credential storage are separate from this rule.

Only the extension's own popup can invoke its organization message handler, never ordinary content scripts. The existing pairing token authorizes organization submissions as well as direct browser operations; keep it private. Firefox's missing tab-group APIs prevent this organization flow, although its supported direct browser methods remain available.
