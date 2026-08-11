'use strict';

/**
 * Unit tests for the matching primitives, using Node's built-in test runner.
 * Run:  node --test
 */

const test = require('node:test');
const assert = require('node:assert');
const {
  tokenize,
  levenshtein,
  levenshteinRatio,
  jaroWinkler,
  tokenSetRatio,
  soundex,
  tokenSimilarity,
  kycSmartMatch,
  MATCHERS,
  REVIEW_BAND,
} = require('./matchers');
const { PAIRS } = require('./generateDataset');

const KYC_THRESHOLD = MATCHERS.find((m) => m.key === 'kycSmart').threshold;

function hasMiddleName(name) {
  return String(name).trim().split(/\s+/).filter(Boolean).length >= 3;
}

test('dataset labels only surname-first and honorific/suffix variants as matches', () => {
  const positivePairs = PAIRS.filter(([, , label]) => label === 1);
  assert.ok(positivePairs.length > 0);
  assert.ok(positivePairs.every(([, , , category]) =>
    category === 'surname_first_order' || category === 'honorifics'
  ));

  const nonMatchPairs = PAIRS.filter(([, , label]) => label === 0);
  assert.ok(nonMatchPairs.length > 0);
  assert.ok(nonMatchPairs.every(([, , , category]) =>
    category !== 'surname_first_order' && category !== 'honorifics'
  ));
});

test('dataset includes middle-name variants for most rows', () => {
  const middleNamePairs = PAIRS.filter(([nameA, nameB]) =>
    hasMiddleName(nameA) || hasMiddleName(nameB)
  );
  assert.ok(middleNamePairs.length / PAIRS.length >= 0.8);
});

test('dataset rows include explicit false-positive or false-negative categories', () => {
  assert.ok(PAIRS.every((row) => row[4] === 'false_negative' || row[4] === 'false_positive'));
});

test('tokenize strips honorifics and punctuation', () => {
  assert.deepStrictEqual(tokenize('Smt. Sunita Devi'), ['sunita', 'devi']);
  assert.deepStrictEqual(tokenize('Dr. B. R. Ambedkar'), ['b', 'r', 'ambedkar']);
  assert.deepStrictEqual(tokenize('S/O Ramesh Chandra'), ['ramesh', 'chandra']);
  assert.deepStrictEqual(tokenize('RAVI  SHANKAR'), ['ravi', 'shankar']);
});

test('levenshtein basic distances', () => {
  assert.strictEqual(levenshtein('kitten', 'sitting'), 3);
  assert.strictEqual(levenshtein('abc', 'abc'), 0);
  assert.strictEqual(levenshtein('', 'abc'), 3);
});

test('levenshteinRatio is 1 for identical normalized names', () => {
  assert.strictEqual(levenshteinRatio('Rahul Sharma', 'rahul sharma'), 1);
});

test('jaroWinkler rewards shared prefixes', () => {
  assert.ok(jaroWinkler('Naredra', 'Narendra') > 0.9);
  assert.ok(jaroWinkler('Rahul', 'Rohit') < 0.85);
});

test('tokenSetRatio is order independent', () => {
  assert.strictEqual(tokenSetRatio('Sharma Rajesh', 'Rajesh Sharma'), 1);
});

test('soundex collapses transliteration variants', () => {
  assert.strictEqual(soundex('Mohammed'), soundex('Mohammad'));
  assert.strictEqual(soundex('Mohammed'), soundex('Muhammad'));
  assert.notStrictEqual(soundex('Rahul'), soundex('Rohit'));
});

test('tokenSimilarity handles initials vs expanded', () => {
  assert.ok(tokenSimilarity('s', 'suresh') >= 0.9);
  assert.strictEqual(tokenSimilarity('s', 'rajesh'), 0);
});

test('kycSmartMatch: auto-accepts unambiguous same-person names', () => {
  assert.ok(kycSmartMatch('S. Kumar', 'Suresh Kumar') >= KYC_THRESHOLD);
  assert.ok(kycSmartMatch('Rajesh Kumar Sharma', 'Rajesh Sharma') >= KYC_THRESHOLD);
  assert.ok(kycSmartMatch('Md Yusuf', 'Mohammad Yusuf') >= KYC_THRESHOLD);
  assert.strictEqual(kycSmartMatch('MOHAMMED KHAN', 'Mohammed Khan'), 1);
});

test('kycSmartMatch: auto-rejects deceptively close different people', () => {
  // sibling / near-duplicate given names must fall below the decision line
  assert.ok(kycSmartMatch('Rahul Sharma', 'Rohit Sharma') < KYC_THRESHOLD);
  assert.ok(kycSmartMatch('Ramesh Kumar', 'Mahesh Kumar') < KYC_THRESHOLD);
  assert.ok(kycSmartMatch('S. Kumar', 'Rajesh Kumar') < KYC_THRESHOLD);
});

test('kycSmartMatch: soundex-only transliterations land in the review band', () => {
  // Vowel-only transliteration (Mohammed/Mohammad) is bridged by Soundex to a
  // real but sub-accept score, and by design overlaps the impostor band. This
  // is the documented ambiguous region routed to manual review, not auto-pass.
  const score = kycSmartMatch('Muhammad Ali', 'Mohammed Ali');
  assert.ok(score >= REVIEW_BAND.autoReject, `expected review-band, got ${score}`);
  assert.ok(score < REVIEW_BAND.autoAccept, `expected sub-accept, got ${score}`);
});
