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
  await writeFile(probe, PROBE_SOURCE, 'utf8');
  try {
    const eslint = new ESLint({ cwd });
    const [result] = await eslint.lintFiles(['app/eslint-probe.tsx']);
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
