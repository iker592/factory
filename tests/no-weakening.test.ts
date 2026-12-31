import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ensureBaseRef,
  formatViolations,
  parseAddedLines,
  scanAddedLines,
  scanDiff,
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

  it('reports no weakening in this branch diff against origin/main', () => {
    ensureBaseRef('origin/main', REPO_ROOT);
    const violations = scanDiff({ range: 'origin/main...HEAD', baseRef: 'origin/main', cwd: REPO_ROOT });
    expect(formatViolations(violations)).toBe('');
    expect(violations).toEqual([]);
  });
});
