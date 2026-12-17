# Offline grouping experiment

The question was whether local grouping could avoid provider latency without losing useful organization. A small TF-IDF experiment was fast, but its development score did not survive the holdout. It is not a production replacement for the current planner.

Only the experiment script, its tests, this note, and a new result file were added. No browser actions, model calls, network requests, dependencies, restarts, or production changes were made.

## Quality

Observed results are in [`experiment-lexical-v1.json`](../test/results/organization/experiment-lexical-v1.json). The runner selected threshold **0.2** from **0.1, 0.2, 0.3**, using mean per-case development quality. Equal case weighting prevents the repetitive 150-tab fixture from dominating selection; ties choose the higher threshold. The threshold was frozen before evaluating the four holdout cases once per method. No holdout-driven adjustments followed.

| Method | Development checks | Holdout checks | Holdout mean per-case quality |
| --- | ---: | ---: | ---: |
| Leave everything ungrouped | 31/178 | 27/82 | 56.4% |
| Same hostname | 151/178 | 64/82 | 46.7% |
| Lexical, threshold 0.2 | 175/178 | 31/82 | 61.3% |

All methods produced valid plans for every case, with exact eligible-tab coverage. Development thresholds 0.1, 0.2, and 0.3 scored 169/178, 175/178, and 175/178 checks respectively; their mean per-case scores were 95.0%, 95.6%, and 87.5%.

The lexical holdout results were 1/7 for ambiguous pages, 6/6 for instruction-like content, 20/65 for the varied large window, and 4/4 for search-query traps. It grouped three unclear pages together and left many semantically related pages apart. Hostname grouping benefits from the varied-window fixture's topic-specific hosts but fails cross-host topics and search traps. Its higher aggregate score and lower mean per-case score are not contradictory: the large-window case supplies 65 of 82 assertions.

These are curated synthetic assertions, not user judgments. Unasserted relationships and group labels are not scored. In particular, a safe plan can still have a poor label copied from instruction-like title text. The scorer checks whether relevant tabs share a destination, not whether they used the intended existing group; dedicated tests cover existing-group matching. The generated timing workloads below are not additional quality evidence.

## Local timing

Measured on Apple M2 Pro, macOS arm64, Node v26.10.0. Values below are milliseconds, rounded. Each method/workload has 12 independent fresh-worker samples. “First call” starts after module imports and input construction: it is algorithm-cold, **not process-startup latency**. Each worker then makes three unmeasured calls and one measured warm call. Warm calls recompute vectors and plans; there is no result cache. This is a short warmup, not a claim of fully stabilized JIT performance. p95 is nearest rank (the maximum with 12 samples).

| Eligible / protected tabs | Lexical first-call median | Lexical warm median / p95 | Hostname warm median | Leave-all warm median | Lexical validation warm median |
| --- | ---: | ---: | ---: | ---: | ---: |
| 5 / 0 | 0.580 | 0.083 / 0.130 | 0.007 | 0.001 | 0.017 |
| 25 / 0 | 2.129 | 0.609 / 1.350 | 0.031 | 0.003 | 0.019 |
| 75 / 0 | 6.317 | 2.088 / 2.322 | 0.077 | 0.009 | 0.032 |
| 150 / 0 | 14.859 | 9.334 / 9.606 | 0.098 | 0.006 | 0.041 |
| 300 / 0 | 52.977 | 41.837 / 47.071 | 0.147 | 0.009 | 0.080 |
| 5 / 295 | 1.056 | 0.232 / 0.272 | 0.011 | 0.004 | 0.017 |

The JSON retains raw samples, medians, and p95 for algorithm and validation separately, for all methods. Validation is the existing deterministic plan validator; it does not include executor checks against live browser state. Capture and execution were not measured or invoked.

Timing inputs use five generated subjects, seven rotating title variants, unique numeric article paths, and eleven rotating hosts. The incremental workload adds 295 protected members across five existing groups. Repeated vocabulary makes these deliberately synthetic workloads; titles are not simply identical copies, but these timings still do not establish real-window performance or quality. Small measurements are sensitive to clock overhead, allocation, scheduling, and JIT effects.

## Method and limits

Lexical documents contain title words twice plus words from sanitized URL hostname/path. Queries, fragments, credentials, and unsupported URL schemes are excluded; file URLs contribute only the basename. Titles and URLs are length-bounded. Unicode letter tokens are lowercased, numbers are dropped, and a short generic stopword list is removed. There is no topic dictionary, fixture-ID lookup, stemming, synonym expansion, or preference interpretation.

Vectors use log term frequency, smoothed inverse document frequency, and unit normalization. Each existing group contributes a prototype from its title and up to five current member titles/URLs. Eligible tabs first match their best prototype above the selected threshold. Remaining tabs merge by highest average-link cosine similarity until no pair meets that same threshold. Ties follow input order. Singletons remain ungrouped. Protected and other-window tabs are never assigned. Existing destinations and new clusters are capped at 100 assigned IDs; new groups also respect the validator's group-count limit. This size constraint is a practical deviation from unconstrained agglomerative clustering.

The pairwise similarity matrix uses quadratic memory in remaining eligible tabs (300 × 300 × 8 bytes is about 0.72 MB before other allocations). Repeated best-pair scans are cubic in the worst case. Existing-group prototypes bound the text used, not all preprocessing work: the code still scans the snapshot for members. No large-window production suitability is claimed.

The hostname baseline groups identical HTTP(S) hosts, leaves singletons alone, and does not reuse existing groups. Leave-all is a conservative control. Embeddings were **not tested**: no installed embedding model/runtime was identified, and this experiment added no dependency or remote service.

## Historical Luna comparison

The existing [`v1-development-timings.json`](../test/results/organization/v1-development-timings.json) reports 178/178 checks for Luna. Its six provider requests took 18.925 seconds in total; the 150-tab corpus case took 8.520 seconds in provider round trip. The previously saved holdout report scored 82/82. Neither was rerun here.

Those provider round trips include more than model compute. The local measurements use different generated workloads and exclude imports, capture, and browser execution. They show a latency/quality tradeoff worth understanding, not an apples-to-apples speedup ratio or end-to-end browser improvement. The cheap lexical method's holdout failures matter more than its millisecond timing advantage.

## Reproduce offline

```sh
node --test test/organization-experiment.test.mjs
node scripts/experiment-organization.mjs test/results/organization/experiment-NEW.json
```

The output path must not exist. A failed run may leave an empty reserved file. Each invocation evaluates the holdout once after development selection; later reruns are replications, not a newly unseen holdout. The report records source and corpus SHA-256 hashes, runtime/hardware metadata, selection rules, plans, scores, violations, and raw timings. Plans and scores are deterministic for the same inputs; timings and timestamps are not.

Validation completed: all 7 experiment tests passed; the combined experiment, validator, planner, and evaluation suites passed 26 tests. Tests cover coverage, protection, no input mutation, repeatability, cross-domain merges, unrelated leftovers, URL sanitization, thresholded existing-group matching, size limits, and the incremental workload. The parent review then ran the full repository suite: 429 tests passed. Live execution was not run.
