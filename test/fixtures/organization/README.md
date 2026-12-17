# Synthetic organization corpus

Each JSON file contains a synthetic window, grouping preferences, a reference plan, and behavioral assertions. Use only reserved example domains and invented titles. Never copy browser snapshots, private URLs, credentials, or session files here.

`development` cases are for tuning. `holdout` cases are for evaluation after the prompt is frozen; do not tune against their results. Assertions cover tabs that belong together, tabs that must remain apart, and explicit leftovers. The strict plan validator separately requires exact eligible-tab coverage and forbids protected tabs, invented IDs, duplicate assignments, and unsupported actions.

The ten cases include cross-domain topics, misleading search metadata, generic app/navigation pages, ambiguous pages, protected tabs, instruction-like titles, a varied 30-tab window, and a repetitive 150-tab coverage stress test. A reference pass proves the fixture/scorer agree, not that a model passed. Actual model reports are in `../../results/organization/`.
