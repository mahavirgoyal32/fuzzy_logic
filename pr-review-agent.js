try {
  require("dotenv").config();
} catch {
  // dotenv is optional in this workspace; continue with existing env vars.
}

const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");


/*
 * The review runs through the Claude Code CLI in headless
 * mode, which uses the existing `claude` login — no API key.
 *
 * Captured before anything chdir()s into the cloned PR, so
 * Claude never runs with the untrusted repo as its cwd
 * (it would pick up that repo's CLAUDE.md and .claude/
 * settings, which a PR author controls).
 */

const ORIGINAL_CWD = process.cwd();


/*
 * Which model answers the review.
 *
 *   AI_PROVIDER=claude  (default) — runs through the claude
 *     CLI on the existing login. No API key, no extra cost.
 *
 *   AI_PROVIDER=openai — billed per token against
 *     OPENAI_API_KEY, which must be in the environment.
 */

const AI_PROVIDER = "openai";

const CLAUDE_MODEL = process.env.CLAUDE_MODEL || "opus";

const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4.1";


const PR_URL = process.argv[2];


/*
 * Checked inside main() rather than at module load, so that
 * requiring this file for a test does not exit the process.
 */
function checkUsage() {

  if (!PR_URL) {
    console.log(
      "Usage: node pr-review-agent.js <github-pr-url>"
    );
    process.exit(1);
  }

  if (!process.env.GITHUB_TOKEN) {
    console.error("Missing GITHUB_TOKEN");
    process.exit(1);
  }
}


/*
 * @octokit/rest is ESM-only, so it can only be
 * pulled in from CommonJS via dynamic import().
 */

async function initGithub() {

  const { Octokit } = await import("@octokit/rest");

  return new Octokit({
    auth: process.env.GITHUB_TOKEN,
  });
}


// --------------------------------------------------
// Parse PR URL
// --------------------------------------------------

function parsePRUrl(url) {

  const match = url.match(
    /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/
  );

  if (!match) {
    throw new Error("Invalid GitHub PR URL");
  }

  return {
    owner: match[1],
    repo: match[2],
    pullNumber: Number(match[3]),
  };
}


// --------------------------------------------------
// Get PR + commits
// --------------------------------------------------

async function getPRData(github, owner, repo, pullNumber) {

  const { data: pr } =
    await withRetry("Fetching PR", () =>
      github.rest.pulls.get({
        owner,
        repo,
        pull_number: pullNumber,
      })
    );

  const commits =
    await withRetry("Fetching commits", () =>
      github.paginate(
        github.rest.pulls.listCommits,
        {
          owner,
          repo,
          pull_number: pullNumber,
          per_page: 100,
        }
      )
    );

  if (commits.length === 0) {
    throw new Error("PR has no commits");
  }

  const latestCommit =
    commits[commits.length - 1];

  const previousCommit =
    commits.length > 1
      ? commits[commits.length - 2]
      : null;

  return {
    pr,
    commits,
    latestCommit,
    previousCommit,
  };
}


// --------------------------------------------------
// Get diff between previous and latest commit
// --------------------------------------------------

async function getCommitDiff(
  github,
  owner,
  repo,
  latestSha,
  previousSha
) {

  /*
   * If this is the first commit in the PR,
   * compare against the PR base.
   */

  const baseSha =
    previousSha || latestSha;

  const { data } =
    await withRetry("Fetching diff", () =>
      github.rest.repos.compareCommits({
        owner,
        repo,
        base: baseSha,
        head: latestSha,
      })
    );

  return {
    files: data.files || [],
    diff: (data.files || [])
      .map(file => `
FILE: ${file.filename}

STATUS: ${file.status}

PATCH:
${file.patch || "No textual patch available"}
`)
      .join("\n"),
  };
}


// --------------------------------------------------
// Clone latest PR branch
// --------------------------------------------------

/*
 * The token ends up inside the git remote URL, which git
 * echoes back in its error messages. Never print raw git
 * output — run it through here first.
 */

function scrubSecrets(text) {

  const token = process.env.GITHUB_TOKEN;

  let out = String(text == null ? "" : text);

  if (token) {
    out = out.split(token).join("***");
  }

  return out.replace(
    /(https:\/\/)[^@/\s]+@/g,
    "$1***@"
  );
}


/*
 * Reviewing a PR takes minutes — clone, install, tests, the
 * model call — and octokit holds its HTTP connections open
 * across all of it. GitHub closes an idle connection well
 * before that, so the first request afterwards can write to
 * an already-dead socket and fail instantly with EPIPE. It
 * never reached GitHub, so retrying is safe: the retry gets
 * a fresh connection.
 */

const TRANSIENT_CODES = new Set([
  "EPIPE",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);


function errorCode(error) {

  return (
    error?.code ||
    error?.cause?.code ||
    error?.cause?.cause?.code ||
    ""
  );
}


function isTransient(error) {

  if (TRANSIENT_CODES.has(errorCode(error))) {
    return true;
  }

  /*
   * octokit reports connection failures it cannot classify
   * as status 500, so treat 5xx and a bare "fetch failed"
   * as retryable too. 4xx is a real answer — never retry it.
   */

  if (typeof error?.status === "number") {
    return error.status >= 500 || error.status === 429;
  }

  return /fetch failed|socket hang up|network/i.test(
    error?.message || ""
  );
}


function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}


async function withRetry(label, run, attempts = 4) {

  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt++) {

    try {
      return await run();

    } catch (error) {

      lastError = error;

      if (!isTransient(error) || attempt === attempts) {
        break;
      }

      const waitMs = 1000 * 2 ** (attempt - 1);

      console.log(
        `${label} failed (${errorCode(error) || error.message})` +
        ` — retrying in ${waitMs}ms ` +
        `(attempt ${attempt + 1}/${attempts})`
      );

      await sleep(waitMs);
    }
  }

  throw lastError;
}


function cloneRepository(pr, pullNumber) {

  const folder =
    `/tmp/pr-review-${Date.now()}`;

  /*
   * Clone the base repo and fetch the PR's own ref rather
   * than the head branch. GitHub keeps refs/pull/N/head
   * forever, so this still works when the contributor has
   * deleted their branch (or the whole fork) after merge,
   * and it needs no access to the fork itself.
   */

  const cloneUrl =
    pr.base.repo.clone_url.replace(
      "https://",
      `https://x-access-token:${process.env.GITHUB_TOKEN}@`
    );

  console.log("Cloning repository...");

  const gitOptions = {
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: process.env.HOME || "/tmp",
      GIT_CONFIG_GLOBAL: "/tmp/empty-gitconfig",
    },
  };

  try {

    execSync(
      `git clone --depth 1 "${cloneUrl}" "${folder}"`,
      gitOptions
    );

    execSync(
      `git -C "${folder}" fetch --depth 50 origin ` +
        `"pull/${pullNumber}/head:pr-${pullNumber}"`,
      gitOptions
    );

    execSync(
      `git -C "${folder}" checkout "pr-${pullNumber}"`,
      gitOptions
    );

  } catch (error) {

    throw new Error(
      "Failed to check out the PR:\n" +
        scrubSecrets(error.stderr || error.message)
    );
  }

  process.chdir(folder);

  return folder;
}


// --------------------------------------------------
// Install dependencies
// --------------------------------------------------

function installDependencies(folder) {

  if (
    !fs.existsSync(
      path.join(folder, "package.json")
    )
  ) {

    console.log(
      "\nNo package.json — skipping install."
    );

    return;
  }

  console.log("\nInstalling dependencies...");

  const hasLockFile =
    fs.existsSync(
      path.join(folder, "package-lock.json")
    );

  const install =
    runCommand(
      hasLockFile
        ? "npm ci"
        : "npm install",
      600000
    );

  if (!install.passed && hasLockFile) {

    console.log(
      "npm ci failed — retrying with npm install"
    );

    runCommand("npm install", 600000);
  }
}


// --------------------------------------------------
// Read package.json scripts
// --------------------------------------------------

function readScripts(folder) {

  try {

    const pkg =
      JSON.parse(
        fs.readFileSync(
          path.join(folder, "package.json"),
          "utf8"
        )
      );

    return pkg.scripts || {};

  } catch {

    return {};
  }
}


// --------------------------------------------------
// Run command safely
// --------------------------------------------------

function runCommand(command, timeout = 180000) {

  try {

    const output =
      execSync(command, {
        encoding: "utf8",
        timeout,
        maxBuffer: 15 * 1024 * 1024,
      });

    return {
      passed: true,
      output,
    };

  } catch (error) {

    return {
      passed: false,
      output:
        `${error.stdout || ""}\n${error.stderr || ""}`,
    };
  }
}


// --------------------------------------------------
// Run lint + tests
// --------------------------------------------------

function runValidation(scripts) {

  /*
   * A missing script is "not configured", not a failure.
   * Reporting it as failed makes the AI review noise.
   */

  const skipped = {
    passed: true,
    skipped: true,
    output: "Not configured in package.json",
  };


  let lint = skipped;

  if (scripts.lint) {

    console.log("\nRunning lint...");

    lint = runCommand("npm run lint");

    console.log(
      lint.passed
        ? "✅ Lint passed"
        : "❌ Lint failed"
    );

  } else {
    console.log("\nNo lint script — skipping.");
  }


  let tests = skipped;

  if (scripts.test) {

    console.log("\nRunning tests...");

    tests = runCommand("npm test");

    console.log(
      tests.passed
        ? "✅ Tests passed"
        : "❌ Tests failed"
    );

  } else {
    console.log("\nNo test script — skipping.");
  }


  return {
    lint,
    tests,
  };
}


// --------------------------------------------------
// AI review
// --------------------------------------------------

/*
 * Both models are asked for JSON and both sometimes wrap it
 * in a fence or a sentence, so the extraction is shared.
 */

function extractJson(body, source) {

  const text = String(body == null ? "" : body);

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");

  if (start === -1 || end <= start) {
    throw new Error(
      `No JSON object in ${source}'s reply:\n${text.slice(0, 1000)}`
    );
  }

  return text.slice(start, end + 1);
}


/*
 * One-shot prompt through the Claude Code CLI, which uses
 * the existing `claude` login — no API key, no per-token
 * charge on top of the subscription.
 *
 * The prompt goes in on stdin rather than argv — a large PR
 * diff will blow past the argument-length limit otherwise.
 * Tools are switched off so this is a plain model call and
 * Claude cannot act on the PR's contents.
 */

function askClaude(prompt) {

  let raw;

  try {

    raw = execSync(
      `claude -p --output-format json --model "${CLAUDE_MODEL}" --allowedTools ""`,
      {
        input: prompt,
        cwd: ORIGINAL_CWD,
        encoding: "utf8",
        timeout: 900000,
        maxBuffer: 64 * 1024 * 1024,
      }
    );

  } catch (error) {

    throw new Error(
      `claude CLI failed: ${error.stderr || error.message}`
    );
  }


  let envelope;

  try {
    envelope = JSON.parse(raw);
  } catch {
    throw new Error(
      `claude CLI returned non-JSON:\n${raw.slice(0, 1000)}`
    );
  }


  if (envelope.is_error || envelope.subtype !== "success") {

    throw new Error(
      `claude CLI error (${envelope.subtype}): ${envelope.result || ""}`
    );
  }

  return extractJson(envelope.result, "Claude");
}


/*
 * Same prompt, billed against an OpenAI API key. Required
 * only when AI_PROVIDER=openai, so the SDK is loaded lazily
 * and nobody on the Claude path pays for the import.
 */

async function askOpenAI(prompt) {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error(
      "AI_PROVIDER=openai but OPENAI_API_KEY is not set. " +
      "Put it in .env — never in the source."
    );
  }

  let OpenAI;

  try {
    OpenAI = require("openai");
  } catch {
    throw new Error(
      "The openai package is not installed. Run: npm install openai"
    );
  }

  const client = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
    timeout: 900000,
    maxRetries: 3,
  });

  let response;

  try {

    response = await client.responses.create({
      model: OPENAI_MODEL,
      input: prompt,
      text: {
        format: { type: "json_object" },
      },
    });

  } catch (error) {

    /*
     * Surface the two failures people actually hit — a bad
     * key and a model the account cannot reach — instead of
     * a bare stack trace.
     */

    if (error?.status === 401) {
      throw new Error(
        "OpenAI rejected the API key (401). Check OPENAI_API_KEY."
      );
    }

    if (error?.status === 404) {
      throw new Error(
        `OpenAI has no model "${OPENAI_MODEL}" available to this ` +
        `key (404). Set OPENAI_MODEL to one your account can use.`
      );
    }

    throw new Error(
      `OpenAI request failed (${error?.status || "no status"}): ` +
      `${error?.message || error}`
    );
  }

  return extractJson(response.output_text, "OpenAI");
}


/*
 * Provider dispatch. Claude is the default because it runs
 * on the existing subscription; OpenAI is opt-in and costs
 * per token.
 */

async function askModel(prompt) {

  if (AI_PROVIDER === "openai") {
    return askOpenAI(prompt);
  }

  if (AI_PROVIDER === "claude") {
    return askClaude(prompt);
  }

  throw new Error(
    `Unknown AI_PROVIDER "${AI_PROVIDER}" — use "claude" or "openai".`
  );
}


function describeProvider() {

  return AI_PROVIDER === "openai"
    ? `OpenAI (${OPENAI_MODEL})`
    : `Claude (${CLAUDE_MODEL}, via the claude CLI login)`;
}


function statusLabel(result) {

  if (result.skipped) {
    return "NOT CONFIGURED";
  }

  return result.passed
    ? "PASSED"
    : "FAILED";
}


/*
 * The areas the reviewer is asked to cover. Kept in one
 * place so the prompt and the report always list the same
 * things in the same order — the report is meant to show
 * what was examined, including the areas that came back
 * clean or did not apply.
 */

const REVIEW_AREAS = [
  "Correctness",
  "Missing test cases",
  "Broken existing behavior",
  "Edge cases",
  "Error handling",
  "Input validation",
  "Security",
  "Authentication / authorization",
  "Database",
  "Race conditions",
  "Async / concurrency",
  "Resource leaks",
  "Performance",
  "Logging / observability",
  "API backward compatibility",
  "Breaking changes",
  "Retry / timeout",
  "Transaction handling",
  "Maintainability",
  "Unnecessary complexity",
  "Dead code",
  "Incorrect assumptions",
  "Configuration",
  "Test quality",
  "Commit message accuracy",
];


/*
 * A coverage report is only meaningful if it cannot quietly
 * drop rows. Both helpers below start from the list we know
 * is correct — the fixed areas, and the file list from the
 * GitHub API — and fill in whatever the model returned. An
 * area or file the model skipped shows up as NOT_REPORTED
 * rather than vanishing from the report.
 */

function alignChecks(reported) {

  const byArea = new Map();

  for (const entry of Array.isArray(reported) ? reported : []) {

    if (entry && entry.area) {
      byArea.set(
        String(entry.area).trim().toLowerCase(),
        entry
      );
    }
  }

  return REVIEW_AREAS.map(area => {

    const match = byArea.get(area.toLowerCase());

    return {
      area,
      verdict: match?.verdict || "NOT_REPORTED",
      note: match?.note || "The reviewer did not report on this area.",
    };
  });
}


function alignFiles(reported, scope) {

  const byFile = new Map();

  for (const entry of Array.isArray(reported) ? reported : []) {

    if (entry && entry.file) {
      byFile.set(String(entry.file).trim(), entry);
    }
  }

  return scope.files.map(file => {

    const match = byFile.get(file.filename);

    return {
      file: file.filename,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,

      verdict:
        match?.verdict ||
        (file.hasPatch ? "NOT_REPORTED" : "NOT_REVIEWED"),

      whatChanged: match?.whatChanged || "",

      whatIChecked:
        match?.whatIChecked ||
        (file.hasPatch
          ? "The reviewer did not report on this file."
          : "No textual patch available (binary or too large)."),
    };
  });
}


/*
 * Change statistics come from the GitHub compare API, not
 * from the model — these are counts, and a model should
 * never be the source of a count.
 */

function buildScope(files) {

  const list = (files || []).map(file => ({
    filename: file.filename,
    status: file.status,
    additions: file.additions || 0,
    deletions: file.deletions || 0,
    hasPatch: Boolean(file.patch),
  }));

  return {
    files: list,

    totalFiles: list.length,

    totalAdditions:
      list.reduce((sum, f) => sum + f.additions, 0),

    totalDeletions:
      list.reduce((sum, f) => sum + f.deletions, 0),

    binaryOrTooLarge:
      list.filter(f => !f.hasPatch).map(f => f.filename),
  };
}


async function reviewWithAI({
  pr,
  latestCommit,
  previousCommit,
  diff,
  validation,
  scope,
}) {

  const fileInventory =
    scope.files.length === 0
      ? "No files changed"
      : scope.files
          .map(f =>
            `- ${f.filename} (${f.status}, ` +
            `+${f.additions}/-${f.deletions})` +
            (f.hasPatch ? "" : " [no textual patch]")
          )
          .join("\n");

  const prompt = `
You are a Senior Software Engineer performing a production
Pull Request review.

Review ONLY the changes introduced by the latest commit.

PR TITLE:
${pr.title}

PR DESCRIPTION:
${pr.body || "No description"}

LATEST COMMIT:
SHA: ${latestCommit.sha}

COMMIT MESSAGE:
${latestCommit.commit.message}

PREVIOUS COMMIT:
${
  previousCommit
    ? previousCommit.sha
    : "No previous PR commit"
}

==================================================
FILES IN THIS COMMIT
==================================================

${fileInventory}

==================================================
LATEST COMMIT DIFF
==================================================

${diff}

==================================================
VALIDATION
==================================================

LINT:

${statusLabel(validation.lint)}

${validation.lint.output}

--------------------------------------------------

TESTS:

${statusLabel(validation.tests)}

${validation.tests.output}


==================================================
REVIEW REQUIREMENTS
==================================================

Review the change according to common production
SDLC practices.

Check for, and report on, EVERY one of these areas:

${REVIEW_AREAS.map((a, i) => `${i + 1}. ${a}`).join("\n")}

Your report must show what you actually examined, not just
what you found wrong:

- "checksPerformed" must contain one entry per area above,
  using the area name EXACTLY as written, in that order.
  Verdict is OK (examined, nothing wrong), CONCERN (raised
  an issue — the issue itself goes in "issues"), or
  NOT_APPLICABLE (nothing in this diff touches the area).
  The note says what you looked at, in one line. For
  NOT_APPLICABLE say why it does not apply.

- "filesReviewed" must contain one entry per file listed in
  FILES IN THIS COMMIT, using the exact path. Say what the
  change does in that file and what you checked in it. If a
  file had no textual patch, say so and mark it NOT_REVIEWED.

Do not invent line counts or file names; use the ones given.

IMPORTANT:

- Do not complain about lint if lint passed.
- Do not complain about tests if tests passed.
- If lint or tests are NOT CONFIGURED, do not treat that as
  a failure of this commit.
- If tests fail, identify whether the failure is caused by
  the latest commit.
- Distinguish pre-existing failures from regressions.
- Do not suggest changes merely for stylistic preference.
- Focus on actionable issues.
- Do not review unchanged code unless the change directly
  affects it.

Severity:

CRITICAL = security, data loss, production outage,
           severe correctness issue

MAJOR = functionality broken, missing important test,
        backward compatibility issue, significant bug

MINOR = smaller correctness or maintainability issue

SUGGESTION = optional improvement

Return ONLY valid JSON.

FORMAT:

{
  "summary": "...",

  "commitReview": {
    "message": "...",
    "fulfillsCommitMessage": true
  },

  "checksPerformed": [
    {
      "area": "Correctness",
      "verdict": "OK | CONCERN | NOT_APPLICABLE",
      "note": "what you examined, one line"
    }
  ],

  "filesReviewed": [
    {
      "file": "path/to/file.js",
      "verdict": "OK | CONCERN | NOT_REVIEWED",
      "whatChanged": "what this commit does in this file",
      "whatIChecked": "what you examined in this file"
    }
  ],

  "issues": [
    {
      "severity": "CRITICAL | MAJOR | MINOR | SUGGESTION",
      "file": "path/to/file.js",
      "line": "approximate line or null",
      "title": "...",
      "description": "...",
      "recommendation": "..."
    }
  ],

  "testReview": {
    "status": "PASS | FAIL",
    "failureCausedByLatestCommit": true,
    "missingTestCases": [
      "..."
    ]
  },

  "finalRecommendation":
    "APPROVE | REQUEST_CHANGES | COMMENT"
}
`;

  console.log(`\nReviewing with ${describeProvider()}...`);

  const text = await askModel(prompt);

  let parsed;

  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `Model did not return valid JSON:\n${text.slice(0, 2000)}`
    );
  }


  /*
   * The printer and the comment builder both index into
   * these, so normalise the shape instead of crashing on
   * a partial response.
   */

  return {
    summary: parsed.summary || "No summary returned.",

    commitReview: parsed.commitReview || {
      message: "",
      fulfillsCommitMessage: false,
    },

    checksPerformed:
      alignChecks(parsed.checksPerformed),

    filesReviewed:
      alignFiles(parsed.filesReviewed, scope),

    issues: Array.isArray(parsed.issues)
      ? parsed.issues
      : [],

    testReview: {
      status: parsed.testReview?.status || "UNKNOWN",
      failureCausedByLatestCommit:
        parsed.testReview?.failureCausedByLatestCommit ?? false,
      missingTestCases:
        Array.isArray(parsed.testReview?.missingTestCases)
          ? parsed.testReview.missingTestCases
          : [],
    },

    finalRecommendation:
      parsed.finalRecommendation || "COMMENT",
  };
}


// --------------------------------------------------
// Print review
// --------------------------------------------------

const VERDICT_ICON = {
  OK: "✅",
  CONCERN: "⚠️ ",
  NOT_APPLICABLE: "—",
  NOT_REVIEWED: "⊘",
  NOT_REPORTED: "❓",
};


function icon(verdict) {
  return VERDICT_ICON[verdict] || "❓";
}


/*
 * A raw pipe or newline in a cell breaks the whole
 * markdown table, and the text here comes from the model.
 */

function mdCell(text) {

  return String(text == null ? "" : text)
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}


function printReview(review, context) {

  const { scope, validation, latestCommit } = context;

  console.log("\n");
  console.log("======================================");
  console.log("       AI PR REVIEW");
  console.log("======================================\n");

  console.log("SUMMARY:");
  console.log(review.summary);


  // ---- what was reviewed --------------------------

  console.log("\n\n--------------------------------------");
  console.log("WHAT WAS REVIEWED");
  console.log("--------------------------------------\n");

  console.log(
    `Commit reviewed: ${latestCommit.sha.slice(0, 12)}`
  );

  console.log(
    `Scope:           ${scope.totalFiles} file(s), ` +
    `+${scope.totalAdditions}/-${scope.totalDeletions} lines`
  );

  console.log(
    `Lint:            ${statusLabel(validation.lint)}`
  );

  console.log(
    `Tests:           ${statusLabel(validation.tests)}`
  );

  console.log(
    `Message accurate: ${
      review.commitReview.fulfillsCommitMessage ? "YES" : "NO"
    }`
  );

  if (scope.binaryOrTooLarge.length) {

    console.log(
      `\nNot reviewable (no textual patch): ` +
      scope.binaryOrTooLarge.join(", ")
    );
  }


  // ---- per file -----------------------------------

  console.log("\nFILES:\n");

  if (review.filesReviewed.length === 0) {
    console.log("  (no files changed)");
  }

  for (const file of review.filesReviewed) {

    console.log(
      `${icon(file.verdict)} ${file.file}  ` +
      `(${file.status}, +${file.additions}/-${file.deletions})`
    );

    if (file.whatChanged) {
      console.log(`   Change:  ${file.whatChanged}`);
    }

    console.log(`   Checked: ${file.whatIChecked}`);
    console.log("");
  }


  // ---- per area -----------------------------------

  console.log("REVIEW COVERAGE:\n");

  for (const check of review.checksPerformed) {

    console.log(
      `${icon(check.verdict)} ${check.area.padEnd(30)} ${check.note}`
    );
  }

  console.log("\n--------------------------------------");
  console.log("FINDINGS");
  console.log("--------------------------------------");

  if (review.issues.length === 0) {

    console.log(
      "\n✅ No issues found in latest commit."
    );

  } else {

    console.log(
      `\nIssues found: ${review.issues.length}\n`
    );

    for (const issue of review.issues) {

      console.log(
        `[${issue.severity}] ${issue.title}`
      );

      console.log(
        `File: ${issue.file}`
      );

      if (issue.line) {
        console.log(
          `Line: ${issue.line}`
        );
      }

      console.log(
        `Problem: ${issue.description}`
      );

      console.log(
        `Recommendation: ${issue.recommendation}`
      );

      console.log("--------------------------------------");
    }
  }

  console.log("\nTEST REVIEW:");

  console.log(
    `Status: ${review.testReview.status}`
  );

  if (
    review.testReview.missingTestCases.length
  ) {

    console.log(
      "\nMissing test cases:"
    );

    for (
      const test of
      review.testReview.missingTestCases
    ) {
      console.log(`- ${test}`);
    }
  }

  console.log(
    "\nRECOMMENDATION:"
  );

  console.log(
    review.finalRecommendation
  );

  console.log(
    "\n======================================\n"
  );
}


// --------------------------------------------------
// Post GitHub comment
// --------------------------------------------------

function buildReviewComment(review, context, options = {}) {

  const includeTables = options.includeTables !== false;

  const { scope, validation, latestCommit } = context;

  let body =
    `## 🤖 AI PR Review\n\n`;

  body +=
    `### Summary\n${review.summary}\n\n`;


  // ---- what was reviewed --------------------------

  body += `### What was reviewed\n\n`;

  body +=
    `| | |\n|---|---|\n` +
    `| Commit | \`${latestCommit.sha.slice(0, 12)}\` |\n` +
    `| Scope | ${scope.totalFiles} file(s), ` +
    `+${scope.totalAdditions}/-${scope.totalDeletions} lines |\n` +
    `| Lint | ${statusLabel(validation.lint)} |\n` +
    `| Tests | ${statusLabel(validation.tests)} |\n` +
    `| Commit message accurate | ${
      review.commitReview.fulfillsCommitMessage ? "✅ Yes" : "❌ No"
    } |\n\n`;

  if (scope.binaryOrTooLarge.length) {

    body +=
      `> Not reviewable (no textual patch): ` +
      scope.binaryOrTooLarge
        .map(f => `\`${f}\``)
        .join(", ") + `\n\n`;
  }


  // ---- per file -----------------------------------

  if (includeTables && review.filesReviewed.length) {

    body +=
      `<details>\n<summary><b>Files reviewed ` +
      `(${review.filesReviewed.length})</b></summary>\n\n`;

    body +=
      `| | File | Change | What was checked |\n` +
      `|---|---|---|---|\n`;

    for (const file of review.filesReviewed) {

      body +=
        `| ${icon(file.verdict)} | \`${file.file}\`` +
        ` (+${file.additions}/-${file.deletions})` +
        ` | ${mdCell(file.whatChanged)}` +
        ` | ${mdCell(file.whatIChecked)} |\n`;
    }

    body += `\n</details>\n\n`;
  }


  // ---- per area -----------------------------------

  if (includeTables) {

    body +=
      `<details>\n<summary><b>Review coverage ` +
      `(${review.checksPerformed.length} areas)</b></summary>\n\n`;

    body += `| | Area | Notes |\n|---|---|---|\n`;

    for (const check of review.checksPerformed) {

      body +=
        `| ${icon(check.verdict)} | ${check.area}` +
        ` | ${mdCell(check.note)} |\n`;
    }

    body += `\n</details>\n\n`;
  }

  if (review.issues.length) {

    body +=
      `### Issues\n\n`;

    for (const issue of review.issues) {

      body += `
**${issue.severity}: ${issue.title}**

- File: \`${issue.file}\`
- ${issue.description}
- **Recommendation:** ${issue.recommendation}

`;
    }
  } else {

    body +=
      `### Issues\n\n✅ No issues found.\n\n`;
  }

  body +=
    `### Tests\n\n`;

  body +=
    `Status: **${review.testReview.status}**\n\n`;

  if (
    review.testReview.missingTestCases.length
  ) {

    body +=
      `Missing test cases:\n`;

    for (
      const test of
      review.testReview.missingTestCases
    ) {

      body += `- ${test}\n`;
    }
  }

  body +=
    `\n### Recommendation\n\n**${review.finalRecommendation}**`;

  return body;
}


/*
 * GitHub rejects issue comments over 65536 characters. A
 * wide PR can push the coverage tables past that, so trim
 * the optional detail rather than lose the whole comment.
 */

const MAX_COMMENT_CHARS = 65536;


function fitComment(body, review, context) {

  if (body.length <= MAX_COMMENT_CHARS) {
    return body;
  }

  console.log(
    `Comment is ${body.length} chars — over GitHub's ` +
    `${MAX_COMMENT_CHARS} limit; dropping the detail tables.`
  );

  const trimmed = buildReviewComment(review, context, {
    includeTables: false,
  });

  if (trimmed.length <= MAX_COMMENT_CHARS) {

    return (
      trimmed +
      `\n\n> Per-file and per-area tables omitted — the full ` +
      `report exceeded GitHub's comment size limit.`
    );
  }

  return (
    trimmed.slice(0, MAX_COMMENT_CHARS - 200) +
    `\n\n> Report truncated at GitHub's comment size limit.`
  );
}


async function postReviewComment(
  github,
  owner,
  repo,
  pullNumber,
  review,
  context
) {

  const body = fitComment(
    buildReviewComment(review, context),
    review,
    context
  );

  await withRetry(
    "Posting review comment",
    () =>
      github.rest.issues.createComment({
        owner,
        repo,
        issue_number: pullNumber,
        body,
      })
  );

  return body;
}


// --------------------------------------------------
// Main
// --------------------------------------------------

async function main() {

  checkUsage();

  const startDir = process.cwd();

  try {

    const github = await initGithub();

    const {
      owner,
      repo,
      pullNumber,
    } = parsePRUrl(PR_URL);

    console.log(
      `\nReviewing ${owner}/${repo}#${pullNumber}\n`
    );


    // 1. Get PR + commits
    const {
      pr,
      latestCommit,
      previousCommit,
    } =
      await getPRData(
        github,
        owner,
        repo,
        pullNumber
      );


    console.log(
      `Latest commit: ${latestCommit.sha}`
    );

    console.log(
      `Commit message: ${latestCommit.commit.message}`
    );


    // 2. Get ONLY latest commit diff
    const {
      diff,
      files,
    } =
      await getCommitDiff(
        github,
        owner,
        repo,
        latestCommit.sha,
        previousCommit
          ? previousCommit.sha
          : pr.base.sha
      );


    // 3. Clone latest PR state
    const folder = cloneRepository(pr, pullNumber);


    // 4. Install, then run lint + tests
    installDependencies(folder);

    const validation =
      runValidation(readScripts(folder));


    // 5. AI review
    const scope = buildScope(files);

    const review =
      await reviewWithAI({
        pr,
        latestCommit,
        previousCommit,
        diff,
        validation,
        scope,
      });


    // Everything the report needs beyond the review itself
    const context = { scope, validation, latestCommit };


    // 6. Print
    printReview(review, context);


    // 7. Optionally save the full report as JSON
    if (process.env.REPORT_FILE) {

      fs.writeFileSync(
        path.resolve(ORIGINAL_CWD, process.env.REPORT_FILE),
        JSON.stringify(
          {
            pr: PR_URL,
            commit: latestCommit.sha,
            scope,
            validation: {
              lint: statusLabel(validation.lint),
              tests: statusLabel(validation.tests),
            },
            review,
          },
          null,
          2
        )
      );

      console.log(
        `\nFull report written to ${process.env.REPORT_FILE}`
      );
    }


    // 8. Comment on PR
    if (process.env.SKIP_COMMENT === "1") {

      console.log(
        "SKIP_COMMENT=1 — not posting to GitHub."
      );

    } else {

      /*
       * The review is already printed and, if asked for,
       * saved. A failure here must not throw away minutes
       * of work — keep the comment so it can be posted or
       * pasted by hand.
       */

      try {

        await postReviewComment(
          github,
          owner,
          repo,
          pullNumber,
          review,
          context
        );

        console.log(
          "✅ Review posted to GitHub PR."
        );

      } catch (error) {

        const fallback =
          path.resolve(
            ORIGINAL_CWD,
            `pr-review-${owner}-${repo}-${pullNumber}.md`
          );

        fs.writeFileSync(
          fallback,
          fitComment(
            buildReviewComment(review, context),
            review,
            context
          )
        );

        console.error(
          `\n❌ Could not post the comment: ` +
          scrubSecrets(error.message)
        );

        console.error(
          `The review itself succeeded — comment saved to:\n  ${fallback}`
        );

        process.exitCode = 1;
      }
    }

  } catch (error) {

    console.error(
      "\n❌ Agent failed:",
      scrubSecrets(error && error.stack ? error.stack : error)
    );

    process.exit(1);

  } finally {

    process.chdir(startDir);
  }
}

/*
 * Only run when invoked directly, so the report builders
 * can be required and exercised from a test.
 */

if (require.main === module) {
  main();
}

module.exports = {
  // report building
  buildReviewComment,
  buildScope,
  alignChecks,
  alignFiles,
  fitComment,
  REVIEW_AREAS,

  // shared plumbing — reused by prREviewFixAgent.js so the
  // clone, retry, secret-scrubbing and Claude-call logic
  // exist in exactly one place
  initGithub,
  parsePRUrl,
  cloneRepository,
  installDependencies,
  readScripts,
  runCommand,
  askClaude,
  askOpenAI,
  askModel,
  extractJson,
  describeProvider,
  withRetry,
  isTransient,
  scrubSecrets,
  ORIGINAL_CWD,
  AI_PROVIDER,
};