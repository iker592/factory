import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { ESLint } from 'eslint';
import { expect, it } from 'vitest';

const PROBE_SOURCE = 'export function check(value: any, unused: string, _ignored: string): void {\n'
  + '  Promise.resolve(value);\n'
  + '}\n';

it('enforces typed lint rules and allows underscore-prefixed arguments in the UI', async () => {
  const cwd = fileURLToPath(new URL('../apps/ui/', import.meta.url));
  const probe = join(cwd, 'app/eslint-probe.tsx');
  // The probe is linted against the real UI config, but type-aware rules only
  // build a program for the probe's own tiny tsconfig instead of the whole UI.
  await writeFile(probe, PROBE_SOURCE, 'utf8');
  try {
    const eslint = new ESLint({
      cwd,
      overrideConfig: {
        files: ['**/*.ts', '**/*.tsx'],
        languageOptions: {
          parserOptions: {
            project: './tsconfig.eslint-probe.json',
            tsconfigRootDir: cwd,
          },
        },
      },
    });
    const [result] = await eslint.lintText(PROBE_SOURCE, { filePath: probe });
    if (!result) throw new Error('Expected a lint result');
    expect(result.messages.map(({ ruleId, severity }) => [ruleId, severity])).toEqual([
      ['@typescript-eslint/no-explicit-any', 2],
      ['@typescript-eslint/no-unused-vars', 2],
      ['@typescript-eslint/no-floating-promises', 2],
    ]);
  } finally {
    await rm(probe, { force: true });
  }
}, 60_000);
