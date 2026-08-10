'use strict';

/**
 * Runs every matcher in matchers.js against dataset.csv and reports a full,
 * verifiable comparison — not just a single number.
 *
 * Outputs:
 *   1. A per-algorithm metrics table printed to stdout.
 *   2. results/predictions.csv — every pair, every algorithm's score, its
 *      prediction, and whether it was correct (so a reviewer can audit any row).
 *   3. results/errors.csv — only the rows where the recommended algorithm was
 *      wrong, with the error type (false positive / false negative).
 *
 * Chosen metric: F0.5 (precision-weighted). See NOTES.md for the justification —
 * in identity verification a false positive (declaring two different people the
 * same) is a security failure and costs more than a false negative (a genuine
 * user asked to re-verify). F0.5 weights precision 2x recall.
 *
 * Run:  node evaluate.js
 */

const fs = require('fs');
const path = require('path');
const { MATCHERS } = require('./matchers');

const BETA = 0.5; // precision-weighted

function parseCsv(text) {
  const rows = [];
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  for (const line of lines) {
    const fields = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') inQuotes = false;
        else cur += ch;
      } else if (ch === '"') inQuotes = true;
      else if (ch === ',') { fields.push(cur); cur = ''; }
      else cur += ch;
    }
    fields.push(cur);
    rows.push(fields);
  }
  return rows;
}

function loadDataset() {
  const datasetPath = path.join(__dirname, 'dataset.csv');
  if (!fs.existsSync(datasetPath)) {
    console.error('dataset.csv not found. Run:  node generateDataset.js');
    process.exit(1);
  }
  const rows = parseCsv(fs.readFileSync(datasetPath, 'utf8'));
  const header = rows.shift();
  const idx = (name) => header.indexOf(name);
  return rows.map((r) => ({
    id: r[idx('id')],
    a: r[idx('name_a')],
    b: r[idx('name_b')],
    label: Number(r[idx('label')]),
    category: r[idx('category')],
    errorType: r[idx('error_type')],
  }));
}

function metricsFor(matcher, data) {
  let tp = 0, fp = 0, tn = 0, fn = 0;
  const perRow = [];
  for (const row of data) {
    const score = matcher.fn(row.a, row.b);
    const pred = score >= matcher.threshold ? 1 : 0;
    if (pred === 1 && row.label === 1) tp++;
    else if (pred === 1 && row.label === 0) fp++;
    else if (pred === 0 && row.label === 0) tn++;
    else fn++;
    perRow.push({ ...row, score, pred, correct: pred === row.label });
  }
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const b2 = BETA * BETA;
  const fBeta =
    precision + recall === 0
      ? 0
      : (1 + b2) * (precision * recall) / (b2 * precision + recall);
  const accuracy = (tp + tn) / data.length;
  const fpr = fp + tn === 0 ? 0 : fp / (fp + tn);
  return { tp, fp, tn, fn, precision, recall, fBeta, accuracy, fpr, perRow };
}

function pct(x) { return (x * 100).toFixed(1); }

function printTable(results) {
  console.log('\n=== Algorithm comparison (metric of record: F0.5, precision-weighted) ===\n');
  const cols = [
    ['Algorithm', 18, (r) => r.matcher.label],
    ['Thr', 6, (r) => r.matcher.threshold.toFixed(3)],
    ['TP', 4, (r) => String(r.metrics.tp)],
    ['FP', 4, (r) => String(r.metrics.fp)],
    ['FN', 4, (r) => String(r.metrics.fn)],
    ['TN', 4, (r) => String(r.metrics.tn)],
    ['Prec%', 7, (r) => pct(r.metrics.precision)],
    ['Rec%', 7, (r) => pct(r.metrics.recall)],
    ['F0.5%', 7, (r) => pct(r.metrics.fBeta)],
    ['Acc%', 7, (r) => pct(r.metrics.accuracy)],
    ['FPR%', 7, (r) => pct(r.metrics.fpr)],
  ];
  const cell = (text, width, left) =>
    left ? String(text).padEnd(width) : String(text).padStart(width);
  const line = (getter) =>
    cols.map(([name, w, fn], i) => cell(getter(name, fn), w, i === 0)).join('  ');

  const header = line((name) => name);
  console.log(header);
  console.log('-'.repeat(header.length));
  for (const r of results) console.log(line((_name, fn) => fn(r)));
}

function writeResults(data, results) {
  const dir = path.join(__dirname, 'results');
  fs.mkdirSync(dir, { recursive: true });

  // predictions.csv — full audit trail
  const scoreCols = results.map((r) => r.matcher.key);
  const header = ['id', 'name_a', 'name_b', 'label', 'category', 'error_type',
    ...scoreCols.flatMap((k) => [`${k}_score`, `${k}_pred`])].join(',');
  const esc = (v) => {
    const s = String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = data.map((row, i) => {
    const cells = [row.id, esc(row.a), esc(row.b), row.label, esc(row.category), esc(row.errorType)];
    for (const r of results) {
      const pr = r.metrics.perRow[i];
      cells.push(pr.score.toFixed(4), pr.pred);
    }
    return cells.join(',');
  });
  fs.writeFileSync(path.join(dir, 'predictions.csv'), [header, ...lines].join('\n') + '\n');

  // errors.csv — where the recommended (best-F0.5) algorithm was wrong
  const best = results.reduce((a, b) => (b.metrics.fBeta > a.metrics.fBeta ? b : a));
  const errLines = best.metrics.perRow
    .filter((pr) => !pr.correct)
    .map((pr) => [pr.id, esc(pr.a), esc(pr.b), pr.label, pr.pred,
      pr.label === 1 ? 'false_negative' : 'false_positive',
      pr.score.toFixed(4), esc(pr.category)].join(','));
  const errHeader = 'id,name_a,name_b,label,pred,error_type,score,category';
  fs.writeFileSync(path.join(dir, 'errors.csv'),
    [errHeader, ...errLines].join('\n') + '\n');

  return best;
}

function main() {
  const data = loadDataset();
  const pos = data.filter((r) => r.label === 1).length;
  console.log(`Loaded ${data.length} labeled pairs (${pos} match / ${data.length - pos} non-match).`);

  const results = MATCHERS.map((matcher) => ({
    matcher,
    metrics: metricsFor(matcher, data),
  }));

  printTable(results);
  const best = writeResults(data, results);

  console.log('\n=== Recommendation (highest F0.5) ===');
  console.log(`  -> ${best.matcher.label}` +
    `  (F0.5=${(best.metrics.fBeta * 100).toFixed(1)}%,` +
    ` precision=${(best.metrics.precision * 100).toFixed(1)}%,` +
    ` recall=${(best.metrics.recall * 100).toFixed(1)}%,` +
    ` ${best.metrics.fp} false positive(s))`);
  console.log('\nWrote results/predictions.csv (full audit) and results/errors.csv (recommended algo mistakes).');
}

if (require.main === module) main();

module.exports = { metricsFor, loadDataset, parseCsv };
