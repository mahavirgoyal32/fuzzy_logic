try {
  require("dotenv").config();
} catch {
  // dotenv is optional in this workspace; continue with existing env vars.
}

const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");


/*
 * The clone, retry, secret-scrubbing and Claude-call logic
 * is shared with the review agent rather than duplicated —
 * those are the parts that were subtly wrong when written
 * twice.
 */

const {
  initGithub,
  parsePRUrl,
  cloneRepository,
  installDependencies,
  readScripts,
  runCommand,
  askModel,
  describeProvider,
  withRetry,
  scrubSecrets,
  ORIGINAL_CWD,
} = require("./pr-review-agent.js");


// ============================================================
// CONFIG
// ============================================================

const PR_URL = process.argv[2];

const FLAGS = new Set(process.argv.slice(3));


/*
 * Pushing rewrites someone's PR branch, so it never happens
 * by default. Without --push the agent applies the changes,
 * commits them locally and prints the diff for inspection.
 */

const SHOULD_PUSH =
  FLAGS.has("--push") || process.env.PUSH === "1";


/*
 * The prompt tells Claude to touch only tests and fixtures.
 * That instruction is also enforced here — a model should
 * not be the only thing standing between an agent and your
 * production source.
 */

const TEST_PATTERNS = [
  /(^|\/)__tests__\//i,
  /(^|\/)tests?\//i,
  /(^|\/)spec\//i,
  /\.test\.[cm]?[jt]sx?$/i,
  /\.spec\.[cm]?[jt]sx?$/i,
  /_test\.[a-z]+$/i,
];

const DATA_PATTERNS = [
  /(^|\/)fixtures?\//i,
  /(^|\/)testdata\//i,
  /(^|\/)__fixtures__\//i,
  /dataset[^/]*\.(csv|json|jsonl|ya?ml)$/i,
  /fixture[^/]*\.(csv|json|jsonl|ya?ml)$/i,
];

const ALLOW_ANY_FILE = process.env.ALLOW_ANY_FILE === "1";


/*
 * Existing files are shown to Claude so it can extend them
 * instead of guessing. Bounded so a big repo cannot blow
 * out the prompt.
 */

const MAX_FILE_CHARS = 40000;

const MAX_CONTEXT_FILES = 25;


function checkUsage() {

  if (!PR_URL) {
    console.log("Usage:");
    console.log(
      "  node prREviewFixAgent.js <github-pr-url> [--push]"
    );
    console.log("");
    console.log(
      "  --push   push the generated commit to the PR branch"
    );
    console.log(
      "           (without it, changes are committed locally only)"
    );
    process.exit(1);
  }

  if (!process.env.GITHUB_TOKEN) {
    console.error("Missing GITHUB_TOKEN");
    process.exit(1);
  }
}


// ============================================================
// GET PR
// ============================================================

async function getPR(github, owner, repo, pullNumber) {

  const { data: pr } =
    await withRetry("Fetching PR", () =>
      github.rest.pulls.get({
        owner,
        repo,
        pull_number: pullNumber,
      })
    );

  const files =
    await withRetry("Fetching changed files", () =>
      github.paginate(github.rest.pulls.listFiles, {
        owner,
        repo,
        pull_number: pullNumber,
        per_page: 100,
      })
    );

  return { pr, files };
}


// ============================================================
// TARGET SAFETY
// ============================================================

function isTestFile(file) {
  return TEST_PATTERNS.some(p => p.test(file));
}


function isDataFile(file) {
  return DATA_PATTERNS.some(p => p.test(file));
}


/*
 * path.resolve alone is not enough: a startsWith() check
 * would accept "/tmp/repo-evil" for a root of "/tmp/repo".
 * Compare the relative path instead.
 */

function resolveInside(root, candidate) {

  const target = path.resolve(root, candidate);

  const relative = path.relative(root, target);

  const escapes =
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative);

  if (escapes) {
    return null;
  }

  return target;
}


function classifyChange(change, root) {

  if (!change || typeof change.file !== "string") {
    return { ok: false, reason: "entry has no file path" };
  }

  if (typeof change.content !== "string") {
    return { ok: false, reason: "entry has no content" };
  }

  const target = resolveInside(root, change.file);

  if (!target) {
    return {
      ok: false,
      reason: "path escapes the repository",
    };
  }

  if (
    !ALLOW_ANY_FILE &&
    !isTestFile(change.file) &&
    !isDataFile(change.file)
  ) {
    return {
      ok: false,
      reason:
        "not a test or fixture file " +
        "(set ALLOW_ANY_FILE=1 to permit)",
    };
  }

  return { ok: true, target };
}


// ============================================================
// COLLECT CONTEXT
// ============================================================

function readIfPresent(root, relativePath) {

  const target = resolveInside(root, relativePath);

  if (!target || !fs.existsSync(target)) {
    return null;
  }

  let content = fs.readFileSync(target, "utf8");

  if (content.length > MAX_FILE_CHARS) {
    content =
      content.slice(0, MAX_FILE_CHARS) +
      "\n... [truncated]";
  }

  return content;
}


function listRepoFiles(root) {

  try {

    const out = execSync(
      "git ls-files",
      { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
    );

    return out.split("\n").filter(Boolean);

  } catch {
    return [];
  }
}


function collectContext(pr, files, root, baseline) {

  const changedFiles = files.map(file => ({
    filename: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch || "(no textual patch)",
  }));


  /*
   * Give Claude the tests and fixtures that already exist so
   * it extends them rather than inventing a parallel suite —
   * the PR's own files first, then the rest of the repo.
   */

  const changedNames = new Set(files.map(f => f.filename));

  const candidates = listRepoFiles(root)
    .filter(f => isTestFile(f) || isDataFile(f))
    .sort((a, b) => {
      const aChanged = changedNames.has(a) ? 0 : 1;
      const bChanged = changedNames.has(b) ? 0 : 1;
      return aChanged - bChanged || a.localeCompare(b);
    })
    .slice(0, MAX_CONTEXT_FILES);

  const existingFiles = [];

  for (const file of candidates) {

    const content = readIfPresent(root, file);

    if (content !== null) {
      existingFiles.push({ file, content });
    }
  }


  return {
    prTitle: pr.title,
    description: pr.body || "",
    changedFiles,
    existingFiles,
    baseline,
  };
}


// ============================================================
// ASK CLAUDE
// ============================================================

async function reviewWithAI(context) {

  console.log(`\nAnalyzing PR with ${describeProvider()}...\n`);

  const prompt = `
You are an expert Senior Software Engineer and QA engineer.

Review this GitHub Pull Request and strengthen its tests.

Your job:

1. Understand the requirements from the PR description.
2. Analyze the changed code.
3. Identify missing test scenarios.
4. Identify insufficient edge cases.
5. Identify incorrect datasets/fixtures.
6. Generate the exact files that need to be changed.

IMPORTANT RULES:

- Do NOT modify production code.
- Only modify test files and datasets/fixtures.
- Do not invent requirements.
- Existing implementation is NOT the source of truth.
- The PR description is the source of truth.
- Add boundary cases.
- Add negative cases.
- Add edge cases where relevant.
- If existing tests are sufficient, return no changes.
- Return COMPLETE file contents, not diffs or fragments.
- EXISTING FILES shows the current content of the test and
  fixture files in the repo. When changing one of those,
  return the whole file with your additions merged in —
  never drop tests that are already there.
- The tests must pass against the code as it exists in this
  PR. Do not write tests for behavior you wish existed.
- If BASELINE TESTS already failed, do not try to fix the
  production code; note it in the summary instead.

BASELINE TESTS (before any of your changes):

${context.baseline.label}

${context.baseline.output.slice(0, 8000)}

Return ONLY JSON:

{
  "summary": "...",

  "changes": [
    {
      "file": "tests/example.test.js",
      "reason": "...",
      "content": "FULL FILE CONTENT"
    }
  ],

  "datasetChanges": [
    {
      "file": "fixtures/data.csv",
      "reason": "...",
      "content": "FULL FILE CONTENT"
    }
  ]
}

PR:

${JSON.stringify(
  {
    prTitle: context.prTitle,
    description: context.description,
    changedFiles: context.changedFiles,
  },
  null,
  2
)}

EXISTING FILES:

${
  context.existingFiles.length === 0
    ? "(no test or fixture files found in the repo)"
    : context.existingFiles
        .map(
          f =>
            `--- ${f.file} ---\n${f.content}`
        )
        .join("\n\n")
}
`;

  const text = await askModel(prompt);

  let parsed;

  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `The model did not return valid JSON:\n${text.slice(0, 2000)}`
    );
  }

  return {
    summary: parsed.summary || "No summary returned.",

    changes: Array.isArray(parsed.changes)
      ? parsed.changes
      : [],

    datasetChanges: Array.isArray(parsed.datasetChanges)
      ? parsed.datasetChanges
      : [],
  };
}


// ============================================================
// APPLY CHANGES
// ============================================================

function applyChanges(review, root) {

  const proposed = [
    ...review.changes,
    ...review.datasetChanges,
  ];

  const applied = [];
  const rejected = [];


  /*
   * Remember what was there first, so a run that makes the
   * tests worse can put the repo back exactly as it was.
   */

  const undo = [];

  for (const change of proposed) {

    const verdict = classifyChange(change, root);

    if (!verdict.ok) {

      rejected.push({
        file: change?.file || "(unnamed)",
        reason: verdict.reason,
      });

      continue;
    }

    undo.push({
      target: verdict.target,
      existed: fs.existsSync(verdict.target),
      previous: fs.existsSync(verdict.target)
        ? fs.readFileSync(verdict.target, "utf8")
        : null,
    });

    fs.mkdirSync(path.dirname(verdict.target), {
      recursive: true,
    });

    fs.writeFileSync(verdict.target, change.content);

    applied.push({
      file: change.file,
      reason: change.reason || "",
    });
  }

  return { applied, rejected, undo };
}


function revertChanges(undo) {

  for (const entry of undo) {

    if (entry.existed) {
      fs.writeFileSync(entry.target, entry.previous);
    } else {
      fs.rmSync(entry.target, { force: true });
    }
  }
}


// ============================================================
// TESTS
// ============================================================

function runTests(scripts, label) {

  if (!scripts.test) {

    return {
      ran: false,
      passed: true,
      label: "NOT CONFIGURED",
      output: "The repository has no npm test script.",
    };
  }

  console.log(`\nRunning tests (${label})...`);

  const result = runCommand("npm test", 600000);

  console.log(
    result.passed
      ? "✅ Tests passed"
      : "❌ Tests failed"
  );

  return {
    ran: true,
    passed: result.passed,
    label: result.passed ? "PASSED" : "FAILED",
    output: result.output || "",
  };
}


// ============================================================
// COMMIT + PUSH
// ============================================================

function commitChanges(root, applied) {

  if (!applied.length) {
    return null;
  }

  console.log("\nCommitting changes...");

  const git = command =>
    execSync(command, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

  git(`git config user.name "AI PR Review Agent"`);
  git(`git config user.email "ai-agent@users.noreply.github.com"`);

  for (const change of applied) {
    git(`git add -- "${change.file}"`);
  }

  const staged = git("git diff --cached --name-only").trim();

  if (!staged) {
    console.log("Nothing actually changed — no commit made.");
    return null;
  }

  git(
    `git commit -m "test: strengthen coverage for this PR" ` +
    `-m "Generated by the AI PR review agent."`
  );

  const sha = git("git rev-parse HEAD").trim();

  console.log(`Committed ${sha.slice(0, 12)}`);

  return sha;
}


function pushChanges(root, pr, pullNumber) {

  const headRepo = pr.head.repo;

  if (!headRepo) {
    throw new Error(
      "The PR's source repository is gone — cannot push."
    );
  }

  const remoteUrl =
    headRepo.clone_url.replace(
      "https://",
      `https://x-access-token:${process.env.GITHUB_TOKEN}@`
    );

  console.log(
    `\nPushing to ${headRepo.full_name} ${pr.head.ref}...`
  );

  try {

    execSync(
      `git -C "${root}" push "${remoteUrl}" ` +
      `"HEAD:refs/heads/${pr.head.ref}"`,
      { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" }
    );

    console.log("🚀 Changes pushed to the PR branch.");

  } catch (error) {

    throw new Error(
      "Push failed:\n" +
        scrubSecrets(error.stderr || error.message)
    );
  }
}


// ============================================================
// REPORT
// ============================================================

function printReport({
  review,
  applied,
  rejected,
  baseline,
  after,
  root,
  committed,
}) {

  console.log("\n");
  console.log("========================================");
  console.log("       AI PR REVIEW + FIX");
  console.log("========================================\n");

  console.log("SUMMARY:");
  console.log(review.summary);

  console.log("\n----------------------------------------");
  console.log("WHAT THE AGENT DID");
  console.log("----------------------------------------\n");

  console.log(`Proposed changes: ${
    review.changes.length + review.datasetChanges.length
  }`);

  console.log(`Applied:          ${applied.length}`);
  console.log(`Rejected:         ${rejected.length}`);
  console.log(`Tests before:     ${baseline.label}`);
  console.log(`Tests after:      ${after.label}`);

  if (applied.length) {

    console.log("\nFILES CHANGED:\n");

    for (const change of applied) {
      console.log(`✏️  ${change.file}`);
      if (change.reason) {
        console.log(`    ${change.reason}`);
      }
    }
  }

  if (rejected.length) {

    console.log("\nREJECTED (not written):\n");

    for (const entry of rejected) {
      console.log(`⛔ ${entry.file}`);
      console.log(`    ${entry.reason}`);
    }
  }

  if (committed) {

    console.log("\nDIFF:\n");

    try {

      console.log(
        execSync(`git -C "${root}" show --stat --oneline HEAD`, {
          encoding: "utf8",
        })
      );

    } catch {
      // a missing diff is not worth failing the run over
    }
  }

  console.log("========================================\n");
}


// ============================================================
// MAIN
// ============================================================

async function main() {

  checkUsage();

  const startDir = process.cwd();

  try {

    const github = await initGithub();

    const { owner, repo, pullNumber } = parsePRUrl(PR_URL);

    console.log(
      `\nReviewing ${owner}/${repo}#${pullNumber}\n`
    );


    // 1. PR metadata and changed files
    const { pr, files } =
      await getPR(github, owner, repo, pullNumber);


    // 2. Check out the PR
    const root = cloneRepository(pr, pullNumber);


    // 3. Dependencies, then a baseline test run so a
    //    pre-existing failure is not blamed on the agent
    installDependencies(root);

    const scripts = readScripts(root);

    const baseline = runTests(scripts, "before changes");


    // 4. Ask Claude what to change
    const context =
      collectContext(pr, files, root, baseline);

    const review = await reviewWithAI(context);


    // 5. Write the changes it is allowed to write
    const { applied, rejected, undo } =
      applyChanges(review, root);

    if (!applied.length) {

      printReport({
        review,
        applied,
        rejected,
        baseline,
        after: baseline,
        root,
        committed: null,
      });

      console.log("No changes were applied.");
      return;
    }


    // 6. Re-run the tests and compare against the baseline
    const after = runTests(scripts, "after changes");

    const regressed =
      baseline.passed && after.ran && !after.passed;

    if (regressed) {

      revertChanges(undo);

      printReport({
        review,
        applied: [],
        rejected,
        baseline,
        after,
        root,
        committed: null,
      });

      console.error(
        "\n⚠️  The generated changes broke a test suite that " +
        "was green before.\nEverything has been reverted; " +
        "nothing was committed or pushed.\n"
      );

      console.error(after.output.slice(0, 4000));

      process.exitCode = 1;
      return;
    }


    // 7. Commit locally
    const committed = commitChanges(root, applied);

    printReport({
      review,
      applied,
      rejected,
      baseline,
      after,
      root,
      committed,
    });


    // 8. Push only when explicitly asked
    if (!committed) {
      return;
    }

    if (SHOULD_PUSH) {

      pushChanges(root, pr, pullNumber);

    } else {

      console.log(
        "Changes were committed locally but NOT pushed.\n" +
        `Repository: ${root}\n` +
        "Re-run with --push to publish them to the PR branch."
      );
    }

  } catch (error) {

    console.error(
      "\n❌ Agent failed:",
      scrubSecrets(error && error.stack ? error.stack : error)
    );

    process.exitCode = 1;

  } finally {

    process.chdir(startDir);
  }
}


if (require.main === module) {
  main();
}

module.exports = {
  classifyChange,
  resolveInside,
  isTestFile,
  isDataFile,
  applyChanges,
  revertChanges,
};