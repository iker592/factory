import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Directories scanned for runtime model defaults. */
const SCAN_ROOTS = ['packages', 'apps', 'crates', 'tools/boty-bench/src'];

/** Price tables legitimately keep Qwen entries: they are prices, not defaults. */
const PRICE_TABLES = new Set([
  'crates/boty-kernel/src/pricing.rs',
  'packages/sdk/src/hf-prices.ts',
  'tools/boty-bench/src/boty_bench/pricing.py',
]);

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|rs|py)$/;

/** Paths that are docs, tests, build output or dependencies, never runtime config. */
function isExcluded(rel: string): boolean {
  if (PRICE_TABLES.has(rel)) return true;
  if (rel.includes('/node_modules/') || rel.includes('/dist/') || rel.includes('/target/')) {
    return true;
  }
  if (rel.includes('/__pycache__/') || rel.includes('/.mypy_cache/')) return true;
  // Build output and dot-directories (.next, .venv, ...) are generated, not config.
  if (rel.split('/').some((segment) => segment.startsWith('.'))) return true;
  if (/(^|\/)(tests?|__tests__)\//.test(rel)) return true;
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(rel)) return true;
  if (/(^|\/)docs?\//.test(rel)) return true;
  if (/\.md$/.test(rel)) return true;
  return false;
}

/** A comment line documents a model; it is not a runtime default. */
function isComment(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('#')
  );
}

function collectFiles(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    let stats;
    try {
      stats = statSync(full);
    } catch {
      continue;
    }
    if (stats.isDirectory()) {
      collectFiles(full, out);
    } else if (SOURCE_EXT.test(entry)) {
      out.push(full);
    }
  }
}

interface QwenHit {
  file: string;
  line: number;
  text: string;
}

function findQwenDefaults(): QwenHit[] {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) {
    collectFiles(join(REPO_ROOT, root), files);
  }
  const hits: QwenHit[] = [];
  for (const file of files) {
    const rel = relative(REPO_ROOT, file).split('\\').join('/');
    if (isExcluded(rel)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((text, index) => {
      if (!/qwen/i.test(text)) return;
      if (isComment(text)) return;
      hits.push({ file: rel, line: index + 1, text: text.trim() });
    });
  }
  return hits;
}

describe('no Qwen default model outside the price tables', () => {
  it('finds no Qwen default model in runtime config files', () => {
    const hits = findQwenDefaults();
    const rendered = hits.map((h) => `${h.file}:${h.line}: ${h.text}`).join('\n');
    expect(rendered).toBe('');
  });

  it('keeps Qwen entries in the price tables', () => {
    for (const table of PRICE_TABLES) {
      const content = readFileSync(join(REPO_ROOT, table), 'utf8');
      expect(content, table).toMatch(/Qwen\/Qwen4-35B-A3B/);
    }
  });

  it('uses the pinned DeepSeek model as the ticket-runner next-call default', () => {
    const source = readFileSync(join(REPO_ROOT, 'packages/sdk/src/ticket-runner.ts'), 'utf8');
    expect(source).toContain(
      "process.env['HF_NEXT_MODEL'] ?? 'deepseek-ai/DeepSeek-V4.1-Flash-1214'",
    );
  });
});
