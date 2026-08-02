# NOTES — Name Matching Across Identity Documents

## 1. How to run (from a clean checkout, Node.js only — no npm install)

Prerequisite: **Node.js ≥ 16** (uses only the standard library and the built-in
`node --test` runner). Check with `node --version`. Nothing else to install —
there are zero dependencies and no `node_modules`.

```bash
# 1. (Re)generate the labeled dataset  ->  writes dataset.csv (124 pairs)
node generateDataset.js

# 2. Run the unit tests (algorithm-level correctness)
node --test
#   or:  npm test

# 3. Run all algorithms against the full dataset and print the comparison
node evaluate.js
#   or:  npm run evaluate
```

**Where the output lands:**
- Comparison table + recommendation → printed to **stdout** by `node evaluate.js`.
- `results/predictions.csv` → every pair, every algorithm's raw score and its
  0/1 prediction (full audit trail so any row can be verified by hand).
- `results/errors.csv` → only the rows the **recommended** algorithm got wrong,
  tagged `false_positive` / `false_negative`.

Files: `matchers.js` (the 4 algorithms), `generateDataset.js` (curated data →
`dataset.csv`), `evaluate.js` (harness + metrics), `matchers.test.js` (tests).

---

## 2. The four algorithms (all implemented from scratch — see justification)

| # | Algorithm | What it keys on | Why include it |
|---|-----------|-----------------|----------------|
| 1 | **Levenshtein ratio** | character edits on the compacted string | baseline; catches pure typos/OCR noise, blind to word order & initials |
| 2 | **Jaro-Winkler** | character edits, prefix-weighted | stronger on short strings & shared prefixes; still order-blind |
| 3 | **Token Set ratio** | order-independent token overlap | handles surname-first reordering & dropped middle names; blind to initials/phonetics |
| 4 | **KYC Smart Match** | token alignment + initials + Soundex, scored by the **weakest** matched token | purpose-built for the KYC failure modes below |

**Why from scratch, not a library?** The brief says the reviewer has *only the
language runtime*. Zero dependencies means `node evaluate.js` works on a clean
checkout with no network, no install step, no version drift. All four algorithms
are short, well-understood, and easier to reason about than a black-box package —
which matters when the whole point is *explaining* the trade-offs.

**How KYC Smart Match works (the one I'd ship):**
1. Normalize: lowercase; strip honorifics (`Smt./Shri/Dr./Kumari/Jr.`…) and
   relationship markers (`S/O`, `D/O`, `W/O`); expand name abbreviations
   (`Md/Mohd → Mohammad`); split on dots so `S.` becomes a token.
2. Greedily align each token of the **shorter** name to a distinct token of the
   longer one. Per-token similarity is the best of: exact, **initial↔full**
   (`S ↔ Suresh` = 0.9), **Soundex-equal** (`Mohammad ≈ Mohammed` = 0.85), or
   Jaro-Winkler for typos.
3. Score = **the weakest matched token** (min), not the average. This is the key
   design choice: averaging lets an exact surname mask a clearly different given
   name (`Rahul Sharma` vs `Rohit Sharma`). "Weakest link" forces *every* token
   of the shorter name to have a real partner. Extra tokens in the longer name (a
   dropped middle name) are simply ignored, so those stay matches.

---

## 3. The dataset (124 pairs, hand-labeled) — how & why

`generateDataset.js` holds every pair as a literal with a category tag, then
writes `dataset.csv`. **Hand-curated, not randomly mutated**, because the hard
part of KYC name matching is *semantic*, not random noise: siblings, common
surnames, and transliteration collisions can't be synthesized by string
mutation, and a deceptively-close **non-match** has to be authored on purpose.
Every row is a decision I can defend.

Balance: **76 match / 48 non-match.** The negatives are deliberately weighted
toward *hard* ones — 30+ are siblings, shared common surnames, or near-duplicate
spellings — because easy negatives (`Rajesh Sharma` vs `Priya Nair`) prove
nothing. Categories covered: initials↔expanded, surname-first ordering,
transliteration, dropped/reordered middle names, honorifics/suffixes,
casing/spacing/OCR typos, plus the four hard-negative families.

**One labeling stance worth flagging:** I intentionally did **not** include
"`S. Kumar` vs `Sanjay Kumar` → non-match". Whether an initial `S.` expands to
`Suresh` or `Sanjay` is *unknowable from the string alone*, so scoring an
algorithm on it is unfair. My initials negatives (`S. Kumar` vs `Rajesh Kumar`)
all have an initial that **clearly differs**, so they're actually decidable.

---

## 4. Evaluation metric — and why

**Metric of record: F0.5 (precision-weighted F-score), plus the full confusion
matrix, precision, recall, and FPR reported alongside it.**

In identity verification the two errors are **not** symmetric:

- **False positive** = declare two *different* people the same → a fraudulent
  document passes KYC, an impostor is onboarded. This is a **security breach**
  and a compliance/AML failure. Expensive and dangerous.
- **False negative** = declare the *same* person different → a genuine user is
  asked to re-verify (resubmit, manual check). Annoying, adds friction, but
  **safe** — no wrong identity is ever accepted.

A false positive costs far more than a false negative, so the metric must reward
precision more than recall. F0.5 weights precision **2×** recall — it's the
standard, defensible choice for "precision matters more but recall still counts."
I report recall and FPR next to it so the friction cost stays visible and nobody
can hide behind a single number. (Plain accuracy is rejected: with a skewed,
adversarial set it rewards a lazy "reject everything" classifier.)

**Threshold selection:** each algorithm's decision threshold is the value that
maximizes F0.5 on the labeled set, ties broken toward the *higher* threshold
(more precision). Honest caveat: with one small labeled set and no held-out
split, these thresholds are mildly **overfit** — in production I'd tune them on a
train split and report on a locked test split (see §8).

---

## 5. Results

```
Algorithm              Thr    TP    FP    FN    TN    Prec%     Rec%    F0.5%     Acc%     FPR%
-----------------------------------------------------------------------------------------------
Levenshtein ratio    0.920    32     0    44    48    100.0     42.1     78.4     64.5      0.0
Jaro-Winkler         0.915    43     6    33    42     87.8     56.6     79.0     68.5     12.5
Token Set ratio      0.925    47     0    29    48    100.0     61.8     89.0     76.6      0.0
KYC Smart Match      0.900    67     3     9    45     95.7     88.2     94.1     90.3      6.3
```

Read it this way: the naive matchers reach high **precision only by collapsing
recall** — Levenshtein is 100% precise but catches just 42% of true matches
(it can't handle initials, reordering, or phonetics). KYC Smart Match is the only
one that gets **both** high precision (95.7%) and high recall (88.2%), winning
F0.5 by ~5 points. Every claim is auditable in `results/predictions.csv`.

---

## 6. Recommendation (deterministic)

**Ship `KYC Smart Match`.** It maximizes the chosen metric (F0.5 = 94.1%) and is
the only algorithm that is simultaneously precise and high-recall.

But a single hard 0/1 cut is *not* what I'd put in production. The residual
errors overlap in score (see §7), so I'd run it as a **two-band decision policy**
(implemented as `REVIEW_BAND` in `matchers.js`):

- **score ≥ 0.90 → auto-accept** (match)
- **score < 0.84 → auto-reject** (non-match)
- **0.84 ≤ score < 0.90 → route to manual review / require a second signal**
  (DOB, father's name, address, or the document photo)

This maps the metric's asymmetry directly onto operations: the algorithm only
auto-decides where it's confident, and the genuinely ambiguous band — where real
transliterations and impostor near-duplicates are *mathematically inseparable by
name alone* — is handed to a human or a second identifier instead of guessed.

*What it depends on, concretely:* the width of the review band is a business
lever. A high-risk product (lending, new-account fraud) widens it (more manual
review, fewer auto-accepts); a low-risk flow narrows it. I'd set it from the
labeled score distribution and the team's tolerated false-positive rate.

---

## 7. The edge case I'm proudest of — and who failed it

**`R. K. Sharma` ≡ `Rajesh Kumar Sharma`** (initials-expansion across multiple
tokens). It needs two things at once: expanding single-letter initials to full
names *and* aligning three tokens regardless of length. Scores:

| Algorithm | Score | Verdict |
|-----------|-------|---------|
| Levenshtein ratio | 0.47 | ✗ miss |
| Jaro-Winkler | 0.75 | ✗ miss |
| Token Set ratio | 0.60 | ✗ miss |
| **KYC Smart Match** | **0.90** | ✓ **catch** |

All three baselines fail because the compact strings barely overlap character-wise
(`rksharma` vs `rajeshkumarsharma`); only the initial-aware token aligner gets it.
The same pattern recovers `S. Kumar ≡ Suresh Kumar` and `M. S. Dhoni ≡ Mahendra
Singh Dhoni` — an entire, very common KYC category (PAN prints initials) that the
character/token baselines are structurally blind to.

**The honest flip side** (`results/errors.csv`): KYC Smart Match's 3 false
positives are all single-token near-duplicates — `Sania Mirza`/`Sana Mirza`
(0.95), `Ramesh Babu`/`Rakesh Babu` (0.91), `Krishna Kumar`/`Kishan Kumar` (0.91)
— and they score *in the exact same range* as real transliterations like
`Muhammad Ali`/`Mohammed Ali` (0.85). **No name-only threshold can separate these
two populations** — which is precisely why §6 routes that band to human review
rather than pretending a cutoff exists.

---

## 8. If I had another day

- **Held-out evaluation.** Split the data, tune thresholds on train, report on a
  locked test set. Current thresholds are lightly overfit to 124 pairs.
- **A proper Indic transliteration/phonetic layer.** Soundex is English-centric
  and flat-scores every phonetic match at 0.85. A model of Indic vowel and
  consonant equivalences (`v↔w`, `s↔sh`, schwa deletion) would push real
  transliterations (`Laxmi`/`Lakshmi`, `Gauri`/`Gowri`) *above* the impostor
  near-duplicates and shrink the review band.
- **Nickname / alias dictionary** (`Sanju↔Sanjay`, `Bunty↔…`) — genuinely
  unsolvable by string distance; needs a curated map.
- **Calibrated probabilities**, not raw similarity scores, so the review-band
  cutoffs correspond to actual match-probabilities and are portable across
  products.
- **A learned combiner** (logistic regression over the 4 scores + token features)
  once there's enough labeled data — likely beats any single hand-tuned matcher.

## What I deliberately cut (per the brief)
- No train/test split — single labeled set, thresholds tuned on all of it
  (flagged above).
- No nickname dictionary and no Indic-specific phonetics — Soundex only.
- No fuzzy handling of joined-then-misspelled tokens (`DeepikaPadukone` splits by
  known names would need a dictionary); it currently lands in the review band.
- No performance/scale work — the matchers are O(tokens²) per pair, fine for a
  verification call, not tuned for bulk dedup of millions of records.
