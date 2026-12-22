import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const exec = promisify(execFile);

describe('sandbox entrypoint', () => {
  it('clones with GITHUB_TOKEN without printing it or putting it in the remote', async () => {
    const token = 'ghp_test_token_should_not_leak_9f3a';
    const repoUrl = 'https://github.com/iker592/factory.git';
    const dir = await mkdtemp(join(tmpdir(), 'sandbox-entry-'));
    const bin = join(dir, 'bin');
    const log = join(dir, 'git.log');
    const gitconfig = join(dir, 'gitconfig');
    await mkdir(bin);
    const gitStub = `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = "clone" ]; then
  last=""
  for arg in "$@"; do last="$arg"; done
  mkdir -p "$last/.git"
fi
if [ "$1" = "worktree" ]; then
  mkdir -p "$3"
fi
exit 0
`;
    await writeFile(join(bin, 'git'), gitStub, 'utf8');
    await writeFile(join(bin, 'npx'), '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(join(bin, 'git'), 0o755);
    await chmod(join(bin, 'npx'), 0o755);

    const script = join(process.cwd(), 'docker/sandbox-entrypoint.sh');
    const { stdout, stderr } = await exec('bash', [script], {
      env: {
        PATH: `${bin}:${process.env['PATH'] ?? ''}`,
        HOME: dir,
        RUN_ID: 'run-1',
        NODE_ID: 'node-1',
        TASK_LOCATION: 'task',
        REPO_URL: repoUrl,
        REPO_REF: 'main',
        GITHUB_TOKEN: token,
        GIT_CONFIG_GLOBAL: gitconfig,
        GIT_CONFIG_SYSTEM: '/dev/null',
        SANDBOX_ROOT: dir,
      },
    });

    const combined = `${stdout}${stderr}`;
    expect(combined).not.toContain(token);
    expect(combined).toContain('Sandbox starting: run=run-1 node=node-1');
    expect(combined).toContain('Sandbox complete: node=node-1');

    const recorded = await readFile(log, 'utf8');
    expect(recorded).not.toContain(token);
    expect(recorded).toContain(`clone --depth 1 --branch main ${repoUrl}`);

    let config = '';
    try {
      config = await readFile(gitconfig, 'utf8');
    } catch {
      config = '';
    }
    expect(config).not.toContain(token);
  });
});
