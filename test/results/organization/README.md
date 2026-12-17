# Organization benchmark, prompt v1

The old live trial mixed planning with browser operations and omitted tabs. These runs send synthetic windows to the tool-free planner, then score its JSON without invoking the executor.

| Report | Cases | Checks | Corrections | Model-only latency |
| --- | ---: | ---: | ---: | --- |
| `v1-development.json` | 5 | 23/23 | 0 | 1.8–4.3 s |
| `v1-holdout.json` | 4 | 82/82 | 0 | 2.0–4.1 s |
| `v1-development-stress.json` | 6 | 178/178 | 0 | 1.9–8.8 s |

All used `openai-codex/gpt-6-luna`, thinking off. The third run repeated the five development cases and added a 150-tab window: 144 tabs grouped by six subjects, two explicit leftovers, and four protected tabs. Every eligible tab was accounted for. Its inference cost was about $0.00072; all three runs together reported about $0.0025. These are provider-reported estimates, not billing measurements.

No prompt changes were needed after these runs. The holdout was run once and was not used for tuning. The reports contain only synthetic model outputs, scores, latency, attempts and usage; no real browser data.

This is a small, curated corpus. The stress case is deliberately repetitive: it checks coverage and output size, not realistic topic ambiguity. Passing pairwise grouping checks does not establish good labels or universal grouping quality. Model latency excludes browser capture and execution. Repeat development runs and add harder synthetic cases before making broader claims.

Run the reference check with `npm run test:organization`. Run the actual model against development fixtures with `npm run benchmark:organization -- --out NEW_DIRECTORY`. The output directory must not exist. Default tests use mocks and never call the model.

## Stage timing run

`v1-development-timings.json` reruns the six development cases with stage instrumentation. All 178 checks passed. Across 19.073 seconds of planning, model requests took 18.925 seconds (99.2%), setup took 140.7 ms, and JSON parsing/validation took 2.6 ms. The 150-tab case took 8.551 seconds: 8.520 seconds in model requests, 30.3 ms in setup, and 0.22 ms in validation.

“Inference” measures the complete provider round trip, not provider compute alone. Capture and execution are `null` in these model-only reports; service job status now records them on actual jobs. Execution includes defensive validation and browser state checks. These results do not measure end-to-end browser latency. Timings are monotonic wall-clock measurements, with overhead included in total rather than forced into a stage.

## Alternative algorithms and harder cases

See [`docs/organization-embedding-experiment.md`](../../../docs/organization-embedding-experiment.md) for the embedding study and `embeddings-v1/` for raw results. The new independent challenge exposed a Luna validation failure in one of three runs; the earlier perfect scores above should not be read as a general reliability claim. No production algorithm was changed.

See [`docs/organization-ollama-experiment.md`](../../../docs/organization-ollama-experiment.md) and `ai1-v1/` for nine warm Ollama reports. These retain failed plans and sampling follow-ups. The strongest AI1 planner scored 46/48 challenge assertions twice but failed the 150-tab exact-coverage case; the embedding models did not match Luna's challenge quality.
