# Warm Ollama organization experiments

## Conclusion

**Keep Luna as the default. AI1 is a credible alternative for smaller jobs, but none of these configurations passed the 150-tab stress case.**

The strongest AI1 planner was **Qwen 3.5 35B**, a mixture-of-experts model: 82/82 old holdout assertions and 46/48 challenge assertions in both runs. Its seven six-eligible-tab challenge jobs took 2.53–3.95 seconds, median 3.20 seconds, with every plan valid. The 150-tab case failed exact coverage after one correction, taking 29.38 seconds. That is a failure of this model/prompt/output contract, not proof that the hardware cannot organize large windows.

Embeddings remained fast for small jobs but less accurate. Qwen3-Embedding 0.6B took about 80 ms to encode five inputs while resident; its task-only clustering scored 32/48 challenge assertions. The 4B model reached 34/48 with preference-conditioned inputs, still below the planner baseline. More parameters did not consistently improve clustering.

No production planner, browser state, service configuration, or running Browser Tabs deployment was changed. Four new models were downloaded; experiment-owned models were unloaded afterward. The final residency check was empty.

## Scope and controls

- AI1: AMD Strix Halo host, Ollama **0.33.3**, approximately 120 GiB available RAM at initial inspection, no resident models or competing inference workload observed.
- The existing server allows **one resident model and one parallel request**. Tests were serialized; server settings were not changed. Keeping both an embedding model and a planner hot would require a separate deployment decision.
- New downloads: `qwen3.5:4b`, `qwen3-embedding:0.6b`, `qwen3-embedding:4b`, `embeddinggemma:latest`; approximately **6.60 GiB** of model artifacts in total. Existing `llama3.2:3b-instruct-q8_0` and `qwen3.5:35b` were also tested. Downloads remain installed.
- Each run checks for a foreign resident model, warms its own model, checks residency before cases/batches, and releases only its owned model afterward. These checks are not a reservation: another client can race them.
- Synthetic fixtures only: six development cases, four old holdout cases, and seven challenge cases. No personal tabs, history, screenshots, browser executor, or cloud inference was used by these Ollama runs.
- Same compact planner prompt, strict validator, exact-once coverage requirement, protected tabs, and at most one correction as the Luna benchmark. Failures count as failed assertions, not omitted observations.
- Chat: `think:false`, no tools, 16,384-token context, 4,096 output tokens, explicit no truncation/shift, 30-minute keep-alive, no automatic retry or provider fallback. API completion limits and plan validation failures remain visible.
- Each chat configuration ran development, holdout, challenge, then an unchanged challenge replication. Greedy replications reproduced results; they are not independent stochastic trials.
- Embeddings: batches of at most 32, truncation disabled, finite normalized vectors. Development alone selects title versus title+URL, linkage, and threshold. Each input regime is frozen separately before held-out scoring.

This is an **exploratory comparison on already-inspected synthetic cases**, not a new blinded evaluation. Sampling follow-ups were motivated by development failures and model documentation, but the older holdout/challenge results were already known. No prompts or fixture expectations were rewritten to improve a candidate's score.

## Chat quality and latency

Times are model-only job elapsed times, including validation/correction but excluding initial model warmup and browser capture/execution. The challenge has seven jobs, each with six eligible tabs.

| Model / configuration | Development /178 | Old holdout /82 | Challenge /48 | Replication /48 | Challenge median |
|---|---:|---:|---:|---:|---:|
| Llama 3.2 3B Q8, schema, greedy | 0 | 5 | 24 | 24 | 1.44 s |
| Qwen 3.5 4B, schema, greedy | 20 | 73 | 36 | 36 | 1.64 s |
| Qwen 3.5 4B, JSON-only, greedy | 20 | 11 | 36 | 36 | 1.66 s |
| Qwen 3.5 4B, schema, neutral penalties | 20 | 80 | 34 | 34 | 1.71 s |
| Qwen 3.5 4B, schema, recommended instruct sampling | 19 | 10 | 36 | 37 | 2.12 s |
| **Qwen 3.5 35B MoE, schema, neutral penalties** | **22** | **82** | **46** | **46** | **3.20 s** |
| Luna, earlier unchanged baseline | 178 | 82 | 42, then 48, then 48 | — | See earlier report |

The development aggregate is dominated by **155 assertions in the 150-tab case**. Rejecting its plan loses all 155; it does not mean the remaining small jobs had similarly poor semantic accuracy. Qwen 35B passed 22/23 assertions outside that stress case. Its 28-eligible-tab holdout case passed all 65 assertions in 7.68 seconds.

Medians alone are misleading for Llama: several invalid-completion failures took roughly 83–103 seconds. It produced zero valid development plans. Qwen 4B's neutral stress request reached all 4,096 output tokens and stopped for length after 81.92 seconds. Qwen 35B instead emitted completed responses that omitted eligible tabs; it did not hit the output cap. The stress prompt was 5,547 tokens, within the requested context.

### Sampling investigation

The installed Qwen model parameters include `presence_penalty:1.5`, `temperature:1`, `top_k:20`, and `top_p:0.95`. Setting temperature to zero alone leaves the penalty in place. The follow-ups tested:

- **Greedy:** override only temperature to zero; retain model/server defaults otherwise.
- **Neutral:** temperature zero, top-p 1, top-k 0, min-p 0, presence penalty 0, repetition penalty 1.
- **Qwen instruct:** upstream general non-thinking recommendation: temperature 0.7, top-p 0.8, top-k 20, min-p 0, presence penalty 1.5, repetition penalty 1.

Neither changing sampling nor removing the schema solved the 4B stress failure. The neutral profile was also used for the larger MoE comparison. These are recorded experiments, not a claim that one sampling profile is universally best.

## Embedding quality

Qwen inputs use a symmetric clustering instruction. Its separate preference regime includes the user's grouping preference in that instruction; the full transformed input is the cache key. EmbeddingGemma uses its documented `task: clustering | query: ` prefix. Neither path silently borrows another regime's vectors or threshold.

| Model / input regime | Dimensions | Development /178 | Old holdout /82 | Challenge /48 | Development-selected configuration |
|---|---:|---:|---:|---:|---|
| EmbeddingGemma, task | 768 | 172 | 46 | 29 | title+URL, complete, 0.8 |
| Qwen3-Embedding 0.6B, task | 1,024 | 175 | 64 | 32 | title+URL, average, 0.7 |
| Qwen3-Embedding 0.6B, preferences | 1,024 | 174 | 59 | 22 | title+URL, average, 0.7 |
| Qwen3-Embedding 4B, task | 2,560 | 176 | 54 | 32 | title, average, 0.7 |
| Qwen3-Embedding 4B, preferences | 2,560 | 171 | 60 | 34 | title+URL, average, 0.8 |

Development selection uses macro quality, not these aggregate assertion totals. The raw reports preserve every trial, selection, per-case score, and resulting plan. Preference conditioning helped the larger model here but hurt the smaller one; it is not a reliable instruction-following substitute.

## Warm job-size and cache measurements

Three repetitions per workload; medians below are **encoding request wall time in milliseconds**, including HTTP, body parsing, and all batches. They exclude vector normalization, clustering, validation, residency-check requests, and initial warmup. These are task-only, development-selected pipelines—not identical-text raw model throughput comparisons. In particular, 4B uses titles rather than title+URL. Preference-regime workload timings were not measured.

| Eligible / protected tabs | EmbeddingGemma | Qwen embed 0.6B | Qwen embed 4B |
|---|---:|---:|---:|
| 5 / 0 | 69.7 | 80.2 | 158.1 |
| 25 / 0 | 249.8 | 343.2 | 736.0 |
| 75 / 0 | 830.6 | 1,043.3 | 2,251.8 |
| 150 / 0 | 1,631.1 | 2,069.9 | 4,509.5 |
| 300 / 0 | 3,294.6 | 4,221.6 | 9,065.5 |
| 5 / 295, re-encode five group profiles + five new tabs | 129.4 | 194.3 | 430.2 |
| 5 / 295, group-profile vectors cached; encode five new tabs | 74.5 | 77.6 | 158.0 |

Clustering runs on the Mac client. At 300 eligible tabs its median added **243.1 / 342.5 / 634.0 ms**, respectively, before separate validation. In the incremental case it added roughly one millisecond. The 295 protected tabs are summarized by five existing-group profiles, not encoded individually. The full and cached comparisons use the same representations and selected configuration.

### Loading and memory

| Model | First warmup request | Provider-reported load | Resident size reported by Ollama |
|---|---:|---:|---:|
| Llama 3.2 3B Q8 | 3.11 s | 2.07 s | 5.06 GiB |
| Qwen 3.5 4B | 2.89 s | 2.08 s | 3.35 GiB |
| Qwen 3.5 35B MoE | 7.48 s | 6.38 s | 21.49 GiB |
| EmbeddingGemma | 1.07 s | 1.02 s | 0.61 GiB |
| Qwen3-Embedding 0.6B | 1.59 s | 1.54 s | 5.29 GiB |
| Qwen3-Embedding 4B | 1.80 s | 1.74 s | 8.00 GiB |

These are **unloaded-to-loaded requests**, not cold-boot/disk-cache-flushed benchmarks. Recently downloaded or previously accessed files may be in the OS cache. They do not contradict slower initial loads in other workloads. Ollama resident-size reports are not independently measured process RSS or physical-memory attribution on a unified-memory machine. Embedding context uses server/model defaults; chat context is explicitly 16,384.

A resident request still reports small nonzero `load_duration` values. Chat samples were roughly 0.8–3.5 ms. Embedding batch totals include the sum of these per-request values. They were retained, not subtracted or mislabeled as zero.

## Reproduction and artifacts

The runners are experimental scripts, not production provider wiring. They require an explicitly supplied endpoint and a new output directory. They never pull models automatically. Inspect resources, ownership, and residency before installing or running models on a shared host.

```sh
# Use your authorized Ollama endpoint; the scripts refuse foreign resident models.
export OLLAMA_BASE_URL=http://your-ollama-host:11434
node scripts/experiment-ollama.mjs /tmp/new-qwen-run chat qwen3.5:4b
node scripts/experiment-ollama.mjs /tmp/new-neutral-run chat qwen3.5:4b --neutral
node scripts/experiment-ollama.mjs /tmp/new-instruct-run chat qwen3.5:4b --qwen-instruct
node scripts/experiment-ollama.mjs /tmp/new-json-run chat qwen3.5:4b --json-only
node scripts/experiment-ollama.mjs /tmp/new-embedding-run embedding qwen3-embedding:0.6b
node --test test/ollama-*.test.mjs
```

Nine reports are saved in [`test/results/organization/ai1-v1/`](../test/results/organization/ai1-v1/), with artifact digests, model details, residency snapshots, corpus hashes, timings, and failures. The original Llama and default Qwen reports predate the fix that records metrics before rejecting invalid completions: their invalid-completion requests lack provider metrics. Their elapsed failure times remain recorded. Later runs preserve completion reason, output byte count, and token counts for such failures. Missing historical metrics were not reconstructed.

Validation: **472/472 full-suite tests passed**, including **21 Ollama-specific offline tests**; an independent read-only review rescored all nine reports and found every saved score and split total consistent. The review did not operate the server.

## What remains untested

No alternative Ollama serving backend, dimensionality reduction, reranker/classifier training, hybrid planner, label-per-tab output contract, chunking, concurrent load, or production routing was added. A narrower labeling contract could reduce the burden of emitting exact ID lists, but it needs its own safety and quality evaluation.

Apple's public native APIs remain a separate candidate. Availability was checked, but no Apple inference benchmark was run. See [the Apple investigation](apple-organization-investigation.md); Safari's specific internal grouping backend remains unverified.

## Sources

- [Ollama chat API](https://docs.ollama.com/api/chat), [embedding API](https://docs.ollama.com/api/embed), and [running models](https://docs.ollama.com/api/ps).
- [Qwen 3.5 4B model card and sampling recommendations](https://huggingface.co/Qwen/Qwen3.5-4B), [Qwen 3.5 35B-A3B](https://huggingface.co/Qwen/Qwen3.5-35B-A3B).
- [Qwen3-Embedding 0.6B](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B), [4B](https://huggingface.co/Qwen/Qwen3-Embedding-4B), [EmbeddingGemma](https://huggingface.co/google/embeddinggemma-300m).
- [Earlier local embedding and Luna challenge experiments](organization-embedding-experiment.md), [lexical experiment](organization-experiment.md).
