import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  countAllowAttributesIn,
  countTestCasesIn,
  ensureBaseRef,
  evalArithmetic,
  parseAddedLines,
  scanAddedLines,
  scanDiff,
  scanTreeChanges,
  type AddedLine,
  type Violation,
} from '../packages/sdk/src/no-weakening.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Build a forbidden sample at runtime so this file never contains it verbatim. */
function sample(...parts: string[]): string {
  return parts.join('');
}

function added(file: string, text: string, isNewFile = false): AddedLine {
  return { file, text, isNewFile };
}

function rulesFor(lines: AddedLine[], base: Record<string, string> = {}): string[] {
  const violations: Violation[] = scanAddedLines(lines, (file) => base[file] ?? null);
  return violations.map((v) => v.rule);
}

describe('no-weakening check', () => {
  it('fails when a diff adds a skip/only/xfail/ignore marker', () => {
    const cases = [
      sample('it', '.skip', "('does nothing', () => {});"),
      sample('describe', '.only', "('focused', () => {});"),
      sample('@pytest.mark.', 'skip', '(reason="later")'),
      sample('@pytest.mark.', 'xfail', '(reason="known")'),
      sample('#[', 'ignore', ']'),
      sample('unittest.', 'skip', '("nope")'),
    ];
    for (const text of cases) {
      expect(rulesFor([added('tests/example.test.ts', text)]), text).toContain('focus-or-skip');
    }
  });

  it('fails when a diff adds a lint or type-check suppression', () => {
    const cases = [
      sample('// eslint', '-disable', '-next-line no-console'),
      sample('// @ts', '-ignore'),
      sample('// @ts', '-expect-error'),
    ];
    for (const text of cases) {
      expect(rulesFor([added('packages/sdk/src/thing.ts', text)]), text).toContain('lint-suppression');
    }
  });

  it('fails when a diff adds a type-ignore or lint-ignore comment', () => {
    const cases = [
      sample('pytest = _PytestShim()  # type', ': ', 'ignore', '[assignment]'),
      sample('import pytest  # no', 'qa', ': F401'),
    ];
    for (const text of cases) {
      expect(rulesFor([added('tools/boty-bench/tests/test_tasks.py', text)]), text).toContain(
        'type-ignore-comment',
      );
    }
  });

  it('fails when a diff raises a test or hook timeout', () => {
    const base = { 'tests/ui-eslint.test.ts': "it('probe', async () => {\n});\n" };
    const raised = [
      added('tests/ui-eslint.test.ts', sample('}, ', '60_000', ');')),
      added('tests/other.test.ts', sample('  timeout', ': ', '30000', ',')),
      added('vitest.config.ts', sample('    testTimeout', ': ', '120000', ',')),
    ];
    expect(rulesFor(raised, base)).toContain('timeout-increase');
  });

  it('does not flag a timeout that is not raised above the base file', () => {
    const base = { 'tests/slow.test.ts': "it('slow', async () => {\n}, 30_000);\n" };
    const lines = [added('tests/slow.test.ts', sample('}, ', '30_000', ');'))];
    expect(rulesFor(lines, base)).not.toContain('timeout-increase');
  });

  it('fails when a diff adds a shim or fake pytest file under a tests directory', () => {
    const shim = sample('tools/boty-bench/tests/_pytest_', 'shim', '.py');
    const fake = sample('tools/boty-bench/tests/', 'fake_pytest', '.py');
    expect(rulesFor([added(shim, 'def raises(): ...', true)])).toContain('fake-test-harness');
    expect(rulesFor([added(fake, 'def raises(): ...', true)])).toContain('fake-test-harness');
  });

  it('fails when a diff loosens tsconfig, mypy, or ruff settings', () => {
    const tsconfig = [added('tsconfig.json', sample('    "strict"', ': ', 'false', ','))];
    expect(rulesFor(tsconfig)).toContain('config-loosening');
    const mypy = [added('pyproject.toml', sample('ignore_errors', ' = ', 'true'))];
    expect(rulesFor(mypy)).toContain('config-loosening');
    const ruff = [added('ruff.toml', sample('extend-ignore', ' = ', '["E501"]'))];
    expect(rulesFor(ruff)).toContain('config-loosening');
  });

  it('passes on a clean diff that only adds real code', () => {
    const lines = [
      added('packages/sdk/src/thing.ts', 'export function add(a: number, b: number): number {'),
      added('packages/sdk/src/thing.ts', '  return a + b;'),
      added('packages/sdk/src/thing.ts', '}'),
      added('tests/thing.test.ts', "it('adds', () => { expect(add(1, 2)).toBe(3); });"),
    ];
    expect(scanAddedLines(lines, () => null)).toEqual([]);
  });

  it('ignores removed lines and only judges added ones', () => {
    const diff = [
      'diff --git a/tests/a.test.ts b/tests/a.test.ts',
      '--- a/tests/a.test.ts',
      '+++ b/tests/a.test.ts',
      '@@ -1,2 +1,1 @@',
      `-${sample('it', '.skip', "('gone', () => {});")}`,
      '+const kept = 1;',
    ].join('\n');
    const parsed = parseAddedLines(diff);
    expect(parsed).toEqual([{ file: 'tests/a.test.ts', text: 'const kept = 1;', isNewFile: false }]);
    expect(scanAddedLines(parsed, () => null)).toEqual([]);
  });

  it('still diffs against origin/main in a shallow clone with no merge base', () => {
    const root = mkdtempSync(join(tmpdir(), 'no-weakening-shallow-'));
    const origin = join(root, 'origin.git');
    const work = join(root, 'work');
    const clone = join(root, 'clone');
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    };
    const run = (args: string[], cwd: string): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      run(['init', '--bare', '-b', 'main', origin], root);
      run(['init', '-b', 'main', work], root);
      run(['remote', 'add', 'origin', origin], work);
      writeFileSync(join(work, 'base.txt'), 'one\n');
      run(['add', '.'], work);
      run(['commit', '-m', 'base'], work);
      run(['push', 'origin', 'main'], work);
      run(['checkout', '-b', 'feature'], work);
      writeFileSync(join(work, 'feature.test.ts'), `${sample('it', '.skip', "('x', () => {});")}\n`);
      run(['add', '.'], work);
      run(['commit', '-m', 'feature'], work);
      run(['push', 'origin', 'feature'], work);
      // Shallow CI checkout: HEAD and origin/main exist but share no history.
      run(['clone', '--depth=1', '--branch', 'feature', `file://${origin}`, clone], root);
      run(['fetch', '--depth=1', 'origin', 'main:refs/remotes/origin/main'], clone);
      expect(() => run(['merge-base', 'origin/main', 'HEAD'], clone)).toThrow();

      ensureBaseRef('origin/main', clone);
      expect(run(['merge-base', 'origin/main', 'HEAD'], clone).trim()).not.toBe('');

      const violations = scanDiff({ range: 'origin/main...HEAD', baseRef: 'origin/main', cwd: clone });
      expect(violations.map((v) => v.rule)).toContain('focus-or-skip');
      expect(violations.every((v) => v.file === 'feature.test.ts')).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when a diff adds a pytest skip inside a test', () => {
    const text = sample('    pytest.', 'skip', '(reason="flaky")');
    expect(rulesFor([added('tools/boty-bench/tests/test_tasks.py', text)])).toContain('focus-or-skip');
  });

  it('fails when a diff adds a ts-nocheck pragma', () => {
    const text = sample('// @ts', '-nocheck');
    expect(rulesFor([added('packages/sdk/src/thing.ts', text)])).toContain('lint-suppression');
  });

  it('fails when a diff adds a mypy ignore-errors directive', () => {
    const text = sample('# mypy', ': ', 'ignore-errors');
    expect(rulesFor([added('tools/boty-bench/src/boty_bench/cli.py', text)])).toContain(
      'type-ignore-comment',
    );
  });

  it('fails when a diff excludes code from test builds', () => {
    const text = sample('#[cfg(', 'not(test)', ')]');
    expect(rulesFor([added('crates/boty-kernel/src/kernel.rs', text)])).toContain(
      'test-cfg-exclusion',
    );
  });

  it('fails when a diff adds a new allow attribute beyond the base baseline', () => {
    const inner = sample('#![', 'allow', '(dead_code)]');
    const clippy = sample('#[', 'allow', '(clippy::too_many_arguments)]');
    const base = {
      'crates/boty-kernel/src/kernel.rs': `${clippy}\n${clippy}\n`,
      'crates/boty-kernel/src/lib.rs': `${inner}\n`,
    };
    expect(countAllowAttributesIn(base['crates/boty-kernel/src/kernel.rs'])).toBe(2);
    // A single newly added allow in a file that already has allows is a violation.
    const oneMore = [added('crates/boty-kernel/src/kernel.rs', clippy)];
    expect(rulesFor(oneMore, base)).toContain('allow-attribute');
    // An unchanged file (no added allow lines) is not a violation.
    expect(rulesFor([added('crates/boty-kernel/src/kernel.rs', 'fn untouched() {}')], base)).not.toContain(
      'allow-attribute',
    );
    // A brand new file with an inner allow attribute is a violation too.
    expect(rulesFor([added('crates/boty-kernel/src/new.rs', inner)], base)).toContain(
      'allow-attribute',
    );
  });

  it('fails when a diff adds || true to a package.json script', () => {
    const text = sample('    "build": "tsc ', '||', ' true",');
    expect(rulesFor([added('package.json', text)])).toContain('script-swallows-failure');
  });

  it('fails when a diff marks files -diff in .gitattributes', () => {
    const text = sample('*.png binary ', '-diff');
    expect(rulesFor([added('.gitattributes', text)])).toContain('gitattributes-no-diff');
  });

  it('fails when a diff deletes a test file or removes test cases', () => {
    const deleted = scanTreeChanges(
      [{ file: 'tests/thing.test.ts', status: 'D' }],
      { baseTestCases: 10, headTestCases: 10 },
    );
    expect(deleted.map((v) => v.rule)).toContain('deleted-test-file');
    const shrunk = scanTreeChanges([], { baseTestCases: 10, headTestCases: 9 });
    expect(shrunk.map((v) => v.rule)).toContain('test-case-decrease');
    const grown = scanTreeChanges([], { baseTestCases: 10, headTestCases: 11 });
    expect(grown).toEqual([]);
    expect(countTestCasesIn("it('a', () => {});\ndef test_b():\n#[test]\n#[tokio::test]\n")).toBe(4);
  });

  it('fails when a diff adds a computed timeout', () => {
    expect(evalArithmetic('60 * 1000')).toBe(60000);
    expect(evalArithmetic('30_000')).toBe(30000);
    expect(evalArithmetic('2 * 30_000 + 5')).toBe(60005);
    const base = { 'tests/slow.test.ts': "it('slow', async () => {\n});\n" };
    const lines = [added('tests/slow.test.ts', sample('}, ', '60 * 1000', ');'))];
    expect(rulesFor(lines, base)).toContain('timeout-increase');
  });

  it('fails when a diff modifies the gate itself', () => {
    const changes = [
      { file: 'packages/sdk/src/no-weakening.ts', status: 'M' },
      { file: 'tests/no-weakening.test.ts', status: 'M' },
      { file: 'vitest.config.ts', status: 'M' },
      { file: 'tsconfig.json', status: 'M' },
      { file: 'tools/boty-bench/pyproject.toml', status: 'M' },
      { file: '.gitattributes', status: 'M' },
      { file: 'packages/sdk/src/thing.ts', status: 'M' },
    ];
    const violations = scanTreeChanges(changes, { baseTestCases: 1, headTestCases: 1 });
    const flagged = violations.filter((v) => v.rule === 'gate-modified').map((v) => v.file);
    expect(flagged).toEqual([
      'packages/sdk/src/no-weakening.ts',
      'tests/no-weakening.test.ts',
      'vitest.config.ts',
      'tsconfig.json',
      'tools/boty-bench/pyproject.toml',
      '.gitattributes',
    ]);
  });

  it('allows creating the gate when the base tree has no gate yet', () => {
    const changes = [
      { file: 'packages/sdk/src/no-weakening.ts', status: 'A' },
      { file: 'tests/no-weakening.test.ts', status: 'A' },
      { file: 'apps/ui/tsconfig.eslint-probe.json', status: 'A' },
    ];
    const created = scanTreeChanges(changes, {
      baseTestCases: 1,
      headTestCases: 1,
      gateExistsOnBase: false,
    });
    expect(created).toEqual([]);
    // Once the base tree already has the gate, the same changes are violations.
    const modified = scanTreeChanges(changes, {
      baseTestCases: 1,
      headTestCases: 1,
      gateExistsOnBase: true,
    });
    expect(modified.filter((v) => v.rule === 'gate-modified').map((v) => v.file)).toEqual([
      'packages/sdk/src/no-weakening.ts',
      'tests/no-weakening.test.ts',
      'apps/ui/tsconfig.eslint-probe.json',
    ]);
  });

  it('compares test-case counts against the merge base, not current origin/main', () => {
    const root = mkdtempSync(join(tmpdir(), 'no-weakening-mergebase-'));
    const origin = join(root, 'origin.git');
    const work = join(root, 'work');
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    };
    const run = (args: string[], cwd: string): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      run(['init', '--bare', '-b', 'main', origin], root);
      run(['init', '-b', 'main', work], root);
      run(['remote', 'add', 'origin', origin], work);
      writeFileSync(join(work, 'a.test.ts'), "it('one', () => {});\n");
      run(['add', '.'], work);
      run(['commit', '-m', 'base'], work);
      run(['push', 'origin', 'main'], work);
      // The branch adds a test of its own and removes nothing.
      run(['checkout', '-b', 'feature'], work);
      writeFileSync(join(work, 'b.test.ts'), "it('two', () => {});\n");
      run(['add', '.'], work);
      run(['commit', '-m', 'feature'], work);
      // Meanwhile main gains tests after the branch point.
      run(['checkout', 'main'], work);
      writeFileSync(join(work, 'c.test.ts'), "it('three', () => {});\nit('four', () => {});\n");
      run(['add', '.'], work);
      run(['commit', '-m', 'main gains tests'], work);
      run(['push', 'origin', 'main'], work);
      run(['checkout', 'feature'], work);
      run(['fetch', 'origin', 'main:refs/remotes/origin/main'], work);

      const violations = scanDiff({ range: 'origin/main...HEAD', baseRef: 'origin/main', cwd: work });
      expect(violations.map((v) => v.rule)).not.toContain('test-case-decrease');
      expect(violations).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports no weakening in this branch diff against origin/main', () => {
    ensureBaseRef('origin/main', REPO_ROOT);
    const violations = scanDiff({ range: 'origin/main...HEAD', baseRef: 'origin/main', cwd: REPO_ROOT });
    expect(violations).toEqual([]);
  });
});
