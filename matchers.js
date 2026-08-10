'use strict';

/**
 * Name-matching algorithms for Indian KYC documents.
 *
 * Everything here is implemented from scratch (no npm dependencies) so the
 * reviewer only needs the Node.js runtime. Each matcher exposes:
 *   - a pure scoring function returning a similarity in [0, 1]
 *   - a default decision threshold (tuned against dataset.csv, see NOTES.md)
 *
 * The four matchers are deliberately different in *what* they are sensitive to:
 *   1. levenshteinRatio  - character edits (typos / OCR-ish noise)
 *   2. jaroWinkler       - character edits, prefix-biased (short abbreviations)
 *   3. tokenSetRatio     - order-independent token overlap (surname-first, etc.)
 *   4. kycSmartMatch     - token alignment with initials + phonetic equivalence
 *                          (built specifically for the KYC categories)
 */

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

// Honorifics / relationship prefixes that carry no identity signal in KYC.
const HONORIFICS = new Set([
  'mr', 'mrs', 'ms', 'miss', 'master', 'mstr',
  'dr', 'prof',
  'smt', 'shri', 'sri', 'shrimati', 'kumari', 'km', 'kum', 'thiru', 'selvi',
  'sr', 'jr',
  'late',
  's/o', 'd/o', 'w/o', 'c/o', 'so', 'do', 'wo', 'co',
]);

// Common name-token abbreviations expanded before matching. These are name
// components (not honorifics), so they carry identity signal once expanded.
const ALIASES = new Map([
  ['md', 'mohammad'],
  ['mohd', 'mohammad'],
  ['mohmd', 'mohammad'],
]);

/**
 * Lowercase, strip relationship markers (s/o, d/o, ...), strip honorifics,
 * strip punctuation (dots in "S." matter, so we turn them into token
 * separators), expand known abbreviations, and collapse whitespace.
 * Returns an array of tokens.
 */
function tokenize(name) {
  if (name == null) return [];
  return String(name)
    .toLowerCase()
    // relationship markers like s/o, d/o, w/o, c/o, r/o -> remove before we
    // split on the slash (otherwise they become stray "s"/"o" tokens).
    .replace(/\b[sdwcr]\s*\/\s*o\b/g, ' ')
    // treat dots, hyphens, underscores, slashes as separators
    .replace(/[._\-/\\]+/g, ' ')
    // drop any other punctuation
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0 && !HONORIFICS.has(t))
    .map((t) => ALIASES.get(t) || t);
}

/** Normalized single string (tokens joined by a space). */
function normalize(name) {
  return tokenize(name).join(' ');
}

/** Normalized string with no spaces (for pure character-distance matchers). */
function normalizeCompact(name) {
  return tokenize(name).join('');
}

// ---------------------------------------------------------------------------
// 1. Levenshtein edit distance + ratio
// ---------------------------------------------------------------------------

function levenshtein(a, b) {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let prev = new Array(b.length + 1);
  let curr = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1, // deletion
        curr[j - 1] + 1, // insertion
        prev[j - 1] + cost // substitution
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

/** Similarity in [0,1]: 1 - normalizedDistance. Operates on compact strings. */
function levenshteinRatio(nameA, nameB) {
  const a = normalizeCompact(nameA);
  const b = normalizeCompact(nameB);
  if (a.length === 0 && b.length === 0) return 1;
  const dist = levenshtein(a, b);
  return 1 - dist / Math.max(a.length, b.length);
}

// ---------------------------------------------------------------------------
// 2. Jaro-Winkler
// ---------------------------------------------------------------------------

function jaro(a, b) {
  if (a === b) return 1;
  if (a.length === 0 || b.length === 0) return 0;

  const matchWindow = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const aMatches = new Array(a.length).fill(false);
  const bMatches = new Array(b.length).fill(false);

  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    const start = Math.max(0, i - matchWindow);
    const end = Math.min(i + matchWindow + 1, b.length);
    for (let j = start; j < end; j++) {
      if (bMatches[j] || a[i] !== b[j]) continue;
      aMatches[i] = true;
      bMatches[j] = true;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;

  // count transpositions
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aMatches[i]) continue;
    while (!bMatches[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }
  transpositions /= 2;

  return (
    (matches / a.length +
      matches / b.length +
      (matches - transpositions) / matches) /
    3
  );
}

/** Jaro-Winkler with the standard prefix scale p=0.1, up to 4 leading chars. */
function jaroWinklerScore(a, b) {
  const j = jaro(a, b);
  let prefix = 0;
  const maxPrefix = Math.min(4, a.length, b.length);
  for (let i = 0; i < maxPrefix; i++) {
    if (a[i] === b[i]) prefix++;
    else break;
  }
  return j + prefix * 0.1 * (1 - j);
}

function jaroWinkler(nameA, nameB) {
  return jaroWinklerScore(normalizeCompact(nameA), normalizeCompact(nameB));
}

// ---------------------------------------------------------------------------
// 3. Token Set Ratio (order-independent)
// ---------------------------------------------------------------------------

/**
 * Order-independent overlap. Splits tokens into the shared set and the two
 * remainders (a la fuzzywuzzy's token_set_ratio), then takes the best
 * character-similarity among the reconstructed strings. Handles surname-first
 * reordering and extra middle names cheaply.
 */
function tokenSetRatio(nameA, nameB) {
  const ta = new Set(tokenize(nameA));
  const tb = new Set(tokenize(nameB));
  if (ta.size === 0 && tb.size === 0) return 1;

  const intersection = [...ta].filter((t) => tb.has(t)).sort();
  const onlyA = [...ta].filter((t) => !tb.has(t)).sort();
  const onlyB = [...tb].filter((t) => !ta.has(t)).sort();

  const sortedInter = intersection.join(' ');
  const combinedA = [...intersection, ...onlyA].join(' ');
  const combinedB = [...intersection, ...onlyB].join(' ');

  // Compare the shared core against each full string, and the two fulls.
  const candidates = [
    ratioOnStrings(sortedInter, combinedA),
    ratioOnStrings(sortedInter, combinedB),
    ratioOnStrings(combinedA, combinedB),
  ];
  return Math.max(...candidates);
}

function ratioOnStrings(a, b) {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}

// ---------------------------------------------------------------------------
// 4. KYC Smart Match (token alignment + initials + phonetic)
// ---------------------------------------------------------------------------

/**
 * Soundex: maps a word to a phonetic code so transliteration variants collapse
 * (mohammed / mohammad / muhammad -> M530). From scratch.
 */
function soundex(word) {
  const w = word.toUpperCase().replace(/[^A-Z]/g, '');
  if (w.length === 0) return '';
  const codes = {
    B: '1', F: '1', P: '1', V: '1',
    C: '2', G: '2', J: '2', K: '2', Q: '2', S: '2', X: '2', Z: '2',
    D: '3', T: '3',
    L: '4',
    M: '5', N: '5',
    R: '6',
  };
  const first = w[0];
  let prevCode = codes[first] || '';
  let result = first;
  for (let i = 1; i < w.length && result.length < 4; i++) {
    const c = codes[w[i]];
    if (c && c !== prevCode) result += c;
    // H and W do not reset the previous code; vowels do.
    if (w[i] !== 'H' && w[i] !== 'W') prevCode = c || '';
  }
  return (result + '000').slice(0, 4);
}

/**
 * Similarity between two individual name tokens, aware of KYC quirks:
 *   - exact match
 *   - initial vs full name (S ~ Suresh)
 *   - phonetic equivalence (Soundex)
 *   - otherwise Jaro-Winkler for typos / spelling drift
 */
function tokenSimilarity(t1, t2) {
  if (t1 === t2) return 1;

  const short = t1.length <= t2.length ? t1 : t2;
  const long = t1.length <= t2.length ? t2 : t1;

  // initial vs expanded name: "s" ~ "suresh"
  if (short.length === 1) {
    return short[0] === long[0] ? 0.9 : 0.0;
  }

  const jw = jaroWinklerScore(t1, t2);
  // Phonetic backstop for transliteration when the surface form drifted.
  if (jw < 0.9 && soundex(t1) === soundex(t2)) {
    return Math.max(jw, 0.85);
  }
  return jw;
}

/**
 * Align the tokens of the two names greedily (best available pair first), then
 * score by the *weakest* matched token in the shorter name.
 *
 * Rationale for min-over-tokens instead of an average: in KYC the given name
 * matters as much as the surname. Averaging lets an exact surname mask a
 * clearly different given name (Rahul Sharma vs Rohit Sharma -> avg is high,
 * but they are different people). Taking the weakest link means every token of
 * the shorter name must find a real partner (exact, initial, phonetic, or
 * close typo) for the pair to score as a match. Extra tokens in the longer
 * name (a dropped middle name) are ignored, so those stay matches.
 */
function kycSmartMatch(nameA, nameB) {
  const a = tokenize(nameA);
  const b = tokenize(nameB);
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;

  // Ensure `short` is the fewer-token name; every one of its tokens must match.
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];

  // Score every cross pair, then greedily consume best matches.
  const pairs = [];
  for (let i = 0; i < short.length; i++) {
    for (let j = 0; j < long.length; j++) {
      pairs.push([tokenSimilarity(short[i], long[j]), i, j]);
    }
  }
  pairs.sort((x, y) => y[0] - x[0]);

  const usedShort = new Array(short.length).fill(false);
  const usedLong = new Array(long.length).fill(false);
  const bestForShort = new Array(short.length).fill(0);
  for (const [score, i, j] of pairs) {
    if (usedShort[i] || usedLong[j]) continue;
    usedShort[i] = true;
    usedLong[j] = true;
    bestForShort[i] = score;
  }

  return Math.min(...bestForShort);
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

// Each threshold is the value that maximizes F0.5 (precision-weighted) on the
// labeled dataset, with ties broken toward the higher threshold (more precision
// = safer for KYC). See NOTES.md for the sweep and the overfitting caveat.
// Score >= threshold => predicted "match".
const MATCHERS = [
  // { key: 'levenshtein', label: 'Levenshtein ratio', fn: levenshteinRatio, threshold: 0.92 },
  // { key: 'jaroWinkler', label: 'Jaro-Winkler', fn: jaroWinkler, threshold: 0.915 },
  { key: 'tokenSet', label: 'Token Set ratio', fn: tokenSetRatio, threshold: 0.925 },
  // { key: 'kycSmart', label: 'KYC Smart Match', fn: kycSmartMatch, threshold: 0.90 },
];

// Operational two-band policy for the recommended matcher (kycSmart). Between
// these bounds, true transliterations and impostor near-duplicates overlap in
// score, so the decision is deferred rather than guessed. See NOTES.md.
const REVIEW_BAND = { autoAccept: 0.90, autoReject: 0.84 };

module.exports = {
  tokenize,
  normalize,
  normalizeCompact,
  levenshtein,
  levenshteinRatio,
  jaro,
  jaroWinkler,
  tokenSetRatio,
  soundex,
  tokenSimilarity,
  kycSmartMatch,
  MATCHERS,
  REVIEW_BAND,
};
