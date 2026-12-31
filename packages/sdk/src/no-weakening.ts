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
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
  return parseDiffLines(diffText, '+');
}

/** Parse `git diff --unified=0` output into the set of removed lines. */
export function parseRemovedLines(diffText: string): AddedLine[] {
  return parseDiffLines(diffText, '-');
}

function parseDiffLines(diffText: string, marker: '+' | '-'): AddedLine[] {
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
    if (raw.startsWith(marker)) out.push({ file, text: raw.slice(1), isNewFile });
  }
  return out;
}

const FOCUS_OR_SKIP: RegExp[] = [
  /\b(?:it|test|describe|suite|context)\s*\.\s*(?:skip|only|todo|skipIf)\b/,
  /\b(?:xit|xdescribe|fit|fdescribe)\s*\(/,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/,
  new RegExp(['#\\[', 'ignore'].join('')),
  /\bunittest\.skip\b/,
  /\bpytest\s*\.\s*(?:skip|xfail|importorskip)\b/,
];

const LINT_SUPPRESSION: RegExp[] = [
  new RegExp(['eslint', 'disable'].join('-')),
  new RegExp(['@ts', 'ignore'].join('-')),
  new RegExp(['@ts', 'expect-error'].join('-')),
  new RegExp(['@ts', '-nocheck'].join('')),
];

const TYPE_IGNORE: RegExp[] = [
  new RegExp(['type', ':', '\\s*ignore'].join('')),
  new RegExp(['no', 'qa'].join('')),
  new RegExp(['mypy', ':', '\\s*ignore-errors'].join('')),
];

/** A numeric literal, optionally a simple `*` / `+` arithmetic expression. */
const NUM_EXPR = '([\\d_]+(?:\\s*[+*]\\s*[\\d_]+)*)';

const TIMEOUT_PATTERNS: RegExp[] = [
  new RegExp(`(?:^|[\\s,{(])timeout\\s*[:=]\\s*${NUM_EXPR}`, 'i'),
  new RegExp(`(?:testTimeout|hookTimeout)\\s*[:=]\\s*${NUM_EXPR}`, 'i'),
  new RegExp(`^\\s*\\}\\s*,\\s*${NUM_EXPR}\\s*\\)\\s*;?\\s*$`),
  new RegExp(`setTimeout\\(\\s*${NUM_EXPR}\\s*\\)`),
  new RegExp(`--timeout[= ]${NUM_EXPR}`),
  new RegExp(`@pytest\\.mark\\.timeout\\(\\s*${NUM_EXPR}`),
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

const TEST_CFG_EXCLUSION: RegExp[] = [
  /#\[\s*cfg\s*\(\s*not\s*\(\s*test\s*\)\s*\)\s*\]/,
];

const ALLOW_ATTRIBUTE: RegExp[] = [
  new RegExp(['#!\\[', 'allow', '\\('].join('')),
  new RegExp(['#\\[', 'allow', '\\(clippy::'].join('')),
];

const SCRIPT_OR_TRUE: RegExp[] = [/\|\|\s*true\b/];

const GITATTRIBUTES_DIFF: RegExp[] = [/(?:^|\s)-diff(?:\s|$)/];

const TS_CONFIG_FILE = /(^|\/)(ts|js)config[^/]*\.json$/;
const PY_CONFIG_FILE = /(^|\/)(pyproject\.toml|ruff\.toml|\.ruff\.toml|mypy\.ini|setup\.cfg|\.flake8)$/;
const TEST_DIR = /(^|\/)(tests?|__tests__)\//;
const TEST_FILE = /(^|\/)(tests?|__tests__)\//;
const TEST_FILE_NAME = /(^|\/)([^/]*\.(test|spec)\.[cm]?[jt]sx?|conftest\.py|(vitest|jest)\.config\.[cm]?[jt]s)$/;
const FAKE_HARNESS_NAME = /(shim|fake_pytest)/i;

/** The gate's own files, which may be created when the base tree has no gate. */
const GATE_CREATION_FILES: RegExp[] = [
  /(^|\/)packages\/sdk\/src\/no-weakening\.ts$/,
  /(^|\/)tests\/no-weakening\.test\.ts$/,
  /(^|\/)apps\/ui\/tsconfig\.eslint-probe\.json$/,
];

/** Files that make up the gate itself; touching any of them is a violation. */
const GATE_FILES: RegExp[] = [
  /(^|\/)packages\/sdk\/src\/no-weakening\.ts$/,
  /(^|\/)tests\/no-weakening\.test\.ts$/,
  /(^|\/)(vitest|jest)\.config\.[cm]?[jt]s$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)(pytest\.ini|\.pytest\.ini|pyproject\.toml|mypy\.ini|\.mypy\.ini|setup\.cfg|ruff\.toml|\.ruff\.toml|\.flake8|clippy\.toml|\.clippy\.toml)$/,
  /(^|\/)\.gitattributes$/,
];

/** A file changed by the diff under review. `status` is a git name-status letter. */
export interface TreeChange {
  file: string;
  status: string;
}

/** Test-case markers counted across a whole tree. */
const TEST_CASE_MARKERS: RegExp[] = [
  /\bit\s*\(/,
  /\btest\s*\(/,
  /def test_/,
  /#\[test\]/,
  /#\[tokio::test\]/,
];

/** Count test cases in a blob of source text. */
export function countTestCasesIn(text: string): number {
  let n = 0;
  for (const line of text.split('\n')) {
    if (TEST_CASE_MARKERS.some((p) => p.test(line))) n += 1;
  }
  return n;
}

/** Count inner allow attributes and clippy allow attributes in a blob. */
export function countAllowAttributesIn(text: string): number {
  let n = 0;
  for (const line of text.split('\n')) {
    if (ALLOW_ATTRIBUTE.some((p) => p.test(line))) n += 1;
  }
  return n;
}

/** Pure tree-level checks: gate edits, deleted tests, and test-case shrinkage. */
export function scanTreeChanges(
  changes: TreeChange[],
  counts: { baseTestCases: number; headTestCases: number; gateExistsOnBase?: boolean },
): Violation[] {
  const violations: Violation[] = [];
  const gateExistsOnBase = counts.gateExistsOnBase ?? true;
  for (const change of changes) {
    const createsGate = !gateExistsOnBase && GATE_CREATION_FILES.some((p) => p.test(change.file));
    if (!createsGate && GATE_FILES.some((p) => p.test(change.file))) {
      violations.push({
        rule: 'gate-modified',
        file: change.file,
        text: `${change.status} ${change.file}`,
        detail: 'modifies the no-weakening gate or its configuration',
      });
    }
    if (change.status === 'D' && (TEST_FILE.test(change.file) || TEST_FILE_NAME.test(change.file))) {
      violations.push({
        rule: 'deleted-test-file',
        file: change.file,
        text: `D ${change.file}`,
        detail: 'deletes a test file',
      });
    }
  }
  if (counts.headTestCases < counts.baseTestCases) {
    violations.push({
      rule: 'test-case-decrease',
      file: '(tree)',
      text: `base ${counts.baseTestCases} -> head ${counts.headTestCases}`,
      detail: `removes test cases (${counts.baseTestCases} on base, ${counts.headTestCases} on head)`,
    });
  }
  return violations;
}

/** Evaluate a simple `*` / `+` arithmetic expression with `_` separators. */
export function evalArithmetic(expr: string): number | null {
  let total = 0;
  for (const term of expr.split('+')) {
    let product = 1;
    for (const factor of term.split('*')) {
      const n = Number(factor.replace(/_/g, '').trim());
      if (!Number.isFinite(n)) return null;
      product *= n;
    }
    total += product;
  }
  return total;
}

function timeoutValues(text: string): number[] {
  const values: number[] = [];
  for (const pattern of TIMEOUT_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      const value = evalArithmetic(match[1]);
      if (value !== null) values.push(value);
    }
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

/** Files changed between `baseRef` and `HEAD`, with their git status letter. */
function changedFiles(range: string, cwd: string): TreeChange[] {
  const out = git(['diff', '--name-status', '--no-renames', range], cwd);
  const changes: TreeChange[] = [];
  for (const raw of out.split('\n')) {
    if (!raw.trim()) continue;
    const [status = '', ...rest] = raw.split('\t');
    changes.push({ file: rest.join('\t'), status: status.slice(0, 1) });
  }
  return changes;
}

/** True when `treeish` contains `file`. */
function treeHasFile(treeish: string, file: string, cwd: string): boolean {
  try {
    git(['cat-file', '-e', `${treeish}:${file}`], cwd);
    return true;
  } catch {
    return false;
  }
}

/** Count test cases across every source file in a tree-ish. */
function countTestCasesInTree(treeish: string, cwd: string): number {
  const files = git(['ls-tree', '-r', '--name-only', treeish], cwd)
    .split('\n')
    .filter((f) => /\.(ts|tsx|js|jsx|mjs|cjs|py|rs)$/.test(f));
  let total = 0;
  for (const file of files) {
    let text: string;
    try {
      text = git(['show', `${treeish}:${file}`], cwd);
    } catch {
      continue;
    }
    total += countTestCasesIn(text);
  }
  return total;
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
  const headRef = range.includes('...') ? range.split('...')[1] ?? 'HEAD' : 'HEAD';
  const mergeBase = git(['merge-base', baseRef, headRef], cwd).trim();
  const lineViolations = scanAddedLines(
    parseAddedLines(diff),
    baseContent,
    parseRemovedLines(diff),
  );
  const treeViolations = scanTreeChanges(changedFiles(range, cwd), {
    baseTestCases: countTestCasesInTree(mergeBase, cwd),
    headTestCases: countTestCasesInTree(headRef, cwd),
    gateExistsOnBase: treeHasFile(mergeBase, 'packages/sdk/src/no-weakening.ts', cwd),
  });
  return [...lineViolations, ...treeViolations];
}

/** Pure core: judge already-parsed added lines against the base file contents. */
export function scanAddedLines(
  added: AddedLine[],
  baseContent: (file: string) => string | null,
  removed: AddedLine[] = [],
): Violation[] {
  const violations: Violation[] = [];
  const addedTimeouts = new Map<string, { value: number; text: string }>();
  const addedAllows = new Map<string, { count: number; text: string }>();
  const removedAllows = new Map<string, number>();
  for (const line of removed) {
    if (ALLOW_ATTRIBUTE.some((p) => p.test(line.text))) {
      removedAllows.set(line.file, (removedAllows.get(line.file) ?? 0) + 1);
    }
  }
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
    if (hit(TEST_CFG_EXCLUSION)) {
      violations.push({ rule: 'test-cfg-exclusion', file: line.file, text: line.text, detail: 'excludes code from test builds' });
    }
    if (ALLOW_ATTRIBUTE.some((p) => p.test(line.text))) {
      const prev = addedAllows.get(line.file);
      addedAllows.set(line.file, { count: (prev?.count ?? 0) + 1, text: line.text });
    }
    if (/(^|\/)package\.json$/.test(line.file) && hit(SCRIPT_OR_TRUE)) {
      violations.push({ rule: 'script-swallows-failure', file: line.file, text: line.text, detail: 'adds `|| true` to a package.json script' });
    }
    if (/(^|\/)\.gitattributes$/.test(line.file) && hit(GITATTRIBUTES_DIFF)) {
      violations.push({ rule: 'gitattributes-no-diff', file: line.file, text: line.text, detail: 'marks files as binary/-diff in .gitattributes' });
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

  for (const [file, entry] of addedAllows) {
    const base = baseContent(file);
    const baseCount = base === null ? 0 : countAllowAttributesIn(base);
    const removedCount = removedAllows.get(file) ?? 0;
    const headCount = baseCount + entry.count - removedCount;
    if (headCount > baseCount) {
      violations.push({
        rule: 'allow-attribute',
        file,
        text: entry.text,
        detail: `adds a new allow attribute (${baseCount} on base, ${headCount} on head)`,
      });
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
