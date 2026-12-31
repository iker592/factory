import { execFileSync } from 'node:child_process';

/** A single line added by the diff under review. */
export interface AddedLine {
  file: string;
  text: string;
  isNewFile: boolean;
}

export interface Violation {
  rule: string;
  file: string;
  text: string;
  detail: string;
}

/** Vitest's default per-test timeout; anything above it is a raised timeout. */
const VITEST_DEFAULT_MS = 5000;

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/** True when `baseRef` and `HEAD` share history (a three-dot diff is possible). */
function hasMergeBase(baseRef: string, cwd: string): boolean {
  try {
    git(['merge-base', baseRef, 'HEAD'], cwd);
    return true;
  } catch {
    return false;
  }
}

/** Depths tried, in order, when a shallow checkout has no merge base yet. */
const DEEPEN_STEPS = [50, 200, 1000, 5000];

/**
 * Make sure `baseRef` exists locally *and* shares history with `HEAD`. CI
 * checkouts are often shallow: `origin/main` can exist while having no merge
 * base with `HEAD`, which makes `git diff origin/main...HEAD` fail. Fetch with
 * git only (never the GitHub API), deepening just until a merge base appears.
 */
export function ensureBaseRef(baseRef: string, cwd: string): void {
  const slash = baseRef.indexOf('/');
  const remote = slash === -1 ? 'origin' : baseRef.slice(0, slash);
  const branch = slash === -1 ? baseRef : baseRef.slice(slash + 1);
  const refspec = `${branch}:refs/remotes/${baseRef}`;
  let exists = true;
  try {
    git(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], cwd);
  } catch {
    exists = false;
  }
  if (!exists) {
    try {
      git(['fetch', '--no-tags', remote, refspec], cwd);
    } catch {
      git(['fetch', '--no-tags', '--deepen=200', remote], cwd);
    }
  }
  if (hasMergeBase(baseRef, cwd)) return;
  for (const depth of DEEPEN_STEPS) {
    try {
      git(['fetch', '--no-tags', `--depth=${depth}`, remote, refspec], cwd);
    } catch {
      break;
    }
    if (hasMergeBase(baseRef, cwd)) return;
  }
  try {
    git(['fetch', '--no-tags', '--unshallow', remote], cwd);
  } catch {
    // already complete, or the remote refuses; the full fetch below still runs
  }
  try {
    git(['fetch', '--no-tags', remote, refspec], cwd);
  } catch {
    // nothing more we can do with git alone
  }
}

/** Parse `git diff --unified=0` output into the set of added lines. */
export function parseAddedLines(diffText: string): AddedLine[] {
  const out: AddedLine[] = [];
  let file = '';
  let isNewFile = false;
  let inHunk = false;
  for (const raw of diffText.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      file = '';
      isNewFile = false;
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      if (raw.startsWith('new file mode')) isNewFile = true;
      else if (raw.startsWith('+++ b/')) file = raw.slice(6);
      else if (raw.startsWith('@@')) inHunk = true;
      continue;
    }
    if (raw.startsWith('@@')) continue;
    if (raw.startsWith('+')) out.push({ file, text: raw.slice(1), isNewFile });
  }
  return out;
}

const FOCUS_OR_SKIP: RegExp[] = [
  /\b(?:it|test|describe|suite|context)\s*\.\s*(?:skip|only|todo|skipIf)\b/,
  /\b(?:xit|xdescribe|fit|fdescribe)\s*\(/,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/,
  new RegExp(['#\\[', 'ignore'].join('')),
  /\bunittest\.skip\b/,
];

const LINT_SUPPRESSION: RegExp[] = [
  new RegExp(['eslint', 'disable'].join('-')),
  new RegExp(['@ts', 'ignore'].join('-')),
  new RegExp(['@ts', 'expect-error'].join('-')),
];

const TYPE_IGNORE: RegExp[] = [
  new RegExp(['type', ':', '\\s*ignore'].join('')),
  new RegExp(['no', 'qa'].join('')),
];

const TIMEOUT_PATTERNS: RegExp[] = [
  /(?:^|[\s,{(])timeout\s*[:=]\s*(\d[\d_]*)/i,
  /(?:testTimeout|hookTimeout)\s*[:=]\s*(\d[\d_]*)/i,
  /^\s*\}\s*,\s*(\d[\d_]*)\s*\)\s*;?\s*$/,
  /setTimeout\(\s*(\d[\d_]*)\s*\)/,
  /--timeout[= ](\d[\d_]*)/,
  /@pytest\.mark\.timeout\(\s*(\d[\d_]*)/,
];

const TS_LOOSENING: RegExp[] = [
  /"(strict|noImplicitAny|strictNullChecks|strictFunctionTypes|strictBindCallApply|strictPropertyInitialization|noImplicitThis|alwaysStrict|noUncheckedIndexedAccess|exactOptionalPropertyTypes|noImplicitReturns|noUnusedLocals|noUnusedParameters|noFallthroughCasesInSwitch|useUnknownInCatchVariables)"\s*:\s*false/,
  /"skipLibCheck"\s*:\s*true/,
];

const PY_LOOSENING: RegExp[] = [
  /^\s*(ignore_errors|ignore_missing_imports|disable_error_code|follow_imports)\s*=/,
  /^\s*(check_untyped_defs|disallow_untyped_defs|disallow_untyped_calls|warn_unused_ignores|strict)\s*=\s*false/,
  /^\s*(extend-)?ignore\s*=/,
  /^\s*per-file-ignores\s*=/,
];

const TS_CONFIG_FILE = /(^|\/)(ts|js)config[^/]*\.json$/;
const PY_CONFIG_FILE = /(^|\/)(pyproject\.toml|ruff\.toml|\.ruff\.toml|mypy\.ini|setup\.cfg|\.flake8)$/;
const TEST_DIR = /(^|\/)(tests?|__tests__)\//;
const TEST_FILE = /(^|\/)(tests?|__tests__)\//;
const TEST_FILE_NAME = /(^|\/)([^/]*\.(test|spec)\.[cm]?[jt]sx?|conftest\.py|(vitest|jest)\.config\.[cm]?[jt]s)$/;
const FAKE_HARNESS_NAME = /(shim|fake_pytest)/i;

function timeoutValues(text: string): number[] {
  const values: number[] = [];
  for (const pattern of TIMEOUT_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1]) values.push(Number(match[1].replace(/_/g, '')));
  }
  return values;
}

function maxTimeout(text: string): number {
  let max = 0;
  for (const line of text.split('\n')) {
    for (const value of timeoutValues(line)) max = Math.max(max, value);
  }
  return max;
}

/** Scan `range` (e.g. `origin/main...HEAD`) for check-weakening additions. */
export function scanDiff(opts: { range: string; baseRef: string; cwd: string }): Violation[] {
  const { range, baseRef, cwd } = opts;
  const diff = git(['diff', '--no-color', '--unified=0', '--no-renames', range], cwd);
  const baseCache = new Map<string, string | null>();
  const baseContent = (file: string): string | null => {
    if (!baseCache.has(file)) {
      try {
        baseCache.set(file, git(['show', `${baseRef}:${file}`], cwd));
      } catch {
        baseCache.set(file, null);
      }
    }
    return baseCache.get(file) ?? null;
  };
  return scanAddedLines(parseAddedLines(diff), baseContent);
}

/** Pure core: judge already-parsed added lines against the base file contents. */
export function scanAddedLines(
  added: AddedLine[],
  baseContent: (file: string) => string | null,
): Violation[] {
  const violations: Violation[] = [];
  const addedTimeouts = new Map<string, { value: number; text: string }>();
  const reportedFake = new Set<string>();
  for (const line of added) {
    const hit = (patterns: RegExp[]): boolean => patterns.some((p) => p.test(line.text));
    if (hit(FOCUS_OR_SKIP)) {
      violations.push({ rule: 'focus-or-skip', file: line.file, text: line.text, detail: 'adds a skip/only/xfail/ignore marker' });
    }
    if (hit(LINT_SUPPRESSION)) {
      violations.push({ rule: 'lint-suppression', file: line.file, text: line.text, detail: 'adds a lint or type-check suppression' });
    }
    if (hit(TYPE_IGNORE)) {
      violations.push({ rule: 'type-ignore-comment', file: line.file, text: line.text, detail: 'adds a type-ignore or lint-ignore comment' });
    }
    if (
      line.isNewFile
      && !reportedFake.has(line.file)
      && TEST_DIR.test(line.file)
      && FAKE_HARNESS_NAME.test(line.file.split('/').pop() ?? '')
    ) {
      reportedFake.add(line.file);
      violations.push({ rule: 'fake-test-harness', file: line.file, text: line.text, detail: 'adds a shim/fake test harness under a tests directory' });
    }
    if (TS_CONFIG_FILE.test(line.file) && hit(TS_LOOSENING)) {
      violations.push({ rule: 'config-loosening', file: line.file, text: line.text, detail: 'loosens tsconfig strictness' });
    }
    if (PY_CONFIG_FILE.test(line.file) && hit(PY_LOOSENING)) {
      violations.push({ rule: 'config-loosening', file: line.file, text: line.text, detail: 'loosens mypy/ruff settings' });
    }
    if (!TEST_FILE.test(line.file) && !TEST_FILE_NAME.test(line.file)) continue;
    for (const value of timeoutValues(line.text)) {
      const prev = addedTimeouts.get(line.file);
      if (!prev || value > prev.value) addedTimeouts.set(line.file, { value, text: line.text });
    }
  }

  for (const [file, entry] of addedTimeouts) {
    const base = baseContent(file);
    const baseMax = base === null ? 0 : maxTimeout(base);
    if (entry.value > Math.max(baseMax, VITEST_DEFAULT_MS)) {
      violations.push({
        rule: 'timeout-increase',
        file,
        text: entry.text,
        detail: `raises a test/hook timeout to ${entry.value}ms (base max ${baseMax}ms)`,
      });
    }
  }
  return violations;
}

export function formatViolations(violations: Violation[]): string {
  return violations
    .map((v) => `${v.rule}: ${v.file}: ${v.detail}\n    ${v.text.trim()}`)
    .join('\n');
}
