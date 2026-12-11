import { fileURLToPath, URL } from 'node:url';
import { ESLint } from 'eslint';
import { expect, it } from 'vitest';

it('enforces typed lint rules and allows underscore-prefixed arguments in the UI', async () => {
  const cwd = fileURLToPath(new URL('../apps/ui/', import.meta.url));
  const eslint = new ESLint({ cwd });
  const [result] = await eslint.lintText(
    'export function check(value: any, unused: string, _ignored: string): void {\n'
      + '  Promise.resolve(value);\n'
      + '}',
    { filePath: 'app/layout.tsx' },
  );
  if (!result) throw new Error('Expected a lint result');
  expect(result.messages.map(({ ruleId, severity }) => [ruleId, severity])).toEqual([
    ['@typescript-eslint/no-explicit-any', 2],
    ['@typescript-eslint/no-unused-vars', 2],
    ['@typescript-eslint/no-floating-promises', 2],
  ]);
});
