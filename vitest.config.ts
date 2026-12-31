import { configDefaults, defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// `@factory/sdk`'s package.json points at `dist/index.js`, so without this alias
// any test importing `@factory/sdk` (e.g. packages/cli/src/run-ticket.ts) would
// read a stale build of packages/sdk/dist instead of the live TypeScript source.
// Resolving the workspace package straight to `src/index.ts` keeps `npm test`
// and `npx vitest run` honest even when nobody rebuilt the SDK.
const sdkSource = fileURLToPath(new URL('./packages/sdk/src/index.ts', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@factory/sdk': sdkSource,
    },
  },
  test: {
    globals: true,
    exclude: [...configDefaults.exclude, '**/.next/**'],
    environment: 'node',
  },
});
