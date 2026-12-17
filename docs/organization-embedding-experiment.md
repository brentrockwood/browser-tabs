# Embedding and clustering experiments

Local clustering is fast enough. The harder question is whether it makes the groups we want. Two small embedding models improved some earlier scores, but neither was close to Luna on a newly authored challenge set. Starting a Python model for each click also erased much of the small-job speed advantage; a resident model was very different.

No production code, real browser data, browser operations, or service restarts were involved. Models and Python dependencies were installed in an isolated environment, outside the service dependencies. Raw results are in [`test/results/organization/embeddings-v1/`](../test/results/organization/embeddings-v1/).

## Quality: speed did not solve the hard cases

| Method | Development checks | Earlier holdout checks | New challenge checks |
| --- | ---: | ---: | ---: |
| Lexical clustering | 175/178 | 31/82 | 24/48 |
| MiniLM embeddings | 163/178 | 65/82 | 25/48 |
| BGE-small embeddings | 172/178 | 59/82 | 22/48 |
| Luna/off | 178/178, saved run | 82/82, saved run | 42/48, then 48/48 and 48/48 |

These are assertion counts, not classification accuracy. Selection used **mean per-case quality**, not aggregate checks: a repetitive large fixture must not dominate. MiniLM's selected development mean was 98.4%; BGE's was 95.3%. This is why MiniLM's selected setting has fewer aggregate passing checks than a title-only alternative. On the new challenge, means fell to 52.0% and 48.0%. Leaving everything ungrouped scored 24/48, so the small embeddings did not establish useful overall improvement on these harder examples.

The seven challenge cases were independently authored before embedding results were available. They cover synonyms, shared words with different meanings, navigation/ambiguous pages, exact existing destinations, instruction-like titles, and a preference pair. The pair has the same snapshot but incompatible preferences: group by subject versus publisher. The embedding and lexical planners explicitly ignore preferences, so they cannot satisfy both. Removing that pair still leaves MiniLM at 18/33 and BGE at 16/33; preference support is not their only problem.

Luna produced 20 valid plans in 21 challenge jobs. The first run failed one case after its bounded correction because the model still supplied an unsupported group color. The validator rejected it; there was no executor invocation. Two jobs in the second run needed correction and succeeded. No prompt or validation changes were made between runs, and the failed run is retained rather than replaced by the successful replications. Across all three runs it passed 138/144 checks. This is a small reliability probe, not a production success-rate estimate.

Exact destination checks matter: a plan can group related tabs together but fail to reuse the required existing group. The new scorer adds four such assertions. For Luna, compare `challengeScores` (48 assertions), not the old scorer's top-level `passed/total` (44). All methods use the same extended scoring in the table.

## Warm local performance

CPU: Apple M2 Pro; float32, four intra-op threads, one inter-op thread, batch size 32. Values below are medians in milliseconds from the primary run. Encoding and clustering were timed separately; their sum is not a measured end-to-end latency.

| Eligible tabs | MiniLM encode | MiniLM cluster | BGE encode | BGE cluster |
| ---: | ---: | ---: | ---: | ---: |
| 5 | 8.7 | 0.05 | 16.6 | 0.05 |
| 25 | 19.5 | 0.47 | 35.3 | 0.49 |
| 75 | 54.1 | 3.44 | 98.9 | 3.27 |
| 150 | 100.2 | 14.24 | 189.4 | 14.03 |
| 300 | 216.4 | 66.19 | 376.8 | 73.44 |

Validation stayed below 0.11 ms in these warm measurements. The generated workloads have five subjects and rotating vocabulary. They are scaling inputs, not additional quality evidence. The earlier Luna measurements used corpus windows, not these generated workloads; do not turn the table into an apples-to-apples speedup ratio.

### Small additions and cached reuse

For five new tabs and 295 already-grouped tabs, existing context was represented by five group profiles. In the corrected full-cache comparison, with four threads and batch size 32:

| Work | MiniLM | BGE |
| --- | ---: | ---: |
| Re-encode all ten inputs with a warm model, no vector cache | 37.6 ms | 63.0 ms |
| Encode only the five new tabs, group profiles cached | 9.3 ms | 16.9 ms |
| Clustering with vectors available, primary run | 0.19 ms | 0.17 ms |

Fully cached dictionary lookups took microseconds, but that is **not** cached end-to-end planning: input construction, clustering, validation, browser capture and execution remain. Any production cache would need model revision and input text in its key, and group-profile invalidation when the title or sampled members change. No cache was added to production.

The initial report's incremental `warmEncodeMs` measures only the five existing profiles. It is not the full-job baseline. `cpu-full-cache-comparison.json` adds explicit `fullWarmEncodeMs` for the entire existing-plus-new input; use that field for cache-benefit comparisons.

## Cold starts, memory and CPU settings

Two offline sweeps used fresh Python processes with downloaded weights already cached. Each swept 1/2/4 CPU threads and batch sizes 16/32. Imports, model load and the first five-tab encode together took roughly **3.1–5.3 seconds**. Imports dominated. These sums exclude process startup, JSON I/O and token-length inspection; they are not full click-to-result measurements. Initial model downloads and online metadata checks are also excluded from these offline sweeps.

Four threads with batches of 32 generally helped 150–300-tab encoding. They did not consistently improve five-tab jobs. Representative second-sweep 300-tab encoding medians were 203 ms for MiniLM and 368 ms for BGE at four threads/batch 32, versus 320 ms and 644 ms at one thread/batch 32. Short runs varied; these results do not establish a universally optimal setting.

Peak process RSS was approximately **0.46–0.71 GiB**, depending on model and workload. Peak RSS is not steady-state resident-model memory. A resident local model could give millisecond response times, but it would be a real memory/lifecycle tradeoff—not a free replacement for a network call.

The five sample embeddings compared across thread/batch settings had a maximum coordinate difference of zero in these runs. That is a limited reproducibility check, not proof that all floating-point inference is invariant.

## Fixed experimental design

- Models: [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2), Apache-2.0, 384 dimensions, 256-token limit; [bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5), MIT, 384 dimensions, 512-token limit. Exact revisions are pinned in the runner and saved results. Neither uses a retrieval prefix for this symmetric similarity task.
- Inputs: title-only versus bounded title plus sanitized URL hostname/path. Credentials, query strings, fragments and unsupported schemes are excluded. Existing profiles contain the group title plus up to five member inputs. The longest measured input was 111 tokens; none were truncated. That does not guarantee longer real profiles would avoid truncation.
- Grid: average, complete and single linkage, each at cosine-similarity thresholds 0.3, 0.4, 0.5, 0.6, 0.7 and 0.8, with each input representation: 36 configurations per model. Threshold equality is inclusive. Ties use higher threshold, then declared representation/linkage order.
- Frozen choices: MiniLM uses title+URL, average linkage, 0.3; BGE uses title+URL, complete linkage, 0.7. Selection files were written before scoring the old holdout or new challenge. No post-challenge tuning followed.
- Best title-only development settings scored 175/178 for MiniLM and 150/178 for BGE. The selected title+URL settings had better development mean per-case scores. Only the frozen candidates were evaluated on held-out/challenge data; this is not a search over their results.
- Existing groups are matched first at the same threshold. Remaining candidates are clustered, with singleton leftovers, at most 100 assignments per destination, and the existing group-count limit. Protected tabs and other windows are excluded. Preferences are not interpreted; names are safe, shortened first-tab titles, not generated semantic labels.
- The transparent JavaScript clustering kernel has quadratic similarity storage and cubic worst-case pair scanning. It is deliberately comparable to the lexical experiment, not a benchmark of an optimized clustering library.
- Primary encoding uses five warm repetitions; clustering uses three discarded warmups and five measured samples. Follow-up CPU sweeps use three warm repetitions per setting. Raw samples are retained; no stable tail-latency claim is made.

The old holdout had already been inspected in earlier work and is now a regression comparison. The new challenge is small, adversarial and synthetic, with six distinct snapshots across seven cases. Neither represents the user's browsing distribution. Selected pair checks do not score every possible relationship or label quality. No execution/capture latency was measured here.

## Reproduce

The service's package dependencies are unchanged. Python dependencies are pinned separately:

```sh
uv venv --python 3.12 /tmp/browser-tabs-embedding-env
uv pip install --python /tmp/browser-tabs-embedding-env/bin/python \
  -r scripts/organization-embeddings.requirements.txt

# Downloads public model weights if absent; sends no tab data to a provider.
node scripts/experiment-embeddings.mjs NEW_DIRECTORY \
  /tmp/browser-tabs-embedding-env/bin/python

# Cached weights required. No network/model-provider calls by default.
node scripts/experiment-embedding-followup.mjs NEW_DIRECTORY/report.json \
  NEW_FOLLOWUP_DIRECTORY /tmp/browser-tabs-embedding-env/bin/python
```

`--with-luna` on the follow-up command explicitly makes two actual Luna runs against synthetic challenge fixtures. The first Luna challenge run was made separately with `benchmarkOrganization` and rescored using `evaluatePlans`. Repeated challenge runs are replications, not new unseen tests. Output directories must not exist.

Saved artifacts include development selections, revisions, package versions, source/corpus hashes, plans, scores, raw timing samples and the failed Luna run. The primary report predates follow-up-only runtime options and full-cache instrumentation; both follow-up reports are retained. Library diagnostics are suppressed to avoid accidentally printing credentials; invalid requests and runtime failures produce a fixed error.

## Checks and decision

The full repository suite passed **451 tests**. New checks cover normalized/finite embeddings, empty/single/long/non-ASCII inputs, inert instruction-like text, inclusive thresholds, linkage differences, repeatability, unambiguous order/ID invariance, correct existing destinations, protected tabs, exact coverage, operation/group limits, URL sanitization, no input mutation, offline pinned loading, truncation reporting, cache misses and full-cache baselines, and CPU-setting forwarding. Unit tests use fakes and do not download or call models. Backend self-tests need only Python’s standard library; default tests explicitly skip those seven checks if Python 3 is unavailable. All seven ran in the reported local suite.

Keep Luna as the current quality baseline. Small resident embeddings remain a promising latency option, especially for incremental work, but these tests do not justify switching or adding an automatic fast path. GPU/ONNX/quantized runtimes, more models, and a hybrid generative planner were not tested: the present limiting result is grouping quality, not local throughput. A separate small improvement worth considering is assigning decorative group colors in code instead of asking the model to generate them.
