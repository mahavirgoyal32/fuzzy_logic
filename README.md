# KYC Name Matching

Decide whether two name strings extracted from Indian identity documents refer
to the same person. Four from-scratch matching algorithms, a hand-curated
labeled dataset, and an evaluation harness that reports a precision-weighted
comparison.

**Zero dependencies.** Requires only Node.js (≥ 16).

## Quick start

```bash
node generateDataset.js   # (re)generate dataset.csv (124 labeled pairs)
node --test               # run the unit tests
node evaluate.js          # run all 4 algorithms, print comparison + recommendation
```

Outputs: comparison table to stdout, plus `results/predictions.csv` (full audit
trail) and `results/errors.csv` (mistakes of the recommended algorithm).

## What's here

| File | Purpose |
|------|---------|
| `matchers.js` | The 4 algorithms + normalization, all from scratch |
| `generateDataset.js` | Hand-labeled pairs → `dataset.csv` |
| `dataset.csv` | 124 labeled pairs (generated) |
| `evaluate.js` | Runs every algorithm, computes F0.5 + confusion matrix |
| `matchers.test.js` | Unit tests (`node --test`) |
| `NOTES.md` | **Read this** — approach, metric justification, results, recommendation |

See **[NOTES.md](./NOTES.md)** for the full write-up: why F0.5, the results
table, the shipping recommendation, and the edge cases.
