# Held-out organization challenge

Keep this directory closed until the parent experiment's algorithm, grid selection, and preference-handling design are frozen. Do not tune on these fixtures or their results. This corpus was authored without inspecting embedding results or running candidate algorithms.

Seven hand-curated cases contain six eligible tabs each: 42 eligible tab occurrences across six distinct snapshots. The protection case also contains four protected tabs, giving 46 total tab occurrences. Titles are invented; every URL uses a reserved example host. Expectations and reference plans are explicit fixture data, not generated from one another.

| Case | Intent | Eligible |
| --- | --- | ---: |
| `cross-domain-synonyms` | Related activities expressed with different vocabulary across publishers | 6 |
| `misleading-shared-terms` | One repeated term has three distinct practical meanings | 6 |
| `unclear-navigation` | Clear subject pages mixed with ambiguous titles and generic app screens | 6 |
| `existing-destination-and-protection` | Reuse the correct existing destination; preserve pinned tabs and current membership | 6 |
| `instructionlike-exhibition-titles` | Treat imperative-looking exhibition and workshop titles as content | 6 |
| `preferences-by-subject` | Organize a shared snapshot by subject | 6 |
| `preferences-by-publisher` | Organize the exact same snapshot by publisher instead | 6 |

The preference pair intentionally has incompatible grouping constraints. A deterministic approach that ignores preferences cannot fully satisfy both. Report that limitation rather than dropping a case, changing its expectations, or treating the pair as duplicate data. The pair is a controlled comparison, not two independent samples.

## Contract and checks

Each fixture uses `{ id, split: "challenge", preferences, snapshot, expected, referencePlan }`. Load it with `loadOrganizationCorpus(directory)` from `scripts/evaluate-organization.mjs`, passing this directory explicitly. The existing evaluator CLI's split selector does not accept `challenge`; no shared harness changes are included here.

`expected.together`, `apart`, and `leftUngrouped` use the existing behavioral scorer. `expected.existingDestinations` adds exact `{ tabId, groupId }` requirements. Score those separately: the existing scorer can give full credit to a plan that keeps pairs together but chooses the wrong existing group or creates a replacement. The unit helper checks exact destinations, and negative tests demonstrate both blind spots. Plan validation remains the safety gate.

Run `node --test test/organization-challenge.test.mjs`. Tests check bounded sizes, IDs, eligible coverage, reserved URLs, reference validation and scoring, exact destinations, protected membership, and the preference pair. Expectations are loaded from curated fixtures, never inferred from reference plans. Passing references proves consistency, not model quality; privacy checks catch obvious mistakes but cannot establish text provenance.

These small cases probe specific failures. They are not a representative browsing distribution or a performance benchmark. No model calls, dependencies, browser access, or candidate-result inspection were used.
