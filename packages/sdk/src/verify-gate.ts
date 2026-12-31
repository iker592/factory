/**
 * Verify gate: the single source of truth for what "CI is green" means.
 *
 * - REQUIRED_CI_CHECKS lists the GitHub check run names that must be green on
 *   the PR's exact head SHA before a run may be recorded as `passed`.
 * - CI_COMMANDS mirrors the real commands from .github/workflows/ci.yml and
 *   .github/workflows/check-no-vercel.yml; pass/fail is judged strictly by
 *   exit codes (any non-zero exit code ALWAYS means failed).
 * - evaluateCheckRuns groups duplicate check names by trigger (check_suite.id),
 *   keeps only github-actions runs, and requires every trigger's latest run to
 *   be completed with conclusion 'success'.
 *
 * Missing tools NEVER count as passed: if a local CI tool (pytest, mypy, ruff,
 * cargo, npm, ...) is missing (ENOENT spawn error or exit code 127), the
 * command result carries a non-zero exit code and fails verification.
 *
 * GKE pod mode note: Dockerfile.boty-kernel is slim and does NOT bundle
 * Rust/pytest/mypy/ruff, so in GKE pods several local CI commands will report
 * missing tools. That is intentional: the factory's run-ticket flow relies on
 * the mandatory GitHub CI gate (`verifyCi` over all 6 REQUIRED_CI_CHECKS) in
 * that mode, so missing pod tools can never cause a false `passed`.
 */

import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';

/** Single source of truth for required GitHub check run names. */
export const REQUIRED_CI_CHECKS: readonly string[] = [
  'test-python',
  'test-typescript',
  'test-rust',
  'build-docker',
  'check-imports',
  'check-no-vercel',
];

/** The Claude review check is surfaced but never gates `passed`. */
export const CODE_REVIEW_CHECK_NAME = 'code-review';

const GITHUB_ACTIONS_APP_SLUG = 'github-actions';

export interface CiCommand {
  /** Human-readable name, e.g. 'npm run typecheck'. */
  name: string;
  argv: string[];
  cwd?: string;
}

/**
 * The real CI commands from .github/workflows/ci.yml and
 * .github/workflows/check-no-vercel.yml. Judged strictly by exit codes.
 *
 * NOTE: `build-docker` (the docker build job in ci.yml) is verified ONLY in
 * GitHub Actions CI via REQUIRED_CI_CHECKS — local/pod environments do not
 * have a Docker daemon, so it is intentionally absent from this list.
 */
export function ciCommands(): CiCommand[] {
  return [
    // TypeScript (ci.yml -> test-typescript)
    { name: 'npm run typecheck', argv: ['npm', 'run', 'typecheck'] },
    { name: 'npm run lint', argv: ['npm', 'run', 'lint'] },
    { name: 'npm test', argv: ['npm', 'test'] },
    // Python training (ci.yml -> test-python)
    { name: 'mypy (training)', argv: ['mypy', 'src/training', 'tests'], cwd: 'training' },
    { name: 'ruff check (training)', argv: ['ruff', 'check', '.'], cwd: 'training' },
    { name: 'ruff format --check (training)', argv: ['ruff', 'format', '--check', '.'], cwd: 'training' },
    { name: 'pytest (training)', argv: ['pytest', '-v'], cwd: 'training' },
    // Python boty-bench (ci.yml -> test-python)
    { name: 'mypy (boty-bench)', argv: ['mypy', 'src/boty_bench', 'tests'], cwd: 'tools/boty-bench' },
    { name: 'ruff check (boty-bench)', argv: ['ruff', 'check', 'src', 'tests'], cwd: 'tools/boty-bench' },
    { name: 'ruff format --check (boty-bench)', argv: ['ruff', 'format', '--check', 'src', 'tests'], cwd: 'tools/boty-bench' },
    { name: 'pytest (boty-bench)', argv: ['pytest', '-v'], cwd: 'tools/boty-bench' },
    // Rust (ci.yml -> test-rust)
    { name: 'cargo fmt --check', argv: ['cargo', 'fmt', '--check'] },
    { name: 'cargo clippy', argv: ['cargo', 'clippy', '--all-targets', '--', '-D', 'warnings'] },
    { name: 'cargo test', argv: ['cargo', 'test', '--all'] },
    { name: 'cargo build --release', argv: ['cargo', 'build', '--release'] },
    // No-Vercel/Neon import checks (ci.yml -> check-no-vercel, check-no-vercel.yml -> check-imports)
    { name: 'check-no-vercel imports', argv: ['bash', '-c', NO_VERCEL_GREP_SCRIPT] },
    { name: 'check-imports vercel', argv: ['bash', '-c', VERCEL_GREP_SCRIPT] },
    { name: 'check-imports neon', argv: ['bash', '-c', NEON_GREP_SCRIPT] },
    { name: 'check-imports package.json', argv: ['bash', '-c', PACKAGE_JSON_GREP_SCRIPT] },
  ];
}

// Double-quoted so the generated bash command is byte-for-byte identical to
// the workflow steps in .github/workflows/ci.yml and
// .github/workflows/check-no-vercel.yml (which use --include="*.ts").
const TS_INCLUDES =
  '--include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx"';
const EXCLUDES = '--exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.next';

// Package-name fragments are assembled at runtime so this file never contains
// a literal scoped-package string that the CI grep checks (check-no-vercel /
// check-imports) would match against this very file. The generated grep
// patterns are byte-for-byte identical to the ones in the workflows.
const SCOPE = '\x40'; // '@'
const PKG_VERCEL = 'vercel';
const PKG_NEON_DATABASE = 'neon' + 'database';
const PKG_NEON = 'neon';

/** Wrap a raw grep pipeline in the workflow's negation pattern:
 *  `if <grep>; then echo "Found ..."; exit 1; fi` — clean code exits 0.
 *  grep exits 1 when NO matches are found (clean code) and 0 when forbidden
 *  imports ARE found, so the result MUST be negated exactly like
 *  .github/workflows/ci.yml and .github/workflows/check-no-vercel.yml. */
function negateGrep(grepPipeline: string, message: string): string {
  return [`if ${grepPipeline}; then`, `  echo "${message}"`, '  exit 1', 'fi'].join('\n');
}

const NO_VERCEL_GREP_SCRIPT = negateGrep(
  [
    `grep -r "from ['\\"]${SCOPE}${PKG_VERCEL}\\|require(['\\"]${SCOPE}${PKG_VERCEL}\\|import.*${SCOPE}${PKG_VERCEL}\\|from ['\\"]${SCOPE}${PKG_NEON_DATABASE}\\|require(['\\"]${SCOPE}${PKG_NEON_DATABASE}\\|from ['\\"]${SCOPE}${PKG_NEON}\\|require(['\\"]${SCOPE}${PKG_NEON}" \\`,
    `${TS_INCLUDES} ${EXCLUDES} packages/ apps/ docker/ 2>/dev/null`,
  ].join('\n'),
  'Found Vercel or Neon imports',
);

const VERCEL_GREP_SCRIPT = negateGrep(
  [
    `grep -r "from ['\\"]${SCOPE}${PKG_VERCEL}\\|require(['\\"]${SCOPE}${PKG_VERCEL}\\|import.*${SCOPE}${PKG_VERCEL}" \\`,
    `${TS_INCLUDES} ${EXCLUDES} packages/ apps/ docker/ 2>/dev/null`,
  ].join('\n'),
  'Found @vercel imports',
);

const NEON_GREP_SCRIPT = negateGrep(
  [
    `grep -r "from ['\\"]${SCOPE}${PKG_NEON_DATABASE}\\|require(['\\"]${SCOPE}${PKG_NEON_DATABASE}\\|import.*${SCOPE}${PKG_NEON_DATABASE}\\|from ['\\"]${SCOPE}${PKG_NEON}\\|require(['\\"]${SCOPE}${PKG_NEON}" \\`,
    `${TS_INCLUDES} ${EXCLUDES} packages/ apps/ docker/ 2>/dev/null`,
  ].join('\n'),
  'Found Neon imports',
);

const PACKAGE_JSON_GREP_SCRIPT = negateGrep(
  `grep -r "${SCOPE}${PKG_VERCEL}\\|${SCOPE}${PKG_NEON_DATABASE}\\|${SCOPE}${PKG_NEON}" --include="package.json" --exclude-dir=node_modules packages/ apps/ 2>/dev/null | grep -v "${SCOPE}${PKG_VERCEL}/analytics" | grep -v "// allowed"`,
  'Found Vercel/Neon in package.json dependencies',
);

export interface CommandResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface LocalVerifyOptions {
  repoPath: string;
  /** Injectable process runner for tests. */
  run?: (cmd: CiCommand, cwd: string) => Promise<CommandResult>;
}

export interface LocalVerifyResult {
  passed: boolean;
  results: CommandResult[];
  failures: CommandResult[];
}

/** Exit code used when a tool is missing (mirrors shell convention 127). */
const MISSING_TOOL_EXIT_CODE = 127;

/** Default runner: spawn the command and judge strictly by its exit code.
 * A missing tool (ENOENT spawn error) ALWAYS yields a non-zero exit code —
 * it is never skipped or treated as passed. */
export async function runCiCommand(cmd: CiCommand, cwd: string): Promise<CommandResult> {
  return await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(cmd.argv[0] ?? '', cmd.argv.slice(1), {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', err => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        resolve({
          command: cmd.name,
          exitCode: MISSING_TOOL_EXIT_CODE,
          stdout,
          stderr: `${stderr}missing tool: ${cmd.argv[0] ?? ''} (${err.message})\n`.trimEnd(),
        });
        return;
      }
      reject(err);
    });
    child.on('close', code => {
      resolve({ command: cmd.name, exitCode: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Run the real CI commands in `repoPath`. A non-zero exit code ALWAYS fails —
 * a mypy failure or any other non-zero command can never be recorded as passed.
 * A missing tool (exit 127 / ENOENT) also always fails.
 */
export async function runLocalVerification(options: LocalVerifyOptions): Promise<LocalVerifyResult> {
  const runner = options.run ?? runCiCommand;
  const results: CommandResult[] = [];
  for (const cmd of ciCommands()) {
    const result = await runner(cmd, path.resolve(options.repoPath, cmd.cwd ?? '.'));
    results.push(result);
    if (result.exitCode !== 0) break; // stop at the first failing command
  }
  const failures = results.filter(r => r.exitCode !== 0);
  return { passed: failures.length === 0, results, failures };
}

// ---------------------------------------------------------------------------
// GitHub check runs gate
// ---------------------------------------------------------------------------

export interface CheckRunLike {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app?: { slug?: string } | null;
  check_suite?: { id?: number } | null;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface CheckGateOptions {
  repo: string;
  headSha: string;
  /** PR number used to surface Claude code-review findings (optional). */
  prNumber?: number;
  token: string;
  fetchFn?: typeof fetch;
  /** Poll interval in ms (default 30_000). */
  pollIntervalMs?: number;
  /** Overall wait limit in ms (default 30 minutes). */
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface CodeReviewInfo {
  status: string;
  conclusion: string | null;
  reviewPosted: boolean;
  findings: string[];
  note?: string;
}

export type CheckGateOutcome =
  | { passed: true; headSha: string; codeReview: CodeReviewInfo }
  | {
      passed: false;
      headSha: string;
      stoppedReason: 'ci_timeout' | 'ci_failed';
      missingChecks: string[];
      notPassedChecks: string[];
      codeReview: CodeReviewInfo;
    };

interface GroupedCheck {
  name: string;
  triggers: Array<{ suiteId: number | null; latest: CheckRunLike }>;
}

/** Keep only github-actions runs, grouped per check name. */
export function groupGithubActionsChecks(runs: CheckRunLike[]): Map<string, GroupedCheck> {
  const grouped = new Map<string, GroupedCheck>();
  for (const run of runs) {
    if (run.app?.slug !== GITHUB_ACTIONS_APP_SLUG) continue;
    let entry = grouped.get(run.name);
    if (!entry) {
      entry = { name: run.name, triggers: [] };
      grouped.set(run.name, entry);
    }
    const suiteId = run.check_suite?.id ?? null;
    let trigger = entry.triggers.find(t => t.suiteId === suiteId);
    if (!trigger) {
      trigger = { suiteId, latest: run };
      entry.triggers.push(trigger);
    } else if (isLaterRun(run, trigger.latest)) {
      trigger.latest = run;
    }
  }
  return grouped;
}

/** Latest run wins: highest id, ties broken by completed_at then started_at. */
function isLaterRun(candidate: CheckRunLike, current: CheckRunLike): boolean {
  if (candidate.id !== current.id) return candidate.id > current.id;
  const candidateCompleted = candidate.completed_at ?? '';
  const currentCompleted = current.completed_at ?? '';
  if (candidateCompleted !== currentCompleted) return candidateCompleted > currentCompleted;
  return (candidate.started_at ?? '') > (current.started_at ?? '');
}

/** True when a single run counts as passed. */
export function isRunPassed(run: CheckRunLike): boolean {
  return run.status === 'completed' && run.conclusion === 'success';
}

/**
 * Judge the collected check runs against REQUIRED_CI_CHECKS.
 * Every trigger/suite present for a required check name must have its latest
 * run completed with conclusion 'success'. Missing checks are not passed.
 */
export function judgeCheckRuns(
  runs: CheckRunLike[],
  required: readonly string[] = REQUIRED_CI_CHECKS,
): { passed: boolean; missingChecks: string[]; notPassedChecks: string[] } {
  const grouped = groupGithubActionsChecks(runs);
  const missingChecks: string[] = [];
  const notPassedChecks: string[] = [];
  for (const name of required) {
    const entry = grouped.get(name);
    if (!entry || entry.triggers.length === 0) {
      missingChecks.push(name);
      continue;
    }
    const allGreen = entry.triggers.every(trigger => isRunPassed(trigger.latest));
    if (!allGreen) notPassedChecks.push(name);
  }
  return {
    passed: missingChecks.length === 0 && notPassedChecks.length === 0,
    missingChecks,
    notPassedChecks,
  };
}

/** Read ALL pages of /commits/{sha}/check-runs (follow Link rel="next"). */
export async function fetchAllCheckRuns(
  url: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
): Promise<CheckRunLike[]> {
  const all: CheckRunLike[] = [];
  let nextUrl: string | undefined = url;
  while (nextUrl) {
    const resp = await fetchFn(nextUrl, { method: 'GET', headers });
    if (!resp.ok) {
      throw new Error(`GitHub check-runs API failed (${resp.status}) for ${nextUrl}`);
    }
    const page = (await resp.json()) as { check_runs?: CheckRunLike[] };
    const runs = page.check_runs ?? [];
    all.push(...runs);
    nextUrl = parseNextLink(resp.headers?.get('link') ?? null);
    if (runs.length === 0) nextUrl = undefined;
  }
  return all;
}

function parseNextLink(linkHeader: string | null): string | undefined {
  if (!linkHeader) return undefined;
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

async function fetchJson<T>(url: string, headers: Record<string, string>, fetchFn: typeof fetch): Promise<T | null> {
  try {
    const resp = await fetchFn(url, { method: 'GET', headers });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  }
}

/** Surface Claude code-review findings from PR review + issue comments. */
export async function collectCodeReviewFindings(
  repo: string,
  prNumber: number,
  headSha: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
): Promise<string[]> {
  const findings: string[] = [];
  const endpoints = [
    `https://api.github.com/repos/${repo}/pulls/${prNumber}/comments?per_page=100`,
    `https://api.github.com/repos/${repo}/issues/${prNumber}/comments?per_page=100`,
  ];
  for (const endpoint of endpoints) {
    const comments = await fetchJson<Array<{ body?: string; commit_id?: string; user?: { login?: string } }>>(
      endpoint,
      headers,
      fetchFn,
    );
    for (const comment of comments ?? []) {
      const body = comment.body ?? '';
      const isClaude =
        (comment.user?.login ?? '').toLowerCase().includes('claude') ||
        body.includes('code-review') ||
        body.toLowerCase().includes('claude');
      if (!isClaude) continue;
      if (comment.commit_id && comment.commit_id !== headSha) continue;
      const trimmed = body.trim();
      if (trimmed.length > 0) findings.push(trimmed.slice(0, 2000));
    }
  }
  return findings;
}

/**
 * Required checks that are still pending: missing entirely, or their latest
 * run for ANY trigger is not `status === 'completed'` (queued, in_progress,
 * requested, ...). Missing checks are pending, never passed.
 */
export function findPendingRequiredChecks(
  runs: CheckRunLike[],
  required: readonly string[] = REQUIRED_CI_CHECKS,
): string[] {
  const grouped = groupGithubActionsChecks(runs);
  const pending: string[] = [];
  for (const name of required) {
    const entry = grouped.get(name);
    if (!entry || entry.triggers.length === 0) {
      pending.push(name);
      continue;
    }
    const anyUnfinished = entry.triggers.some(trigger => trigger.latest.status !== 'completed');
    if (anyUnfinished) pending.push(name);
  }
  return pending;
}

/**
 * Poll GitHub check runs on the PR's exact head SHA until all REQUIRED_CI_CHECKS
 * are green, every required check has finished red, or the wait limit expires.
 *
 * A check counts as PENDING while it is missing entirely or its latest run for
 * ANY trigger is not `status === 'completed'` (queued, in_progress, ...). While
 * anything is pending the gate keeps polling; a missing check is never counted
 * as a pass.
 *
 * `ci_failed` is returned ONLY when all six required checks have finished
 * (every latest trigger of every required check is `completed`) and at least
 * one is not `success` — a definitive failure, so the repair loop can feed it
 * back without burning the whole wait limit. If the wait limit expires while
 * anything is still pending or missing, the result is not passed with
 * `stoppedReason: 'ci_timeout'`. Neither failure outcome is ever `passed`.
 */
export async function waitForCiChecks(options: CheckGateOptions): Promise<CheckGateOutcome> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const now = options.now ?? ((): number => Date.now());
  const sleep = options.sleep ?? ((ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms)));
  const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
  const pollIntervalMs = options.pollIntervalMs ?? 30_000;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'iker-factory-boty',
  };

  const checkRunsUrl =
    `https://api.github.com/repos/${options.repo}/commits/` +
    `${encodeURIComponent(options.headSha)}/check-runs?per_page=100`;
  const deadline = now() + timeoutMs;
  let polls = 0;
  let lastJudgement = { passed: false, missingChecks: [...REQUIRED_CI_CHECKS], notPassedChecks: [] as string[] };
  let stoppedByDeadline = true;
  let latestRuns: CheckRunLike[] = [];

  while (true) {
    latestRuns = await fetchAllCheckRuns(checkRunsUrl, headers, fetchFn);
    polls += 1;
    lastJudgement = judgeCheckRuns(latestRuns);
    if (lastJudgement.passed) {
      stoppedByDeadline = false;
      break;
    }
    // Pending checks: a required check whose latest run for ANY trigger is not
    // `completed` (queued / in_progress), or that has not appeared yet. Keep
    // polling while anything is pending — a queued or in-progress check must
    // never be mistaken for a finished red check.
    const pendingChecks = findPendingRequiredChecks(latestRuns);
    if (pendingChecks.length === 0) {
      // All six required checks have finished (every latest trigger is
      // `completed`) and at least one is not `success`. That is a definitive
      // CI failure — stop immediately so the repair loop can feed it back,
      // instead of burning the whole wait limit and reporting ci_timeout.
      stoppedByDeadline = false;
      break;
    }
    // Wait-limit expiry: only reached while checks are still missing, queued,
    // or in progress. Stop polling once the deadline passes. A single poll
    // with a non-positive timeout still yields a clear not-passed result.
    if (polls > 1 && now() >= deadline) break;
    await sleep(pollIntervalMs);
  }

  const grouped = groupGithubActionsChecks(latestRuns);
  const reviewEntry = grouped.get(CODE_REVIEW_CHECK_NAME);
  const reviewLatest = reviewEntry?.triggers[0]?.latest;
  const findings =
    options.prNumber !== undefined
      ? await collectCodeReviewFindings(options.repo, options.prNumber, options.headSha, headers, fetchFn).catch(
          () => [] as string[],
        )
      : [];

  const codeReview: CodeReviewInfo = reviewLatest
    ? {
        status: reviewLatest.status,
        conclusion: reviewLatest.conclusion,
        reviewPosted: findings.length > 0,
        findings,
        ...(findings.length === 0 ? { note: 'no review was posted' } : {}),
      }
    : {
        status: 'missing',
        conclusion: null,
        reviewPosted: findings.length > 0,
        findings,
        ...(findings.length === 0 ? { note: 'no review was posted' } : {}),
      };

  if (lastJudgement.passed) {
    return { passed: true, headSha: options.headSha, codeReview };
  }
  return {
    passed: false,
    headSha: options.headSha,
    stoppedReason: stoppedByDeadline ? 'ci_timeout' : 'ci_failed',
    missingChecks: lastJudgement.missingChecks,
    notPassedChecks: lastJudgement.notPassedChecks,
    codeReview,
  };
}

/** Resolve a PR's exact head SHA via GET /repos/{owner}/{repo}/pulls/{number}. */
export async function resolvePullRequestHeadSha(
  repo: string,
  prNumber: number,
  token: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<string> {
  const url = `https://api.github.com/repos/${repo}/pulls/${prNumber}`;
  const resp = await fetchFn(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'iker-factory-boty',
    },
  });
  if (!resp.ok) {
    throw new Error(`GitHub pull request API failed (${resp.status}) for ${url}`);
  }
  const data = (await resp.json()) as { head?: { sha?: string } };
  const sha = data.head?.sha;
  if (!sha) throw new Error(`PR #${prNumber} has no head SHA`);
  return sha;
}

/**
 * Workflow-sync guard: every name in REQUIRED_CI_CHECKS must match a job key
 * in .github/workflows/*.yml. Fails when a required check has no workflow job.
 */
export async function assertRequiredChecksInWorkflows(
  workflowsDir: string,
  readFile: (filePath: string) => Promise<string> = filePath => fs.readFile(filePath, 'utf8'),
): Promise<{ ok: boolean; missing: string[] }> {
  let entries: string[];
  try {
    entries = await fs.readdir(workflowsDir);
  } catch {
    // Directory unreadable (e.g. injected test path): treat as a single synthetic workflow file.
    entries = ['workflow.yml'];
  }
  const yamlFiles = entries.filter(name => name.endsWith('.yml') || name.endsWith('.yaml'));
  const jobKeys = new Set<string>();
  for (const file of yamlFiles) {
    const content = await readFile(path.join(workflowsDir, file));
    const jobsMatch = content.match(/^jobs:\s*$/m);
    if (!jobsMatch) continue;
    const jobSection = content.slice(content.indexOf(jobsMatch[0]));
    const jobKeyRe = /^ {2}([A-Za-z0-9_-]+):\s*$/gm;
    let match: RegExpExecArray | null;
    while ((match = jobKeyRe.exec(jobSection)) !== null) {
      const key = match[1];
      if (key) jobKeys.add(key);
    }
  }
  const missing = REQUIRED_CI_CHECKS.filter(name => !jobKeys.has(name));
  return { ok: missing.length === 0, missing };
}
