# Development, testing, and releases

## Local development

Install dependencies and load `extension/` directly in Chrome, or build both browser variants:

```sh
npm install
npm run build:extension
```

This writes `dist/extension/chrome/` and `dist/extension/firefox/`. Chrome uses the source Manifest V3 module service worker unchanged. Firefox uses a generated classic-script bundle of the same sources (`background.bundle.js`) and a manifest without the `tabGroups` permission.

## Checks

```sh
npm test                         # unit and HTTP integration tests
npm run check:versions           # package and extension manifest versions agree
npm run check:service-lifecycle  # start, authenticate, restart, stop; no database created
npm audit --omit=dev
```

The lifecycle check needs no browser and runs on macOS and Linux. It also verifies that a database, agent token, or lock file left by an earlier version is not touched.

The main test files:

| File | Covers |
| --- | --- |
| `test/protocol.test.mjs` | normalizers, envelopes, read-result validation |
| `test/service-worker.test.mjs` | the five reads, sessions, and popup-only organization messaging |
| `test/tab-group-mutations.test.mjs` | change requests and results, and the extension's three changes against a stateful mock browser |
| `test/tab-moves.test.mjs` | manual tab-move capture against a mock browser that fires tab events, the hand-over to the service, and the move file |
| `test/bridge.test.mjs` | the service/extension transport, read routes, bounds, the exact route surface |
| `test/tab-mutations.test.mjs` | create/pin validation, authenticated-only dispatch, state checks, and partial outcomes against a mock browser |
| `test/mutation-routes.test.mjs` | the five change routes over HTTP: auth, body bounds, forwarding, `changed` on every response |
| `test/agent-routes.test.mjs`, `test/agent-submission.test.mjs`, `test/popup.test.mjs` | Asynchronous jobs, sender/auth boundaries, status, and popup state |
| `test/pi-model.test.mjs` | Tool-free model adapter, global config/auth, pre-inference fallback, thinking off, and failure bounds |
| `test/organization-plan.test.mjs`, `test/organization-planner.test.mjs` | Strict plan coverage, compact input, and one correction before mutation |
| `test/organization-executor.test.mjs` | State rechecks, protected tabs, partial/unknown outcomes, and no replay |
| `test/organization-evaluation.test.mjs` | Synthetic corpus and deterministic scorer |
| `test/host-defense.test.mjs` | `Host` header checks |
| `test/credential.test.mjs` | the pairing token file |
| `test/release.test.mjs`, `test/build-extension.test.mjs`, `test/versions.test.mjs` | packaging |

## Organization evaluation

The current synthetic corpus in `test/fixtures/organization/` has ten cases: six development and four holdout, with 260 quality assertions and 209 eligible tabs. The scorer checks schema validity, eligible-tab coverage, together/apart relationships, and explicit leftovers. Reference-plan success checks the fixtures and scorer, not model quality.

```sh
# Offline reference self-check; no model or browser
node scripts/evaluate-organization.mjs
# Offline scoring of supplied <case-id>.json plans
node scripts/evaluate-organization.mjs --plans /path/to/plans --split development
# Explicit manual model benchmark; NEWDIR must not already exist
node scripts/benchmark-organization.mjs --out NEWDIR --split development
```

Both scripts accept `--split development|holdout|all`. The scorer defaults to all; the model benchmark defaults to development. The benchmark sends **only synthetic fixtures** to the actual configured model through the organization planner. It never captures the live browser or invokes the executor. It saves returned plans and `report.json`, including latency, attempts, model, prompt version, scores, and usage when available. Failed planning may have no plan or model metadata. The output directory must be new so earlier measurements cannot be overwritten.

Each benchmark result includes the same `timings` fields as [job status](toolbar-agent.md), with `captureMs` and `executionMs` set to `null` (not run). Model setup, completion calls and planner validation are separate, including correction attempts and failed stages. `totalMs` measures only the planner invocation, including cleanup and overhead; fixture loading and quality scoring are excluded. `elapsedMs` remains its rounded compatibility alias, not an additional duration. Stage values are unrounded monotonic milliseconds, not deterministic performance predictions; tests use mocked clocks.

Model runs are manual and are not part of default tests. Use development cases for tuning; do not tune on holdout results. Reference scores are not model benchmark scores. `npm run test:organization` runs the reference self-check; `npm run benchmark:organization -- --out NEWDIR` runs the model benchmark.

The first Luna/off benchmark passed all original nine cases (105/105 checks). A subsequent development run added a 150-tab stress case: all six development cases passed (178/178), including all 146 eligible stress tabs, with no correction. The unchanged four-case holdout passed 82/82. Small cases took 1.8–4.3 seconds; the stress case took 8.8 seconds. These are synthetic model-only timings, not end-to-end browser latency. Raw reports and limitations are in [`test/results/organization/`](../test/results/organization/README.md).

Pi SDK dependencies are pinned to patched version 1.5.2. The reported current npm audit count is zero; rerun the audit for release evidence rather than treating that count as permanent.

## Browser smoke tests

```sh
CHROME_PATH=/path/to/chrome-for-testing npm run test:smoke          # reads via runtime.onMessage
CHROME_PATH=/path/to/chrome-for-testing npm run test:smoke:bridge   # full bridge, changes, restarts
CHROME_PATH=/path/to/chrome-for-testing npm run test:smoke:popup    # toolbar jobs and safe execution
FIREFOX_PATH=/path/to/firefox GECKODRIVER_PATH=/path/to/geckodriver npm run test:smoke:firefox
```

The bridge smoke runs the real service and extension: reads, group changes and refusals checked against the browser's own tabs and groups, survival past the service-worker idle window, recovery after a service restart and a browser restart, and session rotation. It takes several minutes because it waits out the idle window and the reconnect alarm on purpose. The new create/pin methods have mock-browser and HTTP tests; live-browser coverage is not yet included. The Firefox smoke installs the built package, checks the reads, and checks that all three group changes answer `unsupported` with `changed: false`.

The popup smoke (`npm run test:smoke:popup`) uses service-owned jobs with a fake planner in an isolated Chrome for Testing profile. It checks a visible fallback warning, survival after closing the popup, a stale-snapshot stop, and persisted status. A second job creates a group and adds to an existing group, checking pins, existing memberships, leftovers, and conservation of every tab against the browser. It also confirms uncertain-status recovery requires a native dialog and sends no replacement request. It then moves tabs between groups and windows directly and checks that the move file holds those moves and none of the job's own. It makes no model calls and changes only its disposable profile. The Luna-backed service is now active. The updated extension is built; its reload in the user browser remains unverified.

Set `SMOKE_HEADLESS=false` for a headed run. The Chromium scripts also accept `CHROMIUM_PATH`. Each script ends with `SMOKE_PASS`, `SMOKE_FAIL` (a product assertion failed), or `SMOKE_BLOCKED` (the environment could not run it).

Chrome for Testing is the reference browser because it reliably honors `--load-extension`; consumer Chrome builds may ignore that flag. A Playwright install provides one under `~/Library/Caches/ms-playwright/chromium-*/`.

## Versions

| Version | Source | Change when |
| --- | --- | --- |
| Product | `package.json` and both extension manifests | making a release |
| Protocol | `PROTOCOL_VERSION` in `extension/protocol.js` (currently 7) | the wire contract becomes incompatible |
| Result schema | `RESULT_SCHEMA_VERSION` in `extension/protocol.js` | the result envelope shape changes |

These change independently. `npm run check:versions` fails if the product version differs between the three files.

## Release artifacts

```sh
npm run release
```

The default output is `dist/release/` (ignored by git): Chrome and Firefox extension zips, a source zip, SHA-256 checksums, and a manifest with the product, protocol, and result-schema versions. Builds are byte-for-byte deterministic. Every archive is built from explicit file lists — the source zip holds only the runtime service and extension files, `package.json`, the lock file, `README.md`, `docs/project.md`, `docs/architecture.md`, `docs/development.md`, `docs/refocus-plan.md`, `docs/api.html`, and `docs/toolbar-agent.md` — and a name check refuses credential, database, pid, and port files. A custom output directory may be passed to `node build/release.mjs <outDir>`, subject to the script's safety checks.

## CI

`.github/workflows/ci.yml` runs the version check, unit tests, `npm audit --omit=dev`, and the lifecycle check on Linux only; run them on a Mac by hand before a release. A browser-smoke job installs Chromium, Firefox, and geckodriver and runs all four smoke scripts, including toolbar organization. Both a failed assertion and a blocked browser runtime fail that job.

## Alternative grouping experiment

The offline [lexical clustering experiment](organization-experiment.md) compares TF-IDF plus average-link clustering with hostname and leave-all baselines. It records quality and local timing at 5–300 eligible tabs, including small additions to existing groups. Run `node scripts/experiment-organization.mjs NEW_OUTPUT.json`; it needs no model, network, or browser. It is not wired into the production organizer.

The [embedding follow-up](organization-embedding-experiment.md) tests two local models, three linkage rules, two input representations, cold starts, CPU/batch settings, incremental caches, and a separately authored challenge set. It includes three unchanged Luna challenge runs and retains a rejected invalid-color plan as a failure. Production grouping is unchanged.

The [warm Ollama study](organization-ollama-experiment.md) compares AI1 chat, mixture-of-experts, and embedding models with explicit residency checks, sampling follow-ups, job-size timings, and incremental caches. It requires an explicitly supplied endpoint and does not change the production provider. The [Apple investigation](apple-organization-investigation.md) separately records native API availability and the limits of the Safari evidence; native inference is not yet benchmarked.
